const { test } = require('node:test');
const assert = require('node:assert/strict');
const tick = () => new Promise(resolve => setImmediate(resolve));

test('native frames tolerate fragmented and combined messages, reject oversized or invalid input', async () => {
  const { encodeMessage, createDecoder } = await import('../../native/host.mjs');
  const received = []; let failures = 0;
  const decode = createDecoder(value => received.push(value), () => failures++);
  const a = encodeMessage({ id: 1, query: '中文' }), b = encodeMessage({ id: 2 });
  decode(a.subarray(0, 3)); decode(Buffer.concat([a.subarray(3), b]));
  assert.deepEqual(received, [{ id: 1, query: '中文' }, { id: 2 }]);
  const oversize = Buffer.alloc(4); oversize.writeUInt32LE(9999999);
  decode(oversize); decode(a);
  assert.equal(failures, 1); assert.equal(received.length, 2);
});

test('host queues are bounded, cancellation aborts active work, fresh bypasses TTL/LRU cache', async () => {
  const { createHost } = await import('../../native/host.mjs');
  let now = 0; const replies = [], jobs = [];
  const registry = { demo: { validate: p => typeof p?.query === 'string' ? null : 'INVALID_REQUEST', cacheTtl: 10,
    cacheKey: p => p.query, run: (p, signal) => new Promise(resolve => jobs.push({ p, signal, resolve })) } };
  const host = createHost({ registry, now: () => now, send: reply => replies.push(reply), maxQueue: 2, maxCache: 2 });
  const send = (id, query, fresh = false) => host.receive({ type: 'execute', id, command: 'demo', payload: { query }, fresh });
  send(1, 'a'); send(2, 'b'); send(3, 'c'); send(4, 'd');
  assert.deepEqual(host.size, { active: 1, queued: 2, cached: 0 });
  assert.equal(replies[0].error, 'BUSY');
  host.receive({ type: 'cancel', id: 1 }); host.receive({ type: 'cancel', id: 2 });
  assert.equal(jobs[0].signal.aborted, true);
  jobs[0].resolve({ error: 'CANCELLED' }); await tick();
  assert.equal(jobs[1].p.query, 'c');
  jobs[1].resolve({ data: { value: 'c' } }); await tick();
  send(5, 'c'); assert.equal(jobs.length, 2); assert.equal(replies.at(-1).data.value, 'c');
  send(6, 'c', true); jobs[2].resolve({ data: { value: 'fresh' } }); await tick();
  now = 11; send(7, 'c'); assert.equal(jobs.length, 4);
  host.close(); assert.equal(jobs[3].signal.aborted, true);
  jobs[3].resolve({ error: 'CANCELLED' }); await tick();
  assert.deepEqual(host.size, { active: 0, queued: 0, cached: 0 });
});

test('second registered command uses same host, caching is bounded under repeated commands and auth failures clear it', async () => {
  const { createHost } = await import('../../native/host.mjs');
  const replies = [];
  const registry = {
    one: { validate: () => null, cacheTtl: 1000, cacheKey: p => p.query, run: async p => ({ data: p }) },
    two: { validate: () => null, cacheTtl: 0, run: async () => ({ error: 'AUTH_EXPIRED' }) },
  };
  const host = createHost({ registry, send: r => replies.push(r), maxCache: 3 });
  for (let id = 1; id <= 1000; id++) {
    host.receive({ type: 'execute', id, command: 'one', payload: { query: String(id) } });
    await tick();
    assert.ok(host.size.cached <= 3); assert.equal(host.size.queued, 0);
  }
  host.receive({ type: 'execute', id: 1001, command: 'two', payload: {} }); await tick();
  assert.equal(replies.at(-1).error, 'AUTH_EXPIRED'); assert.equal(host.size.cached, 0);
  host.receive({ type: 'execute', id: 1002, command: 'shell', payload: { command: 'anything' } });
  assert.equal(replies.at(-1).error, 'UNKNOWN_COMMAND');
  host.close();
});

test('process runner drains stdout/stderr concurrently and bounds output, cancellation and deadline', async () => {
  const { runProcess } = await import('../../native/process.mjs');
  const run = (script, options) => runProcess(process.execPath, ['-e', script], options);
  const result = await run('process.stdout.write("a".repeat(100000)); process.stderr.write("b".repeat(30000));');
  assert.equal(result.exitCode, 0); assert.equal(result.stdout.length, 100000); assert.equal(result.stderr.length, 30000);
  const large = await run('process.stdout.write("x".repeat(100000)); setInterval(()=>{},1000)', { maxOutput: 100 });
  assert.equal(large.error, 'OUTPUT_LIMIT');
  const controller = new AbortController();
  const work = run('setInterval(()=>{},1000)', { signal: controller.signal });
  controller.abort(); assert.equal((await work).error, 'CANCELLED');
  assert.equal((await run('setInterval(()=>{},1000)', { timeout: 40 })).error, 'TIMEOUT');
  assert.equal((await runProcess('/nonexistent/juyoo-test-cli', [])).error, 'CLI_MISSING');
});

test('Lark errors distinguish auth, scope, config, rate limiting and connectivity without returning raw secrets', async () => {
  const { classifyError } = await import('../../native/lark-runner.mjs');
  const { larkError, normalizeLarkResults } = await import('../../src/shared/lark.js');
  const cases = [
    [{ type: 'authentication', message: 'not logged in', hint: 'lark-cli auth login --scope search:docs:read' }, 'AUTH_REQUIRED'],
    [{ type: 'authentication', subtype: 'refresh_token_expired', hint: 'lark-cli auth login --scope search:docs:read' }, 'AUTH_EXPIRED'],
    [{ type: 'authorization', subtype: 'missing_scope', missing_scopes: ['search:docs:read'] }, 'SCOPE_REQUIRED'],
    [{ type: 'authorization', message: 'forbidden' }, 'FORBIDDEN'],
    [{ type: 'configuration', message: 'config missing' }, 'CONFIG_REQUIRED'],
    [{ type: 'network', message: 'connection failed' }, 'NETWORK'],
    [{ code: 429 }, 'RATE_LIMIT'],
  ];
  for (const [error, expected] of cases) {
    const code = classifyError('', JSON.stringify({ ok: false, error: { ...error, secret: 'DO_NOT_RENDER' } }), 1);
    assert.equal(code, expected);
    assert.ok(!JSON.stringify(larkError(code)).includes('DO_NOT_RENDER'));
  }
  const data = normalizeLarkResults({ results: [
    { title_highlighted: '<h>测试</h> &amp; <script>x</script>', summary_highlighted: '<hb>摘要</hb>', result_meta: { url: 'https://a.feishu.cn/docx/a', owner_name: 'A' } },
    { result_meta: { url: 'javascript:alert(1)' } }, { result_meta: { url: 'https://a.feishu.cn/docx/a' } },
  ] });
  assert.equal(data.results.length, 1); assert.equal(data.results[0].title, '测试 & x');
  assert.equal(data.results[0].summary, '摘要');
});

test('matching requests from multiple pages share the queued cache result', async () => {
  const { createHost } = await import('../../native/host.mjs');
  let finish, calls = 0; const replies = [];
  const host = createHost({ registry: { demo: { validate: () => null, cacheTtl: 1000, cacheKey: p => p.query,
    run: () => { calls++; return new Promise(resolve => { finish = resolve; }); } } }, send: r => replies.push(r) });
  for (let id = 1; id <= 5; id++) host.receive({ type: 'execute', id, command: 'demo', payload: { query: 'same' } });
  finish({ data: { value: 'shared' } }); await tick();
  assert.equal(calls, 1); assert.equal(replies.length, 5); assert.equal(host.size.queued, 0);
  host.close();
});

test('custom program passes query as literal argv, captures failure exit code and honors cwd', async () => {
  const { commandRegistry } = await import('../../native/commands.mjs');
  const registry = commandRegistry({ path: process.env.PATH });
  const command = registry['local.run'];
  const query = 'a b; $(echo SHOULD_NOT_EXECUTE) "x" $&';
  const payload = { shortcutKey: 'demo', query, program: { executable: process.execPath,
    args: ['-e', 'console.log(process.argv[1]); console.log(process.cwd()); console.error("notice"); process.exitCode=7', '{query}'], cwd: '/tmp', timeout: 5 } };
  assert.equal(command.validate(payload), null);
  const result = await command.run(payload, new AbortController().signal);
  assert.equal(result.data.exitCode, 7);
  assert.ok(result.data.stdout.startsWith(query + '\n')); assert.match(result.data.stdout, /\/tmp/);
  assert.equal(result.data.stderr, 'notice\n');
  assert.equal((await command.run({ ...payload, program: { ...payload.program, cwd: '/nonexistent/juyoo-test' } }, new AbortController().signal)).error, 'PROGRAM_CWD');
  const script = { ...payload, query: 'hello "quoted"', program: { executable: '/bin/sh', args: ['-c', 'printf "%s" "$1"', 'juyoo-test', '{query}'], cwd: '', timeout: 5 } };
  assert.equal((await command.run(script, new AbortController().signal)).data.stdout, script.query);
});

test('missing dependencies do not repeat CLI work in a queued batch and explicit recheck recovers', async () => {
  const { createHost } = await import('../../native/host.mjs');
  let calls = 0, installed = false;
  const replies = [];
  const host = createHost({ registry: { demo: { validate: () => null, cacheTtl: 0,
    run: async () => { calls++; return installed ? { data: { ok: true } } : { error: 'CLI_MISSING' }; } } }, send: r => replies.push(r) });
  for (let id = 1; id <= 5; id++) host.receive({ type: 'execute', id, command: 'demo', payload: {} });
  await tick(); assert.equal(calls, 1); assert.equal(replies.length, 5);
  installed = true;
  host.receive({ type: 'execute', id: 6, command: 'demo', payload: {}, recheck: true });
  await tick(); assert.equal(calls, 2); assert.equal(replies.at(-1).data.ok, true);
  host.close();
});

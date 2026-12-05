const { test } = require('node:test');
const assert = require('node:assert/strict');
function event() { const handlers = new Set(); return { addListener: f => handlers.add(f), removeListener: f => handlers.delete(f), emit: m => [...handlers].forEach(f => f(m)), get size() { return handlers.size; } }; }
function port() { return { onMessage: event(), onDisconnect: event(), sent: [], postMessage(m) { this.sent.push(m); }, disconnect() { this.disconnected = true; this.onDisconnect.emit(); } }; }
function timers() { const tasks = new Map(); let id = 0; return { schedule(f, ms) { tasks.set(++id, { f, ms }); return id; }, cancel(i) { tasks.delete(i); }, run(ms) { for (const [i, task] of [...tasks]) if (task.ms === ms) { tasks.delete(i); task.f(); } }, get size() { return tasks.size; } }; }

test('Lark waits for Enter without timers, cancels stale requests and clears resources on reset', async () => {
  const { createCommandClient } = await import('../../src/newtab/command-client.js');
  const clock = timers(), ports = [], states = [];
  const client = createCommandClient({ command: 'lark.search', runtime: { connect() { const p = port(); ports.push(p); return p; } }, onState: s => states.push(s), ...clock });
  client.request({ query: 'a' }); client.request({ query: 'ab' }); client.request({ query: 'abc' });
  assert.equal(ports.length, 0); assert.equal(clock.size, 0);
  clock.run(350); assert.equal(ports.length, 0);
  client.request({ query: 'abc' }, { immediate: true }); assert.equal(ports.length, 1); assert.equal(ports[0].sent[0].payload.query, 'abc');
  const first = ports[0].sent[0].id;
  client.request({ query: 'next' }, { immediate: true });
  assert.deepEqual(ports[0].sent[1], { type: 'cancel', id: first });
  ports[0].onMessage.emit({ id: first, data: { results: ['stale'] } }); assert.equal(client.state.status, 'loading');
  const current = ports[0].sent.at(-1).id;
  ports[0].onMessage.emit({ id: current, data: { results: [], hasMore: false } });
  assert.equal(client.state.status, 'ready'); assert.equal(clock.size, 0);
  client.reset(); assert.equal(ports[0].onMessage.size, 0); assert.equal(ports[0].onDisconnect.size, 0);
  assert.equal(ports[0].disconnected, true); assert.equal(clock.size, 0);
  client.request({ query: '界'.repeat(31) }); assert.equal(client.state.error, 'QUERY_TOO_LONG'); assert.equal(ports.length, 1);
});

test('broker shares one native host, checks sender, bounds work and cancels on tab close then idles out', async () => {
  const { createCommandBroker } = await import('../../src/background/commands.js');
  const { COMMAND_PORT } = await import('../../src/shared/commands.js');
  const clock = timers(), hosts = [];
  const runtime = { id: 'abc', getURL: p => `chrome-extension://abc/${p}`, connectNative() { const p = port(); hosts.push(p); return p; } };
  const broker = createCommandBroker(runtime, clock);
  const make = (url = runtime.getURL('src/newtab/newtab.html')) => Object.assign(port(), { name: COMMAND_PORT, sender: { id: 'abc', frameId: 0, tab: { id: 1 }, url } });
  const bad = make('https://evil.test/'); broker.connect(bad); assert.equal(bad.disconnected, true);
  const a = make(), b = make(); broker.connect(a); broker.connect(b);
  a.onMessage.emit({ type: 'execute', id: 1, command: 'lark.search', payload: { query: 'a' } });
  b.onMessage.emit({ type: 'execute', id: 1, command: 'lark.search', payload: { query: 'b' } });
  assert.equal(hosts.length, 1); assert.equal(broker.size.pending, 2);
  const [ra, rb] = hosts[0].sent;
  assert.notEqual(ra.id, rb.id);
  hosts[0].onMessage.emit({ id: rb.id, data: { results: [] } });
  assert.equal(b.sent[0].id, 1); assert.equal(a.sent.length, 0);
  a.disconnect(); assert.deepEqual(hosts[0].sent.at(-1), { type: 'cancel', id: ra.id });
  assert.equal(broker.size.pending, 0); assert.equal(broker.size.clients, 1);
  b.disconnect(); assert.equal(broker.size.clients, 0);
  clock.run(60000); assert.equal(hosts[0].disconnected, true); assert.equal(broker.size.connected, false); assert.equal(clock.size, 0);
});

test('broker reports missing host, releases all pending work, and reconnects only on a new request', async () => {
  const { createCommandBroker } = await import('../../src/background/commands.js');
  const clock = timers(), hosts = [];
  const runtime = { id: 'abc', getURL: p => `chrome-extension://abc/${p}`, connectNative() { const p = port(); hosts.push(p); return p; } };
  const broker = createCommandBroker(runtime, clock);
  const client = Object.assign(port(), { name: 'juyoo:commands', sender: { id: 'abc', frameId: 0, tab: {}, url: runtime.getURL('src/newtab/newtab.html') } });
  broker.connect(client);
  const request = { type: 'execute', id: 1, command: 'lark.search', payload: { query: 'q' } };
  client.onMessage.emit(request);
  runtime.lastError = { message: 'Specified native messaging host not found.' };
  hosts[0].disconnect(); delete runtime.lastError;
  assert.equal(client.sent[0].error, 'HOST_MISSING'); assert.equal(broker.size.pending, 0); assert.equal(clock.size, 0);
  client.onMessage.emit({ ...request, id: 2 }); assert.equal(hosts.length, 2);
  client.disconnect(); clock.run(60000);
});

test('auth failures stop automatic execution until explicit retry, and completed requests release the page port', async () => {
  const { createCommandClient } = await import('../../src/newtab/command-client.js');
  const clock = timers(), ports = [];
  const client = createCommandClient({ command: 'lark.search', runtime: { connect() { const p = port(); ports.push(p); return p; } }, onState() {}, ...clock });
  client.request({ query: 'one' }, { immediate: true });
  ports[0].onMessage.emit({ id: 1, error: 'AUTH_EXPIRED' });
  assert.equal(ports[0].disconnected, true); assert.equal(ports[0].onMessage.size, 0);
  for (let i = 0; i < 50; i++) { client.request({ query: `query${i}` }); clock.run(350); }
  assert.equal(ports.length, 1); assert.equal(clock.size, 0); assert.equal(client.state.error, 'AUTH_EXPIRED');
  client.request({ query: 'retry' }, { immediate: true, fresh: true });
  assert.equal(ports.length, 2);
  ports[1].onMessage.emit({ id: 2, data: { results: [], hasMore: false } });
  assert.equal(client.state.status, 'ready'); assert.equal(ports[1].disconnected, true); assert.equal(clock.size, 0);
});

test('custom commands never execute automatically and resolve saved configuration instead of page-supplied programs', async () => {
  const { createCommandClient } = await import('../../src/newtab/command-client.js');
  const { createCommandBroker } = await import('../../src/background/commands.js');
  const clock = timers(), ports = [];
  const client = createCommandClient({ command: 'local.run', runtime: { connect() { const p = port(); ports.push(p); return p; } }, onState() {}, ...clock });
  client.request({ shortcutKey: 'demo', query: '' }); clock.run(350);
  assert.equal(ports.length, 0); assert.equal(clock.size, 0);
  client.request({ shortcutKey: 'demo', query: '' }, { immediate: true });
  assert.equal(ports[0].sent[0].confirmed, true);
  client.reset();
  const hosts = [], program = { executable: '/bin/echo', args: ['{query}'], cwd: '', timeout: 30 };
  const runtime = { id: 'abc', getURL: p => `chrome-extension://abc/${p}`, connectNative() { const p = port(); hosts.push(p); return p; } };
  const broker = createCommandBroker(runtime, { ...clock, readShortcuts: async () => [{ key: 'demo', mode: 'native', command: 'local.run', program }] });
  const page = Object.assign(port(), { name: 'juyoo:commands', sender: { id: 'abc', frameId: 0, tab: {}, url: runtime.getURL('src/newtab/newtab.html') } });
  broker.connect(page);
  const request = { type: 'execute', id: 1, command: 'local.run', payload: { shortcutKey: 'demo', query: 'x', program: { executable: '/bad' } } };
  page.onMessage.emit(request);
  assert.equal(page.sent[0].error, 'MANUAL_ONLY'); assert.equal(hosts.length, 0);
  page.onMessage.emit({ ...request, id: 2, confirmed: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(hosts[0].sent[0].payload.program, program);
  page.disconnect(); clock.run(60000);
});

test('configuration starts a shared health-check connection without executing commands and removing native shortcuts releases it', async () => {
  const { createCommandBroker } = await import('../../src/background/commands.js');
  const clock = timers(), hosts = [];
  const runtime = { id: 'abc', getURL: p => `chrome-extension://abc/${p}`, connectNative() { const p = port(); hosts.push(p); return p; } };
  const broker = createCommandBroker(runtime, clock);
  await broker.configure([{ key: 'git', domains: ['github.com'] }]);
  assert.equal(hosts.length, 0);
  const configured = broker.configure([{ key: 'fs', mode: 'native' }]);
  const checked = broker.check();
  assert.equal(hosts.length, 1); assert.equal(hosts[0].sent[0].type, 'ping');
  hosts[0].onMessage.emit({ id: 0, ready: true });
  assert.equal((await configured).ok, true); assert.equal((await checked).ok, true);
  assert.equal(hosts[0].sent.every(m => m.type === 'ping'), true, 'no CLI execution during checking');
  clock.run(60000); assert.equal(hosts[0].disconnected, undefined, 'configured feature retains host');
  await broker.configure([]);
  assert.equal(hosts[0].disconnected, true); assert.equal(clock.size, 0);
});

test('missing bridge prompts on configuration check, never retries on a timer, and force check recovers', async () => {
  const { createCommandBroker } = await import('../../src/background/commands.js');
  const clock = timers(), hosts = [];
  const runtime = { id: 'abc', getURL: p => `chrome-extension://abc/${p}`, connectNative() { const p = port(); hosts.push(p); return p; } };
  const broker = createCommandBroker(runtime, clock);
  const configured = broker.configure([{ mode: 'native' }]);
  const a = broker.check(), b = broker.check();
  runtime.lastError = { message: 'Specified native messaging host not found.' }; hosts[0].disconnect(); delete runtime.lastError;
  assert.equal((await configured).ok, false);
  assert.equal((await a).notify, true); assert.equal((await b).notify, false, 'only one simultaneous page prompts');
  assert.equal(clock.size, 0); clock.run(60000); assert.equal(hosts.length, 1);
  const recovery = broker.check({ force: true });
  assert.equal(hosts.length, 2);
  hosts[1].onMessage.emit({ id: 0, ready: true }); assert.equal((await recovery).ok, true);
  await broker.configure([]); assert.equal(hosts[1].disconnected, true);
});

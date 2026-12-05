import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dependencyUnavailable } from '../src/shared/commands.js';
import { commandRegistry } from './commands.mjs';

// One CLI process at a time. Both queued requests and cache entries have hard bounds.
export function createHost({ registry, send, now = Date.now, maxQueue = 16, maxCache = 32 }) {
  const queue = new Map(), cache = new Map(), unavailable = new Map();
  let active = null, closed = false;
  const reply = (id, result) => { if (!closed) send({ id, ...result }); };
  const prune = () => { for (const [key, item] of cache) if (item.until <= now()) cache.delete(key); };
  async function pump() {
    if (closed || active || !queue.size) return;
    const [id, request] = queue.entries().next().value;
    queue.delete(id);
    prune();
    if (unavailable.has(request.name)) { reply(id, { error: unavailable.get(request.name) }); pump(); return; }
    const cached = cache.get(request.key);
    if (cached && !request.fresh) { reply(id, cached.result); pump(); return; }
    const task = { id, controller: new AbortController() };
    active = task;
    let result;
    try { result = await request.command.run(request.payload, task.controller.signal); } catch { result = { error: 'SEARCH_FAILED' }; }
    // Bound generic command output too, not only Lark's normalized document records.
    if (Buffer.byteLength(JSON.stringify(result)) > 256 * 1024) result = { error: 'OUTPUT_LIMIT' };
    if (!closed && !task.controller.signal.aborted) {
      if (dependencyUnavailable(result.error)) unavailable.set(request.name, result.error);
      if (!result.error && request.command.cacheTtl > 0) {
        prune(); cache.delete(request.key);
        cache.set(request.key, { result, until: now() + request.command.cacheTtl });
        while (cache.size > maxCache) cache.delete(cache.keys().next().value);
      } else if (['AUTH_REQUIRED', 'AUTH_EXPIRED', 'SCOPE_REQUIRED', 'FORBIDDEN'].includes(result.error)) cache.clear();
      reply(id, result);
    }
    active = null;
    pump();
  }
  return {
    receive(message) {
      if (closed || !Number.isSafeInteger(message?.id) || message.id < 1) return;
      const { id } = message;
      if (message.type === 'cancel') {
        queue.delete(id);
        if (active?.id === id) active.controller.abort();
        return;
      }
      if (message.type !== 'execute') { reply(id, { error: 'INVALID_RESPONSE' }); return; }
      const command = Object.hasOwn(registry, message.command || '') && registry[message.command];
      if (!command) { reply(id, { error: 'UNKNOWN_COMMAND' }); return; }
      if (message.recheck === true) unavailable.delete(message.command);
      const error = command.validate(message.payload);
      if (error) { reply(id, { error }); return; }
      if (active?.id === id || queue.has(id)) return;
      const key = `${message.command}:${command.cacheKey?.(message.payload) || ''}`;
      prune();
      const cached = cache.get(key);
      if (cached && !message.fresh) {
        cache.delete(key); cache.set(key, cached); reply(id, cached.result); return;
      }
      if (queue.size >= maxQueue) { reply(id, { error: 'BUSY' }); return; }
      queue.set(id, { command, name: message.command, payload: message.payload, key, fresh: message.fresh === true }); pump();
    },
    close() { closed = true; queue.clear(); cache.clear(); unavailable.clear(); active?.controller.abort(); },
    get size() { return { queued: queue.size, cached: cache.size, active: Number(!!active) }; },
  };
}

export function encodeMessage(message) {
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4); header.writeUInt32LE(body.length);
  return Buffer.concat([header, body]);
}
export function createDecoder(receive, fail, max = 32768) {
  let buffered = Buffer.alloc(0), failed = false;
  return chunk => {
    if (failed) return;
    // stdin chunks are bounded by Node; discard frames above our tiny request limit immediately.
    buffered = Buffer.concat([buffered, chunk]);
    while (buffered.length >= 4) {
      const length = buffered.readUInt32LE(0);
      if (!length || length > max) { failed = true; buffered = Buffer.alloc(0); fail(); return; }
      if (buffered.length < length + 4) return;
      let message;
      try { message = JSON.parse(buffered.subarray(4, length + 4).toString('utf8')); }
      catch { failed = true; buffered = Buffer.alloc(0); fail(); return; }
      buffered = Buffer.from(buffered.subarray(length + 4));
      receive(message);
    }
  };
}

function main() {
  const config = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'config.json'), 'utf8'));
  // Chrome supplies the calling extension origin as argv[2]. Do not run for another extension.
  if (!config.origins.includes(process.argv[2])) process.exit(1);
  let idle, closing = false, keepAlive = false;
  const host = createHost({
    registry: commandRegistry(config),
    send(message) {
      if (closing) return;
      if (process.stdout.writableLength > 1024 * 1024) { shutdown(); return; }
      process.stdout.write(encodeMessage(message));
    },
  });
  function shutdown() {
    if (closing) return;
    closing = true; clearTimeout(idle); host.close(); process.stdin.destroy();
    // Let killed children close their pipes before exiting. Bounded even if a descendant misbehaves.
    const force = setTimeout(() => process.exit(0), 1500); force.unref();
  }
  const resetIdle = () => { clearTimeout(idle); if (!keepAlive) idle = setTimeout(shutdown, 5 * 60000); };
  const decode = createDecoder(message => {
    if (message?.type === 'ping' && message.id === 0) {
      keepAlive = message.keepAlive === true; resetIdle();
      process.stdout.write(encodeMessage({ id: 0, ready: true })); return;
    }
    resetIdle(); host.receive(message);
  }, shutdown);
  process.stdin.on('data', decode);
  process.stdin.on('end', shutdown);
  process.stdin.on('error', shutdown);
  process.stdout.on('error', shutdown);
  process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
  resetIdle();
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  // A removed or malformed installation is an expected disconnect, not an uncaught stack trace.
  try { main(); } catch { process.exitCode = 1; }
}

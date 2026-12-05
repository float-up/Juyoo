import { NATIVE_HOST, COMMAND_PORT, COMMANDS, validateCommand, validateProgram, dependencyUnavailable } from '../shared/commands.js';

export function createCommandBroker(runtime, { schedule = setTimeout, cancel = clearTimeout, idleMs = 60000, readShortcuts = async () => (await chrome.storage.local.get('newtabShortcuts')).newtabShortcuts || [] } = {}) {
  const clients = new Map(), pending = new Map();
  let native = null, sequence = 0, idle = null, configured = false, ready = false;
  let probe = null, probeTimer = null, failureNotified = false;
  function finishProbe(result) {
    if (probeTimer !== null) cancel(probeTimer); probeTimer = null;
    const current = probe; probe = null; current?.resolve(result);
  }
  function allowed(sender) {
    return sender?.id === runtime.id && sender.frameId === 0 && !!sender.tab &&
      typeof sender.url === 'string' && sender.url.split(/[?#]/)[0] === runtime.getURL('src/newtab/newtab.html');
  }
  function post(port, message) { try { port.postMessage(message); } catch {} }
  function clearIdle() { if (idle !== null) cancel(idle); idle = null; }
  function release(id, notifyNative = false) {
    const task = pending.get(id);
    if (!task) return;
    pending.delete(id); cancel(task.timer);
    if (clients.get(task.port) === id) clients.set(task.port, null);
    if (notifyNative && native) post(native, { type: 'cancel', id });
  }
  function armIdle() {
    clearIdle();
    if (!native || pending.size || configured || probe) return;
    idle = schedule(() => { idle = null; const old = native; native = null; ready = false; old?.disconnect(); }, idleMs);
  }
  function stopUnusedNative() {
    if (pending.size || configured) return;
    clearIdle();
    const old = native; native = null; ready = false;
    try { old?.disconnect(); } catch {}
  }
  function ensureNative() {
    if (native) return native;
    const port = runtime.connectNative(NATIVE_HOST);
    native = port;
    port.onMessage.addListener(message => {
      if (native !== port) return;
      if (message?.id === 0 && message.ready === true) { ready = true; failureNotified = false; finishProbe({ ok: true }); armIdle(); return; }
      const task = pending.get(message?.id);
      if (!task) return;
      const { port: client, requestId } = task;
      if (dependencyUnavailable(message.error)) {
        // Other pages waiting on the same unavailable dependency need no additional CLI work.
        for (const [id, other] of pending) {
          if (other.command !== task.command || id === message.id) continue;
          release(id, true); post(other.port, { id: other.requestId, error: message.error });
        }
      }
      release(message.id);
      post(client, { ...message, id: requestId });
      if (dependencyUnavailable(message.error)) stopUnusedNative(); else armIdle();
    });
    port.onDisconnect.addListener(() => {
      const error = runtime.lastError?.message || '';
      if (native !== port) return;
      native = null; ready = false; clearIdle();
      const code = /not found|forbidden|access.*denied|failed to start/i.test(error) ? 'HOST_MISSING' : 'DISCONNECTED';
      finishProbe({ ok: false, error: code });
      for (const [id, task] of pending) { post(task.port, { id: task.requestId, error: code }); release(id); }
    });
    return port;
  }
  async function check({ force = false, silent = false } = {}) {
    if (force) failureNotified = false;
    let result;
    if (native && ready) result = { ok: true };
    else {
      if (!probe) {
        let resolve;
        const promise = new Promise(done => { resolve = done; });
        probe = { promise, resolve };
        clearIdle();
        probeTimer = schedule(() => {
          finishProbe({ ok: false, error: 'HOST_MISSING' });
          const old = native; native = null; ready = false; try { old?.disconnect(); } catch {}
        }, 4000);
        try { ensureNative().postMessage({ type: 'ping', id: 0, keepAlive: configured }); }
        catch { finishProbe({ ok: false, error: 'HOST_MISSING' }); const old = native; native = null; ready = false; try { old?.disconnect(); } catch {} }
        result = await promise;
      } else result = await probe.promise;
    }
    const notify = !silent && !result.ok && !failureNotified;
    if (notify) failureNotified = true;
    return { ...result, notify };
  }
  return {
    check,
    allowed,
    async configure(shortcuts) {
      const needed = Array.isArray(shortcuts) && shortcuts.some(item => item.mode === 'native');
      const changed = configured !== needed;
      configured = needed;
      if (configured) {
        clearIdle();
        if (changed || !native) {
          const result = await check({ silent: true });
          if (result.ok && configured) post(native, { type: 'ping', id: 0, keepAlive: true });
          return result;
        }
      } else if (changed) {
        for (const [id, task] of pending) { post(task.port, { id: task.requestId, error: 'PROGRAM_CONFIG' }); release(id, true); }
        finishProbe({ ok: false, error: 'DISCONNECTED' });
        stopUnusedNative();
      }
      return { ok: true };
    },
    connect(port) {
      if (port.name !== COMMAND_PORT) return;
      // Only our top-level new tab page can start local processes.
      if (!allowed(port.sender) || clients.size >= 16) { port.disconnect(); return; }
      clients.set(port, null);
      let revision = 0;
      const receive = async message => {
        if (!Number.isSafeInteger(message?.id) || message.id < 1) return;
        const current = ++revision;
        const previous = clients.get(port);
        if (message.type === 'cancel') {
          if (pending.get(previous)?.requestId === message.id) release(previous, true);
          armIdle(); return;
        }
        if (message.type !== 'execute') return;
        if (previous != null) release(previous, true);
        const error = validateCommand(message.command, message.payload);
        if (error) { post(port, { id: message.id, error }); armIdle(); return; }
        let payload = message.payload;
        if (message.command === 'local.run') {
          if (message.confirmed !== true) { post(port, { id: message.id, error: 'MANUAL_ONLY' }); armIdle(); return; }
          try {
            const saved = (await readShortcuts()).find(item => item.key === payload.shortcutKey && item.mode === 'native' && item.command === 'local.run');
            if (!clients.has(port) || revision !== current) return;
            if (!saved || validateProgram(saved.program)) { post(port, { id: message.id, error: 'PROGRAM_CONFIG' }); armIdle(); return; }
            payload = { shortcutKey: saved.key, query: payload.query, program: saved.program };
          } catch { if (clients.has(port) && revision === current) post(port, { id: message.id, error: 'PROGRAM_CONFIG' }); armIdle(); return; }
        }
        clearIdle();
        try {
          const connection = ensureNative();
          const id = ++sequence;
          const timer = schedule(() => {
            const task = pending.get(id);
            if (!task) return;
            post(port, { id: task.requestId, error: 'TIMEOUT' }); release(id, true); armIdle();
          }, COMMANDS[message.command].timeout + 5000);
          pending.set(id, { port, requestId: message.id, command: message.command, timer }); clients.set(port, id);
          connection.postMessage({ type: 'execute', id, command: message.command, payload, fresh: message.fresh === true, recheck: message.recheck === true });
        } catch {
          const id = clients.get(port);
          if (id != null) release(id, true);
          post(port, { id: message.id, error: 'HOST_MISSING' }); stopUnusedNative();
        }
      };
      const disconnect = () => {
        void runtime.lastError; // consume expected disconnect errors instead of Chrome logging them
        revision++;
        const id = clients.get(port);
        if (id != null) release(id, true);
        clients.delete(port); port.onMessage.removeListener(receive); port.onDisconnect.removeListener(disconnect); armIdle();
      };
      port.onMessage.addListener(receive); port.onDisconnect.addListener(disconnect);
    },
    get size() { return { clients: clients.size, pending: pending.size, connected: !!native }; },
  };
}
if (globalThis.chrome?.runtime?.onConnect) {
  const broker = createCommandBroker(chrome.runtime);
  chrome.runtime.onConnect.addListener(port => broker.connect(port));
  chrome.runtime.onMessage.addListener((message, sender, respond) => {
    if (message?.type !== 'native:check') return;
    if (!broker.allowed(sender)) { respond({ ok: false, error: 'INVALID_REQUEST' }); return; }
    broker.check({ force: message.force === true }).then(respond, () => respond({ ok: false, error: 'HOST_MISSING', notify: true }));
    return true;
  });
  // Configuration is the opt-in. Startup and edits start the bridge without running any command.
  let configurationChanged = false;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.newtabShortcuts) return;
    configurationChanged = true;
    broker.configure(changes.newtabShortcuts.newValue).catch(() => {});
  });
  chrome.storage.local.get('newtabShortcuts').then(data => {
    if (!configurationChanged) return broker.configure(data.newtabShortcuts);
  }).catch(() => {});
}

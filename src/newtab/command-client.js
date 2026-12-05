import { COMMAND_PORT, COMMANDS, validateCommand } from '../shared/commands.js';

// One debounce timer, one live request, no document cache in each new tab.
export function createCommandClient({ command, runtime, onState, schedule = setTimeout, cancel = clearTimeout, delay = COMMANDS[command]?.delay ?? 350 }) {
  let port = null, timer = null, deadline = null, sequence = 0, active = null, payload = null, key = '', state = { status: 'idle' };
  let blockedError = null;
  const publish = next => { state = next; onState(next); };
  function cancelRequest() {
    if (timer !== null) cancel(timer);
    if (deadline !== null) cancel(deadline);
    timer = deadline = null;
    if (active !== null && port) try { port.postMessage({ type: 'cancel', id: active }); } catch {}
    active = null;
  }
  function disconnect() {
    const old = port; port = null;
    if (old) {
      old.onMessage.removeListener(receive); old.onDisconnect.removeListener(disconnected); old.disconnect();
    }
  }
  function receive(message) {
    if (active === null || message?.id !== active) return;
    if (deadline !== null) cancel(deadline);
    deadline = null; active = null;
    blockedError = ['HOST_MISSING', 'CLI_MISSING', 'CLI_PERMISSION', 'CLI_OUTDATED', 'NODE_MISSING', 'CONFIG_REQUIRED', 'AUTH_REQUIRED', 'AUTH_EXPIRED', 'SCOPE_REQUIRED', 'FORBIDDEN'].includes(message.error) ? message.error : null;
    disconnect();
    publish(message.error ? { status: 'error', error: message.error } : { status: 'ready', data: message.data });
  }
  function disconnected() {
    void runtime.lastError;
    const hadRequest = active !== null;
    cancelRequest();
    if (port) { port.onMessage.removeListener(receive); port.onDisconnect.removeListener(disconnected); }
    port = null;
    if (hadRequest) publish({ status: 'error', error: 'DISCONNECTED' });
  }
  function flush(fresh = false, confirmed = false, recheck = false) {
    timer = null;
    if (!payload || active !== null) return;
    publish({ status: 'loading' });
    try {
      if (!port) {
        port = runtime.connect({ name: COMMAND_PORT });
        port.onMessage.addListener(receive); port.onDisconnect.addListener(disconnected);
      }
      active = ++sequence;
      deadline = schedule(() => { cancelRequest(); disconnect(); publish({ status: 'error', error: 'TIMEOUT' }); }, (COMMANDS[command]?.timeout ?? 20000) + 7000);
      port.postMessage({ type: 'execute', id: active, command, payload, fresh, confirmed, recheck });
    } catch { cancelRequest(); disconnect(); publish({ status: 'error', error: 'DISCONNECTED' }); }
  }
  return {
    request(value, { immediate = false, fresh = false, recheck = false } = {}) {
      const next = JSON.stringify(value);
      if (next === key && !fresh && !recheck && state.status !== 'idle') {
        if (immediate && state.status === 'waiting') { if (timer !== null) cancel(timer); flush(false, true); }
        return;
      }
      cancelRequest(); key = next; payload = value;
      if (payload == null) { disconnect(); publish({ status: 'idle' }); return; }
      const error = validateCommand(command, payload);
      if (error) { publish({ status: 'error', error }); return; }
      if (fresh || recheck) blockedError = null;
      if (blockedError) { publish({ status: 'error', error: blockedError }); return; }
      publish({ status: 'waiting' });
      if (immediate) flush(fresh, true, recheck);
      else if (COMMANDS[command]?.automatic) timer = schedule(() => flush(fresh), delay);
    },
    reset() { cancelRequest(); disconnect(); payload = null; key = ''; blockedError = null; state = { status: 'idle' }; },
    get state() { return state; },
  };
}

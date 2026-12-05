import { spawn } from 'node:child_process';

// No shell, stdin closed, bounded streams, one deadline and a process-group kill on cancellation.
export function runProcess(executable, args, { env = process.env, cwd, signal, timeout = 20000, maxOutput = 2 * 1024 * 1024 } = {}) {
  return new Promise(resolve => {
    if (signal?.aborted) { resolve({ error: 'CANCELLED' }); return; }
    let child, timer, killTimer, done = false, stopped = '', stdout = [], stderr = [], outBytes = 0, errBytes = 0;
    const kill = sig => {
      if (!child?.pid) return;
      try { process.kill(-child.pid, sig); } catch { try { child.kill(sig); } catch {} }
    };
    const stop = reason => {
      if (done || stopped) return;
      stopped = reason; kill('SIGTERM');
      killTimer = setTimeout(() => kill('SIGKILL'), 400);
    };
    const abort = () => stop('CANCELLED');
    const finish = result => {
      if (done) return;
      done = true; clearTimeout(timer); clearTimeout(killTimer);
      signal?.removeEventListener('abort', abort);
      if (stopped) kill('SIGKILL'); // also clean descendants left by a launcher process
      stdout = []; stderr = [];
      resolve(result);
    };
    try {
      child = spawn(executable, args, {
        env, cwd,
        stdio: ['ignore', 'pipe', 'pipe'], detached: true,
      });
    } catch { finish({ error: 'CLI_MISSING' }); return; }
    signal?.addEventListener('abort', abort, { once: true });
    timer = setTimeout(() => stop('TIMEOUT'), timeout);
    child.stdout.on('data', chunk => {
      outBytes += chunk.length;
      if (outBytes > maxOutput) stop('OUTPUT_LIMIT');
      else if (!stopped) stdout.push(chunk);
    });
    child.stderr.on('data', chunk => {
      errBytes += chunk.length;
      if (errBytes > 65536) stop('OUTPUT_LIMIT');
      else if (!stopped) stderr.push(chunk);
    });
    child.on('error', error => finish({ error: error.code === 'EACCES' ? 'CLI_PERMISSION' : 'CLI_MISSING' }));
    child.on('close', code => {
      if (done) return;
      if (stopped) { finish({ error: stopped }); return; }
      const out = Buffer.concat(stdout).toString('utf8'), err = Buffer.concat(stderr).toString('utf8');
      finish({ stdout: out, stderr: err, exitCode: code });
    });
  });
}

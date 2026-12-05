import { homedir } from 'node:os';
import { statSync } from 'node:fs';
import { runProcess } from './process.mjs';
import { COMMANDS, validateProgram } from '../src/shared/commands.js';
import { runSearch } from './lark-runner.mjs';

// Templates share the runner. Custom program definitions are resolved from saved settings by the worker.
export function commandRegistry(config) {
  return {
    'local.run': {
      ...COMMANDS['local.run'],
      validate: payload => COMMANDS['local.run'].validate(payload) || validateProgram(payload.program),
      async run(payload, signal) {
        const expand = path => path.startsWith('~/') ? `${homedir()}/${path.slice(2)}` : path;
        const program = payload.program;
        const cwd = program.cwd ? expand(program.cwd) : homedir();
        try { if (!statSync(cwd).isDirectory()) return { error: 'PROGRAM_CWD' }; }
        catch { return { error: 'PROGRAM_CWD' }; }
        // A query is one argument value, never shell syntax. Shell scripts use an explicit interpreter.
        const args = program.args.map(arg => arg.replaceAll('{query}', () => payload.query));
        const result = await runProcess(expand(program.executable), args, {
          cwd, env: { ...process.env, PATH: config.path }, signal, timeout: program.timeout * 1000, maxOutput: 65536,
        });
        if (result.error) return { error: ({ CLI_MISSING: 'PROGRAM_MISSING', CLI_PERMISSION: 'PROGRAM_PERMISSION' })[result.error] || result.error };
        return { data: { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode } };
      },
    },
    'lark.search': {
      ...COMMANDS['lark.search'],
      cacheKey: payload => payload.query.trim(),
      run: (payload, signal) => runSearch(payload.query.trim(), {
        cli: config.cli, env: { ...process.env, PATH: config.path }, signal, timeout: COMMANDS['lark.search'].timeout,
      }),
    },
  };
}

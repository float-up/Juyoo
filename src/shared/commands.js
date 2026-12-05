// Shared command templates. Custom programs are configured in the shortcut editor, not search text.
export const NATIVE_HOST = 'com.juyoo.commands';
export const COMMAND_PORT = 'juyoo:commands';
const localPath = value => typeof value === 'string' && value.length <= 1024 && /^(\/|~\/)/.test(value) && !/[\0\r\n]/.test(value) && !value.includes('{query}');
export function validateProgram(input) {
  if (!localPath(input?.executable)) return 'PROGRAM_PATH';
  if (!Array.isArray(input.args) || input.args.length > 32 || input.args.some(arg => typeof arg !== 'string' || arg.length > 2048 || arg.includes('\0'))) return 'PROGRAM_ARGS';
  if (input.cwd && !localPath(input.cwd)) return 'PROGRAM_CWD';
  if (!Number.isInteger(input.timeout) || input.timeout < 5 || input.timeout > 120) return 'PROGRAM_TIMEOUT';
  if (JSON.stringify(input).length > 4096) return 'PROGRAM_ARGS';
  return null;
}
export const COMMANDS = Object.freeze({
  'lark.search': Object.freeze({
    id: 'lark.search', key: 'lark', name: '飞书文档搜索', domains: [], provider: 'lark',
    automatic: false, timeout: 20000, cacheTtl: 60000,
    validate: payload => typeof payload?.query === 'string' && payload.query.trim().length > 0 && [...payload.query.trim()].length <= 30 ? null : 'QUERY_TOO_LONG',
  }),
  'local.run': Object.freeze({
    id: 'local.run', name: '自定义脚本 / 二进制', domains: [], provider: 'local',
    automatic: false, timeout: 120000, cacheTtl: 0,
    validate: payload => typeof payload?.query === 'string' && payload.query.length <= 2048 && !payload.query.includes('\0') &&
      typeof payload.shortcutKey === 'string' && /^[a-z0-9][a-z0-9_-]{0,15}$/.test(payload.shortcutKey) ? null : 'INVALID_REQUEST',
  }),
});
export const commandTemplates = () => Object.values(COMMANDS);
export const commandShortcuts = () => commandTemplates().filter(item => item.automatic);
export function validateCommand(id, payload) {
  const command = Object.hasOwn(COMMANDS, id || '') && COMMANDS[id];
  if (!command) return 'UNKNOWN_COMMAND';
  try { if (JSON.stringify(payload)?.length > 4096) return 'INVALID_REQUEST'; } catch { return 'INVALID_REQUEST'; }
  return command.validate(payload);
}

export const dependencyUnavailable = code => ['HOST_MISSING', 'CLI_MISSING', 'CLI_PERMISSION', 'CLI_OUTDATED', 'NODE_MISSING'].includes(code);

import { runProcess } from './process.mjs';
import { normalizeLarkResults } from '../src/shared/lark.js';

export function parseEnvelope(text) {
  try { return JSON.parse(text.trim()); } catch {}
  // Notices can precede a structured error; parse individual JSON lines as a fallback.
  for (const line of text.trim().split('\n').reverse()) {
    try { const value = JSON.parse(line); if (typeof value?.ok === 'boolean') return value; } catch {}
  }
  return null;
}
export function classifyError(stdout, stderr, exitCode) {
  const detail = parseEnvelope(stderr)?.error || parseEnvelope(stdout)?.error || {};
  const type = String(detail.type || '').toLowerCase();
  const sub = String(detail.subtype || '').toLowerCase();
  // Repair hints often contain `login --scope`; they must not change the actual error category.
  const text = `${sub} ${detail.message || ''} ${Object.keys(detail).length ? '' : stderr}`.toLowerCase();
  const code = Number(detail.code);
  if (/node.*(not found|no such file)/.test(text)) return 'NODE_MISSING';
  if (/unknown (command|flag)/.test(text)) return 'CLI_OUTDATED';
  if (/config.*(missing|not found|init)|app.?id.*(missing|not set)|app.?secret.*(missing|invalid)/.test(text)) return 'CONFIG_REQUIRED';
  if (sub.includes('scope') || detail.missing_scopes?.length || [99991672, 99991679].includes(code) || /scope|权限不足/.test(text)) return 'SCOPE_REQUIRED';
  if (/refresh|expired|revoked|invalid.*token|token.*invalid|过期|失效/.test(text) || [99991663, 99991668].includes(code)) return 'AUTH_EXPIRED';
  if (type === 'authentication' || /not.?logged|login|user.*token.*missing|未登录/.test(text)) return 'AUTH_REQUIRED';
  if (type === 'authorization' || /forbidden|access.denied/.test(text) || [403, 99991664].includes(code)) return 'FORBIDDEN';
  if (type === 'rate_limit' || /rate.limit|too many requests/.test(text) || code === 429) return 'RATE_LIMIT';
  if (type === 'network' || /econn|enotfound|network|connection|dial tcp|tls handshake/.test(text)) return 'NETWORK';
  if (/timeout|timed out|deadline/.test(text)) return 'TIMEOUT';
  if (/permission denied|eacces/.test(text)) return 'CLI_PERMISSION';
  if (exitCode === 127 || /no such file|command not found/.test(text)) return 'CLI_MISSING';
  return exitCode === 0 ? 'INVALID_RESPONSE' : 'SEARCH_FAILED';
}

export async function runSearch(query, options) {
  const result = await runProcess(options.cli, ['drive', '+search', '--query', query, '--as', 'user', '--format', 'json', '--page-size', '20'], {
    ...options, env: { ...(options.env || process.env), LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1', NO_COLOR: '1' },
  });
  if (result.error) return result;
  const { stdout, stderr, exitCode } = result;
  const envelope = parseEnvelope(stdout);
  if (exitCode === 0 && envelope?.ok === true && Array.isArray(envelope.data?.results)) return { data: normalizeLarkResults(envelope.data) };
  return { error: classifyError(stdout, stderr, exitCode) };
}

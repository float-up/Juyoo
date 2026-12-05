// Lark result normalization and user-facing guidance; local search is optional.
export const LARK_LOGIN = 'lark-cli auth login --scope "search:docs:read"';
export const LARK_STATUS = 'lark-cli auth status --json --verify';
const ERRORS = {
  UNKNOWN_COMMAND: ['本地连接需要更新', '请重新运行设置中的本地连接安装命令，然后重试。'],
  INVALID_REQUEST: ['搜索请求无效', '请缩短关键词后重试。'],
  HOST_MISSING: ['飞书搜索尚未启用', '本地连接为可选组件，不影响普通搜索。需要此功能时安装连接，然后点击“已安装，重新检测”。'],
  CLI_MISSING: ['飞书搜索尚未配置', 'Lark CLI 为可选依赖。需要此功能时安装 CLI，再运行本地连接安装命令并点击重新检测。', 'npm install -g @larksuite/cli'],
  CLI_PERMISSION: ['Lark CLI 无法启动', '请检查 lark-cli 的执行权限，修复后重新安装本地连接。', 'command -v lark-cli'],
  NODE_MISSING: ['Lark CLI 的 Node 环境不可用', '请修复 Node.js 安装，再重新运行 Juyoo 本地连接安装命令。', 'node --version'],
  CLI_OUTDATED: ['需要更新 Lark CLI', '当前版本不支持文档搜索参数，请更新后重试。', 'lark-cli update'],
  CONFIG_REQUIRED: ['Lark CLI 尚未配置', '请在终端完成 CLI 应用配置，再以用户身份授权。', 'lark-cli config init'],
  AUTH_REQUIRED: ['请先登录飞书', '搜索需要你的用户身份。复制命令到终端完成授权，然后点击重试。', LARK_LOGIN],
  AUTH_EXPIRED: ['飞书登录已失效', '请重新授权后重试。若频繁过期，请让应用管理员检查刷新用户令牌权限并发布配置。', LARK_LOGIN],
  SCOPE_REQUIRED: ['缺少文档搜索权限', '请补充 search:docs:read 授权；若仍提示权限不足，请让管理员在应用后台开通该权限并发布。', LARK_LOGIN],
  FORBIDDEN: ['飞书拒绝了搜索请求', '请检查应用权限、可见范围和用户授权。仅有机器人登录态不能代替用户授权。', LARK_STATUS],
  RATE_LIMIT: ['搜索太频繁', '请稍等片刻再重试。'],
  NETWORK: ['暂时无法连接飞书', '请检查网络或代理后重试。'],
  TIMEOUT: ['飞书搜索超时', '本次搜索已停止，请检查网络后重试。'],
  QUERY_TOO_LONG: ['搜索词太长', '飞书最多支持 30 个字符，请缩短为关键词。'],
  BUSY: ['搜索服务繁忙', '同时搜索的页面较多，请稍后重试。'],
  OUTPUT_LIMIT: ['搜索返回内容过大', '请缩小关键词范围后重试。'],
  INVALID_RESPONSE: ['无法读取搜索结果', '请检查或更新 Lark CLI 后重试。', 'lark-cli update'],
  DISCONNECTED: ['本地搜索连接已断开', '点击重试即可重新连接。'],
  SEARCH_FAILED: ['飞书搜索失败', '请在终端检查登录状态和 CLI 配置后重试。', LARK_STATUS],
};
export function larkError(code, extensionId = '') {
  const [title, hint, command] = ERRORS[code] || ERRORS.SEARCH_FAILED;
  return { code, title, hint, command: code === 'HOST_MISSING'
    ? `npm run native:install -- --extension-id ${/^[a-p]{32}$/.test(extensionId) ? extensionId : '<扩展 ID>'}` : command || '' };
}
// CLI highlights are a tiny markup format. Never insert CLI HTML into the DOM.
export function plainLarkText(value, max = 1000) {
  return String(value ?? '').slice(0, max * 4).replace(/<[^>]*>/g, '').replace(/&(amp|lt|gt|quot|apos|#39);/g,
    (_, entity) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", '#39': "'" })[entity]).slice(0, max);
}
export function normalizeLarkResults(data) {
  const seen = new Set();
  const results = [];
  for (const item of (Array.isArray(data?.results) ? data.results : []).slice(0, 20)) {
    const meta = item?.result_meta || {};
    let url;
    try {
      url = new URL(meta.url || item?.url);
      if (url.protocol !== 'https:' || url.username || url.password || url.href.length > 4096) continue;
    } catch { continue; }
    if (seen.has(url.href)) continue;
    seen.add(url.href);
    results.push({ url: url.href, title: plainLarkText(item.title_highlighted || item.title || '未命名文档', 300),
      summary: plainLarkText(item.summary_highlighted || item.summary, 600),
      owner: plainLarkText(meta.owner_name || meta.edit_user_name, 100),
      updated: plainLarkText(meta.update_time_iso || meta.edit_time_iso, 64),
      docType: plainLarkText(meta.doc_type || item.doc_type || item.entity_type || '文档', 30) });
  }
  return { results, hasMore: data?.has_more === true };
}

import { commandTemplates, dependencyUnavailable } from '../shared/commands.js';
import { createCommandClient } from './command-client.js';
import { larkError, LARK_LOGIN } from '../shared/lark.js';
import {
  DEFAULT_SHORTCUTS, SOURCE_LABELS, buildRows, normalizeShortcuts, parseShortcutInput, rank, validateShortcut,
  parseUrl, engineQuery, urlKey, removeFrequent, dismissTopSite,
} from './search.js';
import { createRemoteQuery } from './remote-query.js';
import { ESCAPE_WINDOW, createEscapeGuard } from './escape-guard.js';
import * as Wallpaper from './wallpaper.js';

const SPRITE = '../../assets/icons.svg';
const SELF = chrome.runtime.getURL('src/newtab/newtab.html');
const MAX_RESULTS = 8;
const input = document.querySelector('#query');
const list = document.querySelector('#results');
const chip = document.querySelector('#scope-chip');
const settings = document.querySelector('#settings');
const isMac = /mac/i.test(navigator.userAgentData?.platform || navigator.platform || '');
// Shortcut list in settings: ⌘ on macOS, Ctrl elsewhere; Ctrl+N/P is macOS only.
for (const key of document.querySelectorAll('.key-list .mod')) key.textContent = isMac ? '⌘' : 'Ctrl';
for (const extra of document.querySelectorAll('.key-list .mac-only')) extra.hidden = !isMac;

// ---------- Focus ----------
// focus-boot.js already made this a page that is allowed to take focus. These listeners
// keep the caret in the input in every other case: the tab opened in the background and
// activated later, the window regaining focus, Back into a cached page, or focus ending
// up on the page body. They never take focus away from the settings dialog.
function focusInput({ force = false } = {}) {
  if (settings.open || document.querySelector('#bridge-dialog').open) return;
  const active = document.activeElement;
  if (active === list && !list.hidden) return;
  if (!force && active && active !== document.body && active !== document.documentElement && active !== input) return;
  if (document.activeElement !== input) input.focus({ preventScroll: true });
}
focusInput({ force: true });
requestAnimationFrame(() => focusInput());
addEventListener('focus', () => focusInput());
addEventListener('pageshow', () => focusInput({ force: true }));
document.addEventListener('visibilitychange', () => { if (!document.hidden) focusInput(); });
// Safety net: a printable key pressed while the body has focus goes to the input. Moving
// focus during keydown makes Chrome insert the character into the input.
document.addEventListener('keydown', event => {
  if (settings.open || event.target !== document.body || event.metaKey || event.ctrlKey || event.altKey) return;
  if (event.key.length === 1 || event.key === 'Backspace' || event.key.startsWith('Arrow')) focusInput({ force: true });
}, true);
document.querySelector('#spotlight').addEventListener('mousedown', event => {
  if (event.target === event.currentTarget) { event.preventDefault(); focusInput({ force: true }); }
});

// ---------- State ----------
let shortcuts = normalizeShortcuts(undefined);
let frequent = {};
let dismissedTopSites = [];
let topSites = [];
let scope = null;
let rows = [];
let selected = -1;
let navigated = false; // the user moved the selection since the last keystroke
let queryText = ''; // typed text stays separate from the URL preview during navigation
let larkState = { status: 'idle' };
const lark = createCommandClient({ command: 'lark.search', runtime: chrome.runtime, onState: state => {
  larkState = state.status === 'ready' ? { status: 'ready', ...state.data } : state;
  if (scope?.provider === 'lark') renderLark();
} });
let programState = { status: 'idle' };
const program = createCommandClient({ command: 'local.run', runtime: chrome.runtime, onState: state => {
  programState = state;
  if (scope?.provider === 'local') renderProgram();
} });
let previewing = false;

const stored = await chrome.storage.local.get(['newtabShortcuts', 'newtabFrequent', 'newtabDismissedTopSites', 'appearance', 'newtabEscapeClose', Wallpaper.STORAGE_KEY]);
window.SidebarAppearance?.apply(stored.appearance);
let escapeClose = stored.newtabEscapeClose !== false;
const escapeGuard = createEscapeGuard();
shortcuts = normalizeShortcuts(stored.newtabShortcuts);
frequent = stored.newtabFrequent || {};
dismissedTopSites = Array.isArray(stored.newtabDismissedTopSites) ? stored.newtabDismissedTopSites : [];
setTimeout(() => warm(Object.values(frequent)), 0);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.appearance) window.SidebarAppearance?.apply(changes.appearance.newValue);
  if (changes.newtabShortcuts) { shortcuts = normalizeShortcuts(changes.newtabShortcuts.newValue); renderShortcutList(); reconcileScope(); checkConfiguredBridge(); }
  if (changes.newtabEscapeClose) { escapeClose = changes.newtabEscapeClose.newValue !== false; document.querySelector('#escape-close').checked = escapeClose; }
  if (changes[Wallpaper.STORAGE_KEY]) showWallpaper(Wallpaper.normalizeWallpaper(changes[Wallpaper.STORAGE_KEY].newValue));
  if (changes.newtabFrequent) { frequent = changes.newtabFrequent.newValue || {}; update({ background: true }); }
  if (changes.newtabDismissedTopSites) { dismissedTopSites = Array.isArray(changes.newtabDismissedTopSites.newValue) ? changes.newtabDismissedTopSites.newValue : []; update({ background: true }); }
});
chrome.topSites?.get().then(sites => { topSites = sites || []; update({ background: true }); }).catch(() => {});

// ---------- Search ----------
// Results are computed synchronously from in-memory indexes on every keystroke, so the
// list always matches what is typed (and Enter always acts on it). The slow, serialized
// chrome.history query only runs when typing pauses and adds older matches afterwards.
const HISTORY_PRELOAD = { days: 90, max: 3000 };
const historyIndex = new Map(); // url -> history item
let bookmarkIndex = [];
function mergeHistory(items) {
  for (const item of items || []) {
    if (!item?.url) continue;
    const known = historyIndex.get(item.url);
    if (!known || (item.lastVisitTime || 0) >= (known.lastVisitTime || 0)) historyIndex.set(item.url, item);
  }
}
async function loadBookmarks() {
  if (!chrome.bookmarks) return;
  const flat = [];
  const stack = await chrome.bookmarks.getTree().catch(() => []);
  while (stack.length) {
    const node = stack.pop();
    if (node.url) flat.push(node);
    if (node.children) stack.push(...node.children);
  }
  bookmarkIndex = flat;
  warm(flat);
  update({ background: true });
}
let bookmarkReload;
for (const event of ['onCreated', 'onRemoved', 'onChanged', 'onMoved', 'onImportEnded']) {
  chrome.bookmarks?.[event]?.addListener(() => { clearTimeout(bookmarkReload); bookmarkReload = setTimeout(loadBookmarks, 300); });
}
chrome.history?.onVisitRemoved?.addListener(removed => {
  if (removed?.allHistory) historyIndex.clear();
  else for (const url of removed?.urls || []) historyIndex.delete(url);
  update({ background: true });
});
const remote = createRemoteQuery({
  async run({ query, domains }) {
    const texts = domains ? domains.map(domain => `${query} ${domain}`.trim()) : [query];
    const batches = await Promise.all(texts.map(text => chrome.history.search({ text, startTime: 0, maxResults: 100 })));
    const before = historyIndex.size;
    batches.forEach(mergeHistory);
    if (historyIndex.size !== before) update({ background: true });
  },
});
// Parse indexed URLs in idle time, so the first keystroke does not pay for thousands of parses.
function warm(items) {
  const queue = [...items];
  const idle = globalThis.requestIdleCallback || (fn => setTimeout(() => fn({ timeRemaining: () => 8 }), 16));
  const step = deadline => {
    while (queue.length && deadline.timeRemaining() > 2) {
      for (const item of queue.splice(0, 200)) parseUrl(item.url);
    }
    if (queue.length) idle(step);
  };
  idle(step);
}
// Index loading starts after the first paint so it never delays focus or the first frame.
setTimeout(() => {
  loadBookmarks();
  chrome.history?.search({ text: '', startTime: Date.now() - HISTORY_PRELOAD.days * 86_400_000, maxResults: HISTORY_PRELOAD.max })
    .then(items => { mergeHistory(items); warm(items); update({ background: true }); }).catch(() => {});
}, 0);

// `background`: new data arrived while the input did not change; keep the user's selection.
function update({ background = false } = {}) {
  if (composing) return;
  if (!background) { navigated = false; previewing = false; queryText = input.value; }
  const text = queryText;
  const parsed = scope ? null : parseShortcutInput(text, shortcuts);
  if (parsed?.activate) { setScope(parsed.activate, parsed.rest); return; }
  if (scope?.provider === 'local') {
    if (!background) program.request({ shortcutKey: scope.key, query: text });
    renderProgram(); return;
  }
  if (scope?.provider === 'lark') {
    if (!background) lark.request(text.trim() ? { query: text.trim() } : null);
    renderLark({ keep: background && navigated });
    return;
  }
  if (parsed?.suggestions) { render(buildRows({ suggestions: parsed.suggestions }), { keep: background && navigated }); return; }
  const query = text.trim();
  const searching = !!(query || scope);
  const results = rank({
    query, scope, frequent, dismissedTopSites, now: Date.now(), limit: MAX_RESULTS, exclude: [SELF],
    topSites: searching ? topSites : topSites.slice(0, 8),
    history: searching ? historyIndex.values() : [],
    bookmarks: searching ? bookmarkIndex : [],
  });
  render(buildRows({ query, scope, results, shortcuts }), { keep: background && navigated });
  if (chrome.history && searching && !background) remote.request(`${scope?.key ?? ''}|${query.toLowerCase()}`, { query, domains: scope?.domains });
}
// IME (e.g. Chinese pinyin): do not search for every intermediate letter.
let composing = false;
input.addEventListener('compositionstart', () => { composing = true; if (scope?.provider === 'lark') { lark.reset(); larkState = { status: 'idle' }; renderLark(); } });
input.addEventListener('compositionend', () => { composing = false; update(); });
function setScope(shortcut, rest = '') {
  program.reset(); programState = { status: 'idle' }; document.querySelector('#program-status').hidden = true;
  lark.reset(); larkState = { status: 'idle' };
  document.querySelector('#lark-status').hidden = true;
  if (shortcut?.mode === 'native') remote.request(null);
  scope = shortcut;
  chip.hidden = !shortcut;
  if (shortcut) {
    chip.replaceChildren(Object.assign(document.createElement('b'), { textContent: `/${shortcut.key}` }), document.createTextNode(shortcut.name));
    chip.title = shortcut.mode === 'native' ? `${shortcut.name}（Backspace 或 Esc 退出）` : `只搜索 ${shortcut.domains.join('、')}（Backspace 或 Esc 退出）`;
  }
  input.placeholder = shortcut?.provider === 'local' ? '输入参数，按 Enter 执行…' : shortcut ? `在 ${shortcut.name} 中搜索…` : '搜索或输入网址，输入 / 使用快捷词';
  input.value = rest;
  update();
}

// ---------- Rendering ----------
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'ui-icon'); svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `${SPRITE}#${name}`); svg.append(use);
  return svg;
}
function favicon(url) {
  const image = document.createElement('img');
  image.className = 'favicon'; image.alt = ''; image.decoding = 'async';
  // Chrome's local favicon store: same origin, no network request.
  image.src = `${chrome.runtime.getURL('/_favicon/')}?pageUrl=${encodeURIComponent(url)}&size=32`;
  return image;
}
function displayUrl(url) {
  try {
    const parsed = new URL(url);
    let rest = parsed.pathname === '/' ? '' : parsed.pathname;
    try { rest = decodeURI(rest); } catch {}
    return parsed.host.replace(/^www\./, '') + rest + parsed.search;
  } catch { return url; }
}
function canRemove(row) {
  return row?.type === 'result' && (row.source === 'frequent' || row.source === 'history');
}
function rowContent(row, onRemove) {
  const lead = document.createElement('span'); lead.className = 'lead';
  const main = document.createElement('span'); main.className = 'main';
  const title = document.createElement('span'); title.className = 'title';
  const sub = document.createElement('span'); sub.className = 'sub';
  let badge = '';
  if (row.type === 'lark') {
    lead.append(icon('search'));
    title.textContent = row.title; sub.textContent = row.summary; badge = row.docType || '文档';
  } else if (row.type === 'result') {
    lead.append(favicon(row.url));
    title.textContent = row.title || displayUrl(row.url);
    sub.textContent = displayUrl(row.url);
    badge = SOURCE_LABELS[row.source];
  } else if (row.type === 'shortcut') {
    lead.append(Object.assign(document.createElement('span'), { className: 'slash', textContent: '/' }));
    title.textContent = `/${row.shortcut.key}  ${row.shortcut.name}`;
    sub.textContent = row.shortcut.mode === 'native' ? `本地程序 · ${row.shortcut.name}` : `只在 ${row.shortcut.domains.join('、')} 中搜索`;
    badge = 'Tab';
  } else {
    lead.append(row.type === 'search' ? icon('search') : favicon(row.url));
    title.textContent = row.label;
    if (row.type === 'url' && !row.label.includes(row.url)) sub.textContent = displayUrl(row.url);
  }
  main.append(title);
  if (sub.textContent) main.append(sub);
  if (row.type === 'lark') {
    const date = new Date(row.updated);
    const updated = Number.isFinite(date.getTime()) ? date.toLocaleDateString('zh-CN') : '';
    const meta = [row.owner, updated && `更新于 ${updated}`].filter(Boolean).join(' · ');
    if (meta) main.append(Object.assign(document.createElement('span'), { className: 'doc-meta', textContent: meta }));
  }
  const tail = document.createElement('span'); tail.className = 'tail';
  if (badge) tail.append(Object.assign(document.createElement('span'), { className: `badge ${row.source || row.type}`, textContent: badge }));
  if (canRemove(row)) {
    const label = row.source === 'frequent' ? '清除常用频率' : '删除历史记录';
    const remove = Object.assign(document.createElement('button'), {
      type: 'button', className: 'row-remove', tabIndex: -1,
      title: `${label}（${isMac ? '⇧Delete 或选中后 ⇧⌫' : 'Shift+Delete'}）`,
    });
    remove.setAttribute('aria-label', label);
    remove.append(icon('close'));
    remove.addEventListener('mousedown', event => { event.preventDefault(); event.stopPropagation(); });
    remove.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); onRemove(); });
    tail.append(remove);
  }
  // The search row also shows its own shortcut, since it is often far down the list.
  if (row.type === 'search') tail.append(Object.assign(document.createElement('kbd'), { className: 'engine-key', textContent: '⇧↵', title: 'Shift+Enter：随时用默认搜索引擎搜索' }));
  tail.append(Object.assign(document.createElement('kbd'), { className: 'enter', textContent: '↵' }));
  tail.append(Object.assign(document.createElement('span'), { className: 'spinner', role: 'img', ariaLabel: '正在打开' }));
  return [lead, main, tail];
}
// Rows are reused by content, so an unchanged row (and its favicon) is not rebuilt,
// re-requested or re-laid out while typing.
let rowElements = new Map();
function rowSignature(row) {
  return [row.type, row.url || '', row.text || '', row.title || row.label || '', row.source || '', row.summary || '', row.owner || '', row.updated || '', row.docType || '', row.shortcut?.key || ''].join('\u0001');
}
function createRow(row) {
  const item = document.createElement('li');
  item.className = `row ${row.type}`; item.setAttribute('role', 'option');
  item.append(...rowContent(row, () => removeRow(Number(item.dataset.index))));
  item.addEventListener('mousemove', () => { const index = Number(item.dataset.index); if (selected !== index) { navigated = true; select(index); } });
  item.addEventListener('mousedown', event => event.preventDefault()); // keep focus in the input
  item.addEventListener('click', event => activate(Number(item.dataset.index), { newTab: event.metaKey || event.ctrlKey }));
  return item;
}
function render(built, { keep = false } = {}) {
  const keptSignature = keep && selected >= 0 && rows[selected] ? rowSignature(rows[selected]) : null;
  rows = built.rows;
  const next = new Map();
  const items = rows.map((row, index) => {
    const signature = rowSignature(row);
    const item = (!next.has(signature) && rowElements.get(signature)) || createRow(row);
    next.set(signature, item);
    item.dataset.index = index; item.id = `row-${index}`;
    return item;
  });
  rowElements = next;
  if (items.length !== list.children.length || items.some((item, index) => list.children[index] !== item)) list.replaceChildren(...items);
  if (!rows.length && document.activeElement === list) input.focus({ preventScroll: true });
  list.hidden = !rows.length;
  input.setAttribute('aria-expanded', String(!!rows.length));
  const kept = keptSignature ? rows.findIndex(row => rowSignature(row) === keptSignature) : -1;
  select(kept >= 0 ? kept : built.selected, { preview: keep && previewing });
}
function select(index, { preview = false } = {}) {
  const previous = selected;
  selected = rows.length ? Math.max(-1, Math.min(index, rows.length - 1)) : -1;
  [...list.children].forEach((item, position) => item.setAttribute('aria-selected', String(position === selected)));
  if (selected >= 0) { input.setAttribute('aria-activedescendant', `row-${selected}`); list.setAttribute('aria-activedescendant', `row-${selected}`); if (selected !== previous) list.children[selected].scrollIntoView({ block: 'nearest' }); }
  else { input.removeAttribute('aria-activedescendant'); list.removeAttribute('aria-activedescendant'); }
  if (scope?.mode === 'native') preview = false;
  if (preview || previewing) {
    const value = preview ? rows[selected]?.url || queryText : queryText;
    // Programmatic changes do not fire input: keep the original candidates until an edit.
    if (input.value !== value) { input.value = value; input.setSelectionRange(value.length, value.length); }
  }
  previewing = preview;
}

// ---------- Lark search status and setup ----------
function renderLark({ keep = false } = {}) {
  const status = document.querySelector('#lark-status');
  const message = document.querySelector('#lark-message');
  const hint = document.querySelector('#lark-hint');
  const help = document.querySelector('#lark-help');
  const retry = document.querySelector('#lark-retry');
  status.hidden = false; hint.hidden = true; help.hidden = true; retry.hidden = true;
  if (larkState.status === 'error') {
    const error = larkError(larkState.error, chrome.runtime.id);
    message.textContent = error.title; hint.textContent = error.hint; hint.hidden = false;
    document.querySelector('#lark-command').textContent = error.command;
    help.hidden = !error.command; retry.textContent = dependencyUnavailable(larkState.error) ? '已安装，重新检测' : '重试搜索'; retry.hidden = larkState.error === 'QUERY_TOO_LONG';
  } else if (larkState.status === 'ready') {
    message.textContent = larkState.results.length ? `${larkState.hasMore ? '已显示前 20 条相关文档 · ' : ''}Esc 选择结果 · ↑↓ / J K 移动 · Tab 返回输入` : '没有找到相关文档，修改关键词后按 Enter 搜索';
    status.hidden = !message.textContent;
  } else message.textContent = larkState.status === 'idle' ? '输入关键词搜索飞书文档（最多 30 个字符）' : larkState.status === 'waiting' ? '按 Enter 搜索' : '正在搜索飞书文档…';
  const results = larkState.status === 'ready' ? larkState.results.map(item => ({ ...item, type: 'lark' })) : [];
  render({ rows: results, selected: results.length ? 0 : -1 }, { keep });
}
async function copyLarkCommand(command) {
  try { await navigator.clipboard.writeText(command); toast('命令已复制，请在终端执行'); }
  catch { toast('复制失败，请手动选择并复制命令', { error: true }); }
}
document.querySelector('#lark-copy').onclick = () => copyLarkCommand(document.querySelector('#lark-command').textContent);
document.querySelector('#lark-retry').onclick = () => lark.request(queryText.trim() ? { query: queryText.trim() } : null, { immediate: true, fresh: true, recheck: true });
const installCommand = larkError('HOST_MISSING', chrome.runtime.id).command;
document.querySelector('#lark-install-command').textContent = installCommand;
document.querySelector('#lark-login-command').textContent = LARK_LOGIN;
document.querySelector('#lark-copy-install').onclick = () => copyLarkCommand(installCommand);
document.querySelector('#lark-copy-login').onclick = () => copyLarkCommand(LARK_LOGIN);
addEventListener('pagehide', () => { program.reset(); programState = { status: 'idle' }; lark.reset(); larkState = { status: 'idle' }; });
addEventListener('pageshow', event => { if (event.persisted && scope?.mode === 'native') { programState = { status: 'idle' }; larkState = { status: 'idle' }; update(); } });

// ---------- Explicit execution for custom local programs ----------
function renderProgram() {
  document.querySelector('#program-status').hidden = false;
  const message = document.querySelector('#program-message');
  const hint = document.querySelector('#program-hint');
  const output = document.querySelector('#program-output');
  const errorOutput = document.querySelector('#program-error-output');
  const loading = programState.status === 'loading';
  document.querySelector('#program-cancel').hidden = !loading;
  const run = document.querySelector('#program-run'); run.disabled = loading;
  run.textContent = programState.status === 'ready' ? '再次运行' : programState.error === 'HOST_MISSING' ? '已安装，重新检测' : '运行';
  output.hidden = errorOutput.hidden = true; output.textContent = errorOutput.textContent = '';
  if (programState.status === 'ready') {
    const data = programState.data;
    message.textContent = data.exitCode === 0 ? '执行完成' : `执行失败 · 退出码 ${data.exitCode ?? '未知'}`;
    output.textContent = data.stdout || ''; errorOutput.textContent = data.stderr || '';
    output.hidden = !data.stdout; errorOutput.hidden = !data.stderr;
    hint.textContent = data.stdout || data.stderr ? '' : '程序没有输出内容。';
  } else if (programState.status === 'error') {
    const errors = {
      PROGRAM_PATH: '程序路径需为绝对路径或 ~/ 路径。', PROGRAM_MISSING: '找不到程序，请检查路径及脚本的解释器。',
      PROGRAM_PERMISSION: '程序没有执行权限；Shell 脚本可通过 /bin/zsh 运行。', PROGRAM_CWD: '工作目录不存在或不是文件夹。',
      PROGRAM_CONFIG: '指令配置已变更或被删除，请重新选择指令。',
      OUTPUT_LIMIT: '输出超过限制，程序已停止。请在脚本中缩减输出或写入文件。',
      TIMEOUT: '执行已超时并停止；可在指令设置中调整时限。', DISCONNECTED: '本地连接已断开，执行结果未知；请确认程序状态后再运行。',
      HOST_MISSING: '请展开设置中的“首次连接与使用帮助”，安装本地连接后重试。',
      UNKNOWN_COMMAND: '本地连接需要更新，请重新运行安装命令。',
    };
    message.textContent = programState.error === 'HOST_MISSING' ? '本地程序功能尚未启用' : '未能完成执行'; hint.textContent = errors[programState.error] || '请检查本地指令配置后重试。';
  } else {
    message.textContent = loading ? '正在执行…' : programState.status === 'cancelled' ? '已请求取消执行' : `按 Enter 运行 ${scope.name}`;
    hint.textContent = loading ? '可点击取消或按 Esc 停止；关闭页面也会停止执行。' : `${scope.program.executable} · 仅手动运行`;
  }
  render({ rows: [], selected: -1 });
}
function executeProgram({ recheck = false } = {}) {
  if (scope?.provider !== 'local' || programState.status === 'loading') return;
  program.request({ shortcutKey: scope.key, query: queryText }, { immediate: true, fresh: true, recheck });
}
function cancelProgram() {
  program.reset(); programState = { status: 'cancelled' }; renderProgram();
}
document.querySelector('#program-run').onclick = () => executeProgram({ recheck: true });
document.querySelector('#program-cancel').onclick = cancelProgram;

// ---------- Actions ----------
async function send(message) {
  const response = await chrome.runtime.sendMessage(message);
  if (response?.error) throw new Error(response.error);
}
// Shift+Enter: search the typed text with the default search engine, whatever is selected.
// A typed URL or a "/git" suggestion is searched as plain text too.
// ---------- Opening feedback ----------
// From the moment a choice is confirmed until the target page commits (which unloads this
// page), show that it is opening: an indeterminate bar on the card and a spinner on the
// chosen row. Nothing else can be triggered meanwhile. If the tab never leaves (a download,
// a 204 response, an error) the state clears itself.
const card = document.querySelector('.search-card');
const OPENING_TIMEOUT = 15_000;
let opening = null;
function startOpening(index) {
  stopOpening();
  const item = index >= 0 ? list.children[index] : null;
  item?.classList.add('opening');
  item?.scrollIntoView({ block: 'nearest' }); // e.g. Shift+Enter: the search row is often far down
  card.classList.add('opening');
  card.setAttribute('aria-busy', 'true');
  input.readOnly = true;
  opening = { item, timer: setTimeout(() => stopOpening(), OPENING_TIMEOUT) };
}
function stopOpening() {
  if (!opening) return;
  clearTimeout(opening.timer);
  opening.item?.classList.remove('opening');
  card.classList.remove('opening');
  card.removeAttribute('aria-busy');
  input.readOnly = false;
  opening = null;
  focusInput({ force: true });
}
// Back into this page from the bfcache: it must not still look busy.
addEventListener('pageshow', event => { if (event.persisted) stopOpening(); });
async function navigate(message, index, newTab) {
  if (opening) return;
  if (newTab) {
    try { await send({ ...message, newTab }); toast(message.type === 'newtab:search' ? '已在后台标签页搜索' : '已在后台标签页打开'); }
    catch (error) { toast(error.message, { error: true }); }
    return;
  }
  startOpening(index); // before the message: feedback is immediate
  try { await send(message); }
  catch (error) { stopOpening(); toast(error.message, { error: true }); }
}
async function searchEngine({ newTab = false } = {}) {
  if (scope?.provider === 'local') { executeProgram(); return; }
  if (scope?.provider === 'lark') { submitLark(); return; }
  const text = engineQuery(queryText, scope);
  if (!text) return;
  navigate({ type: 'newtab:search', text }, rows.findIndex(row => row.type === 'search' && row.text === text), newTab);
}
async function activate(index, { newTab = false } = {}) {
  const row = rows[index];
  if (!row || opening) return;
  if (row.type === 'shortcut') { setScope(row.shortcut); if (row.shortcut.provider === 'local') executeProgram(); return; }
  const message = row.type === 'search'
    ? { type: 'newtab:search', text: row.text }
    : { type: 'newtab:open', url: row.url, title: row.title || '', record: row.type === 'result' || row.record === true };
  navigate(message, index, newTab);
}
const removing = new Set();
async function removeRow(index) {
  const row = rows[index];
  if (!canRemove(row) || opening) return;
  const key = row.key || urlKey(row.url);
  const token = `${row.source}:${key}`;
  if (removing.has(token)) return;
  removing.add(token);
  const urls = row.source === 'history'
    ? [...new Set([row.url, ...[...historyIndex.keys()].filter(url => urlKey(url) === key)])]
    : undefined;
  try {
    await send({ type: 'newtab:remove', source: row.source, url: row.url, ...(urls ? { urls } : {}) });
    if (row.source === 'frequent') {
      frequent = removeFrequent(frequent, row.url);
      dismissedTopSites = dismissTopSite(dismissedTopSites, row.url);
      toast('已清除常用频率');
    } else {
      for (const url of urls) historyIndex.delete(url);
      toast('已删除历史记录');
    }
    const keepIndex = index === selected && navigated ? index : -1;
    const wasPreviewing = previewing;
    update({ background: true });
    if (keepIndex >= 0) {
      if (rows.length) select(Math.min(keepIndex, rows.length - 1), { preview: wasPreviewing });
      else { navigated = false; select(-1, { preview: false }); }
    }
  } catch (error) {
    toast(error.message || '删除失败', { error: true });
  } finally {
    removing.delete(token);
  }
}
// Wake the service worker while the user is still typing, so Enter does not wait for it.
let lastPing = 0;
function wakeWorker() {
  if (Date.now() - lastPing < 20_000) return;
  lastPing = Date.now();
  chrome.runtime.sendMessage({ type: 'newtab:ping' }).catch(() => {});
}
wakeWorker();
// Any edit (typing, paste, IME) between the two presses cancels the pending close.
input.addEventListener('input', () => { wakeWorker(); if (escapeGuard.armed) { escapeGuard.reset(); hideToast('escape'); } update(); });
input.addEventListener('keydown', event => {
  // IME composition (e.g. Chinese pinyin): Enter / arrows belong to the input method.
  if (event.isComposing || event.keyCode === 229) return;
  if (scope?.provider === 'local' && event.key === 'Enter') { event.preventDefault(); executeProgram(); return; }
  if (scope?.provider === 'local' && event.key === 'Escape' && programState.status === 'loading') { event.preventDefault(); cancelProgram(); return; }
  if (opening) {
    // The page is about to be replaced: ignore further input. Esc only dismisses the indicator.
    if (event.key === 'Escape') stopOpening();
    if (!['Shift', 'Meta', 'Control', 'Alt'].includes(event.key)) event.preventDefault();
    return;
  }
  if (event.key !== 'Escape' && !['Shift', 'Meta', 'Control', 'Alt'].includes(event.key) && escapeGuard.armed) { escapeGuard.reset(); hideToast('escape'); }
  const mod = isMac ? event.metaKey : event.ctrlKey;
  const move = delta => {
    event.preventDefault();
    if (!rows.length) return;
    const next = selected + delta;
    navigated = true;
    select(next < 0 ? rows.length - 1 : next >= rows.length ? 0 : next, { preview: true });
  };
  if (event.key === 'ArrowDown' || (isMac && event.ctrlKey && event.key === 'n')) move(1);
  else if (event.key === 'ArrowUp' || (isMac && event.ctrlKey && event.key === 'p')) move(-1);
  else if (event.key === 'Enter' && event.shiftKey) { event.preventDefault(); searchEngine({ newTab: mod }); }
  else if (event.key === 'Enter') { event.preventDefault(); if (scope?.provider === 'lark') submitLark();
    else if (selected >= 0) activate(selected, { newTab: mod }); }
  else if (event.key === 'Tab' && !event.shiftKey && rows[selected]?.type === 'shortcut') { event.preventDefault(); setScope(rows[selected].shortcut); }
  else if (event.key === 'Tab' && !event.shiftKey && !scope) {
    // "/git" + Tab activates the scope like "/git ".
    const parsed = parseShortcutInput(input.value, shortcuts);
    const exact = parsed?.suggestions?.find(item => item.key === parsed.typed);
    if (exact) { event.preventDefault(); setScope(exact); }
  } else if (event.key === 'Escape') {
    event.preventDefault();
    if (event.repeat) return;
    if (handleEscapeClose()) return;
    if (scope?.provider === 'lark' && larkState.status === 'ready' && rows.length) {
      navigated = true; select(selected < 0 ? 0 : selected); list.focus({ preventScroll: true }); return;
    }
    if (input.value) { input.value = ''; update(); } else if (scope) setScope(null);
  } else if ((event.key === 'Delete' || (event.key === 'Backspace' && (navigated || !input.value))) && event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey && selected >= 0 && canRemove(rows[selected])) {
    event.preventDefault(); removeRow(selected);
  } else if (event.key === 'Backspace' && scope && input.selectionStart === 0 && input.selectionEnd === 0) {
    event.preventDefault(); setScope(null);
  }
});
// Search input confirms a query; the focused results list opens documents.
function submitLark() {
  if (larkState.status === 'loading') return;
  lark.request(queryText.trim() ? { query: queryText.trim() } : null,
    { immediate: true, fresh: larkState.status === 'error' || larkState.status === 'ready' });
}
function handleEscapeClose() {
  if (!escapeClose) return false;
  if (escapeGuard.press() === 'close') { hideToast('escape'); closeTab(); return true; }
  toast('再按一次 Esc 关闭标签页', { duration: ESCAPE_WINDOW, countdown: true, tag: 'escape' });
  return false;
}
list.addEventListener('keydown', event => {
  if (scope?.provider !== 'lark' || event.isComposing || event.keyCode === 229) return;
  if (event.key !== 'Escape' && !['Shift', 'Meta', 'Control', 'Alt'].includes(event.key) && escapeGuard.armed) {
    escapeGuard.reset(); hideToast('escape');
  }
  if (event.key === 'Escape') {
    event.preventDefault(); if (!event.repeat) handleEscapeClose(); return;
  }
  if (event.key === 'Tab') {
    event.preventDefault(); input.focus({ preventScroll: true }); return;
  }
  if (opening) return;
  if (event.key === 'Enter') {
    event.preventDefault(); activate(selected, { newTab: isMac ? event.metaKey : event.ctrlKey }); return;
  }
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  const key = event.key.toLowerCase();
  const delta = key === 'arrowdown' || key === 'j' ? 1 : key === 'arrowup' || key === 'k' ? -1 : 0;
  if (delta && rows.length) {
    event.preventDefault(); navigated = true;
    select((Math.max(0, selected) + delta + rows.length) % rows.length);
  }
});

chip.addEventListener('click', () => { setScope(null); focusInput({ force: true }); });

let toastTimer;
const toastEl = document.querySelector('#toast');
function toast(message, { error = false, duration = 2400, countdown = false, tag = '' } = {}) {
  toastEl.textContent = message; toastEl.dataset.tag = tag;
  toastEl.classList.toggle('error', error);
  toastEl.classList.remove('countdown');
  toastEl.style.setProperty('--countdown', `${duration}ms`);
  toastEl.hidden = false;
  if (countdown) { void toastEl.offsetWidth; toastEl.classList.add('countdown'); } // restart the bar
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { toastEl.hidden = true; }, duration);
}
function hideToast(tag) {
  if (tag && toastEl.dataset.tag !== tag) return;
  clearTimeout(toastTimer); toastEl.hidden = true;
}
async function closeTab() {
  try { await chrome.tabs.remove((await chrome.tabs.getCurrent()).id); }
  catch { window.close(); }
}

// ---------- Settings: shortcut words ----------
const fields = {
  key: document.querySelector('#shortcut-key'), name: document.querySelector('#shortcut-name'),
  executable: document.querySelector('#shortcut-executable'), args: document.querySelector('#shortcut-args'),
  cwd: document.querySelector('#shortcut-cwd'), timeout: document.querySelector('#shortcut-timeout'),
  mode: document.querySelector('#shortcut-mode'), command: document.querySelector('#shortcut-command'),
  domains: document.querySelector('#shortcut-domains'), searchUrl: document.querySelector('#shortcut-search'),
};
const formError = document.querySelector('#shortcut-error');
const saveButton = document.querySelector('#save-shortcut');
const cancelButton = document.querySelector('#cancel-edit');
let editingKey = null;
const localCommands = commandTemplates();
fields.command.replaceChildren(...localCommands.map(command => Object.assign(document.createElement('option'), { value: command.id, textContent: command.name })));
function renderExecutionMode() {
  const native = fields.mode.value === 'native';
  document.querySelector('#native-command-field').hidden = !native;
  document.querySelector('#native-setup').hidden = !native;
  const custom = native && fields.command.value === 'local.run';
  document.querySelector('#custom-program-fields').hidden = !custom;
  document.querySelector('#lark-template-help').hidden = fields.command.value !== 'lark.search';
  for (const key of ['executable', 'args', 'cwd', 'timeout']) fields[key].disabled = !custom;
  document.querySelector('#website-domains-field').hidden = native;
  document.querySelector('#website-search-field').hidden = native;
  fields.command.disabled = !native;
  fields.domains.disabled = fields.searchUrl.disabled = native;
}
fields.mode.addEventListener('change', renderExecutionMode);
fields.command.addEventListener('change', renderExecutionMode);
fields.mode.value = 'website'; fields.command.value = localCommands[0]?.id || '';
renderExecutionMode();
function resetEditor() {
  editingKey = null;
  for (const field of Object.values(fields)) field.value = '';
  fields.mode.value = 'website'; fields.command.value = localCommands[0]?.id || '';
  fields.timeout.value = '30';
  document.querySelector('#native-setup').open = false; renderExecutionMode();
  formError.hidden = true;
  saveButton.textContent = '添加'; cancelButton.hidden = true;
  document.querySelector('#editor-title').textContent = '新增快捷指令';
}
function renderShortcutList() {
  const listEl = document.querySelector('#shortcut-list');
  if (!shortcuts.length) { listEl.replaceChildren(Object.assign(document.createElement('li'), { className: 'empty', textContent: '还没有快捷词' })); return; }
  listEl.replaceChildren(...shortcuts.map(shortcut => {
    const item = document.createElement('li');
    const info = document.createElement('span'); info.className = 'info';
    info.append(Object.assign(document.createElement('b'), { textContent: `/${shortcut.key}` }),
      Object.assign(document.createElement('span'), { textContent: shortcut.name }),
      Object.assign(document.createElement('small'), { textContent: shortcut.mode === 'native' ? `本地程序 · ${localCommands.find(item => item.id === shortcut.command)?.name || shortcut.command}` : `网站搜索 · ${shortcut.domains.join(', ')}${shortcut.searchUrl ? ' · 支持站内搜索' : ''}` }));
    const edit = Object.assign(document.createElement('button'), { type: 'button', className: 'icon-button', title: '编辑' });
    edit.setAttribute('aria-label', `编辑 /${shortcut.key}`); edit.append(icon('edit'));
    edit.onclick = () => {
      editingKey = shortcut.key;
      fields.key.value = shortcut.key; fields.name.value = shortcut.name;
      fields.domains.value = shortcut.domains.join(', '); fields.searchUrl.value = shortcut.searchUrl || '';
      fields.mode.value = shortcut.mode || 'website'; fields.command.value = shortcut.command || localCommands[0]?.id || '';
      fields.executable.value = shortcut.program?.executable || '';
      fields.args.value = shortcut.program?.args.join('\n') || '';
      fields.cwd.value = shortcut.program?.cwd || ''; fields.timeout.value = String(shortcut.program?.timeout || 30);
      renderExecutionMode();
      saveButton.textContent = '保存'; cancelButton.hidden = false; formError.hidden = true;
      document.querySelector('#editor-title').textContent = `编辑 /${shortcut.key}`;
      fields.key.focus();
    };
    const remove = Object.assign(document.createElement('button'), { type: 'button', className: 'icon-button danger', title: '删除' });
    remove.setAttribute('aria-label', `删除 /${shortcut.key}`); remove.append(icon('trash'));
    remove.onclick = () => saveShortcuts(shortcuts.filter(item => item.key !== shortcut.key));
    item.append(info, edit, remove);
    return item;
  }));
}
function reconcileScope() {
  if (!scope) return;
  const next = shortcuts.find(item => item.key === scope.key);
  if (!next) setScope(null, queryText);
  else if (JSON.stringify(next) !== JSON.stringify(scope)) setScope(next, queryText);
}
async function saveShortcuts(next) {
  shortcuts = next;
  renderShortcutList();
  await chrome.storage.local.set({ newtabShortcuts: next });
  reconcileScope();
}
saveButton.onclick = async () => {
  if (saveButton.disabled) return;
  const others = shortcuts.filter(item => item.key !== editingKey);
  const { shortcut, error } = validateShortcut(Object.fromEntries(Object.entries(fields).map(([key, field]) => [key, field.value])), others);
  if (error) { formError.textContent = error; formError.hidden = false; return; }
  saveButton.disabled = true;
  const originalKey = editingKey;
  try {
    if (shortcut.mode === 'native' && !await checkBridge(true)) return;
    const next = originalKey ? shortcuts.map(item => item.key === originalKey ? shortcut : item) : [...shortcuts, shortcut];
    await saveShortcuts(next);
    toast(originalKey ? `已保存 /${shortcut.key}` : `已添加 /${shortcut.key}`);
    resetEditor();
  } catch { formError.textContent = '保存失败，请重试'; formError.hidden = false; }
  finally { saveButton.disabled = false; }
};
cancelButton.onclick = resetEditor;
document.querySelector('#reset-shortcuts').onclick = () => saveShortcuts(DEFAULT_SHORTCUTS.map(item => ({ ...item, domains: [...item.domains] })));
document.querySelector('#clear-frequent').onclick = async () => {
  frequent = {};
  await chrome.storage.local.remove('newtabFrequent');
  toast('已清除常用网址记录');
  update();
};
for (const field of Object.values(fields)) field.addEventListener('keydown', event => {
  if (field !== fields.args && event.key === 'Enter' && !event.isComposing) { event.preventDefault(); saveButton.click(); }
});
document.querySelector('#open-settings').onclick = () => { resetEditor(); renderShortcutList(); settings.showModal(); settings.scrollTop = 0; document.querySelector('#choose-wallpaper').focus(); };
settings.addEventListener('close', () => focusInput({ force: true }));
settings.addEventListener('click', event => { if (event.target === settings) settings.close(); });

// ---------- Settings: Esc ----------
const escapeInput = document.querySelector('#escape-close');
escapeInput.checked = escapeClose;
escapeInput.addEventListener('change', () => {
  escapeClose = escapeInput.checked;
  if (!escapeClose) escapeGuard.reset();
  chrome.storage.local.set({ newtabEscapeClose: escapeClose }).catch(error => toast(error.message, { error: true }));
});

// ---------- Wallpaper ----------
const wallpaperLayer = document.querySelector('#wallpaper-image');
const preview = document.querySelector('#wallpaper-preview');
const dimInput = document.querySelector('#wallpaper-dim');
const blurInput = document.querySelector('#wallpaper-blur');
const fileInput = document.querySelector('#wallpaper-file');
const wallpaperError = document.querySelector('#wallpaper-error');
let wallpaper = Wallpaper.normalizeWallpaper(stored[Wallpaper.STORAGE_KEY]);
let wallpaperUrl = '', loadedVersion = -1;
function renderWallpaperControls() {
  dimInput.value = wallpaper.dim; blurInput.value = wallpaper.blur;
  document.querySelector('#wallpaper-dim-value').textContent = `${wallpaper.dim}%`;
  document.querySelector('#wallpaper-blur-value').textContent = `${wallpaper.blur}px`;
  dimInput.disabled = blurInput.disabled = !wallpaper.enabled;
  document.querySelector('#remove-wallpaper').hidden = !wallpaper.enabled;
  document.querySelector('#choose-wallpaper').textContent = wallpaper.enabled ? '更换图片' : '选择图片';
  document.querySelector('#wallpaper-empty').hidden = wallpaper.enabled;
  preview.classList.toggle('has-image', wallpaper.enabled);
  preview.style.backgroundImage = wallpaper.enabled ? `url("${wallpaperUrl || wallpaper.placeholder}")` : '';
  preview.style.setProperty('--preview-dim', `${wallpaper.dim}%`);
}
// Variables apply at once (they are cheap); the full image is read and decoded only when
// it changed, then faded in over the placeholder painted by wallpaper-boot.js.
async function showWallpaper(next) {
  wallpaper = next;
  Wallpaper.applyVariables(wallpaper);
  Wallpaper.writeCache(wallpaper);
  renderWallpaperControls();
  if (!wallpaper.enabled) {
    wallpaperLayer.classList.remove('loaded'); wallpaperLayer.style.backgroundImage = '';
    if (wallpaperUrl) URL.revokeObjectURL(wallpaperUrl);
    wallpaperUrl = ''; loadedVersion = -1;
    return;
  }
  if (loadedVersion === wallpaper.version) return;
  const version = wallpaper.version;
  try {
    const blob = await Wallpaper.readImage();
    if (!blob) throw new Error('missing');
    const url = URL.createObjectURL(blob);
    const image = new Image(); image.src = url;
    await image.decode();
    if (wallpaper.version !== version || !wallpaper.enabled) { URL.revokeObjectURL(url); return; }
    if (wallpaperUrl) URL.revokeObjectURL(wallpaperUrl);
    wallpaperUrl = url; loadedVersion = version;
    wallpaperLayer.style.backgroundImage = `url("${url}")`;
    wallpaperLayer.classList.add('loaded');
    renderWallpaperControls();
  } catch {
    // The image is gone (e.g. site data cleared): keep the placeholder only.
  }
}
async function setWallpaperFile(file) {
  if (!file) return;
  wallpaperError.hidden = true;
  preview.classList.add('busy');
  try {
    const { blob, placeholder } = await Wallpaper.processImage(file);
    await Wallpaper.writeImage(blob);
    loadedVersion = -1;
    const next = Wallpaper.normalizeWallpaper({ ...wallpaper, enabled: true, placeholder, version: Date.now() });
    await chrome.storage.local.set({ [Wallpaper.STORAGE_KEY]: next });
    await showWallpaper(next);
  } catch (error) {
    wallpaperError.textContent = error.message; wallpaperError.hidden = false;
  } finally { preview.classList.remove('busy'); fileInput.value = ''; }
}
for (const [inputEl, key] of [[dimInput, 'dim'], [blurInput, 'blur']]) {
  inputEl.addEventListener('input', () => { wallpaper = { ...wallpaper, [key]: Number(inputEl.value) }; Wallpaper.applyVariables(wallpaper); renderWallpaperControls(); });
  inputEl.addEventListener('change', () => chrome.storage.local.set({ [Wallpaper.STORAGE_KEY]: wallpaper }).catch(error => toast(error.message, { error: true })));
}
preview.onclick = () => fileInput.click();
document.querySelector('#choose-wallpaper').onclick = () => fileInput.click();
fileInput.onchange = () => setWallpaperFile(fileInput.files[0]);
preview.addEventListener('dragover', event => { event.preventDefault(); preview.classList.add('dragging'); });
preview.addEventListener('dragleave', () => preview.classList.remove('dragging'));
preview.addEventListener('drop', event => { event.preventDefault(); preview.classList.remove('dragging'); setWallpaperFile(event.dataTransfer.files[0]); });
document.querySelector('#remove-wallpaper').onclick = async () => {
  const next = Wallpaper.normalizeWallpaper({ ...wallpaper, enabled: false, placeholder: '' });
  await chrome.storage.local.set({ [Wallpaper.STORAGE_KEY]: next });
  await showWallpaper(next);
  Wallpaper.deleteImage().catch(() => {});
};
setTimeout(() => showWallpaper(wallpaper), 0);

renderShortcutList();
update();

// A configured native shortcut opts into the bridge even before its first execution.
const bridgeDialog = document.querySelector('#bridge-dialog');
document.querySelector('#bridge-install-command').textContent = installCommand;
document.querySelector('#bridge-copy').onclick = () => copyLarkCommand(installCommand);
document.querySelector('#bridge-close').onclick = () => bridgeDialog.close();
document.querySelector('#bridge-recheck').onclick = async () => {
  const button = document.querySelector('#bridge-recheck'); button.disabled = true;
  try {
    if (await checkBridge(true)) {
      bridgeDialog.close();
      toast(settings.open ? '本地连接已就绪，请重新点击保存' : '本地连接已就绪');
    }
  } finally { button.disabled = false; }
};
async function checkBridge(force = false) {
  let response;
  try { response = await chrome.runtime.sendMessage({ type: 'native:check', force }); }
  catch { response = { ok: false, notify: true }; }
  if (response?.ok) return true;
  if (force || response?.notify) {
    document.querySelector('#bridge-dialog-message').textContent = force
      ? '此快捷指令需要本地桥接程序。连接成功前无法添加或保存，填写的内容已保留。'
      : '你已配置本地快捷指令，但目前无法连接桥接程序。请安装或修复后重新检测。';
    if (!bridgeDialog.open) bridgeDialog.showModal();
  }
  return false;
}
function checkConfiguredBridge() {
  if (shortcuts.some(item => item.mode === 'native')) void checkBridge();
}
checkConfiguredBridge();

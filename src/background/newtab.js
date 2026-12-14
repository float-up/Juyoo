// Service-worker side of the Juyoo new tab page (Spotlight).
// The page sends `newtab:*` messages; the worker owns the frequency table, so a page that
// navigates away right after opening a result cannot lose the update.
import { recordVisit, removeFrequent, dismissTopSite, undismissTopSite, isOpenable } from '../newtab/search.js';

const FREQUENT_KEY = 'newtabFrequent';
const DISMISSED_TOP_SITES_KEY = 'newtabDismissedTopSites';
let writes = Promise.resolve();

function fromNewTabPage(sender) {
  const base = chrome.runtime.getURL('src/newtab/');
  return !!sender?.tab && typeof sender.url === 'string' && sender.url.startsWith(base);
}
function serializeWrite(task) {
  const run = writes.then(task);
  writes = run.catch(() => {});
  return run;
}
async function record(url, title) {
  // Serialized read-modify-write: two quick opens must both count.
  return serializeWrite(async () => {
    const stored = await chrome.storage.local.get([FREQUENT_KEY, DISMISSED_TOP_SITES_KEY]);
    const table = stored[FREQUENT_KEY] || {};
    const dismissed = stored[DISMISSED_TOP_SITES_KEY] || [];
    const nextDismissed = undismissTopSite(dismissed, url);
    const patch = { [FREQUENT_KEY]: recordVisit(table, { url, title }, Date.now()) };
    if (nextDismissed.length !== dismissed.length) patch[DISMISSED_TOP_SITES_KEY] = nextDismissed;
    await chrome.storage.local.set(patch);
  }).catch(console.error);
}
async function remove(message) {
  const source = String(message.source || '');
  const url = String(message.url || '');
  if (!isOpenable(url)) throw new Error('无法删除该记录');
  if (source === 'frequent') {
    await serializeWrite(async () => {
      const stored = await chrome.storage.local.get([FREQUENT_KEY, DISMISSED_TOP_SITES_KEY]);
      await chrome.storage.local.set({
        [FREQUENT_KEY]: removeFrequent(stored[FREQUENT_KEY] || {}, url),
        [DISMISSED_TOP_SITES_KEY]: dismissTopSite(stored[DISMISSED_TOP_SITES_KEY] || [], url),
      });
    });
    return;
  }
  if (source === 'history') {
    const raw = Array.isArray(message.urls) && message.urls.length ? message.urls : [url];
    const urls = [...new Set(raw.map(item => String(item || '')).filter(isOpenable))];
    if (!urls.length) throw new Error('无法删除该记录');
    await Promise.all(urls.map(item => chrome.history.deleteUrl({ url: item })));
    return;
  }
  throw new Error('不支持删除该类型记录');
}
async function open(message, tab) {
  const url = String(message.url || '');
  if (!isOpenable(url) && !/^(chrome|about|view-source):/i.test(url)) throw new Error('无法打开该地址');
  // Navigate first: counting the visit (a storage read + write) must not delay the page.
  const navigation = message.newTab
    ? chrome.tabs.create({ url, active: false, windowId: tab.windowId, index: tab.index + 1 })
    : chrome.tabs.update(tab.id, { url });
  await Promise.all([navigation, message.record ? record(url, message.title) : null]);
}
async function search(message, tab) {
  const text = String(message.text || '').trim();
  if (!text) throw new Error('请输入搜索内容');
  if (message.newTab) await chrome.search.query({ text, disposition: 'NEW_TAB' });
  else await chrome.search.query({ text, tabId: tab.id });
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (typeof message?.type !== 'string' || !message.type.startsWith('newtab:')) return;
  if (!fromNewTabPage(sender)) { respond({ error: '不支持的请求来源' }); return; }
  // `ping` only wakes the worker, so the first Enter does not wait for it to start.
  const handlers = { 'newtab:open': open, 'newtab:search': search, 'newtab:remove': remove, 'newtab:ping': async () => {} };
  const handler = handlers[message.type];
  if (!handler) { respond({ error: `未知操作：${message.type}` }); return; }
  handler(message, sender.tab).then(() => respond({ ok: true }), error => respond({ error: error.message }));
  return true;
});

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { FakeNode } = require('../helpers/fake-dom.cjs');

class Node extends FakeNode {
  removeAttribute(name) { delete this.attributes[name]; }
  scrollIntoView() {}
  showModal() { this.open = true; }
  close() { this.open = false; }
  setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
}

const FIRST = 'https://github.com/one?tab=code#readme';
const SECOND = 'https://github.com/two';
const entries = [FIRST, SECOND].map((url, index) => ({ url, title: `Git project ${index}`, score: 2 - index, t: Date.now() }));

async function boot({ connect, storedShortcuts, shortcutsVersion, escapeClose = true, bridgeAvailable = true, historyItems = [], bookmarkItems = [] } = {}) {
  const { dependencyUnavailable } = await import('../../src/shared/commands.js');
  const { commandTemplates } = await import('../../src/shared/commands.js');
  const { createCommandClient } = await import('../../src/newtab/command-client.js');
  const { larkError, LARK_LOGIN } = await import('../../src/shared/lark.js');
  const search = await import('../../src/newtab/search.js');
  const { createRemoteQuery } = await import('../../src/newtab/remote-query.js');
  const { ESCAPE_WINDOW, createEscapeGuard } = await import('../../src/newtab/escape-guard.js');
  const Wallpaper = { ...await import('../../src/newtab/wallpaper.js'), applyVariables() {}, writeCache() {} };
  const nodes = new Map();
  const windowEvents = new Map(), closedTabs = [];
  const get = selector => {
    if (!nodes.has(selector)) {
      const node = new Node('div');
      node.focus = () => { document.activeElement = node; node.focused = true; };
      nodes.set(selector, node);
    }
    return nodes.get(selector);
  };
  const document = new Node('document');
  Object.assign(document, {
    body: new Node('body'), documentElement: new Node('html'),
    querySelector: get, querySelectorAll: () => [],
    createElement: tag => new Node(tag), createElementNS: (_, tag) => new Node(tag),
    createTextNode: text => Object.assign(new Node('#text'), { textContent: text }),
  });
  const messages = [], writes = [];
  let onStorage, onHistoryRemoved;
  const timers = [];
  const context = vm.createContext({
    ...search, dependencyUnavailable, commandTemplates, createCommandClient, larkError, LARK_LOGIN, createRemoteQuery, ESCAPE_WINDOW, createEscapeGuard, Wallpaper,
    document, window: { close() { closedTabs.push('window'); } }, navigator: { platform: 'MacIntel' }, URL,
    requestAnimationFrame() {}, addEventListener(type, fn) { const handlers = windowEvents.get(type) || []; handlers.push(fn); windowEvents.set(type, handlers); }, setTimeout(fn) { timers.push(fn); }, clearTimeout() {},
    chrome: {
      tabs: { getCurrent: async () => ({ id: 42 }), remove: async id => { closedTabs.push(id); } },
      history: historyItems.length ? { search: async () => historyItems, onVisitRemoved: { addListener: fn => { onHistoryRemoved = fn; } } } : undefined,
      bookmarks: bookmarkItems.length ? { getTree: async () => [{ children: bookmarkItems }] } : undefined,
      runtime: { id: 'abcdefghijklmnopabcdefghijklmnop', connect, getURL: path => `chrome-extension://test/${path}`, sendMessage: async message => { messages.push(message); if (message.type === 'native:check') return { ok: bridgeAvailable, notify: !bridgeAvailable }; return { ok: true }; } },
      storage: {
        local: { set: async value => { writes.push(value); }, get: async () => ({ newtabEscapeClose: escapeClose, newtabShortcuts: storedShortcuts ?? [...search.DEFAULT_SHORTCUTS, { key: 'lark', name: '飞书文档', mode: 'native', command: 'lark.search' }], newtabShortcutsVersion: shortcutsVersion, newtabFrequent: Object.fromEntries(entries.map(item => [item.url, item])) }) },
        onChanged: { addListener: listener => { onStorage = listener; } },
      },
    },
  });
  const source = fs.readFileSync(require.resolve('../../src/newtab/newtab.js'), 'utf8').replace(/^import[\s\S]*?;\n/gm, '');
  await vm.runInContext(`(async () => { ${source}\n })()`, context);
  const input = get('#query');
  const list = get('#results');
  return {
    input, list, node: get, writes, closedTabs, messages,
    async flushStartup() { for (const fn of timers.splice(0)) fn(); await new Promise(resolve => setImmediate(resolve)); },
    removeHistoryEvent(payload) { onHistoryRemoved?.(payload); },
    focused: () => document.activeElement,
    windowEvent(type, value = {}) { for (const fn of windowEvents.get(type) || []) fn(value); },
    listKey(key, init) { return list.dispatch('keydown', { key, ...init }); },
    type(value) { input.value = value; input.dispatch('input'); },
    key(key, init) { return input.dispatch('keydown', { key, ...init }); },
    selected() { return list.children.findIndex(item => item.getAttribute('aria-selected') === 'true'); },
    refresh(items = entries) { onStorage({ newtabFrequent: { newValue: Object.fromEntries(items.map(item => [item.url, item])) } }, 'local'); },
    actions() { return JSON.parse(JSON.stringify(messages.filter(message => message.type !== 'newtab:ping' && message.type !== 'native:check'))); },
  };
}

test('keyboard navigation previews full URLs, preserves candidates and restores the search text', async () => {
  const app = await boot();
  app.type('git');
  const candidates = [...app.list.children];
  assert.equal(app.input.value, 'git', 'automatic selection does not replace typed text');
  app.key('ArrowDown');
  assert.equal(app.input.value, SECOND);
  assert.equal(app.input.selectionStart, SECOND.length);
  assert.equal(app.input.selectionEnd, SECOND.length);
  app.key('ArrowUp');
  assert.equal(app.input.value, FIRST, 'query parameters and fragment are kept');
  app.key('ArrowUp');
  assert.equal(app.input.value, 'git', 'wrapping to the search action restores the query');
  app.key('ArrowDown');
  assert.equal(app.input.value, FIRST);
  assert.deepEqual(app.list.children, candidates, 'navigation does not rebuild the candidate list');
});

test('background data refresh keeps the original query, selected URL and editing caret', async () => {
  const app = await boot();
  app.type('git');
  app.key('ArrowDown');
  app.input.setSelectionRange(8, 12);
  app.refresh([...entries, { url: 'https://gitlab.com/new', title: 'GitLab', score: 10, t: Date.now() }]);
  assert.equal(app.input.value, SECOND);
  assert.equal(app.selected(), 2, 'the same URL stays selected when an earlier result is inserted');
  assert.equal(app.list.children.length, 4, 'new results are matched against git, not the preview URL');
  assert.equal(app.input.selectionStart, 8);
  assert.equal(app.input.selectionEnd, 12);
  app.key('Enter');
  assert.equal(app.actions()[0].url, SECOND);
});

test('editing a preview opens the new URL immediately, including inside a shortcut scope', async () => {
  for (const query of ['git', '/git project']) {
    const app = await boot();
    app.type(query);
    app.key('ArrowDown');
    assert.equal(app.input.value, SECOND);
    const edited = `${app.input.value}/issues?state=open#latest`;
    app.type(edited);
    app.refresh();
    app.key('Enter');
    assert.equal(app.actions()[0].type, 'newtab:open');
    assert.equal(app.actions()[0].url, edited);
  }
});

test('Shift+Enter searches typed keywords during preview and edited text after an edit', async () => {
  const app = await boot();
  app.type('git');
  app.key('ArrowDown');
  app.key('Enter', { shiftKey: true, metaKey: true });
  assert.equal(app.actions()[0].text, 'git');
  assert.equal(app.actions()[0].newTab, true);
  app.type(`${SECOND}/issues`);
  app.key('Enter', { shiftKey: true, metaKey: true });
  assert.equal(app.actions()[1].text, `${SECOND}/issues`);
});

test('empty input, macOS navigation and IME composition retain their keyboard behavior', async () => {
  const app = await boot();
  app.key('Enter');
  assert.equal(app.actions().length, 0);
  app.key('n', { ctrlKey: true });
  assert.equal(app.input.value, FIRST);
  app.key('n', { ctrlKey: true });
  assert.equal(app.input.value, SECOND);
  app.key('p', { ctrlKey: true });
  assert.equal(app.input.value, FIRST);
  assert.equal(app.key('ArrowDown', { isComposing: true }).defaultPrevented, false);
  assert.equal(app.input.value, FIRST);
  app.key('Escape');
  app.refresh();
  assert.equal(app.input.value, '');
  assert.equal(app.selected(), -1);
});

test('hover clears keyboard preview and shortcut suggestions keep their typed text', async () => {
  const app = await boot();
  app.type('git');
  app.key('ArrowDown');
  app.list.children[0].dispatch('mousemove');
  assert.equal(app.input.value, 'git');
  app.key('Enter', { metaKey: true });
  assert.equal(app.actions()[0].url, FIRST);
  app.type('/');
  app.key('ArrowDown');
  assert.equal(app.input.value, '/');
  app.key('Tab');
  assert.equal(app.input.value, '');
  assert.match(app.input.placeholder, /MDN/);
});

function commandPort() {
  const listeners = new Set(), disconnects = new Set();
  return { sent: [], onMessage: { addListener: f => listeners.add(f), removeListener: f => listeners.delete(f) },
    onDisconnect: { addListener: f => disconnects.add(f), removeListener: f => disconnects.delete(f) },
    postMessage(m) { this.sent.push(m); }, disconnect() { this.closed = true; },
    reply(m) { for (const fn of listeners) fn(m); } };
}
test('/lark activates from inline input, Enter flushes, results keep query text and open without web fallback', async () => {
  const port = commandPort();
  const app = await boot({ connect: () => port });
  app.type('/lark 项目');
  assert.equal(app.input.value, '项目'); assert.match(app.input.placeholder, /飞书文档/);
  app.key('Enter');
  assert.equal(port.sent[0].command, 'lark.search');
  assert.equal(port.sent[0].payload.query, '项目');
  assert.equal(app.actions().length, 0);
  port.reply({ id: port.sent[0].id, data: { results: [
    { title: '项目文档', url: 'https://a.feishu.cn/docx/a', summary: '摘要', owner: 'A', updated: '2026-12-01', docType: 'DOCX' },
    { title: '另一篇', url: 'https://a.feishu.cn/wiki/b', summary: '介绍', owner: 'B' },
  ], hasMore: false } });
  assert.equal(app.list.children.length, 2);
  app.key('Escape'); assert.equal(app.focused(), app.list);
  app.listKey('ArrowDown'); assert.equal(app.input.value, '项目');
  app.listKey('Enter', { metaKey: true });
  assert.equal(app.actions()[0].url, 'https://a.feishu.cn/wiki/b');
  assert.equal(app.actions()[0].record, false, 'remote document results are not copied into persistent frequent-site storage');
  app.type('新查询'); assert.equal(app.list.children.length, 0, 'stale results cannot be opened');
  app.key('Escape'); assert.equal(port.closed, true);
});
test('/lark errors explain authorization and explicit retry bypasses cache; IME never submits intermediate input', async () => {
  const port = commandPort();
  const app = await boot({ connect: () => port });
  app.type('/lark 文档'); app.key('Enter');
  port.reply({ id: port.sent[0].id, error: 'SCOPE_REQUIRED' });
  assert.match(app.node('#lark-message').textContent, /权限/);
  assert.match(app.node('#lark-command').textContent, /search:docs:read/);
  app.node('#lark-retry').onclick(); assert.equal(port.sent.at(-1).fresh, true);
  app.input.dispatch('compositionstart');
  const count = port.sent.length;
  app.type('拼'); app.key('Enter', { isComposing: true });
  assert.equal(port.sent.length, count);
  app.input.dispatch('compositionend');
  app.key('Enter'); assert.equal(port.sent.at(-1).payload.query, '拼');
  app.node('#scope-chip').dispatch('click');
  assert.equal(app.node('#lark-status').hidden, true);
});

test('unified editor switches fields, saves custom programs and runs them only on explicit Enter', async () => {
  const port = commandPort();
  const app = await boot({ connect: () => port });
  app.node('#shortcut-key').value = 'hello'; app.node('#shortcut-name').value = '问候';
  app.node('#shortcut-mode').value = 'native'; app.node('#shortcut-mode').dispatch('change');
  app.node('#shortcut-command').value = 'local.run'; app.node('#shortcut-command').dispatch('change');
  assert.equal(app.node('#website-domains-field').hidden, true);
  assert.equal(app.node('#custom-program-fields').hidden, false);
  assert.equal(app.node('#lark-template-help').hidden, true);
  app.node('#shortcut-executable').value = '/bin/echo';
  app.node('#shortcut-args').value = '{query}'; app.node('#shortcut-timeout').value = '30';
  await app.node('#save-shortcut').onclick();
  const saved = app.writes.at(-1).newtabShortcuts.find(item => item.key === 'hello');
  assert.equal(saved.program.executable, '/bin/echo'); assert.deepEqual(saved.program.args, ['{query}']);
  app.type('/hello a; $(echo not-a-command)');
  assert.equal(port.sent.length, 0, 'typing does not execute a custom program');
  assert.match(app.node('#program-message').textContent, /Enter/);
  app.key('Enter');
  assert.equal(port.sent[0].command, 'local.run'); assert.equal(port.sent[0].confirmed, true);
  assert.equal(port.sent[0].payload.query, 'a; $(echo not-a-command)');
  assert.equal(port.sent[0].payload.program, undefined, 'worker resolves executable from saved settings');
  app.key('Enter'); assert.equal(port.sent.length, 1, 'repeated Enter while running does not duplicate execution');
  port.reply({ id: port.sent[0].id, data: { stdout: '<script>literal text</script>', stderr: 'warning', exitCode: 0 } });
  assert.equal(app.node('#program-output').textContent, '<script>literal text</script>');
  assert.equal(app.node('#program-error-output').textContent, 'warning');
  assert.match(app.node('#program-message').textContent, /完成/);
});
test('custom no-argument command executes on selecting its slash suggestion; Esc cancels running work', async () => {
  const port = commandPort();
  const app = await boot({ connect: () => port, shortcutsVersion: 1, storedShortcuts: [
    { key: 'hello', name: 'Hello', mode: 'native', command: 'local.run', program: { executable: '/bin/echo', args: ['hello'], cwd: '', timeout: 30 } },
  ] });
  app.type('/hello'); assert.equal(port.sent.length, 0);
  app.key('Enter'); assert.equal(port.sent.length, 1); assert.equal(port.sent[0].payload.query, '');
  app.key('Escape'); assert.equal(port.sent.at(-1).type, 'cancel'); assert.equal(port.closed, true);
  assert.match(app.node('#program-message').textContent, /取消/);
});

async function larkResults(options = {}) {
  const port = commandPort();
  const app = await boot({ connect: () => port, ...options });
  app.type('/lark 项目');
  assert.equal(port.sent.length, 0, 'typing only stages the query');
  app.key('Enter');
  app.key('Enter'); assert.equal(port.sent.length, 1, 'Enter during an active search is ignored');
  port.reply({ id: port.sent[0].id, data: { results: [
    { title: '第一篇', url: 'https://a.feishu.cn/docx/1', summary: '简介' },
    { title: '第二篇', url: 'https://a.feishu.cn/docx/2' },
  ], hasMore: false } });
  return { app, port };
}
test('Esc focuses Lark results, J/K and arrows navigate, Tab returns to input without replacing the query', async () => {
  const { app, port } = await larkResults();
  assert.equal(app.focused(), app.input, 'results never steal input focus');
  app.key('Escape');
  assert.equal(app.focused(), app.list); assert.equal(app.input.value, '项目');
  assert.equal(app.selected(), 0);
  assert.equal(app.list.getAttribute('aria-activedescendant'), 'row-0');
  app.windowEvent('focus'); app.windowEvent('pageshow');
  assert.equal(app.focused(), app.list, 'focus recovery preserves intentional list focus');
  app.listKey('j'); assert.equal(app.selected(), 1);
  app.listKey('j'); assert.equal(app.selected(), 0, 'selection wraps');
  app.listKey('k'); assert.equal(app.selected(), 1);
  app.listKey('ArrowUp'); assert.equal(app.selected(), 0);
  app.listKey('j', { isComposing: true }); assert.equal(app.selected(), 0);
  app.listKey('j', { ctrlKey: true }); assert.equal(app.selected(), 0);
  app.refresh(); assert.equal(app.focused(), app.list);
  app.listKey('Tab'); assert.equal(app.focused(), app.input); assert.equal(app.input.value, '项目');
  assert.equal(port.sent.length, 1); assert.equal(app.actions().length, 0);
  app.key('j'); assert.equal(app.selected(), 0, 'J/K are ordinary text keys in the input');
  app.key('Enter'); assert.equal(port.sent.length, 2, 'input Enter searches instead of opening a result');
  assert.equal(app.actions().length, 0);
  app.node('#scope-chip').dispatch('click'); // cancel the final search and release its deadline
});
test('double Esc closes from focused results; navigation disarms it and disabled setting still permits focus transfer', async () => {
  const { app } = await larkResults();
  app.key('Escape'); app.listKey('Escape');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(app.closedTabs, [42]);
  const second = (await larkResults()).app;
  second.key('Escape'); second.listKey('j'); second.listKey('Escape');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(second.closedTabs, [], 'a navigation key cancels the pending close');
  second.listKey('Escape', { repeat: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(second.closedTabs, [], 'holding Esc is not a second deliberate press');
  const disabled = (await larkResults({ escapeClose: false })).app;
  disabled.key('Escape'); assert.equal(disabled.focused(), disabled.list);
  disabled.listKey('Escape'); disabled.listKey('Escape');
  assert.deepEqual(disabled.closedTabs, []);
  disabled.listKey('Tab'); assert.equal(disabled.focused(), disabled.input);
});
test('empty Lark results never take list focus and focus returns to input if results disappear', async () => {
  const { app, port } = await larkResults({ escapeClose: false });
  app.key('Escape'); assert.equal(app.focused(), app.list);
  app.input.dispatch('compositionstart');
  assert.equal(app.focused(), app.input, 'hidden results cannot keep focus');
  app.input.dispatch('compositionend'); assert.equal(port.sent.length, 1);
  app.key('Enter');
  port.reply({ id: port.sent.at(-1).id, data: { results: [], hasMore: false } });
  app.key('Escape'); assert.equal(app.focused(), app.input);
});

test('ordinary new tabs and website searches never connect to optional native components', async () => {
  let connections = 0;
  const app = await boot({ connect: () => { connections++; throw Error('not installed'); } });
  app.type('normal query'); app.type('/git react'); app.refresh();
  app.node('#scope-chip').dispatch('click');
  app.type('/lark 文档');
  assert.equal(connections, 0, 'selecting or typing in Lark also stays offline before Enter');
  app.node('#scope-chip').dispatch('click'); app.type('normal again');
  assert.equal(connections, 0); assert.equal(app.node('#lark-status').hidden, true);
});
test('uninstalled Lark shows optional setup guidance with an explicit dependency recheck button', async () => {
  const port = commandPort(); const app = await boot({ connect: () => port });
  app.type('/lark 文档'); app.key('Enter');
  port.reply({ id: port.sent[0].id, error: 'HOST_MISSING' });
  assert.match(app.node('#lark-message').textContent, /尚未启用/);
  assert.match(app.node('#lark-hint').textContent, /不影响普通搜索/);
  assert.equal(app.node('#lark-retry').textContent, '已安装，重新检测');
  app.node('#lark-retry').onclick();
  assert.equal(port.sent.at(-1).recheck, true);
  app.node('#scope-chip').dispatch('click');
});

test('no native defaults: website-only users do not probe, adding a native shortcut requires successful bridge check', async () => {
  const app = await boot({ storedShortcuts: [], bridgeAvailable: false });
  assert.equal(app.messages.some(m => m.type === 'native:check'), false);
  app.node('#shortcut-key').value = 'fs'; app.node('#shortcut-mode').value = 'native';
  app.node('#shortcut-command').value = 'lark.search';
  await app.node('#save-shortcut').onclick();
  assert.equal(app.writes.length, 0, 'missing bridge blocks save');
  assert.equal(app.node('#bridge-dialog').open, true);
  assert.equal(app.node('#shortcut-key').value, 'fs', 'draft remains');
  assert.match(app.node('#bridge-dialog-message').textContent, /无法添加/);
  assert.equal(app.messages.at(-1).force, true);
  app.node('#bridge-close').onclick(); assert.equal(app.node('#bridge-dialog').open, false);
  assert.equal(app.writes.length, 0);
});
test('configured native shortcuts are checked at page startup before any command runs', async () => {
  const app = await boot({ bridgeAvailable: false });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(app.messages.filter(m => m.type === 'native:check').length, 1);
  assert.equal(app.node('#bridge-dialog').open, true);
  assert.equal(app.actions().length, 0);
});

function findRemoveButton(row) {
  const stack = [...row.children];
  while (stack.length) {
    const node = stack.shift();
    if (node.className === 'row-remove') return node;
    if (node.children?.length) stack.push(...node.children);
  }
  return null;
}

test('clicking the remove button clears frequent weight first, then deletes history records without opening', async () => {
  const app = await boot({
    historyItems: [
      { url: FIRST, title: 'Git project 0', visitCount: 5, lastVisitTime: Date.now() },
      { url: 'http://www.github.com/one?tab=code', title: 'Git project 0 dup', visitCount: 1, lastVisitTime: Date.now() - 1000 },
    ],
    bookmarkItems: [{ url: 'https://git-scm.com/docs', title: 'Git docs', dateAdded: Date.now() }],
  });
  await app.flushStartup();
  app.type('git');

  // Row 0 is FIRST (frequent), Row 1 is SECOND (frequent), Row 2 is bookmark, Row 3 is search action.
  const firstBtn = findRemoveButton(app.list.children[0]);
  assert.ok(firstBtn, 'frequent row has a remove button');
  assert.equal(findRemoveButton(app.list.children[2]), null, 'bookmark row has no remove button');
  assert.equal(findRemoveButton(app.list.children[3]), null, 'search row has no remove button');

  firstBtn.dispatch('click');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(app.actions(), [{ type: 'newtab:remove', source: 'frequent', url: FIRST }]);
  assert.equal(app.input.value, 'git', 'query stays intact after clicking remove');

  // FIRST lost its frequent weight and dropped below SECOND into history.
  assert.equal(app.list.children.length, 4);
  const demotedBtn = findRemoveButton(app.list.children[1]);
  assert.ok(demotedBtn, 'demoted history row has a remove button');
  assert.equal(demotedBtn.getAttribute('aria-label'), '删除历史记录');

  demotedBtn.dispatch('click');
  await new Promise(resolve => setImmediate(resolve));
  const last = app.actions().at(-1);
  assert.equal(last.type, 'newtab:remove');
  assert.equal(last.source, 'history');
  assert.equal(last.url, FIRST);
  assert.deepEqual(last.urls.sort(), ['http://www.github.com/one?tab=code', FIRST].sort());
  assert.equal(app.list.children.length, 3, 'history candidate is completely removed from the list');
});

test('Shift+Delete removes auto-selected candidates; Shift+Backspace requires navigation or empty input', async () => {
  const app = await boot();
  app.type('git');
  // Before navigation, Shift+Backspace must NOT delete (protects uppercase typing typos).
  const bsBeforeNav = app.key('Backspace', { shiftKey: true });
  assert.equal(bsBeforeNav.defaultPrevented, false);
  assert.equal(app.actions().length, 0);

  // Shift+Delete removes the auto-selected frequent candidate directly.
  const del = app.key('Delete', { shiftKey: true });
  assert.equal(del.defaultPrevented, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(app.actions(), [{ type: 'newtab:remove', source: 'frequent', url: FIRST }]);
  assert.equal(app.input.value, 'git');

  // Navigate to remaining candidate and delete with Shift+Backspace.
  app.key('ArrowDown');
  app.key('ArrowUp');
  assert.equal(app.input.value, SECOND);
  const bsAfterNav = app.key('Backspace', { shiftKey: true });
  assert.equal(bsAfterNav.defaultPrevented, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(app.actions().at(-1), { type: 'newtab:remove', source: 'frequent', url: SECOND });
  assert.equal(app.input.value, 'git', 'preview restores query when only search row remains');
});

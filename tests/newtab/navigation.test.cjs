const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { FakeNode } = require('../helpers/fake-dom.cjs');

class Node extends FakeNode {
  removeAttribute(name) { delete this.attributes[name]; }
  scrollIntoView() {}
  setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; }
}

const FIRST = 'https://github.com/one?tab=code#readme';
const SECOND = 'https://github.com/two';
const entries = [FIRST, SECOND].map((url, index) => ({ url, title: `Git project ${index}`, score: 2 - index, t: Date.now() }));

async function boot() {
  const search = await import('../../src/newtab/search.js');
  const { createRemoteQuery } = await import('../../src/newtab/remote-query.js');
  const { ESCAPE_WINDOW, createEscapeGuard } = await import('../../src/newtab/escape-guard.js');
  const Wallpaper = await import('../../src/newtab/wallpaper.js');
  const nodes = new Map();
  const get = selector => {
    if (!nodes.has(selector)) nodes.set(selector, new Node('div'));
    return nodes.get(selector);
  };
  const document = new Node('document');
  Object.assign(document, {
    body: new Node('body'), documentElement: new Node('html'),
    querySelector: get, querySelectorAll: () => [],
    createElement: tag => new Node(tag), createElementNS: (_, tag) => new Node(tag),
    createTextNode: text => Object.assign(new Node('#text'), { textContent: text }),
  });
  const messages = [];
  let onStorage;
  const context = vm.createContext({
    ...search, createRemoteQuery, ESCAPE_WINDOW, createEscapeGuard, Wallpaper,
    document, window: {}, navigator: { platform: 'MacIntel' }, URL,
    requestAnimationFrame() {}, addEventListener() {}, setTimeout() {}, clearTimeout() {},
    chrome: {
      runtime: { getURL: path => `chrome-extension://test/${path}`, sendMessage: async message => { messages.push(message); } },
      storage: {
        local: { get: async () => ({ newtabFrequent: Object.fromEntries(entries.map(item => [item.url, item])) }) },
        onChanged: { addListener: listener => { onStorage = listener; } },
      },
    },
  });
  const source = fs.readFileSync(require.resolve('../../src/newtab/newtab.js'), 'utf8').replace(/^import[\s\S]*?;\n/gm, '');
  await vm.runInContext(`(async () => { ${source}\n })()`, context);
  const input = get('#query');
  const list = get('#results');
  return {
    input, list,
    type(value) { input.value = value; input.dispatch('input'); },
    key(key, init) { return input.dispatch('keydown', { key, ...init }); },
    selected() { return list.children.findIndex(item => item.getAttribute('aria-selected') === 'true'); },
    refresh(items = entries) { onStorage({ newtabFrequent: { newValue: Object.fromEntries(items.map(item => [item.url, item])) } }, 'local'); },
    actions() { return messages.filter(message => message.type !== 'newtab:ping'); },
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

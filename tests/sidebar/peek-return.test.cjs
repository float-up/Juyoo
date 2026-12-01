const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

function setup({ originExists = true, tabs = [], pins = [], bindings = {} } = {}) {
  const handlers = {};
  const event = name => ({ addListener: fn => { (handlers[name] ||= []).push(fn); } });
  const session = { bindings, peekWindows: { 20: { originWindowId: 10, tabId: 2 } } };
  const allTabs = [...tabs.map((tab, index) => ({ windowId: 10, index, ...tab })), { id: 2, windowId: 20, index: 0 }];
  const strip = windowId => allTabs.filter(tab => tab.windowId === windowId).sort((a, b) => a.index - b.index);
  const moves = [], tabUpdates = [], windowUpdates = [], windowsCreated = [];
  const chrome = {
    sidePanel: { setPanelBehavior() {} },
    commands: { onCommand: event('command') },
    storage: {
      local: { get: async () => ({ pins, folders: [], peekEnabled: true }), set: async () => {} },
      session: {
        get: async key => typeof key === 'string' ? { [key]: structuredClone(session[key]) } : structuredClone(session),
        set: async value => Object.assign(session, structuredClone(value))
      }
    },
    scripting: { executeScript: async () => {} },
    tabs: {
      query: async query => allTabs.filter(tab => (query.windowId == null || tab.windowId === query.windowId) && (!query.active || tab.active)).sort((a, b) => a.index - b.index).map(tab => ({ ...tab })),
      get: async id => allTabs.find(tab => tab.id === id),
      move: async (id, options) => {
        moves.push({ id, ...options });
        const ids = [].concat(id), moved = ids.map(id => allTabs.find(tab => tab.id === id));
        const windowId = options.windowId ?? moved[0].windowId;
        const list = strip(windowId).filter(tab => !ids.includes(tab.id));
        list.splice(options.index < 0 ? list.length : options.index, 0, ...moved);
        list.forEach((tab, index) => Object.assign(tab, { windowId, index }));
        for (const listener of handlers[options.windowId == null ? 'moved' : 'attached'] || []) {
          listener(moved[0].id, { windowId, newWindowId: windowId });
        }
      },
      update: async (id, options) => { tabUpdates.push({ id, ...options }); },
      sendMessage: async () => {},
      onRemoved: event('removed'), onDetached: event('detached'), onCreated: event('created'),
      onUpdated: event('updated'), onActivated: event('activated'), onMoved: event('moved'), onAttached: event('attached')
    },
    windows: {
      get: async id => {
        if (id === 10 && originExists) return { id: 10, type: 'normal' };
        throw new Error('missing');
      },
      update: async (id, options) => { windowUpdates.push({ id, ...options }); },
      create: async options => { windowsCreated.push(options); return { id: 30 }; },
      onRemoved: event('windowRemoved')
    },
    runtime: { onMessage: event('message'), onInstalled: event('installed'), onStartup: event('startup'), sendMessage: async () => {} },
    webNavigation: { onCreatedNavigationTarget: event('navigation') }
  };
  const context = vm.createContext({ chrome, console, URL, setTimeout, structuredClone });
  vm.runInContext(fs.readFileSync(require.resolve('../../src/background/sidebar.js'), 'utf8'), context);
  async function message(message, sender) {
    const listener = handlers.message[0];
    const result = await new Promise(resolve => listener(message, sender, resolve));
    await vm.runInContext('queue', context); // Include ordering scheduled by the attach/move events.
    return result;
  }
  return { message, session, moves, tabUpdates, windowUpdates, windowsCreated, handlers, order: () => strip(10).map(tab => tab.id) };
}

test('return button moves the existing popup tab to the front of ordinary tabs in its original window', async () => {
  const app = setup({ tabs: [{ id: 1 }, { id: 3, active: true }] });
  const result = await app.message({ type: 'PEEK_RETURN' }, { tab: { id: 2, windowId: 20 }, frameId: 0 });
  assert.equal(result.returned, true);
  assert.deepEqual(app.moves, [{ id: 2, windowId: 10, index: 0 }]);
  assert.deepEqual(app.order(), [2, 1, 3]);
  assert.deepEqual(app.tabUpdates, [{ id: 2, active: true }]);
  assert.deepEqual(app.windowUpdates, [{ id: 10, focused: true }]);
  assert.deepEqual(app.windowsCreated, []);
  assert.equal(app.session.peekWindows[20], undefined);
});

test('return keeps native pinned tabs and Sidebar Pins ahead, ignoring stale and other-window bindings', async () => {
  const app = setup({
    tabs: [{ id: 1, pinned: true }, { id: 3, pinned: true }, { id: 4 }, { id: 5 }, { id: 6, active: true }],
    pins: [{ id: 'native', order: 0 }, { id: 'icon', superPin: true, order: 1 }, { id: 'folder-pin', folderId: 'folder', order: 2 }, { id: 'closed', order: 3 }],
    bindings: { 10: { native: 3, icon: 4, 'folder-pin': 5, closed: 99 }, 11: { other: 6 } }
  });
  const result = await app.message({ type: 'PEEK_RETURN' }, { tab: { id: 2, windowId: 20 }, frameId: 0 });
  assert.equal(result.returned, true);
  assert.deepEqual(app.moves, [{ id: 2, windowId: 10, index: 4 }]);
  assert.deepEqual(app.order(), [1, 3, 4, 5, 2, 6]);
});

test('return becomes the first ordinary tab when the origin has only Pins or no tabs', async () => {
  for (const tabs of [[], [{ id: 1, pinned: true }, { id: 3 }]]) {
    const app = setup({ tabs, pins: [{ id: 'pin', order: 0 }], bindings: { 10: { pin: 3 } } });
    const result = await app.message({ type: 'PEEK_RETURN' }, { tab: { id: 2, windowId: 20 }, frameId: 0 });
    assert.equal(result.returned, true);
    assert.deepEqual(app.moves, [{ id: 2, windowId: 10, index: tabs.length }]);
    assert.deepEqual(app.order(), [...tabs.map(tab => tab.id), 2]);
  }
});

test('return goes before the first ordinary split pair, including a pair shared with a Pin', async () => {
  for (const mixed of [false, true]) {
    const app = setup({
      tabs: [{ id: 1, pinned: true }, { id: 3 }, { id: 4, splitViewId: 7 }, { id: 5, splitViewId: 7 }, { id: 6 }],
      pins: [{ id: 'pin', order: 0 }, ...(mixed ? [{ id: 'split-pin', order: 1 }] : [])],
      bindings: { 10: { pin: 3, ...(mixed ? { 'split-pin': 4 } : {}) } }
    });
    const result = await app.message({ type: 'PEEK_RETURN' }, { tab: { id: 2, windowId: 20 }, frameId: 0 });
    assert.equal(result.returned, true);
    assert.deepEqual(app.moves, [{ id: 2, windowId: 10, index: 2 }]);
    assert.deepEqual(app.order(), [1, 3, 2, 4, 5, 6]);
  }
});

test('return button creates a normal window with the same tab when the origin is gone', async () => {
  const app = setup({ originExists: false });
  const result = await app.message({ type: 'PEEK_RETURN' }, { tab: { id: 2, windowId: 20 }, frameId: 0 });
  assert.equal(result.returned, true);
  assert.deepEqual(app.moves, []);
  assert.deepEqual(structuredClone(app.windowsCreated), [{ tabId: 2, type: 'normal', focused: true }]);
  assert.equal(app.session.peekWindows[20], undefined);
});

test('return button is rejected for windows not created by the extension', async () => {
  const app = setup();
  const result = await app.message({ type: 'PEEK_RETURN' }, { tab: { id: 9, windowId: 99 }, frameId: 0 });
  assert.match(result.error, /不是插件创建/);
  assert.deepEqual(app.moves, []);
});

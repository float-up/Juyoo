const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');

// Background harness with a tab strip that really reorders, so adjacency is observable.
function setup(tabs, { supported = true, pins = [], bindings = {}, splitFails = false } = {}) {
  const calls = [];
  const local = { pins, folders: [] }, session = { bindings };
  const event = () => ({ addListener() {} });
  const storage = values => ({ get: async () => structuredClone(values), set: async value => Object.assign(values, structuredClone(value)) });
  const strip = windowId => tabs.filter(tab => tab.windowId === windowId).sort((a, b) => a.index - b.index);
  const reindex = windowId => strip(windowId).forEach((tab, index) => { tab.index = index; });
  const find = id => { const tab = tabs.find(item => item.id === id); if (!tab) throw new Error('missing'); return tab; };
  const chrome = {
    sidePanel: { setPanelBehavior() {} }, storage: { local: storage(local), session: storage(session) },
    runtime: { onMessage: event(), onInstalled: event(), onStartup: event(), sendMessage: async () => {} },
    tabs: {
      SPLIT_VIEW_ID_NONE: -1,
      query: async query => tabs.filter(tab => !query.windowId || tab.windowId === query.windowId).map(tab => ({ ...tab })),
      get: async id => ({ ...find(id) }),
      create: async options => {
        const item = tab(Math.max(0, ...tabs.map(item => item.id)) + 1, strip(options.windowId).length, options);
        calls.push(['create', options]); tabs.push(item); return { ...item };
      },
      move: async (id, { index }) => {
        calls.push(['move', id, index]);
        if (Array.isArray(id)) {
          const moved = id.map(find), list = strip(moved[0].windowId).filter(item => !id.includes(item.id));
          list.splice(index, 0, ...moved); list.forEach((item, position) => { item.index = position; });
          return;
        }
        const tab = find(id), list = strip(tab.windowId).filter(item => item !== tab);
        list.splice(index, 0, tab); list.forEach((item, position) => { item.index = position; });
      },
      group: async ({ groupId, tabIds }) => { calls.push(['group', tabIds, groupId]); for (const id of tabIds) find(id).groupId = groupId; },
      ungroup: async ids => { calls.push(['ungroup', ids]); for (const id of [].concat(ids)) find(id).groupId = -1; },
      update: async (id, options) => { calls.push(['update', id, options]); return { id }; },
      remove: async ids => calls.push(['remove', [].concat(ids)]),
      sendMessage: async () => {},
      onCreated: event(), onActivated: event(), onUpdated: event(), onMoved: event(), onAttached: event(), onDetached: event(), onRemoved: event()
    },
    windows: { get: async () => ({ type: 'normal' }), onRemoved: event() },
    webNavigation: { onCreatedNavigationTarget: event() }
  };
  if (supported) {
    chrome.tabs.createSplit = async ids => {
      calls.push(['createSplit', [...ids]]);
      if (splitFails) throw new Error('split failed');
      const [a, b] = ids.map(find);
      assert.equal(Math.abs(a.index - b.index), 1, 'createSplit requires adjacent tabs');
      assert.equal(a.groupId ?? -1, b.groupId ?? -1, 'createSplit requires the same group');
      a.splitViewId = b.splitViewId = 99; return 99;
    };
    chrome.tabs.unsplit = async id => { calls.push(['unsplit', id]); for (const tab of tabs) if (tab.splitViewId === id) tab.splitViewId = -1; };
  }
  const context = vm.createContext({ chrome, console, URL, crypto: { randomUUID }, setTimeout });
  vm.runInContext(fs.readFileSync(require.resolve('../../src/background/sidebar.js'), 'utf8'), context);
  return { change: vm.runInContext('change', context), snapshot: vm.runInContext('snapshot', context), calls, tabs, local, session, order: () => strip(10).map(tab => tab.id) };
}
const tab = (id, index, extra = {}) => ({ id, index, windowId: 10, splitViewId: -1, groupId: -1, ...extra });

test('dropping on the right half moves a distant tab next to the target and splits it on the right', async () => {
  const app = setup([tab(1, 0), tab(2, 1), tab(3, 2), tab(4, 3)]);
  await app.change({ type: 'SPLIT_TABS', windowId: 10, tabId: 1, targetTabId: 3, side: 'right' });
  assert.deepEqual(app.order(), [2, 3, 1, 4]);
  assert.deepEqual(app.calls.find(call => call[0] === 'createSplit'), ['createSplit', [3, 1]]);
  assert.deepEqual(JSON.parse(JSON.stringify(app.calls.at(-1))), ['update', 1, { active: true }]);
});

test('dropping on the left half places a later tab before the target', async () => {
  const app = setup([tab(1, 0), tab(2, 1), tab(3, 2), tab(4, 3)]);
  await app.change({ type: 'SPLIT_TABS', windowId: 10, tabId: 4, targetTabId: 2, side: 'left' });
  assert.deepEqual(app.order(), [1, 4, 2, 3]);
  assert.deepEqual(app.calls.find(call => call[0] === 'createSplit'), ['createSplit', [4, 2]]);
});

test('already adjacent tabs split without moving', async () => {
  const app = setup([tab(1, 0), tab(2, 1)]);
  await app.change({ type: 'SPLIT_TABS', windowId: 10, tabId: 2, targetTabId: 1, side: 'right' });
  assert.equal(app.calls.some(call => call[0] === 'move'), false);
  assert.deepEqual(app.calls.find(call => call[0] === 'createSplit'), ['createSplit', [1, 2]]);
});

test('the dragged tab joins the target group, and a dragged split is undone first', async () => {
  const app = setup([tab(1, 0, { splitViewId: 5 }), tab(2, 1, { splitViewId: 5 }), tab(3, 2, { groupId: 7 })]);
  await app.change({ type: 'SPLIT_TABS', windowId: 10, tabId: 1, targetTabId: 3, side: 'left' });
  assert.deepEqual(app.calls.map(call => call[0]).slice(0, 2), ['unsplit', 'group']);
  assert.equal(app.tabs.find(item => item.id === 1).groupId, 7);
  assert.equal(app.tabs.find(item => item.id === 2).splitViewId, -1);
  assert.deepEqual(app.calls.find(call => call[0] === 'createSplit'), ['createSplit', [1, 3]]);
});

test('split is rejected for split targets, mixed pinned state, other windows and old Chrome', async () => {
  let app = setup([tab(1, 0), tab(2, 1, { splitViewId: 3 }), tab(3, 2, { splitViewId: 3 })]);
  await assert.rejects(app.change({ type: 'SPLIT_TABS', windowId: 10, tabId: 1, targetTabId: 2, side: 'right' }), /已在分屏中/);
  app = setup([tab(1, 0, { pinned: true }), tab(2, 1)]);
  await assert.rejects(app.change({ type: 'SPLIT_TABS', windowId: 10, tabId: 2, targetTabId: 1, side: 'right' }), /固定标签页/);
  app = setup([tab(1, 0), tab(2, 0, { windowId: 11 })]);
  await assert.rejects(app.change({ type: 'SPLIT_TABS', windowId: 10, tabId: 1, targetTabId: 2, side: 'right' }), /其他窗口/);
  app = setup([tab(1, 0), tab(2, 1)], { supported: false });
  await assert.rejects(app.change({ type: 'SPLIT_TABS', windowId: 10, tabId: 1, targetTabId: 2, side: 'right' }), /Chrome 155/);
  assert.equal(app.calls.length, 0);
});

test('unsplit separates the split of the given tab and ignores unsplit tabs', async () => {
  const app = setup([tab(1, 0, { splitViewId: 4 }), tab(2, 1, { splitViewId: 4 }), tab(3, 2)]);
  await app.change({ type: 'UNSPLIT_TAB', windowId: 10, tabId: 2 });
  await app.change({ type: 'UNSPLIT_TAB', windowId: 10, tabId: 3 });
  assert.deepEqual(app.calls, [['unsplit', 4]]);
});

test('Clear keeps the inactive half of the active split', async () => {
  const app = setup([tab(1, 0, { active: true, splitViewId: 8 }), tab(2, 1, { splitViewId: 8 }), tab(3, 2, { splitViewId: 9 }), tab(4, 3)]);
  await app.change({ type: 'CLEAR_TABS', windowId: 10 });
  assert.deepEqual(app.calls, [['remove', [3, 4]]]);
});

test('tab rows map edges to reordering and the middle half to a left or right split', () => {
  const script = fs.readFileSync(require.resolve('../../src/sidebar/sidepanel.js'), 'utf8');
  const context = vm.createContext({});
  vm.runInContext(script.slice(script.indexOf('function dropPosition('), script.indexOf('function bindPositionDrop(')), context);
  const el = { getBoundingClientRect: () => ({ top: 100, height: 40, left: 0, width: 300 }) };
  assert.equal(context.tabDropZone(el, { clientY: 105, clientX: 50 }, true), 'before');
  assert.equal(context.tabDropZone(el, { clientY: 120, clientX: 50 }, true), 'split-left');
  assert.equal(context.tabDropZone(el, { clientY: 120, clientX: 250 }, true), 'split-right');
  assert.equal(context.tabDropZone(el, { clientY: 136, clientX: 250 }, true), 'after');
  assert.equal(context.tabDropZone(el, { clientY: 115, clientX: 50 }, false), 'before');
  assert.equal(context.tabDropZone(el, { clientY: 125, clientX: 50 }, false), 'after');
  assert.equal(context.tabMoveIndex(1, 4, 'before'), 3);
  assert.equal(context.tabMoveIndex(1, 4, 'after'), 4);
  assert.equal(context.tabMoveIndex(6, 4, 'before'), 4);
  assert.equal(context.tabMoveIndex(6, 4, 'after'), 5);
  assert.equal(context.tabMoveIndex(undefined, 4, 'before'), 4);
});

const pin = (id, extra = {}) => ({ id, url: `https://${id}.example/`, title: id, ...extra });

test('two open Pins split using their live pages and retain their bindings and layout', async () => {
  const pins = [pin('one', { folderId: 'folder' }), pin('two', { superPin: true })];
  const bindings = { 10: { one: 1, two: 3 } };
  const app = setup([tab(1, 0, { url: 'https://one.example/edited' }), tab(2, 1), tab(3, 2)], { pins, bindings });
  await app.change({ type: 'SPLIT_TABS', windowId: 10, pinId: 'one', targetPinId: 'two', side: 'left' });
  assert.deepEqual(app.calls.find(call => call[0] === 'createSplit'), ['createSplit', [1, 3]]);
  assert.equal(app.calls.some(call => call[0] === 'create'), false);
  assert.equal(app.tabs.find(item => item.id === 1).url, 'https://one.example/edited');
  assert.deepEqual(app.local.pins, pins);
  assert.deepEqual(app.session.bindings, bindings);
});

test('closed Pins reopen in the background, bind once and can split with each other', async () => {
  const app = setup([tab(1, 0)], { pins: [pin('one'), pin('two')] });
  await app.change({ type: 'SPLIT_TABS', windowId: 10, pinId: 'one', targetPinId: 'two', side: 'right' });
  const created = app.calls.filter(call => call[0] === 'create');
  assert.equal(created.length, 2);
  assert.ok(created.every(call => call[1].active === false));
  assert.deepEqual(app.session.bindings, { 10: { one: 2, two: 3 } });
  assert.deepEqual(app.calls.find(call => call[0] === 'createSplit'), ['createSplit', [3, 2]]);
  const snapshot = await app.snapshot(10);
  assert.ok(snapshot.pins.every(item => item.splitViewId === 99));
  assert.deepEqual(Array.from(snapshot.tabs, item => item.id), [1]);
});

test('Pin and Tab can split in either direction without converting their source', async () => {
  for (const endpoints of [{ pinId: 'one', targetTabId: 1 }, { tabId: 1, targetPinId: 'one' }]) {
    const app = setup([tab(1, 0)], { pins: [pin('one')] });
    await app.change({ type: 'SPLIT_TABS', windowId: 10, ...endpoints, side: 'right' });
    assert.equal(app.local.pins.length, 1);
    assert.deepEqual(app.session.bindings, { 10: { one: 2 } });
    assert.equal(app.tabs.find(item => item.id === 1).splitViewId, 99);
    await app.change({ type: 'UNSPLIT_TAB', windowId: 10, tabId: 2 });
    assert.equal(app.tabs.find(item => item.id === 1).splitViewId, -1);
  }
});

test('stale Pin bindings reopen in this window without moving another window page', async () => {
  const app = setup([tab(1, 0), tab(2, 0, { windowId: 11 })], { pins: [pin('one')], bindings: { 10: { one: 2 } } });
  await app.change({ type: 'SPLIT_TABS', windowId: 10, pinId: 'one', targetTabId: 1, side: 'left' });
  assert.equal(app.session.bindings[10].one, 3);
  assert.equal(app.tabs.find(item => item.id === 2).windowId, 11);
  assert.equal(app.tabs.find(item => item.id === 2).splitViewId, -1);
});

test('invalid Pin split requests fail before opening closed Pins', async () => {
  for (const [options, endpoints, pattern] of [
    [{ supported: false }, { pinId: 'one', targetTabId: 1 }, /Chrome 155/],
    [{}, { pinId: 'one', targetPinId: 'missing' }, /已被移除/],
    [{}, { pinId: 'one', targetTabId: 2 }, /已在分屏/],
    [{}, { pinId: 'one', targetTabId: 3 }, /固定标签页/],
  ]) {
    const app = setup([tab(1, 0), tab(2, 1, { splitViewId: 7 }), tab(3, 2, { pinned: true })], { pins: [pin('one')], ...options });
    await assert.rejects(app.change({ type: 'SPLIT_TABS', windowId: 10, ...endpoints }), pattern);
    assert.equal(app.calls.length, 0);
  }
  const app = setup([], { pins: [pin('one')] });
  await app.change({ type: 'SPLIT_TABS', windowId: 10, pinId: 'one', targetPinId: 'one' });
  assert.equal(app.calls.length, 0);
});

test('failed splitting preserves the reopened Pin binding so retry does not duplicate it', async () => {
  const app = setup([tab(1, 0)], { pins: [pin('one')], splitFails: true });
  const request = { type: 'SPLIT_TABS', windowId: 10, pinId: 'one', targetTabId: 1, side: 'right' };
  await assert.rejects(app.change(request), /split failed/);
  await assert.rejects(app.change(request), /split failed/);
  assert.equal(app.calls.filter(call => call[0] === 'create').length, 1);
  assert.equal(app.session.bindings[10].one, 2);
});

test('Pin snapshots expose native Chrome pinned state for split eligibility', async () => {
  const app = setup([tab(1, 0, { pinned: true })], { pins: [pin('one')], bindings: { 10: { one: 1 } } });
  assert.equal((await app.snapshot(10)).pins[0].pinned, true);
});

function panel({ drag, pins = [], tabs = [], supported = true }) {
  const { FakeNode } = require('../helpers/fake-dom.cjs');
  const source = fs.readFileSync(require.resolve('../../src/sidebar/sidepanel.js'), 'utf8');
  const messages = [], elements = [];
  const context = vm.createContext({
    drag, state: { pins, tabs }, SPLIT_SUPPORTED: supported,
    isSplit: item => Number.isInteger(item?.splitViewId) && item.splitViewId !== -1,
    DROP_CLASSES: ['over', 'drop-before', 'drop-after', 'drop-split-left', 'drop-split-right'], DROP_MARKS: '',
    document: { querySelectorAll: () => elements },
    send: async (type, args) => messages.push({ type, ...args }),
    showError: error => { throw error; }, clearDrag: () => { context.drag = null; },
  });
  vm.runInContext(source.slice(source.indexOf('function dropPosition('), source.indexOf('function reconcile(')), context);
  vm.runInContext(source.slice(source.indexOf('function rowMenuItems('), source.indexOf('function openContextMenu(')), context);
  return {
    context, messages,
    row(kind, item) {
      const el = new FakeNode('div'); elements.push(el);
      el.contains = () => false;
      el.getBoundingClientRect = () => ({ top: 0, height: 40, left: 0, width: 100 });
      const entry = { item, index: 0, actions: { querySelector: () => null }, close: { title: '关闭页面', click() {} } };
      if (kind === 'pin') context.bindPositionDrop(el, () => ({ kind, item }));
      else context.bindTabDrop(el, () => entry);
      return {
        hover(x = 70, y = 20) { el.ondragover({ clientX: x, clientY: y, preventDefault() {}, stopPropagation() {} }); },
        drop(x = 70, y = 20) { el.ondrop({ clientX: x, clientY: y, preventDefault() {}, stopPropagation() {} }); },
        menu() { return context.rowMenuItems(kind, entry); }, el,
      };
    },
  };
}

test('Pin and Tab drag targets split across both sections and keep edge drop semantics', () => {
  for (const [sourceKind, targetKind] of [['pin', 'pin'], ['tab', 'pin'], ['pin', 'tab']]) {
    for (const center of [true, false]) {
      const source = sourceKind === 'pin' ? pin('one') : tab(1, 0);
      const target = targetKind === 'pin' ? pin('two', { folderId: 'folder' }) : tab(2, 1);
      const app = panel({ drag: { kind: sourceKind, id: source.id, index: 0 }, pins: [sourceKind === 'pin' && source, targetKind === 'pin' && target].filter(Boolean), tabs: [sourceKind === 'tab' && source, targetKind === 'tab' && target].filter(Boolean) });
      const row = app.row(targetKind, target);
      row.hover(70, center ? 20 : 2);
      assert.equal(row.el.classList.contains(center ? 'drop-split-right' : 'drop-before'), true);
      row.drop(70, center ? 20 : 2);
      const expected = center ? { type: 'SPLIT_TABS', ...(sourceKind === 'pin' ? { pinId: source.id } : { tabId: source.id }), ...(targetKind === 'pin' ? { targetPinId: target.id } : { targetTabId: target.id }), side: 'right' } : null;
      if (expected) assert.deepEqual(JSON.parse(JSON.stringify(app.messages)), [expected]);
      else assert.equal(app.messages[0].type, targetKind === 'tab' ? 'UNPIN' : sourceKind === 'tab' ? 'PIN_TAB' : 'REORDER_PIN');
    }
  }
});

test('icon Pins use the center for left/right splits and the outside edges for ordering', () => {
  for (const [x, mark, type] of [[10, 'drop-before', 'PIN_TAB'], [35, 'drop-split-left', 'SPLIT_TABS'], [65, 'drop-split-right', 'SPLIT_TABS'], [90, 'drop-after', 'PIN_TAB']]) {
    const target = pin('icon', { superPin: true });
    const app = panel({ drag: { kind: 'tab', id: 1 }, pins: [target], tabs: [tab(1, 0)] });
    const row = app.row('pin', target); row.hover(x);
    assert.equal(row.el.classList.contains(mark), true);
    row.drop(x); assert.equal(app.messages[0].type, type);
    if (type === 'PIN_TAB') assert.equal(app.messages[0].superPin, true);
  }
});

test('split availability excludes self, folders, native pinned mismatch, split targets and old Chrome', () => {
  const source = pin('one', { tabId: 1 });
  const app = panel({ drag: { kind: 'pin', id: 'one' }, pins: [source] });
  assert.equal(app.context.canSplitWith(source, 'pin'), false);
  assert.equal(app.context.canSplitWith(tab(1, 0)), false, 'same bound tab');
  assert.equal(app.context.canSplitWith(tab(2, 1, { pinned: true })), false);
  assert.equal(app.context.canSplitWith(pin('two', { splitViewId: 4 }), 'pin'), false);
  assert.equal(app.context.canSplitWith(pin('two'), 'pin', { kind: 'folder', id: 'folder' }), false);
  app.context.SPLIT_SUPPORTED = false;
  const row = app.row('pin', pin('two')); row.hover();
  assert.equal(row.el.classList.contains('drop-split-right'), false);
  row.drop(); assert.equal(app.messages[0].type, 'REORDER_PIN');
});

test('context menus split with the active Pin or Tab, including closed icon Pins', async () => {
  for (const activePin of [true, false]) {
    const source = pin('one', { superPin: true });
    const active = activePin ? pin('active', { tabId: 2, active: true }) : tab(2, 0, { active: true });
    const app = panel({ pins: [source, ...(activePin ? [active] : [])], tabs: activePin ? [] : [active] });
    const menu = app.row('pin', source).menu();
    assert.equal(menu[0].label, '与当前标签页分屏');
    await menu[0].action();
    assert.deepEqual(JSON.parse(JSON.stringify(app.messages[0])), { type: 'SPLIT_TABS', pinId: 'one', ...(activePin ? { targetPinId: 'active' } : { targetTabId: 2 }), side: 'right' });
    assert.equal(app.row(activePin ? 'pin' : 'tab', active).menu().some(item => item.label === '与当前标签页分屏'), false);
  }
  const active = pin('active', { active: true, tabId: 2 });
  const app = panel({ pins: [active], tabs: [tab(1, 0)] });
  await app.row('tab', app.context.state.tabs[0]).menu()[0].action();
  assert.equal(app.messages[0].targetPinId, 'active');
  const split = pin('split', { superPin: true, tabId: 3, splitViewId: 7 });
  await app.row('pin', split).menu()[0].action();
  assert.deepEqual(JSON.parse(JSON.stringify(app.messages[1])), { type: 'UNSPLIT_TAB', tabId: 3 });
});

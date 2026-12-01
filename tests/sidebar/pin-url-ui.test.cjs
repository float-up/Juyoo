const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { FakeNode } = require('../helpers/fake-dom.cjs');

function setup() {
  const nodes = new Map(), messages = [];
  const get = selector => {
    if (!nodes.has(selector)) nodes.set(selector, new FakeNode('div'));
    return nodes.get(selector);
  };
  const dialog = get('#text-dialog');
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; };
  const input = get('#text-dialog-input');
  input.removeAttribute = name => { delete input.attributes[name]; if (name === 'maxlength') input.maxLength = -1; };
  const context = vm.createContext({
    document: { querySelector: get }, queueMicrotask,
    SPLIT_SUPPORTED: false, isSplit: () => false,
    send: async (type, data) => {
      messages.push({ type, ...data });
      if (data.url === 'bad') throw new Error('请输入有效的完整链接');
    },
  });
  const source = fs.readFileSync(require.resolve('../../src/sidebar/sidepanel.js'), 'utf8');
  vm.runInContext(source.slice(source.indexOf('const textDialog ='), source.indexOf('function icon(')), context);
  vm.runInContext(source.slice(source.indexOf('function rowMenuItems('), source.indexOf('function openContextMenu(')), context);
  return {
    dialog, input, messages, context, get,
    menu(item, kind = 'pin') {
      return context.rowMenuItems(kind, { item, actions: { querySelector: () => null }, close: { title: '关闭页面', click() {} } });
    },
    async submit(value) {
      input.value = value;
      await get('#text-dialog-form').listeners.submit[0]({ preventDefault() {} });
    },
  };
}

test('all Pin presentations expose URL editing with the saved address and no name-length limit', async () => {
  for (const extra of [{}, { folderId: 'docs' }, { superPin: true }]) {
    const app = setup();
    const url = 'https://example.com/?q=' + 'x'.repeat(500) + '#section';
    const action = app.menu({ id: 'pin', url, currentUrl: 'https://example.com/elsewhere', ...extra }).find(item => item.label === '修改链接');
    assert.ok(action);
    const pending = action.action();
    assert.equal(app.dialog.open, true);
    assert.equal(app.input.value, url);
    assert.equal(app.input.maxLength, -1);
    await app.submit('  chrome://extensions/  ');
    await pending;
    assert.deepEqual(JSON.parse(JSON.stringify(app.messages)), [{ type: 'UPDATE_PIN', pinId: 'pin', url: 'chrome://extensions/' }]);
    assert.equal(app.dialog.open, false);
    assert.equal(app.menu({ id: 7 }, 'tab').some(item => item.label === '修改链接'), false);
  }
});

test('URL dialog keeps failed edits open for correction and cancel never saves an edit', async () => {
  const app = setup();
  const action = app.menu({ id: 'pin', url: 'https://example.com/' }).find(item => item.label === '修改链接');
  const pending = action.action();
  await app.submit('   ');
  assert.equal(app.get('#text-dialog-error').textContent, '链接不能为空');
  assert.equal(app.messages.length, 0);
  await app.submit('bad');
  assert.equal(app.dialog.open, true);
  assert.equal(app.input.value, 'bad');
  assert.equal(app.input.disabled, false);
  assert.equal(app.get('#text-dialog-error').textContent, '请输入有效的完整链接');
  await app.submit('https://new.example/?a=1#part');
  await pending;
  assert.equal(app.dialog.open, false);
  const cancelled = action.action();
  app.get('#text-dialog-cancel').onclick();
  await cancelled;
  assert.equal(app.messages.length, 2);
  const name = app.context.requestText({ title: '重命名', description: '' });
  assert.equal(app.input.maxLength, 120, 'URL editing does not remove the limit for names');
  await app.submit('');
  assert.equal(app.get('#text-dialog-error').textContent, '名称不能为空');
  app.dialog.dispatch('cancel');
  assert.equal(await name, null);
});

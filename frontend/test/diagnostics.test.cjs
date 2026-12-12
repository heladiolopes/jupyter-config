const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

class Signal {
  slots = new Set();
  connect(fn) { this.slots.add(fn); }
  disconnect(fn) { this.slots.delete(fn); }
  emit() { for (const fn of this.slots) fn(); }
}

test('diagnostics count uses the feature registry, including late registration', () => {
  let tick, cleared = false, item;
  const context = {
    console,
    document: { createElement: () => ({
      style: {}, children: [], value: '',
      setAttribute() {},
      append(...nodes) { this.children.push(...nodes); },
      get textContent() { return this.value + this.children.map(child => child.textContent).join(''); },
      set textContent(value) { this.value = value; this.children = []; },
    }) },
    setInterval(fn) { tick = fn; return 1; },
    clearInterval() { cleared = true; },
    IEditorExtensionRegistry: {}, INotebookTracker: {}, IStatusBar: {},
    ILabShell: {}, ILSPDocumentConnectionManager: {}, ILSPFeatureManager: {},
    Widget: class {
      constructor({ node }) { this.node = node; this.disposed = new Signal(); }
    },
  };
  const source = fs.readFileSync(path.join(__dirname, '../src/index.js'), 'utf8')
    .replace(/^import .*;\n/gm, '')
    .replace('export default [editingPlugin, diagnosticsPlugin];', 'globalThis.plugin = diagnosticsPlugin;');
  vm.runInNewContext(source, context);
  const first = { widget: { id: 'notebook-a' } };
  const second = { widget: { id: 'notebook-b' } };
  const databases = new Map([
    [first, new Map([['python', [{}, {}, {}]], ['foreign-language', [{}, {}]]])],
    [second, new Map([['python', [{}]]])],
  ]);
  const shell = { currentWidget: first.widget, currentChanged: new Signal() };
  const commands = {
    hasCommand: () => true, isEnabled: () => true,
    commandChanged: new Signal(), execute: async () => {},
  };
  // Lumino's activatePlugin returns Promise<void>, not the plugin service.
  const app = { commands, hasPlugin: () => true, activatePlugin: async () => {} };
  const features = { features: [], featureRegistered: new Signal() };
  context.plugin.activate(app, {
    registerStatusItem: (_id, options) => { item = options.item; },
  }, shell, { adapters: new Map([['a', first], ['b', second]]) }, features);
  features.features.push({
    id: '@jupyter-lsp/jupyterlab-lsp:diagnostics',
    getDiagnosticsDB: adapter => databases.get(adapter),
  });
  features.featureRegistered.emit();
  assert.equal(item.node.textContent, 'Diagnostics (5)');
  shell.currentWidget = { id: 'lsp-diagnostics-panel' };
  shell.currentChanged.emit();
  assert.equal(item.node.textContent, 'Diagnostics (5)');
  shell.currentWidget = second.widget;
  shell.currentChanged.emit();
  assert.equal(item.node.textContent, 'Diagnostics (1)');
  databases.get(second).clear();
  tick();
  assert.equal(item.node.textContent, 'Diagnostics (0)');
  second.isDisposed = true;
  databases.get(second).set('python', [{}]);
  tick();
  assert.equal(item.node.textContent, 'Diagnostics (0)');
  item.disposed.emit();
  assert.ok(cleared);
  for (const signal of [commands.commandChanged, shell.currentChanged, features.featureRegistered]) {
    assert.equal(signal.slots.size, 0);
  }
});

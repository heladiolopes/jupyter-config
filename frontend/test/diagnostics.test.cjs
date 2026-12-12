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
  const writes = [];
  class Element {
    children = [];
    attributes = new Map();
    values = { textContent: '', title: '', disabled: false, innerHTML: '' };
    style = new Proxy({}, {
      set: (target, name, value) => {
        writes.push({ node: this, property: `style.${name}`, value });
        target[name] = value;
        return true;
      },
    });
    constructor() {
      for (const property of ['title', 'disabled', 'innerHTML']) {
        Object.defineProperty(this, property, {
          get: () => this.values[property],
          set: value => {
            writes.push({ node: this, property, value });
            this.values[property] = value;
          },
        });
      }
    }
    setAttribute(name, value) {
      writes.push({ node: this, property: name, value });
      this.attributes.set(name, value);
    }
    append(...nodes) { this.children.push(...nodes); }
    get textContent() {
      return this.values.textContent + this.children.map(child => child.textContent).join('');
    }
    set textContent(value) {
      writes.push({ node: this, property: 'textContent', value });
      this.values.textContent = value;
      this.children = [];
    }
  }
  const context = {
    console,
    document: { createElement: () => new Element() },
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
  let available = true, enabled = true, opened = false;
  const commands = {
    hasCommand: () => available, isEnabled: () => enabled,
    commandChanged: new Signal(), execute: async () => { opened = true; },
  };
  // Lumino's activatePlugin returns Promise<void>, not the plugin service.
  const app = { commands, hasPlugin: () => true, activatePlugin: async () => {} };
  const features = { features: [], featureRegistered: new Signal() };
  context.plugin.activate(app, {
    registerStatusItem: (_id, options) => { item = options.item; },
  }, shell, { adapters: new Map([['a', first], ['b', second]]) }, features);
  assert.equal(item.node.textContent, 'Diagnostics');
  let previousWrites = writes.length;
  tick();
  assert.equal(writes.length, previousWrites);
  features.features.push({
    id: '@jupyter-lsp/jupyterlab-lsp:diagnostics',
    getDiagnosticsDB: adapter => databases.get(adapter),
  });
  features.featureRegistered.emit();
  assert.equal(item.node.textContent, 'Diagnostics (5)');
  const [icon, label] = item.node.children;
  assert.equal(item.node.title, 'Show LSP diagnostics panel (5 problems in the active document)');
  assert.equal(item.node.attributes.get('aria-label'), item.node.title);
  previousWrites = writes.length;
  for (let i = 0; i < 10; i++) tick();
  commands.commandChanged.emit();
  features.featureRegistered.emit();
  shell.currentChanged.emit();
  assert.equal(writes.length, previousWrites, 'unchanged polls and signals must not write to the DOM');

  for (const severity of [2, 3, 1]) {
    for (const diagnostics of databases.get(first).values()) {
      for (const entry of diagnostics) entry.diagnostic = { severity };
    }
    previousWrites = writes.length;
    tick();
    const changes = writes.slice(previousWrites);
    assert.equal(changes.length, 2, 'severity changes update SVG and color');
    assert.ok(changes.every(change => change.node === icon));
    assert.equal(label.textContent, 'Diagnostics (5)');
    assert.equal(icon.style.color, severity === 1 ? 'var(--jp-error-color1)'
      : severity === 2 ? 'var(--jp-warn-color1)' : 'var(--jp-ui-font-color1)');
  }

  for (const state of ['unavailable', 'disabled', 'enabled']) {
    available = state !== 'unavailable';
    enabled = state === 'enabled';
    previousWrites = writes.length;
    commands.commandChanged.emit();
    assert.equal(item.node.disabled, state !== 'enabled');
    assert.equal(writes.length - previousWrites, state === 'disabled' ? 0 : 1);
    assert.ok(writes.slice(previousWrites).every(change => change.property === 'disabled'));
    previousWrites = writes.length;
    tick();
    assert.equal(writes.length, previousWrites);
  }
  item.node.onclick();
  assert.ok(opened);
  previousWrites = writes.length;
  shell.currentWidget = { id: 'lsp-diagnostics-panel' };
  shell.currentChanged.emit();
  assert.equal(item.node.textContent, 'Diagnostics (5)');
  assert.equal(writes.length, previousWrites);
  shell.currentWidget = second.widget;
  shell.currentChanged.emit();
  assert.equal(item.node.textContent, 'Diagnostics (1)');
  assert.equal(item.node.title, 'Show LSP diagnostics panel (1 problems in the active document)');
  assert.equal(item.node.attributes.get('aria-label'), item.node.title);
  databases.get(second).clear();
  tick();
  assert.equal(item.node.textContent, 'Diagnostics (0)');
  assert.equal(item.node.title, 'Show LSP diagnostics panel (0 problems in the active document)');
  assert.equal(item.node.attributes.get('aria-label'), item.node.title);
  second.isDisposed = true;
  databases.get(second).set('python', [{}]);
  tick();
  assert.equal(item.node.textContent, 'Diagnostics (0)');
  assert.match(icon.innerHTML, /M5 5h14/);
  item.disposed.emit();
  assert.ok(cleared);
  for (const signal of [commands.commandChanged, shell.currentChanged, features.featureRegistered]) {
    assert.equal(signal.slots.size, 0);
  }
});

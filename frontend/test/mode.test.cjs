const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function editor() {
  const source = fs.readFileSync(path.join(__dirname, "../src/index.js"), "utf8");
  const context = { getCM: view => view.cm, clearTimeout, CustomEvent };
  vm.runInNewContext(source.slice(source.indexOf("const pendingSurrounds"), source.indexOf("const editingPlugin")) +
    "\nglobalThis.create = view => new EditingKeys(view); globalThis.pending = pendingSurrounds;", context);
  const input = { keyBuffer: [], prefixRepeat: [], motionRepeat: [] };
  const vim = { inputState: input };
  const events = new EventTarget();
  const cm = {
    state: { vim },
    on: events.addEventListener.bind(events),
    off: events.removeEventListener.bind(events),
  };
  const view = { cm, dom: new EventTarget(), contentDOM: new EventTarget(), hasFocus: true };
  const plugin = context.create(view);
  function query() {
    const detail = {};
    view.contentDOM.dispatchEvent(new CustomEvent("jlab-vim-query", { detail }));
    return detail;
  }
  return { input, vim, view, cm, events, plugin, query, pending: context.pending };
}

test("only idle Normal mode accepts a leader", () => {
  const { input, vim, cm, view, plugin, query, pending } = editor();
  assert.deepEqual(query(), { mode: "Normal", idle: true });
  for (const [key, value] of Object.entries({
    operator: "delete", motion: "find", keyBuffer: ["g"], registerName: "a",
    prefixRepeat: [2], motionRepeat: [3],
  })) {
    const old = input[key];
    input[key] = value;
    assert.equal(query().idle, false, key);
    input[key] = old;
  }
  vim.expectLiteralNext = true;
  assert.equal(query().idle, false);
  vim.expectLiteralNext = false;
  cm.state.dialog = {};
  assert.equal(query().idle, false);
  cm.state.dialog = null;
  plugin.surroundTimer = 1;
  assert.equal(query().idle, false);
  plugin.surroundTimer = null;
  pending.set(view, {});
  assert.equal(query().idle, false);
  pending.delete(view);
  vim.visualMode = true;
  assert.deepEqual(query(), { mode: "Visual", idle: false });
  vim.visualMode = false;
  vim.insertMode = true;
  assert.deepEqual(query(), { mode: "Insert", idle: false });
  cm.state.overwrite = true;
  assert.deepEqual(query(), { mode: "Replace", idle: false });
});

test("Vim listeners follow reconfiguration and are removed on close", () => {
  const { view, cm, events, plugin, query } = editor();
  let changes = 0;
  view.dom.addEventListener("jlab-vim-change", () => changes++);
  const change = () => events.dispatchEvent(new Event("vim-mode-change"));
  change();
  assert.equal(changes, 1);
  view.cm = null;
  plugin.update();
  assert.deepEqual(query(), {});
  change();
  assert.equal(changes, 2);
  view.cm = cm;
  plugin.update();
  change();
  assert.equal(changes, 4);
  plugin.destroy();
  change();
  assert.equal(changes, 4);
  assert.deepEqual(query(), {});
});

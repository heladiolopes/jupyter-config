const test = require("node:test");
const assert = require("node:assert/strict");

async function keyboard(settings, context = "explorer") {
  const { sequenceHandler, bindings } = await import("../src/keys.js");
  const keys = bindings(settings).filter(b => b.context === "gui" || b.context === context);
  const actions = [], layers = [];
  const handler = sequenceHandler(() => keys, name => actions.push(name), (items, index) => {
    layers.push(items.map(b => b.strokes[index]));
    return { remove: () => layers.pop() };
  }, () => settings?.sequenceTimeout ?? 5000);
  function press(...keys) {
    for (const key of keys) handler.keydown({
      ...(typeof key === "string" ? { key } : key),
      preventDefault() {}, stopImmediatePropagation() {},
    });
  }
  return { press, actions, layers, cancel: handler.cancel };
}

test("picker follows the leader and can be remapped", async () => {
  const normal = await keyboard();
  normal.press(" ", " ");
  assert.deepEqual(normal.actions, ["picker"]);
  const custom = await keyboard({ leader: "," });
  custom.press(",", ",");
  assert.deepEqual(custom.actions, ["picker"]);
  const mapped = await keyboard({ shortcuts: { picker: ["<leader> s"] } });
  mapped.press(" ", " ", " ", "s");
  assert.deepEqual(mapped.actions, ["picker"]);
});

test("hint prefixes, repeat, explorer and tab sequences", async () => {
  const { press, actions } = await keyboard();
  press("g", { key: "g", repeat: true }, "Escape", "G");
  press("g", "g", "g", "t", "g", "T", " ", "f", " ", "F", " ", "w", "h");
  assert.deepEqual(actions, ["last", "first", "nextTab", "previousTab", "activate", "focus", "left"]);
});

test("settings reserve hints and allow replacement or removal", async () => {
  const { press, actions } = await keyboard({ leader: ",", shortcuts: {
    explorer: ["<leader> f", "<leader> b"], next: [], activate: ["G"],
  } });
  press(" ", "f", "j", ",", "e", ",", "b", ",", "f", "G");
  assert.deepEqual(actions, ["explorer", "activate", "last"]);
});

test("discovery delay, timeout, cancellation and invalid input", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { press, layers, actions, cancel } = await keyboard();
  press(" ", "x", "f", " ", "Escape", "f", " ");
  cancel();
  press("f", " ");
  t.mock.timers.tick(299);
  assert.equal(layers.length, 0);
  t.mock.timers.tick(1);
  assert.ok(layers[0].includes("w"));
  t.mock.timers.tick(4699);
  press("w");
  assert.ok(layers[0].includes("h"));
  t.mock.timers.tick(4999);
  assert.equal(layers.length, 1);
  t.mock.timers.tick(1);
  assert.equal(layers.length, 0);
  press("f");
  assert.deepEqual(actions, []);
});

test("directional focus prefers adjacent overlapping panels and ignores hidden widgets", async () => {
  const { neighbor } = await import("../src/navigation.js");
  function panel(left, top, isVisible = true) {
    return { isVisible, node: { isConnected: true, getBoundingClientRect: () =>
      ({ left, top, right: left + 100, bottom: top + 100 }) } };
  }
  const current = panel(0, 0), right = panel(110, 0), below = panel(0, 110);
  const layout = [current, panel(101, 101), panel(100, 0, false), right, below];
  assert.equal(neighbor(current, layout, "right"), right);
  assert.equal(neighbor(current, layout, "down"), below);
  assert.equal(neighbor(below, layout, "up"), current);
  assert.equal(neighbor(right, layout, "left"), current);
  assert.equal(neighbor(current, layout, "up"), undefined);
});

test("holding a motion repeats without repeating file creation", async () => {
  const { press, actions } = await keyboard();
  press("j", { key: "j", repeat: true }, "a", { key: "a", repeat: true });
  assert.deepEqual(actions, ["next", "next", "file"]);
});

test("half pages stop at the edge and empty directories have no motions", async () => {
  const { move } = await import("../src/navigation.js");
  const items = Array.from({ length: 7 }, (_, path) => ({ path }));
  let index = 1;
  const browser = {
    listing: {
      sortedItems: () => items.values(),
      contentNode: { clientHeight: 160, querySelector: () => ({ offsetHeight: 20 }) },
    },
    selectedItems: () => [items[index]],
    selectNext: () => index++,
    selectPrevious: () => index--,
  };
  move(browser, "pageDown");
  assert.equal(index, 5);
  move(browser, "pageDown");
  assert.equal(index, 6);
  move(browser, "pageUp");
  assert.equal(index, 2);
  items.length = 0;
  for (const key of ["next", "previousEntry", "first", "last", "pageDown"]) move(browser, key);
  assert.equal(index, 2);
});

test("custom timeout starts at the prefix, not panel reveal", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { press, layers } = await keyboard({ sequenceTimeout: 500 });
  press(" ");
  t.mock.timers.tick(499);
  assert.equal(layers.length, 1);
  t.mock.timers.tick(1);
  assert.equal(layers.length, 0);
});

test("continuations group configured prefixes and expand one key at a time", async () => {
  const { continuations } = await import("../src/overlay.js");
  const { bindings } = await import("../src/keys.js");
  const keys = bindings({ shortcuts: { left: ["<leader> x h"], right: ["<leader> x l"] } })
    .filter(b => b.strokes[1] === "x");
  assert.deepEqual(continuations(keys, 1), [{ key: "x", names: ["left", "right"] }]);
  assert.deepEqual(continuations(keys, 2), [{ key: "h", name: "left" }, { key: "l", name: "right" }]);
});

test("GUI return, cancellation and code formatting respect mappings", async () => {
  const defaults = await keyboard();
  defaults.press("Escape", " ", "c", "Escape", " ", "c", "f");
  assert.deepEqual(defaults.actions, ["return", "format"]);
  const custom = await keyboard({ leader: ",", shortcuts: {
    return: ["Ctrl-r"], format: ["<leader> ="],
  } });
  custom.press("Escape", { key: "r", ctrlKey: true }, ",", "c", "f", ",", "=");
  assert.deepEqual(custom.actions, ["return", "format"]);
});

test("restore targets the most recent open editor and distinguishes command from edit", async () => {
  const { navigation } = await import("../src/navigation.js");
  const focused = [];
  function panel(id) {
    return {
      id, node: { isConnected: true }, disposed: { connect(fn) { this.close = fn; } },
      content: { editor: { focus: () => focused.push(id) } },
    };
  }
  const file = panel("file"), notebook = panel("notebook");
  notebook.content = { activeCell: {
    node: { focus: () => focused.push("cell") },
    editor: { focus: () => focused.push("edit") },
  } };
  const widgets = [file, notebook];
  const shell = {
    widgets: () => widgets, currentWidget: file, activateById() {},
    currentChanged: { connect(fn) { this.change = fn; } },
  };
  const actions = navigation({ shell }, {}, new Set([notebook]));
  shell.currentChanged.change(null, { oldValue: file, newValue: notebook });
  shell.currentWidget = null;
  actions.return[1]();
  assert.equal(notebook.content.mode, "command");
  actions.editor[1]();
  assert.equal(notebook.content.mode, "edit");
  widgets.pop().disposed.close();
  actions.return[1]();
  assert.deepEqual(focused, ["cell", "edit", "file"]);
  widgets.pop().disposed.close();
  assert.equal(actions.return[2](), false);
});

test("notebook and listing motions share keys only in separate contexts", async () => {
  const notebook = await keyboard({}, "notebook");
  notebook.press("g", "g", "G", "g", "t", "g", "T", " ", "c", "r", "x", "p", "d");
  assert.deepEqual(notebook.actions, ["firstCell", "lastCell", "nextTab", "previousTab", "runningCell"]);
  const explorer = await keyboard();
  explorer.press("x", "p", "d", { key: "d", repeat: true });
  assert.deepEqual(explorer.actions, ["cut", "paste", "delete"]);
  const custom = await keyboard({ shortcuts: { firstCell: ["Home"], lastCell: [], runningCell: [] } }, "notebook");
  custom.press("g", "g", "Home", "G", " ", "c", "r");
  assert.deepEqual(custom.actions, ["firstCell"]);
});

test("file actions require selections and allow multi-file moves and deletes", async () => {
  const { navigation } = await import("../src/navigation.js");
  const selection = [];
  const actions = navigation({
    shell: { currentChanged: { connect() {} } }, commands: { isEnabled: () => true },
  }, { selectedItems: () => selection.values() });
  const enabled = () => ["rename", "cut", "delete", "paste"].map(name => actions[name][2]());
  assert.deepEqual(enabled(), [false, false, false, true]);
  selection.push("a");
  assert.deepEqual(enabled(), [true, true, true, true]);
  selection.push("b");
  assert.deepEqual(enabled(), [false, true, true, true]);
});

test("copy path shortcuts follow the configured leader and overrides", async () => {
  const { press, actions } = await keyboard({ leader: ",", shortcuts: {
    copyAbsolutePath: ["<leader> y a"],
  } }, "gui");
  press(",", "y", "p", ",", "y", "P", ",", "y", "a");
  assert.deepEqual(actions, ["copyRelativePath", "copyAbsolutePath"]);
});

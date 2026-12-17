const test = require("node:test");
const assert = require("node:assert/strict");

const registry = {
  normalizeKeys: binding => binding.keys.map(k => k.replace("Accel", "Ctrl")),
  formatKeystroke: key => key.replace(" ", "+"),
  isModifierKeyPressed: event => event.key === "Shift",
  keystrokeForKeydownEvent: event => event.key,
};
const target = {
  matches: selector => selector.startsWith(".cell"),
  hasAttribute: () => false,
  parentElement: { matches: selector => selector === "body", hasAttribute: () => false },
};
const binding = (command, keys = ["D", "D"], selector = ".cell") => ({ command, keys, selector });
function commands(...keyBindings) {
  return {
    keyBindings,
    hasCommand: name => name !== "missing",
    isEnabled: name => name !== "disabled",
    label: (name, args) => args?.title ?? name,
  };
}

test("reference uses live keys, platform normalization and command arguments", async () => {
  const { shortcuts } = await import("../src/shortcuts.js");
  const custom = { ...binding("save", ["Ctrl S"]), args: { title: "Save file" } };
  const app = commands(binding("missing"), binding("default"), binding("default", ["D", "D"], "body"), custom);
  const user = [binding("save", ["Accel S"]), { ...binding("default"), disabled: true }];
  const rows = shortcuts(app, user, registry);
  assert.deepEqual(rows.map(r => [r.label, r.context, r.strokes]), [
    ["Save file", "user", ["Ctrl+S"]], ["default", "jupyter", ["D", "D"]],
  ]);
  assert.deepEqual([...rows[1].selectors], [".cell", "body"]);
  app.keyBindings.pop();
  assert.equal(shortcuts(app, user, registry).length, 1);
});

test("chord choices respect scope, specificity, registration order and command state", async () => {
  const { matchesForPrefix } = await import("../src/shortcuts.js");
  const app = commands(binding("global", undefined, "body"), binding("cut", undefined, ".cell.vim"),
    binding("delete"), binding("latest", undefined, ".cell.vim"), binding("other", ["D", "X"], ".file"));
  const matches = (node = target) => matchesForPrefix(app, node, ["D"], selector => selector.length);
  assert.deepEqual(matches().map(b => b.command), ["latest"]);
  assert.deepEqual(matches({ ...target, hasAttribute: () => true }), []);
  app.keyBindings.push(binding("disabled", undefined, ".cell.vim"));
  assert.deepEqual(matches(), []);
});

test("native chord hints only observe trusted events and expire with Lumino", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { nativeHints } = await import("../src/shortcuts.js");
  const app = commands(binding("restart", ["0", "0"]), binding("run", ["0", "9"]));
  let labels;
  const hints = nativeHints(app, registry, () => 0, rows => {
    labels = rows.map(r => r.label);
    return { remove() { labels = undefined; } };
  });
  const press = (key, isTrusted = true) => hints.keydown({ target, key, isTrusted });
  press("0");
  t.mock.timers.tick(299);
  assert.equal(labels, undefined);
  t.mock.timers.tick(1);
  assert.deepEqual(labels, ["restart", "run"]);
  press("9");
  assert.equal(labels, undefined);
  press("0");
  t.mock.timers.tick(1000);
  assert.equal(labels, undefined);
  press("0", false);
  t.mock.timers.tick(300);
  assert.equal(labels, undefined);
});

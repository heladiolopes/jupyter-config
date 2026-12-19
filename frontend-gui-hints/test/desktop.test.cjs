const test = require("node:test");
const assert = require("node:assert/strict");

test("desktop dispatch respects focus, repeat and overrides", async () => {
  const { desktopBindings } = await import("../src/desktop.js");
  const calls = [];
  const commands = {
    hasCommand: () => true, isEnabled: () => true, label: id => id,
    execute: async id => calls.push(id),
  };
  const registry = {
    normalizeKeys: b => b.keys.map(k => k.replace("Accel", "Ctrl")),
    formatKeystroke: k => k, keystrokeForKeydownEvent: e => e.key,
  };
  const map = desktopBindings(commands, registry);
  const press = (key, focus, repeat = false, bindings = map) => bindings.keydown({
    key, ctrlKey: true, repeat, target: { closest: selector => selector.split(",").includes(focus) },
    preventDefault() {}, stopImmediatePropagation() {},
  });
  for (const focus of ["input", ".jp-Terminal", "textarea"]) assert.equal(press("Ctrl W", focus), false);
  assert.equal(press("Ctrl N", ".cm-content"), false);
  press("Ctrl N");
  press("Ctrl W", ".cm-content");
  press("Ctrl W", undefined, true);
  press("Ctrl O");
  press("Ctrl Shift P");
  assert.deepEqual(calls, ["notebook:create-new", "application:close", "filebrowser:open-path", "apputils:activate-command-palette"]);
  const custom = desktopBindings(commands, registry, { "application:close": "", "launcher:create": "Accel L" });
  assert.equal(custom.rows().length, 6);
  assert.equal(press("Ctrl W", null, false, custom), false);
  press("Ctrl L", null, false, custom);
  assert.equal(calls.at(-1), "launcher:create");
});

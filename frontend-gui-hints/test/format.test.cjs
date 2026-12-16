const test = require("node:test");
const assert = require("node:assert/strict");

async function setup() {
  const { formatAction } = await import("../src/format.js");
  const widget = {
    context: { path: "script.py" },
    content: { editor: {}, model: { mimeType: "text/x-python" } },
  };
  const shell = { currentWidget: widget };
  const notebooks = new Set();
  const commands = { hasCommand: () => true, isEnabled: () => true };
  const [, run, enabled] = formatAction({ shell, commands }, notebooks);
  return { widget, shell, notebooks, commands, run, enabled };
}

test("Ruff runs sequentially on the original path and blocks overlapping requests", async () => {
  const { shell, commands, run, enabled } = await setup();
  const calls = [];
  commands.execute = (id, args) => calls.push([id, args.path]);
  const pending = run();
  assert.equal(enabled(), false);
  await run();
  shell.currentWidget = null;
  await pending;
  assert.deepEqual(calls, [
    ["jupyterlab_code_formatter:ruff", "script.py"],
    ["jupyterlab_code_formatter:ruffformat", "script.py"],
  ]);
});

test("unsupported files, missing commands and formatter errors stop the sequence", async () => {
  const { widget, commands, run, enabled } = await setup();
  let calls = 0;
  commands.execute = () => { calls++; return { errors: ["invalid syntax"] }; };
  await run();
  assert.equal(calls, 1);
  assert.equal(enabled(), true);
  widget.content.model.mimeType = "text/markdown";
  assert.equal(enabled(), false);
  widget.content.model.mimeType = "text/x-python";
  commands.hasCommand = id => id.endsWith(":ruff");
  assert.equal(enabled(), false);
  await run();
  assert.equal(calls, 1);
});

test("format only active Python code in edit mode and restore the selection", async () => {
  const { widget, commands, notebooks, run, enabled } = await setup();
  notebooks.add(widget);
  const active = { model: { type: "code" } }, other = { model: { type: "code" } };
  const selected = new Set([active, other]);
  const metadata = { kernelspec: { language: "python" } };
  widget.content = {
    model: { sharedModel: { metadata } }, activeCell: active, mode: "edit",
    widgets: [active, other], isSelectedOrActive: cell => selected.has(cell),
    get selectedCells() { return [...selected]; },
    select: cell => selected.add(cell), deselect: cell => selected.delete(cell),
  };
  const calls = [];
  commands.execute = id => calls.push([id, selected.size]);
  await run();
  assert.equal(selected.size, 2);
  active.model.type = "markdown";
  assert.equal(enabled(), false);
  widget.content.mode = "command";
  await run();
  assert.deepEqual(calls, [
    ["jupyterlab_code_formatter:format", 1],
    ["jupyterlab_code_formatter:format", 2],
  ]);
  metadata.kernelspec.language = "R";
  assert.equal(enabled(), false);
});

const test = require("node:test");
const assert = require("node:assert/strict");

function signal() {
  return { connect(fn) { this.emit = value => fn(null, value); } };
}

function panel() {
  const content = {
    mode: "command",
    widgets: ["queued", "running", "other"].map(id => ({
      model: { type: "code", executionState: "running" },
      outputArea: { future: { msg: { header: { msg_id: id } } } },
      node: { focus() { content.focused = id; } },
    })),
    get activeCell() { return this.widgets[this.activeCellIndex]; },
    deselectAll() { this.cleared = true; },
    scrollToItem(index, align) { this.scroll = [index, align]; },
  };
  return { content, sessionContext: { iopubMessage: signal(), kernelChanged: signal() } };
}

test("boundary jumps select, scroll and focus in command mode", async () => {
  const { notebookActions } = await import("../src/notebook.js");
  const currentWidget = panel();
  const notebook = currentWidget.content;
  const tracker = Object.assign(new Set([currentWidget]), { widgetAdded: signal() });
  const actions = notebookActions({ currentWidget }, tracker);
  await actions.lastCell[1]();
  assert.deepEqual(notebook.scroll, [2, "end"]);
  assert.equal(notebook.focused, "other");
  await actions.firstCell[1]();
  assert.deepEqual(notebook.scroll, [0, "start"]);
  assert.equal(notebook.cleared, true);
  notebook.mode = "edit";
  assert.equal(actions.firstCell[2](), false);
  notebook.mode = "command";
  notebook.widgets = [];
  assert.equal(actions.lastCell[2](), false);
});

test("running cell follows kernel input in the active panel and ignores queued requests", async () => {
  const { notebookActions } = await import("../src/notebook.js");
  const first = panel(), second = panel();
  const shell = { currentWidget: first };
  const tracker = Object.assign(new Set([first]), { widgetAdded: signal() });
  const [, jump, enabled] = notebookActions(shell, tracker).runningCell;
  tracker.add(second);
  tracker.widgetAdded.emit(second);
  const message = (id, type = "execute_input") => second.sessionContext.iopubMessage.emit({
    header: { msg_type: type }, parent_header: { msg_id: id }, content: { execution_state: "idle" },
  });
  message("running");
  assert.equal(enabled(), false);
  shell.currentWidget = second;
  second.content.mode = "edit";
  message("other", "status");
  assert.equal(enabled(), true);
  await jump();
  assert.deepEqual(second.content.scroll, [1, "center"]);
  assert.equal(second.content.mode, "command");
  assert.equal(second.content.focused, "running");
  message("running", "status");
  assert.equal(enabled(), false);
  second.content.mode = "edit";
  await jump();
  assert.equal(second.content.mode, "edit");
  message("queued");
  assert.equal(enabled(), true);
  second.sessionContext.kernelChanged.emit();
  assert.equal(enabled(), false);
});

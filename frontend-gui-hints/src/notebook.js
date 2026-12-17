// Queued cells already have executionState "running". Match the request
// the kernel has actually started to the cell's output future.
export function notebookActions(shell, notebooks) {
  const executing = new WeakMap();
  function watch(panel) {
    const session = panel.sessionContext;
    session.iopubMessage.connect((_, message) => {
      const id = message.parent_header?.msg_id;
      if (message.header.msg_type === "execute_input" && id) executing.set(session, id);
      if (message.header.msg_type === "status" && message.content.execution_state === "idle"
          && executing.get(session) === id) executing.delete(session);
    });
    session.kernelChanged.connect(() => executing.delete(session));
  }
  notebooks?.forEach(watch);
  notebooks?.widgetAdded.connect((_, panel) => watch(panel));

  function current() {
    const panel = shell.currentWidget;
    if (panel && !panel.isDisposed && notebooks?.has(panel)) return panel.content;
  }
  function runningIndex() {
    const notebook = current();
    const id = notebook && executing.get(shell.currentWidget.sessionContext);
    if (!id) return -1;
    return notebook.widgets.findIndex(cell => cell.model.type === "code"
      && cell.model.executionState === "running" && cell.outputArea.future?.msg.header.msg_id === id);
  }
  async function jump(index, align) {
    const notebook = current();
    const cell = notebook?.widgets[index];
    if (!cell) return;
    notebook.mode = "command";
    notebook.deselectAll();
    notebook.activeCellIndex = index;
    await notebook.scrollToItem(index, align);
    if (current() === notebook && notebook.activeCell === cell && notebook.mode === "command") {
      cell.node.focus({ preventScroll: true });
    }
  }
  const command = () => current()?.mode === "command" && current().widgets.length > 0;
  return {
    firstCell: ["First cell", () => jump(0, "start"), command],
    lastCell: ["Last cell", () => jump(current()?.widgets.length - 1, "end"), command],
    runningCell: ["Jump to running cell", () => jump(runningIndex(), "center"), () => runningIndex() >= 0],
  };
}

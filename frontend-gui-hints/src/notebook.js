// Queued cells already have executionState "running". Match the request
// the kernel has actually started to the cell's output future.
export function notebookActions(shell, notebooks, runningChanged = () => {}) {
  const executing = new WeakMap();
  function watch(panel) {
    const session = panel.sessionContext;
    session.iopubMessage.connect((_, message) => {
      const id = message.parent_header?.msg_id;
      if (message.header.msg_type === "execute_input" && id) {
        executing.set(session, id);
        runningChanged();
      }
      if (message.header.msg_type === "status" && message.content.execution_state === "idle"
          && id && executing.get(session) === id) {
        executing.delete(session);
        runningChanged();
      }
    });
    session.kernelChanged.connect(() => {
      if (executing.delete(session)) runningChanged();
    });
  }
  notebooks?.forEach(watch);
  notebooks?.widgetAdded.connect((_, panel) => watch(panel));

  function currentPanel() {
    const panel = shell.currentWidget;
    if (panel && !panel.isDisposed && notebooks?.has(panel)) return panel;
  }
  function targetPanel({ panelId } = {}) {
    return panelId === undefined ? currentPanel()
      : notebooks?.find(panel => panel.id === panelId && !panel.isDisposed);
  }
  function runningIndex(panel) {
    const id = panel && executing.get(panel.sessionContext);
    if (!id) return -1;
    return panel.content.widgets.findIndex(cell => cell.model.type === "code"
      && cell.model.executionState === "running" && cell.outputArea.future?.msg.header.msg_id === id);
  }
  async function jump(panel, index, align) {
    const notebook = panel?.content;
    const cell = notebook?.widgets[index];
    if (!cell) return;
    notebook.mode = "command";
    notebook.deselectAll();
    notebook.activeCellIndex = index;
    await notebook.scrollToItem(index, align);
    if (currentPanel() === panel && notebook.activeCell === cell && notebook.mode === "command") {
      cell.node.focus({ preventScroll: true });
    }
  }
  const command = () => {
    const notebook = currentPanel()?.content;
    return notebook?.mode === "command" && notebook.widgets.length > 0;
  };
  function jumpToRunning(args) {
    const panel = targetPanel(args);
    const index = runningIndex(panel);
    if (index < 0) return;
    if (panel !== currentPanel()) shell.activateById(panel.id);
    return jump(panel, index, "center");
  }
  return {
    firstCell: ["First cell", () => jump(currentPanel(), 0, "start"), command],
    lastCell: ["Last cell", () => {
      const panel = currentPanel();
      return jump(panel, panel?.content.widgets.length - 1, "end");
    }, command],
    runningCell: ["Jump to running cell", jumpToRunning, args => runningIndex(targetPanel(args)) >= 0],
  };
}

const notebookCommands = ["jupyterlab_code_formatter:format"];
const fileCommands = ["jupyterlab_code_formatter:ruff", "jupyterlab_code_formatter:ruffformat"];

function pythonCells(notebook) {
  const metadata = notebook.model?.sharedModel.metadata;
  const language = metadata?.kernelspec?.language ?? metadata?.language_info?.name;
  const python = language ? language.toLowerCase() === "python"
    : notebook.model?.defaultKernelLanguage === "python";
  if (!python) return false;
  if (notebook.mode === "edit") return notebook.activeCell?.model.type === "code";
  return notebook.widgets.some(cell => cell.model.type === "code" && notebook.isSelectedOrActive(cell));
}

// Code Formatter snapshots selected cells synchronously when its command starts.
// Edit mode can retain a multi-selection from command mode. Narrow it only for
// that snapshot, restoring it before any network requests finish.
function formatNotebook(notebook, run) {
  if (notebook.mode !== "edit") return run();
  const others = notebook.selectedCells.filter(cell => cell !== notebook.activeCell);
  try {
    for (const cell of others) notebook.deselect(cell);
    return run();
  } finally {
    for (const cell of others) notebook.select(cell);
  }
}

export function formatAction({ shell, commands }, notebooks) {
  let busy = false;
  function steps(widget) {
    if (busy || !widget?.context || widget.isDisposed || widget.context.contentsModel?.writable === false) return;
    const { content } = widget;
    if (notebooks?.has(widget)) {
      if (pythonCells(content)) return notebookCommands;
    } else if (content?.editor && content.model?.mimeType === "text/x-python") {
      return fileCommands;
    }
  }
  const available = command => commands.hasCommand(command) && commands.isEnabled(command);
  async function execute() {
    const widget = shell.currentWidget;
    const sequence = steps(widget);
    if (!sequence?.every(available)) return;
    const { path } = widget.context;
    busy = true;
    try {
      for (const command of sequence) {
        // Never redirect the second step to a newly focused or renamed document.
        if (widget.isDisposed || widget.context.path !== path) break;
        const run = () => commands.execute(command, { path, showDialogs: true });
        const result = await (notebooks?.has(widget) ? formatNotebook(widget.content, run) : run());
        if (result?.errors?.length) break;
      }
    } catch (error) {
      // Code Formatter displays its own diagnostic dialog before rejecting.
      console.error("Could not format code", error);
    } finally {
      busy = false;
    }
  }
  return ["Format code", execute, () => !!steps(shell.currentWidget)?.every(available)];
}

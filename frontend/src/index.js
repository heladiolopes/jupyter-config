import { addCursorAbove, addCursorBelow, copyLineDown, copyLineUp, moveLineDown, moveLineUp } from "@codemirror/commands";
import { selectNextOccurrence } from "@codemirror/search";
import { EditorSelection, EditorState } from "@codemirror/state";
import { ViewPlugin } from "@codemirror/view";
import { Clipboard } from "@jupyterlab/apputils";
import { ILabShell } from "@jupyterlab/application";
import { EditorExtensionRegistry, IEditorExtensionRegistry } from "@jupyterlab/codemirror";
import { INotebookTracker } from "@jupyterlab/notebook";
import { ILSPDocumentConnectionManager, ILSPFeatureManager } from "@jupyterlab/lsp";
import { IStatusBar } from "@jupyterlab/statusbar";
import { Widget } from "@lumino/widgets";
import { getCM, Vim } from "@replit/codemirror-vim";

import { editSurround } from "./surround.js";

const cellMime = "application/vnd.jupyter.cells";
const pendingSurrounds = new WeakMap();
const surroundOperatorKey = "<JlabSurround>";
const surroundPrefixTimeout = 300;

function configureVim() {
  Vim.defineOperator("jlabSurroundAdd", (cm, _args, ranges) => {
    const view = cm.cm6;
    pendingSurrounds.set(view, {
      kind: "add",
      doc: view.state.doc,
      ranges: ranges.map(({ anchor, head }) => {
        const a = cm.indexFromPos(anchor);
        const b = cm.indexFromPos(head);
        return { from: Math.min(a, b), to: Math.max(a, b) };
      }),
    });
  });
}

function beginSurround(cm, key) {
  const view = cm.cm6;
  if (key !== "a") {
    const { state } = view;
    pendingSurrounds.set(view, {
      kind: key === "d" ? "delete" : "replace",
      doc: state.doc,
      cursor: state.selection.main.head,
    });
    return;
  }
  // Give Vim a real operator so it resolves motions and Visual selections.
  // The temporary key avoids competing with Vim's single-key s command.
  const context = cm.state.vim.visualMode ? "visual" : "normal";
  Vim.mapCommand(surroundOperatorKey, "operator", "jlabSurroundAdd", {}, { context });
  try {
    Vim.handleKey(cm, surroundOperatorKey, "mapping");
  } finally {
    Vim.unmap(surroundOperatorKey, context);
  }
}

function pasteWithoutLosingYank(cm) {
  const register = Vim.getRegisterController().getRegister('"');
  const { linewise, blockwise } = register;
  const text = register.toString();
  try {
    Vim.handleKey(cm, "p", "user");
  } finally {
    register.setText(text, linewise, blockwise);
  }
}

function yankCell(notebooks, view) {
  const notebook = notebooks.currentWidget?.content;
  if (!notebook?.activeCell?.editor?.host.contains(view.dom)) {
    return false;
  }
  const data = notebook.activeCell.model.toJSON();
  const clipboard = Clipboard.getInstance();
  clipboard.clear();
  clipboard.setData(cellMime, [data]);
  return true;
}

function lineCommand(event) {
  if (!event.altKey || event.metaKey || event.shiftKey) {
    return null;
  }
  const down = event.key === "ArrowDown" || event.code === "KeyJ";
  if (!down && event.key !== "ArrowUp" && event.code !== "KeyK") {
    return null;
  }
  if (event.ctrlKey) {
    return down ? copyLineDown : copyLineUp;
  }
  return down ? moveLineDown : moveLineUp;
}

function cursorCommand(event) {
  // Some browsers reserve Ctrl-N for opening a window.
  if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.code === "KeyN") {
    return selectNextOccurrence;
  }
  if (!event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) {
    return null;
  }
  switch (event.key) {
    case "n": return selectNextOccurrence;
    case "ArrowUp": return addCursorAbove;
    case "ArrowDown": return addCursorBelow;
    default: return null;
  }
}

function lineSelection({ doc, selection }, vim, position) {
  const lines = new Set();
  if (vim.visualLine) {
    // A linewise selection can include an empty last line with no text range.
    const { anchor, head } = vim.sel;
    for (let line = Math.min(anchor.line, head.line); line <= Math.max(anchor.line, head.line); line++) {
      lines.add(line + 1);
    }
  } else {
    for (const range of selection.ranges) {
      const from = doc.lineAt(range.from).number;
      const to = doc.lineAt(range.empty ? range.to : range.to - 1).number;
      for (let line = from; line <= to; line++) {
        lines.add(line);
      }
    }
  }
  const selected = [...lines];
  const main = selected.indexOf(vim.sel.head.line + 1);
  return EditorSelection.create(
    selected.map(line => EditorSelection.cursor(position(doc.line(line)))),
    main < 0 ? selected.length - 1 : main,
  );
}

function consume(event) {
  event.preventDefault();
  event.stopImmediatePropagation();
}

class EditingKeys {
  constructor(view, notebooks) {
    this.view = view;
    this.notebooks = notebooks;
    this.multi = false;
    this.surroundTimer = null;
    this.modeChanged = () => {
      if (view.hasFocus) view.dom.dispatchEvent(new CustomEvent("jlab-vim-change", { bubbles: true }));
    };
    this.query = event => {
      const cm = getCM(view);
      const vim = cm?.state.vim;
      if (!vim) return;
      const input = vim.inputState;
      const mode = vim.insertMode ? (cm.state.overwrite ? "Replace" : "Insert")
        : vim.visualMode ? "Visual" : "Normal";
      event.detail.mode = mode;
      event.detail.idle = mode === "Normal" && !cm.state.dialog && !vim.expectLiteralNext &&
        !input.operator && !input.motion && !input.registerName && !input.keyBuffer.length &&
        !input.prefixRepeat.length && !input.motionRepeat.length &&
        this.surroundTimer === null && !pendingSurrounds.has(view);
    };
    view.contentDOM.addEventListener("jlab-vim-query", this.query);
    this.keydown = this.keydown.bind(this);
    this.blur = this.blur.bind(this);
    view.dom.addEventListener("keydown", this.keydown, true);
    view.dom.addEventListener("focusout", this.blur);
    this.update();
  }

  // Vim can be enabled or disabled by reconfiguring an existing view.
  update() {
    const cm = getCM(this.view);
    if (cm === this.cm) return;
    this.cm?.off("vim-mode-change", this.modeChanged);
    this.cm = cm;
    cm?.on("vim-mode-change", this.modeChanged);
    this.modeChanged();
  }

  destroy() {
    this.cm?.off("vim-mode-change", this.modeChanged);
    this.view.contentDOM.removeEventListener("jlab-vim-query", this.query);
    this.clearSurroundPrefix();
    this.view.dom.removeEventListener("keydown", this.keydown, true);
    this.view.dom.removeEventListener("focusout", this.blur);
  }

  blur(event) {
    if (!event.relatedTarget || !this.view.dom.contains(event.relatedTarget)) {
      this.clearSurroundPrefix();
      pendingSurrounds.delete(this.view);
      if (this.multi) {
        this.endMulti(getCM(this.view));
      }
    }
  }

  clearSurroundPrefix() {
    clearTimeout(this.surroundTimer);
    this.surroundTimer = null;
  }

  handleSurroundPrefix(event, cm, plain) {
    const vim = cm.state.vim;
    if (this.surroundTimer !== null) {
      this.clearSurroundPrefix();
      if (plain && event.key === "Escape") {
        consume(event);
        return true;
      }
      if (plain && (event.key === "a" ||
                    !vim.visualMode && (event.key === "d" || event.key === "r"))) {
        consume(event);
        beginSurround(cm, event.key);
        return true;
      }
      Vim.handleKey(cm, "s", "user");
      return false;
    }
    if (plain && event.key === "s" && !vim.insertMode && !vim.expectLiteralNext &&
        !vim.inputState.operator && !vim.inputState.keyBuffer.length && !this.view.state.readOnly) {
      consume(event);
      this.surroundTimer = setTimeout(() => {
        this.clearSurroundPrefix();
        if (getCM(this.view) === cm && this.view.hasFocus) {
          Vim.handleKey(cm, "s", "user");
        }
      }, surroundPrefixTimeout);
      return true;
    }
    return false;
  }

  endMulti(cm) {
    this.multi = false;
    if (cm?.state.vim?.insertMode) {
      const { head } = this.view.state.selection.main;
      this.view.dispatch({ selection: { anchor: head } });
      Vim.handleKey(cm, "<Esc>", "user");
    }
  }

  applyCursorCommand(command, cm) {
    const { view } = this;
    let selection;
    command({
      state: view.state,
      moveVertically: view.moveVertically.bind(view),
      dispatch: transaction => {
        selection = transaction.newSelection;
      },
    });
    this.startMulti(selection, cm);
  }

  startMulti(selection, cm) {
    if (!selection) {
      return;
    }
    if (!this.multi) {
      if (cm.state.vim.visualMode || cm.state.vim.inputState.operator) {
        Vim.handleKey(cm, "<Esc>", "user");
      }
      Vim.handleKey(cm, "i", "user");
      if (!cm.state.vim.insertMode) {
        return;
      }
      this.multi = true;
    }
    this.view.dispatch({ selection, scrollIntoView: true });
  }

  keydown(event) {
    const { view } = this;
    const cm = getCM(view);
    const vim = cm?.state.vim;
    if (!vim || cm.state.dialog || event.isComposing || !view.contentDOM.contains(event.target)) {
      return;
    }

    const pending = pendingSurrounds.get(view);
    const plain = !event.ctrlKey && !event.altKey && !event.metaKey;
    if (pending) {
      if (plain && (event.key.length === 1 || event.key === "Escape")) {
        consume(event);
        pendingSurrounds.delete(view);
        if (event.key !== "Escape") {
          const next = editSurround(view, pending, event.key);
          if (next) {
            pendingSurrounds.set(view, next);
          }
        }
        return;
      }
      if (!["Alt", "Control", "Meta", "Shift"].includes(event.key)) {
        pendingSurrounds.delete(view);
      }
    }
    if (this.handleSurroundPrefix(event, cm, plain)) {
      return;
    }

    if (this.multi && !vim.insertMode) {
      this.multi = false;
    }
    const cursor = cursorCommand(event);
    if (cursor && (!vim.insertMode || this.multi) && !view.state.readOnly) {
      consume(event);
      this.applyCursorCommand(cursor, cm);
      return;
    }
    if (this.multi && plain && event.key === "Escape") {
      consume(event);
      this.endMulti(cm);
      return;
    }
    if (vim.insertMode) {
      return;
    }

    if (plain && event.key === "A" && vim.visualMode && !vim.expectLiteralNext &&
        vim.inputState.keyBuffer.join("") === "g" && !view.state.readOnly) {
      consume(event);
      this.startMulti(lineSelection(view.state, vim, line => line.to), cm);
      return;
    }
    if (plain && event.key === "I" && vim.visualMode && !vim.expectLiteralNext &&
        vim.inputState.keyBuffer.join("") === "g" && !view.state.readOnly) {
      consume(event);
      this.startMulti(lineSelection(view.state, vim, line => line.from), cm);
      return;
    }
    const line = lineCommand(event);
    if (line && !view.state.readOnly) {
      consume(event);
      line(view);
    } else if (plain && !vim.expectLiteralNext && event.key === "p" && vim.visualMode &&
               vim.inputState.registerName !== "+" && !view.state.readOnly) {
      consume(event);
      pasteWithoutLosingYank(cm);
    } else if (plain && !vim.expectLiteralNext && event.key === "f" && !vim.visualMode &&
               vim.inputState.operator === "yank" && yankCell(this.notebooks, view)) {
      consume(event);
      Vim.handleKey(cm, "<Esc>", "user");
    } else if (plain && !vim.expectLiteralNext && !vim.inputState.operator &&
               !vim.inputState.keyBuffer.length && !vim.visualMode && event.key === "x") {
      vim.inputState.registerName = "_";
    }
  }
}

const editingPlugin = {
  id: "jlab-vim-editing:plugin",
  autoStart: true,
  requires: [IEditorExtensionRegistry, INotebookTracker],
  activate(_app, editors, notebooks) {
    configureVim();
    const editing = ViewPlugin.define(view => new EditingKeys(view, notebooks));
    editors.addExtension({
      name: "jlabVimEditing",
      factory: () => EditorExtensionRegistry.createImmutableExtension([
        EditorState.allowMultipleSelections.of(true), editing,
      ]),
    });
  },
};

const diagnosticsPlugin = {
  id: "jlab-vim-editing:diagnostics-status",
  autoStart: true,
  optional: [IStatusBar, ILabShell, ILSPDocumentConnectionManager, ILSPFeatureManager],
  activate(app, statusBar, shell, connections, features) {
    if (!statusBar) {
      return;
    }
    const command = "lsp:show-diagnostics-panel";
    const button = document.createElement("button");
    button.type = "button";
    const icon = document.createElement("span");
    icon.setAttribute("aria-hidden", "true");
    Object.assign(icon.style, { display: "inline-flex", width: "14px", height: "14px" });
    const label = document.createElement("span");
    label.textContent = "Diagnostics";
    button.append(icon, label);
    const symbols = {
      neutral: '<path d="M5 5h14M5 12h14M5 19h14"/>',
      error: '<circle cx="12" cy="12" r="9"/><path d="m9 9 6 6m0-6-6 6"/>',
      warning: '<path d="m12 3 10 18H2Z"/><path d="M12 9v5m0 3v.01"/>',
      info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6m0-10v.01"/>',
      clean: '<path d="m4 12 5 5L20 6"/>',
    };
    let iconState;
    const setIcon = state => {
      if (state === iconState) {
        return;
      }
      iconState = state;
      icon.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${symbols[state]}</svg>`;
      icon.style.color = state === "error" ? "var(--jp-error-color1)"
        : state === "warning" ? "var(--jp-warn-color1)"
        : "var(--jp-ui-font-color1)";
    };
    setIcon("neutral");
    button.title = "Show LSP diagnostics panel";
    button.setAttribute("aria-label", button.title);
    button.className = "jp-mod-styled jp-mod-accept";
    Object.assign(button.style, {
      background: "transparent",
      color: "var(--jp-ui-font-color1)",
      border: "none",
      padding: "0 6px",
      font: "inherit",
      cursor: "pointer",
      height: "100%",
      display: "inline-flex",
      alignItems: "center",
      gap: "4px",
    });
    const featureId = "@jupyter-lsp/jupyterlab-lsp:diagnostics";
    let adapter = null;
    let renderedCount;
    const refresh = () => {
      const disabled = !app.commands.hasCommand(command) || !app.commands.isEnabled(command);
      if (button.disabled !== disabled) {
        button.disabled = disabled;
      }
      const feature = features?.features.find(candidate => candidate.id === featureId);
      if (!feature || !connections || !shell) {
        return;
      }
      // Keep the source document selected while its diagnostics panel has focus.
      if (shell.currentWidget?.id !== "lsp-diagnostics-panel") {
        adapter = [...connections.adapters.values()].find(candidate =>
          candidate.widget === shell.currentWidget && !candidate.isDisposed
        ) ?? null;
      }
      let count = 0;
      let severity = Infinity;
      if (adapter && !adapter.isDisposed) {
        for (const diagnostics of feature.getDiagnosticsDB(adapter).values()) {
          count += diagnostics.length;
          for (const entry of diagnostics) {
            severity = Math.min(severity, entry.diagnostic?.severity ?? 1);
          }
        }
      }
      setIcon(!adapter || adapter.isDisposed ? "neutral"
        : count === 0 ? "clean"
        : severity === 1 ? "error"
        : severity === 2 ? "warning" : "info");
      if (count !== renderedCount) {
        label.textContent = `Diagnostics (${count})`;
        button.title = `Show LSP diagnostics panel (${count} problems in the active document)`;
        button.setAttribute("aria-label", button.title);
        renderedCount = count;
      }
    };
    button.onclick = () => {
      void app.commands.execute(command).catch(error => {
        console.error("Could not open diagnostics panel", error);
      });
    };
    refresh();
    app.commands.commandChanged.connect(refresh);
    features?.featureRegistered.connect(refresh);
    shell?.currentChanged.connect(refresh);
    // The LSP diagnostics database has no change signal. Read the filtered
    // database periodically so this also works before the panel is opened.
    const timer = setInterval(refresh, 500);
    const item = new Widget({ node: button });
    item.disposed.connect(() => {
      clearInterval(timer);
      app.commands.commandChanged.disconnect(refresh);
      features?.featureRegistered.disconnect(refresh);
      shell?.currentChanged.disconnect(refresh);
      button.onclick = null;
    });
    statusBar.registerStatusItem(diagnosticsPlugin.id, {
      item,
      align: "right",
      rank: 10,
    });
  },
};

export default [editingPlugin, diagnosticsPlugin];

import { desktopBindings } from "./desktop.js";
import { ICommandPalette } from "@jupyterlab/apputils";
import { IDefaultFileBrowser } from "@jupyterlab/filebrowser";
import { INotebookTracker } from "@jupyterlab/notebook";
import { ISettingRegistry, SettingRegistry } from "@jupyterlab/settingregistry";
import { IStatusBar } from "@jupyterlab/statusbar";
import { CommandRegistry } from "@lumino/commands";
import { Selector } from "@lumino/domutils";
import { nativeHints, shortcuts } from "./shortcuts.js";
import { startSession } from "./controller.js";
import { formatAction } from "./format.js";
import { bindings, sequenceHandler } from "./keys.js";
import { modeIndicator, vimState } from "./mode.js";
import { navigation } from "./navigation.js";
import { notebookActions } from "./notebook.js";
import { overlay, reference } from "./overlay.js";
import { discover, runTarget, scope } from "./targets.js";

const id = "jlab-gui-hints:plugin";
const commandId = name => "jlab-gui-hints:" + name;
const typing = "input,textarea,select,[contenteditable=true],[contenteditable=''],[role=textbox],jp-text-field,jp-search,.cm-editor,.jp-Terminal";

export default {
  id,
  autoStart: true,
  requires: [IDefaultFileBrowser, ISettingRegistry],
  optional: [ICommandPalette, INotebookTracker, IStatusBar],
  activate(app, browser, registry, palette, notebooks, statusBar) {
    if (statusBar) modeIndicator(app.shell, browser, notebooks, statusBar);
    let leader = "Space", timeout = 5000;
    const enabled = b => app.commands.isEnabled(commandId(b.name));
    let stop, keys = bindings();
    function hints(focusOnly) {
      stop?.();
      stop = startSession(window, discover(focusOnly, notebooks), overlay, runTarget,
        () => { stop = undefined; });
    }
    let user = [];
    let desktop;
    registry.load("@jupyterlab/shortcuts-extension:shortcuts").then(settings => {
      const update = () => { user = SettingRegistry.reconcileShortcuts([], settings.user.shortcuts ?? []); };
      update();
      settings.changed.connect(update);
    }).catch(console.error);
    function help() {
      const native = shortcuts(app.commands, user, CommandRegistry);
      reference([...keys.filter(enabled), ...(desktop?.rows() ?? []), ...native], 0, actions, true);
    }
    const actions = {
      ...navigation(app, browser, notebooks),
      ...notebookActions(app.shell, notebooks),
      format: formatAction(app, notebooks),
      activate: ["Show Hints to Activate", () => hints(false)],
      focus: ["Show Hints to Focus", () => hints(true)],
      help: ["Show shortcuts", help],
    };
    for (const [name, [label, execute, isEnabled]] of Object.entries(actions)) {
      const command = commandId(name);
      app.commands.addCommand(command, { label, execute, isEnabled });
      palette?.addItem({ command, category: "GUI Hints" });
    }
    const handler = sequenceHandler((target, key) => {
      if (target.closest?.(".cm-content") && !target.closest(".jp-Terminal,input,textarea,select")) {
        if (key !== leader || !vimState(target).idle || scope() !== document.body) return [];
        return keys.filter(b => b.context === "gui" && b.strokes[0] === leader);
      }
      if (target.closest?.(typing) || target.isContentEditable) return [];
      const scoped = scope() !== document.body;
      const explorer = browser.listing.node.contains(target);
      const inNotebook = target.closest?.(".jp-Notebook");
      return keys.filter(b => {
        if (scoped) return b.hint;
        if (b.name === "return") return !inNotebook && b.strokes[0] === key && enabled(b);
        if (b.context === "explorer") return explorer;
        if (b.context === "notebook") return inNotebook && enabled(b);
        return true;
      });
    }, name => {
      const command = commandId(name);
      if (app.commands.isEnabled(command)) void app.commands.execute(command);
    }, (matches, index) => reference(matches.filter(enabled), index, actions), () => timeout);
    const native = nativeHints(app.commands, CommandRegistry, Selector.calculateSpecificity, reference);
    window.addEventListener("keydown", event => {
      if (stop) return;
      if (desktop && (event.ctrlKey || event.metaKey || event.altKey) && scope() === document.body && desktop.keydown(event)) {
        handler.cancel();
        native.cancel();
        return;
      }
      handler.keydown(event);
      if (event.defaultPrevented || event.target.closest?.(typing) || event.target.isContentEditable || scope() !== document.body) {
        native.cancel();
      } else native.keydown(event);
    }, true);
    for (const type of ["blur", "focusout", "pointerdown"]) {
      window.addEventListener(type, handler.cancel, true);
      window.addEventListener(type, native.cancel, true);
    }
    registry.load(id).then(settings => {
      function update() {
        handler.cancel();
        keys = bindings(settings.composite);
        if (navigator.userAgent.includes(" JLabDesktop/1")) {
          desktop = desktopBindings(app.commands, CommandRegistry, settings.composite.desktopShortcuts);
        }
        leader = settings.composite.leader ?? "Space";
        timeout = settings.composite.sequenceTimeout ?? 5000;
      }
      update();
      settings.changed.connect(update);
    }).catch(console.error);
  },
};

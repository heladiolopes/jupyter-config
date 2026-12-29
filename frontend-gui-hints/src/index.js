import { PageConfig, URLExt } from "@jupyterlab/coreutils";
import { IDocumentManager, IRecentsManager } from "@jupyterlab/docmanager";
import { desktopBindings } from "./desktop.js";
import { Clipboard, ICommandPalette, IToolbarWidgetRegistry, Notification } from "@jupyterlab/apputils";
import { IDefaultFileBrowser } from "@jupyterlab/filebrowser";
import { INotebookTracker } from "@jupyterlab/notebook";
import { ISettingRegistry, SettingRegistry } from "@jupyterlab/settingregistry";
import { IStatusBar } from "@jupyterlab/statusbar";
import { CommandToolbarButton, LabIcon, fileIcon, searchIcon } from "@jupyterlab/ui-components";
import { CommandRegistry } from "@lumino/commands";
import { Selector } from "@lumino/domutils";
import { nativeHints, shortcuts } from "./shortcuts.js";
import { startSession } from "./controller.js";
import { formatAction } from "./format.js";
import { browserPickerOpen, installHTMLBrowserOpen } from "./html.js";
import { bindings, sequenceHandler } from "./keys.js";
import { modeIndicator, vimState } from "./mode.js";
import { navigation } from "./navigation.js";
import { notebookActions } from "./notebook.js";
import { overlay, reference } from "./overlay.js";
import { showPicker } from "./picker.js";
import { discover, runTarget, scope } from "./targets.js";

const id = "jlab-gui-hints:plugin";
const commandId = name => "jlab-gui-hints:" + name;
const typing = "input,textarea,select,[contenteditable=true],[contenteditable=''],[role=textbox],jp-text-field,jp-search,.cm-editor,.jp-Terminal";

export default {
  id,
  autoStart: true,
  requires: [IDefaultFileBrowser, ISettingRegistry, IDocumentManager],
  optional: [ICommandPalette, INotebookTracker, IStatusBar, IRecentsManager, IToolbarWidgetRegistry],
  activate(app, browser, registry, documents, palette, notebooks, statusBar, recents, toolbarRegistry) {
    if (statusBar) modeIndicator(app.shell, browser, notebooks, statusBar);
    const contents = app.serviceManager.contents;
    const isDesktop = navigator.userAgent.includes(" JLabDesktop/1");
    const openDesktopHTML = installHTMLBrowserOpen(documents, contents, window.jlabDesktop,
      message => Notification.error(message));
    const openPickerHTML = isDesktop
      ? openDesktopHTML && (path => openDesktopHTML(path))
      : browserPickerOpen(contents, () => window.open("about:blank", "_blank"),
        path => new URL(URLExt.join(PageConfig.getBaseUrl(), "files", URLExt.encodeParts(path)), window.location.href).href);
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
    function currentPath(absolute) {
      const widget = app.shell.currentWidget;
      const path = widget && documents.contextForWidget(widget)?.path;
      if (!path || app.serviceManager.contents.driveName(path)) return;
      if (!absolute) return path;
      const root = PageConfig.getOption("serverRoot");
      if (!/^(\/|[A-Za-z]:\/)/.test(root)) return;
      return root.replace(/\/+$/, "") + "/" + path;
    }
    const copyPath = (label, absolute) => [label, () => {
      const path = currentPath(absolute);
      if (path) Clipboard.copyToSystem(path);
    }, () => !!currentPath(absolute)];
    function renderFileIcon(container, path) {
      const { icon, iconClass } = app.docRegistry.getFileTypeForModel({
        path, type: /\.ipynb$/i.test(path) ? "notebook" : "file",
      });
      LabIcon.resolveElement({
        icon, iconClass, fallback: fileIcon, container, className: "jp-Icon", stylesheet: "listing",
      });
    }
    const runningCellCommand = commandId("runningCell");
    const actions = {
      copyRelativePath: copyPath("Copy Relative File Path", false),
      copyAbsolutePath: copyPath("Copy Absolute File Path", true),
      ...navigation(app, browser, notebooks, documents,
        recent => showPicker(app, browser, documents, recents, recent, renderFileIcon, openPickerHTML)),
      ...notebookActions(app.shell, notebooks, () => app.commands.notifyCommandChanged(runningCellCommand)),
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
    if (notebooks) {
      toolbarRegistry?.addFactory("Notebook", "jlab-gui-hints-running-cell", panel => new CommandToolbarButton({
        commands: app.commands,
        id: runningCellCommand,
        args: { panelId: panel.id },
        icon: searchIcon,
        label: "",
        caption: actions.runningCell[0],
        noFocusOnClick: panel.toolbar.noFocusOnClick,
      }));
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
        if (isDesktop) {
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

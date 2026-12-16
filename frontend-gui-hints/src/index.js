import { ICommandPalette } from "@jupyterlab/apputils";
import { IDefaultFileBrowser } from "@jupyterlab/filebrowser";
import { INotebookTracker } from "@jupyterlab/notebook";
import { ISettingRegistry } from "@jupyterlab/settingregistry";
import { startSession } from "./controller.js";
import { bindings, sequenceHandler } from "./keys.js";
import { navigation } from "./navigation.js";
import { overlay, reference } from "./overlay.js";
import { discover, runTarget, scope } from "./targets.js";

const id = "jlab-gui-hints:plugin";
const commandId = name => "jlab-gui-hints:" + name;
const typing = "input,textarea,select,[contenteditable=true],[contenteditable=''],[role=textbox],jp-text-field,jp-search,.cm-editor,.jp-Terminal";

export default {
  id,
  autoStart: true,
  requires: [IDefaultFileBrowser, ISettingRegistry],
  optional: [ICommandPalette, INotebookTracker],
  activate(app, browser, registry, palette, notebooks) {
    let stop, keys = bindings();
    function hints(focusOnly) {
      stop?.();
      stop = startSession(window, discover(focusOnly, notebooks), overlay, runTarget,
        () => { stop = undefined; });
    }
    const actions = {
      ...navigation(app, browser, notebooks),
      activate: ["Show Hints to Activate", () => hints(false)],
      focus: ["Show Hints to Focus", () => hints(true)],
      help: ["Show shortcuts", () => { reference(keys, 0, actions, true); }],
    };
    for (const [name, [label, execute, isEnabled]] of Object.entries(actions)) {
      const command = commandId(name);
      app.commands.addCommand(command, { label, execute, isEnabled });
      palette?.addItem({ command, category: "GUI Hints" });
    }
    const handler = sequenceHandler(target => {
      if (target.closest?.(typing) || target.isContentEditable) return [];
      const scoped = scope() !== document.body;
      const explorer = browser.listing.node.contains(target);
      return keys.filter(b => scoped ? b.hint : !b.explorer || explorer);
    }, name => {
      const command = commandId(name);
      if (app.commands.isEnabled(command)) void app.commands.execute(command);
    }, (matches, index) => reference(matches.filter(b =>
      app.commands.isEnabled(commandId(b.name))), index, actions));
    window.addEventListener("keydown", event => {
      if (!stop) handler.keydown(event);
    }, true);
    for (const type of ["blur", "focusout", "pointerdown"]) {
      window.addEventListener(type, handler.cancel, true);
    }
    registry.load(id).then(settings => {
      function update() {
        handler.cancel();
        keys = bindings(settings.composite);
      }
      update();
      settings.changed.connect(update);
    }).catch(console.error);
  },
};

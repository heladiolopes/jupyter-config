import { ICommandPalette } from "@jupyterlab/apputils";
import { INotebookTracker } from "@jupyterlab/notebook";
import { startSession } from "./controller.js";
import { overlay } from "./overlay.js";
import { discover, runTarget } from "./targets.js";

export default {
  id: "jlab-gui-hints:plugin",
  autoStart: true,
  optional: [ICommandPalette, INotebookTracker],
  activate(app, palette, notebooks) {
    let stop;
    // Menus and editors can consume keydown before normal binding dispatch.
    // Only intercept the user's current single-stroke hint bindings there.
    window.addEventListener("keydown", event => {
      if (stop || event.defaultPrevented || event.isComposing || event.repeat) return;
      if (!event.target.closest?.(".lm-Menu,.cm-editor")) return;
      const stroke = app.commands.constructor.keystrokeForKeydownEvent(event);
      const binding = app.commands.keyBindings.find(({ command, keys, selector }) =>
        command.startsWith("jlab-gui-hints:") && keys.length === 1 &&
        keys[0] === stroke && event.target.closest(selector));
      if (binding) {
        event.preventDefault();
        event.stopImmediatePropagation();
        void app.commands.execute(binding.command);
      }
    }, true);

    for (const mode of ["activate", "focus"]) {
      const command = "jlab-gui-hints:" + mode;
      app.commands.addCommand(command, {
        label: mode === "focus" ? "Show Hints to Focus" : "Show Hints to Activate",
        execute() {
          stop?.();
          stop = startSession(window, discover(mode === "focus", notebooks), overlay, runTarget,
            () => { stop = undefined; });
        },
      });
      palette?.addItem({ command, category: "GUI Hints" });
    }
  },
};

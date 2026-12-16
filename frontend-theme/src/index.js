import { IThemeManager } from "@jupyterlab/apputils";
import { theme } from "./theme.js";

export default {
  id: "jlab-theme-deep-ocean:plugin",
  autoStart: true,
  requires: [IThemeManager],
  activate(app, manager) {
    manager.register(theme(manager));
  },
};

import { Widget } from "@lumino/widgets";
import { scope } from "./targets.js";

// The editor answers synchronously, keeping Vim internals local to its plugin.
export function vimState(target) {
  const detail = {};
  target.dispatchEvent(new CustomEvent("jlab-vim-query", { bubbles: true, detail }));
  return detail;
}

const colors = {
  "Edit:Normal": "#2563EB", "Edit:Visual": "#7C3AED",
  "Edit:Insert": "#15803D", "Edit:Replace": "#B91C1C",
  Command: "#FBBF24", Explorer: "#22D3EE", Terminal: "#FB923C",
  GUI: "#475569", Edit: "#0F766E",
};

export function modeIndicator(shell, browser, notebooks, statusBar) {
  const item = new Widget();
  const badge = item.node;
  badge.className += " jlab-mode";
  badge.style.cssText = "padding:0 8px;font:bold 12px/22px var(--jp-code-font-family,monospace);white-space:nowrap";
  function context() {
    const target = document.activeElement;
    if (scope() !== document.body) return "GUI";
    if (target.closest(".jp-Terminal")) return "Terminal";
    if (browser.node.contains(target)) return "Explorer";
    const notebook = notebooks?.currentWidget?.content;
    if (notebook?.node.contains(target) && notebook.mode === "command") return "Command";
    if (target.closest(".cm-content")) {
      const { mode } = vimState(target);
      return mode ? "Edit:" + mode : "Edit";
    }
    return "GUI";
  }
  function refresh() {
    const mode = context();
    badge.textContent = mode;
    badge.style.backgroundColor = `var(--jlab-mode-${mode.replace(":", "-")}, ${colors[mode]})`;
    const text = ["Command", "Explorer", "Terminal"].includes(mode) ? "#0F172A" : "#FFF";
    badge.style.color = `var(--jlab-mode-text, ${text})`;
  }
  // Read the settled focus and Vim state after synchronous mode transitions.
  const schedule = () => queueMicrotask(refresh);
  const events = ["focusin", "focusout", "jlab-vim-change"];
  for (const type of events) window.addEventListener(type, schedule, true);
  shell.currentChanged.connect(schedule);
  const watch = panel => panel.content.stateChanged.connect(schedule);
  notebooks?.forEach(watch);
  const added = (_, panel) => watch(panel);
  notebooks?.widgetAdded.connect(added);
  item.disposed.connect(() => {
    for (const type of events) window.removeEventListener(type, schedule, true);
    shell.currentChanged.disconnect(schedule);
    notebooks?.widgetAdded.disconnect(added);
    notebooks?.forEach(panel => panel.content.stateChanged.disconnect(schedule));
  });
  statusBar.registerStatusItem("jlab-gui-hints:mode", { item, align: "left", rank: 0, priority: 1 });
  refresh();
}

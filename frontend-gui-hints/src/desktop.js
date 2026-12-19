const defaults = {
  "notebook:create-new": "Accel N",
  "launcher:create": "Accel T",
  "application:close": "Accel W",
  "filebrowser:open-path": "Accel O",
  "apputils:activate-command-palette": "Accel Shift P",
  "application:activate-next-tab": "Ctrl Tab",
  "application:activate-previous-tab": "Ctrl Shift Tab",
};

export function desktopBindings(commands, registry, overrides = {}) {
  const bindings = new Map();
  for (const [command, fallback] of Object.entries(defaults)) {
    const key = overrides[command] ?? fallback;
    if (!key) continue;
    const [stroke] = registry.normalizeKeys({ keys: [key] });
    if (stroke && /^(Ctrl|Cmd|Alt) /.test(stroke)) bindings.set(stroke, command);
  }
  return {
    rows() {
      return [...bindings].filter(([, command]) => commands.hasCommand(command))
        .map(([key, command]) => ({
          command, context: "desktop", strokes: [registry.formatKeystroke(key)],
          label: commands.label(command) || command,
          selectors: [key === "Ctrl N" ? "Outside editors" : "Workspace and editors"],
        }));
    },
    keydown(event) {
      if (event.defaultPrevented || event.isComposing || !(event.ctrlKey || event.metaKey || event.altKey)) return false;
      const key = registry.keystrokeForKeydownEvent(event);
      const command = bindings.get(key);
      if (!command || !commands.hasCommand(command) || !commands.isEnabled(command)) return false;
      const target = event.target;
      if (target.closest(".jp-Terminal,input,textarea,select,[role=textbox]:not(.cm-content),jp-text-field,jp-search")) return false;
      if (target.closest(".cm-content") ? key === "Ctrl N" : target.isContentEditable) return false;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!event.repeat || key.endsWith(" Tab")) void commands.execute(command).catch(console.error);
      return true;
    },
  };
}

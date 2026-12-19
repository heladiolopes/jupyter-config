export const defaults = {
  activate: ["<leader> f"], focus: ["<leader> F"],
  picker: ["<leader> <leader>"],
  explorer: ["<leader> e"], editor: ["<leader> i"],
  return: ["Escape"], format: ["<leader> c f"], runningCell: ["<leader> c r"],
  palette: ["<leader> p"], path: ["<leader> o"], help: ["<leader> ?"],
  copyRelativePath: ["<leader> y p"], copyAbsolutePath: ["<leader> y P"],
  nextTab: ["g t"], previousTab: ["g T"],
  left: ["<leader> w h"], down: ["<leader> w j"],
  up: ["<leader> w k"], right: ["<leader> w l"],
  cycle: ["<leader> w w"], previous: ["<leader> w p"],
  splitRight: ["<leader> w v"], splitBelow: ["<leader> w s"], close: ["<leader> w q"],
};

const notebook = {
  firstCell: ["g g"], lastCell: ["G"],
};

export const listing = {
  next: ["j"], previousEntry: ["k"], parent: ["h"], open: ["l", "Enter"],
  first: ["g g"], last: ["G"], pageDown: ["Ctrl-d"], pageUp: ["Ctrl-u"],
  filter: ["/"], hidden: ["."], rename: ["r"], file: ["a"], directory: ["A"],
  delete: ["d"], cut: ["x"], paste: ["p"],
};

const repeatable = new Set(["next", "previousEntry", "pageDown", "pageUp"]);

function conflict(a, b) {
  return a.slice(0, b.length).every((key, i) => key === b[i]);
}

export function bindings({ leader = "Space", shortcuts = {} } = {}) {
  const result = [];
  // Install fixed hint sequences first so overrides cannot shadow their prefix.
  for (const [name, keys] of Object.entries({ ...defaults, ...notebook, ...listing })) {
    const hint = name === "activate" || name === "focus";
    const context = Object.hasOwn(listing, name) ? "explorer"
      : Object.hasOwn(notebook, name) ? "notebook" : "gui";
    for (const sequence of hint ? keys : shortcuts[name] ?? keys) {
      const strokes = sequence.trim().split(/\s+/).map(k => k === "<leader>" ? leader : k);
      if (!strokes[0] || (strokes.length === 1 && strokes[0] === "g")) continue;
      if (result.some(b => (b.context === "gui" || b.context === context) && conflict(b.strokes, strokes))) continue;
      result.push({ name, strokes, hint, context });
    }
  }
  return result;
}

export function sequenceHandler(getBindings, execute, show, getTimeout = () => 5000) {
  let pending, index, timeout, delay, layer;
  function cancel() {
    pending = undefined;
    clearTimeout(timeout);
    clearTimeout(delay);
    layer?.remove();
    layer = undefined;
  }
  function keydown(event) {
    if (["Shift", "Control", "Alt", "Meta"].includes(event.key)) return;
    if (event.defaultPrevented || event.isComposing || event.metaKey || event.altKey) return cancel();
    const key = (event.ctrlKey ? "Ctrl-" : "") + (event.key === " " ? "Space" : event.key);
    if (!pending) index = 0;
    const matches = (pending ?? getBindings(event.target, key)).filter(b => b.strokes[index] === key);
    if (!matches.length && !pending) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.repeat && (pending || !repeatable.has(matches[0].name))) return;
    const visible = !!layer;
    cancel();
    if (!matches.length || (index && key === "Escape")) return;
    index++;
    if (matches[0].strokes.length === index) return execute(matches[0].name);
    pending = matches;
    const reveal = () => { layer = show(matches, index); };
    if (visible) reveal();
    else delay = setTimeout(reveal, 300);
    timeout = setTimeout(cancel, getTimeout());
  }
  return { keydown, cancel };
}

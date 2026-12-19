export function neighbor(current, widgets, direction) {
  const horizontal = direction === "left" || direction === "right";
  const forward = direction === "right" || direction === "down";
  const [start, end, low, high] = horizontal
    ? ["left", "right", "top", "bottom"] : ["top", "bottom", "left", "right"];
  const origin = current.node.getBoundingClientRect();
  const candidates = [];
  for (const widget of widgets) {
    if (widget === current || !widget.isVisible || !widget.node.isConnected) continue;
    const rect = widget.node.getBoundingClientRect();
    const gap = forward ? rect[start] - origin[end] : origin[start] - rect[end];
    if (gap < -1) continue;
    const overlap = Math.min(origin[high], rect[high]) - Math.max(origin[low], rect[low]);
    candidates.push({ widget, overlap, distance: Math.hypot(gap, Math.min(overlap, 0)) });
  }
  candidates.sort((a, b) => Number(a.overlap <= 0) - Number(b.overlap <= 0)
    || a.distance - b.distance || b.overlap - a.overlap);
  return candidates[0]?.widget;
}

export function move(browser, motion) {
  const items = Array.from(browser.listing.sortedItems());
  if (!items.length) return;
  if (motion === "first" || motion === "last") {
    browser.clearSelectedItems();
    return motion === "first" ? browser.selectNext() : browser.selectPrevious();
  }
  const down = motion === "next" || motion === "pageDown";
  let steps = 1;
  if (motion.startsWith("page")) {
    const content = browser.listing.contentNode;
    const height = content.querySelector(".jp-DirListing-item")?.offsetHeight;
    if (height) steps = Math.max(1, Math.floor(content.clientHeight / height / 2));
  }
  const selection = Array.from(browser.selectedItems());
  const index = items.findIndex(item => item.path === selection[0]?.path);
  const available = index < 0 ? items.length : down ? items.length - index - 1 : index;
  for (let i = 0; i < Math.min(steps, available); i++) {
    if (down) browser.selectNext();
    else browser.selectPrevious();
  }
}

export function navigation(app, browser, notebooks, documents, openPicker) {
  const { shell, commands } = app;
  const main = () => Array.from(shell.widgets("main"));
  const live = widget => widget && !widget.isDisposed && widget.node.isConnected && main().includes(widget);
  const editor = widget => notebooks?.has(widget) || widget?.content?.editor;
  let previous;
  // Keep recency even when the newest document closes on a non-editor tab.
  const recent = new Set();
  function remember(widget) {
    if (!widget || !(editor(widget) || documents?.contextForWidget(widget))) return;
    if (!recent.delete(widget)) widget.disposed.connect(() => recent.delete(widget));
    recent.add(widget);
  }
  remember(shell.currentWidget);
  shell.currentChanged.connect((_, { oldValue, newValue }) => {
    if (oldValue !== newValue && live(oldValue)) previous = oldValue;
    remember(newValue);
  });
  function focus(widget) {
    if (live(widget)) shell.activateById(widget.id);
  }
  function editTarget() {
    const current = shell.currentWidget;
    if (current && editor(current) && live(current)) return current;
    return [...recent].reverse().find(widget => live(widget) && editor(widget)) ?? main().find(editor);
  }
  function restore(mode) {
    const target = editTarget();
    if (!target) return;
    focus(target);
    if (notebooks?.has(target)) {
      const notebook = target.content;
      notebook.mode = mode;
      if (mode === "edit") notebook.activeCell?.editor?.focus();
      else (notebook.activeCell?.node ?? notebook.node).focus({ preventScroll: true });
    } else target.content.editor.focus();
  }
  const canRestore = () => !!editTarget();
  const native = (label, command) => [label, () => commands.execute(command),
    () => commands.isEnabled(command)];
  function fileAction(label, name, min = 0, max = Infinity) {
    const command = "filebrowser:" + name;
    const enabled = () => {
      const count = Array.from(browser.selectedItems()).length;
      return count >= min && count <= max && commands.isEnabled(command);
    };
    return [label, async () => {
      if (!enabled()) return;
      const listing = browser.listing;
      const restore = listing.node.contains(document.activeElement);
      try {
        await commands.execute(command);
        // Deleting the focused row can blur the listing on its next render.
        if (restore && name === "delete" && !browser.isDisposed) {
          await browser.model.refresh();
          await new Promise(requestAnimationFrame);
        }
      } finally {
        // Inline renaming and dialogs own focus until they finish.
        if (restore && document.activeElement === document.body && browser.isVisible) listing.node.focus();
      }
    }, enabled];
  }
  const direction = (side, label) => {
    const target = () => shell.currentWidget && neighbor(shell.currentWidget, main(), side);
    return ["Focus " + label, () => focus(target()), () => !!target()];
  };
  const canSplit = () => !!shell.currentWidget && commands.hasCommand("application:split-tab") &&
    shell.getMainAreaTabBar?.(shell.currentWidget)?.titles.length > 1;
  const split = side => [side === "right" ? "Split right" : "Split below", () => {
    if (canSplit()) return commands.execute("application:split-tab", {
      id: shell.currentWidget.id, direction: side,
    });
  }, canSplit];
  const motion = (label, name) => [label, () => move(browser, name)];
  return {
    picker: ["Open File Picker", () => openPicker(recent)],
    explorer: ["Focus file explorer", () => {
      shell.activateById(browser.id);
      // Activating the listing resets selection to its last keyboard cursor.
      const selected = browser.listing.node.querySelector(".jp-DirListing-item.jp-mod-selected .jp-DirListing-itemText");
      if (selected) {
        selected.tabIndex = 0;
        selected.focus();
        selected.scrollIntoView({ block: "nearest" });
      } else browser.listing.activate();
    }],
    editor: ["Focus editor", () => restore("edit"), canRestore],
    return: ["Return to editor or notebook command mode", () => restore("command"), canRestore],
    palette: native("Open command palette", "apputils:activate-command-palette"),
    path: native("Open path", "filebrowser:open-path"),
    nextTab: native("Next tab", "application:activate-next-tab"),
    previousTab: native("Previous tab", "application:activate-previous-tab"),
    cycle: native("Cycle panels", "application:activate-next-tab-bar"),
    previous: ["Previous panel", () => focus(previous), () => !!live(previous) && previous !== shell.currentWidget],
    left: direction("left", "left"), right: direction("right", "right"),
    down: direction("down", "below"), up: direction("up", "above"),
    splitRight: split("right"), splitBelow: split("bottom"),
    close: native("Close tab", "application:close"),
    next: motion("Next entry", "next"), previousEntry: motion("Previous entry", "previousEntry"),
    first: motion("First entry", "first"), last: motion("Last entry", "last"),
    pageDown: motion("Half page down", "pageDown"), pageUp: motion("Half page up", "pageUp"),
    parent: native("Parent directory", "filebrowser:go-up"),
    open: ["Open selection", () => {
      // After cd the listing focuses its first row without selecting it.
      if (browser.selectedItems().next().done) move(browser, "first");
      if (!browser.selectedItems().next().done) return commands.execute("filebrowser:open");
    }],
    filter: ["Focus file filter", () => { browser.showFileFilter = true; }],
    hidden: native("Toggle hidden files", "filebrowser:toggle-hidden-files"),
    rename: fileAction("Rename entry", "rename", 1, 1),
    file: fileAction("Create file", "create-new-file"),
    directory: fileAction("Create directory", "create-new-directory"),
    delete: fileAction("Delete selection", "delete", 1),
    cut: fileAction("Cut selection", "cut", 1),
    paste: fileAction("Paste here", "paste"),
  };
}

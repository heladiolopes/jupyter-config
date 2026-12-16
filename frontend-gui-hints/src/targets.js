// Lumino only requests a close when the event targets the icon inside a closable tab.
const tabClose = ".lm-TabBar-tab.lm-mod-closable .lm-TabBar-tabCloseIcon";
const widgets = tabClose + ",.lm-TabBar-tab,.lm-MenuBar-item,.lm-Menu-item,.jp-DirListing-item";
const controls = [
  ".jp-BreadCrumbs-home", ".jp-BreadCrumbs-preferred", ".jp-BreadCrumbs-item",
  ".jp-BreadCrumbs-ellipsis", ".jp-BreadCrumbs:not(.jp-mod-editMode)",
  "a[href]", "button", "input", "select", "textarea", "summary",
  '[role="button"]', '[role="checkbox"]', '[role="switch"]', '[role="tab"]',
  '[role="menuitem"]', '[role="link"]', "jp-button",
].join(",");
const disabled = ':disabled,[aria-disabled="true"],[aria-hidden="true"],[inert],.lm-mod-disabled,.lm-mod-hidden';

export function scope() {
  return [...document.querySelectorAll('.lm-Menu:not(.lm-mod-hidden),dialog[open],[aria-modal="true"],.jp-Dialog')]
    .filter(node => node.getClientRects().length).at(-1) || document.body;
}

export function visibleRect(node) {
  if (!node.isConnected || node.closest(disabled)) return;
  if (node.checkVisibility && !node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return;
  const rect = node.getBoundingClientRect();
  const left = Math.max(0, rect.left), right = Math.min(innerWidth, rect.right);
  const top = Math.max(0, rect.top), bottom = Math.min(innerHeight, rect.bottom);
  if (right <= left || bottom <= top) return;
  for (const y of [top + Math.min(5, (bottom - top) / 2), (top + bottom) / 2, bottom - 2]) {
    for (const x of [left + Math.min(5, (right - left) / 2), (left + right) / 2]) {
      if (node.contains(document.elementFromPoint(x, y))) return { left, top: Math.max(top, y - 5) };
    }
  }
}

export function discover(focusOnly, notebooks) {
  const root = scope();
  const targets = [];
  const seen = new Set();
  for (const item of root.querySelectorAll(controls + "," + widgets + ",.jp-Notebook .jp-Cell")) {
    const node = item.closest(widgets) || item.closest("jp-button") || item;
    if (seen.has(node) || node.matches(".lm-Menu-item[data-type=separator]")) continue;
    seen.add(node);
    if (focusOnly && !node.matches("a[href],button,input,select,textarea,summary,[tabindex],jp-button")) continue;
    const rect = visibleRect(node);
    if (!rect) continue;
    if (node.matches(".jp-BreadCrumbs:not(.jp-mod-editMode)")) {
      // Keep the editable area label clear of the home and path labels.
      rect.left = Math.max(rect.left, node.getBoundingClientRect().right - 20);
    }
    let activate = () => node.click();
    if (focusOnly || node.matches("textarea,select,input:not([type=checkbox],[type=radio],[type=button],[type=submit])")) {
      activate = () => node.focus();
    } else if (node.matches(".jp-ToolbarButtonComponent")) {
      // Toolbar buttons may use either mousedown or click, but all handle Enter.
      activate = () => node.dispatchEvent(new KeyboardEvent("keydown", {
        key: "Enter", code: "Enter", bubbles: true, cancelable: true,
      }));
    } else if (node.matches(".jp-Cell")) {
      const panel = notebooks?.find(panel => panel.content.node.contains(node));
      if (!panel) continue;
      const notebook = panel.content;
      const cell = notebook.widgets.find(widget => widget.node === node);
      if (!cell) continue;
      activate = () => {
        const index = notebook.widgets.indexOf(cell);
        if (index < 0) return;
        notebook.mode = "command";
        notebook.deselectAll();
        notebook.activeCellIndex = index;
        notebook.node.focus();
      };
    } else if (node.matches(widgets)) {
      activate = () => mouseAction(node);
    }
    targets.push({ node, rect, activate, isClose: node.matches(tabClose) });
  }
  return targets.sort((a, b) => a.rect.top - b.rect.top || a.rect.left - b.rect.left);
}

// Lumino tabs and menus handle mouse down/up rather than click.
function mouseAction(node) {
  const { left, top, width, height } = node.getBoundingClientRect();
  const init = { bubbles: true, cancelable: true, view: window,
    clientX: left + width / 2, clientY: top + height / 2 };
  const send = type => node.dispatchEvent(new MouseEvent(type, init));
  // Recent Lumino versions use pointer events, older ones use mouse events.
  const pointer = type => node.dispatchEvent(new PointerEvent(type, { ...init, pointerType: "mouse", isPrimary: true }));
  if (node.matches(".lm-Menu-item")) {
    pointer("pointermove");
    send("mousemove");
  }
  pointer("pointerdown");
  send("mousedown");
  pointer("pointerup");
  send("mouseup");
  if (node.matches(".jp-DirListing-item")) send("dblclick");
}

export function runTarget({ node, activate }) {
  if (scope().contains(node) && visibleRect(node)) activate();
}

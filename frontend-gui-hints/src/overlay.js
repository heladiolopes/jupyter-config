export function overlay(targets) {
  const layer = document.createElement("div");
  layer.className = "jlab-gui-hints";
  layer.setAttribute("aria-hidden", "true");
  layer.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none;overflow:hidden";
  const occupied = [];
  const badges = targets.map(({ rect, label, isClose }) => {
    const badge = document.createElement("span");
    const width = 10 + 8 * label.length;
    // Keep the × visible and avoid the next tab’s activation hint.
    const left = isClose ? rect.left - width - 2 : rect.left;
    const x = Math.max(0, Math.min(innerWidth - width, left));
    const y = Math.max(0, Math.min(innerHeight - 18, rect.top));
    let top = y;
    for (const offset of [0, 19, -19, 38, -38]) {
      const pos = y + offset;
      if (pos >= 0 && pos + 18 <= innerHeight && !occupied.some(b =>
        Math.abs(pos - b.top) < 18 && x < b.right && x + width > b.left)) {
        top = pos;
        break;
      }
    }
    occupied.push({ top, left: x, right: x + width });
    badge.style.cssText = `position:absolute;left:${x}px;top:${top}px;width:${width}px;
      box-sizing:border-box;text-align:center;background:var(--jlab-hint-key,#ffe56b);color:var(--jlab-hint-ink,#201b10);
      border:1px solid var(--jlab-hint-match,#765700);border-radius:4px;box-shadow:0 1px 3px #0006;
      font:bold 12px/16px var(--jp-code-font-family,monospace);text-transform:uppercase`;
    const matched = document.createElement("span");
    matched.style.color = "var(--jlab-hint-match,#945109)";
    badge.append(matched, document.createTextNode(label));
    layer.append(badge);
    return badge;
  });
  (document.querySelector("dialog:modal") || document.body).append(layer);
  return {
    filter(prefix) {
      badges.forEach((badge, i) => {
        const { label } = targets[i];
        badge.hidden = !label.startsWith(prefix);
        badge.firstChild.textContent = prefix;
        badge.lastChild.data = label.slice(prefix.length);
      });
    },
    remove: () => layer.remove(),
  };
}

export function continuations(bindings, index) {
  const rows = new Map();
  for (const { name, strokes } of bindings) {
    const key = strokes[index];
    if (strokes.length === index + 1) rows.set(key, { key, name });
    else {
      if (!rows.has(key)) rows.set(key, { key, names: [] });
      rows.get(key).names.push(name);
    }
  }
  return [...rows.values()];
}

const windows = new Set(["left", "right", "up", "down", "cycle", "previous", "splitRight", "splitBelow", "close"]);

const groups = {
  desktop: "Desktop shortcuts",
  gui: "GUI navigation", notebook: "Notebook Command mode", explorer: "File explorer",
  user: "User shortcuts", jupyter: "JupyterLab shortcuts",
};

export function reference(bindings, index, actions, modal = false) {
  if (!bindings.length) return;
  const layer = document.createElement(modal ? "dialog" : "div");
  layer.className = "jlab-navigation";
  layer.style.cssText = `position:fixed;z-index:2147483647;bottom:32px;right:16px;
    padding:14px 18px;background:var(--jlab-hint-panel,#0b1226);color:var(--jlab-hint-text,white);box-sizing:border-box;
    font:14px/1.5 var(--jp-ui-font-family,sans-serif);box-shadow:0 10px 36px #000a;
    width:min(${modal ? 560 : 320}px,calc(100vw - 32px));max-height:80vh;
    overflow:auto;border:2px solid var(--jlab-hint-accent,#67e8f9);border-radius:0`;
  function add(tag, text, style, parent = layer) {
    const element = document.createElement(tag);
    element.style.cssText = style;
    element.textContent = text;
    parent.append(element);
    return element;
  }
  const header = add("div", "", "display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px");
  let search;
  if (modal) {
    add("strong", "SHORTCUTS", "letter-spacing:1px", header);
    const close = add("button", "Close (Esc)", "background:var(--jlab-hint-accent,#67e8f9);color:var(--jlab-hint-panel,#0b1226);border:none;border-radius:0;padding:5px", header);
    search = add("input", "", "width:100%;box-sizing:border-box;padding:6px 8px;background:inherit;color:inherit;border:1px solid currentColor;font:inherit");
    search.type = "text";
    search.placeholder = "Search keys, commands or contexts";
    search.setAttribute("aria-label", search.placeholder);
    search.autofocus = true;
    close.onclick = () => layer.close();
    layer.onclose = () => layer.remove();
  } else {
    layer.style.pointerEvents = "none";
    add("strong", bindings[0].strokes.slice(0, index).join(" "), "color:var(--jlab-hint-accent,#67e8f9);overflow-wrap:anywhere", header);
  }
  const rows = modal || !actions
    ? bindings.map(b => ({ ...b, key: b.strokes.slice(index).join(" ") }))
    : continuations(bindings, index);
  const sections = [];
  let group;
  for (const { name, names, key, context, label, command, selectors } of rows) {
    if (modal && group !== context) {
      group = context;
      const heading = add("strong", groups[group], "display:block;margin-top:12px;color:var(--jlab-hint-group,#d8b4fe)");
      sections.push({ heading, rows: [] });
    }
    const row = add("div", "", "display:flex;align-items:center;gap:14px;margin:6px 0;overflow-wrap:anywhere");
    add("kbd", key, `min-width:${modal ? "7em" : "1.4em"};padding:2px 5px;text-align:center;
      background:var(--jlab-hint-key,#fde047);color:var(--jlab-hint-ink,#101729);border-radius:0;font:bold 14px/19px var(--jp-code-font-family,monospace)`, row);
    if (names) {
      const label = names.every(n => windows.has(n)) ? "Windows"
        : names.every(n => n === "format" || n === "runningCell") ? "Code" : "More";
      add("strong", "+ " + label, "color:var(--jlab-hint-group,#d8b4fe)", row);
    } else add("span", label ?? actions[name][0], "color:var(--jlab-hint-text,white)", row);
    if (modal) {
      if (command) row.title = [command, ...selectors].join("\n");
      const text = [groups[group], key, label ?? actions[name][0], row.title].join(" ").toLowerCase();
      sections.at(-1).rows.push({ row, text });
    }
  }
  if (search) {
    const empty = add("p", "No matching shortcuts", "display:none");
    search.oninput = () => {
      const query = search.value.toLowerCase().trim();
      let any = false;
      for (const { heading, rows } of sections) {
        let visible = false;
        for (const { row, text } of rows) {
          const match = text.includes(query);
          row.style.display = match ? "flex" : "none";
          if (match) visible = true;
        }
        if (visible) any = true;
        heading.style.display = visible ? "block" : "none";
      }
      empty.style.display = any ? "none" : "block";
      layer.scrollTop = 0;
    };
  }
  (document.querySelector("dialog:modal") || document.body).append(layer);
  if (modal) layer.showModal();
  return layer;
}

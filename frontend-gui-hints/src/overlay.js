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
      box-sizing:border-box;text-align:center;background:#ffe56b;color:#201b10;
      border:1px solid #765700;border-radius:4px;box-shadow:0 1px 3px #0006;
      font:bold 12px/16px var(--jp-code-font-family,monospace);text-transform:uppercase`;
    const matched = document.createElement("span");
    matched.style.color = "#945109";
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

export function reference(bindings, index, actions, modal = false) {
  const layer = document.createElement(modal ? "dialog" : "div");
  layer.className = "jlab-navigation";
  layer.style.cssText = `position:fixed;z-index:2147483647;bottom:20px;right:20px;
    padding:16px;background:var(--jp-layout-color1);color:var(--jp-ui-font-color1);
    font:14px/1.6 var(--jp-ui-font-family);box-shadow:0 4px 20px #0005;
    max-height:75vh;overflow:auto;border:1px solid var(--jp-border-color1);border-radius:6px`;
  if (modal) {
    const close = document.createElement("button");
    close.textContent = "Close (Esc)";
    close.onclick = () => layer.close();
    layer.append(close);
    layer.onclose = () => layer.remove();
  } else layer.style.pointerEvents = "none";
  let group;
  for (const { name, strokes, explorer } of bindings) {
    if (modal && group !== explorer) {
      group = explorer;
      const header = document.createElement("strong");
      header.style.display = "block";
      header.textContent = group ? "File explorer" : "GUI navigation";
      layer.append(header);
    }
    const row = document.createElement("div");
    const key = document.createElement("kbd");
    key.style.cssText = "display:inline-block;min-width:9em;font-weight:bold";
    key.textContent = strokes.slice(index).join(" ");
    row.append(key, actions[name][0]);
    layer.append(row);
  }
  (document.querySelector("dialog:modal") || document.body).append(layer);
  if (modal) layer.showModal();
  return layer;
}

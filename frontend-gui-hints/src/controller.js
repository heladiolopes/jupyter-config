import { labels } from "./hints.js";

export function startSession(host, targets, render, run, onStop) {
  if (!targets.length) return;
  const codes = labels(targets.length);
  targets.forEach((target, i) => { target.label = codes[i]; });
  const layer = render(targets);
  const listeners = new AbortController();
  let prefix = "";
  function stop() {
    listeners.abort();
    layer.remove();
    onStop?.();
  }
  function keydown(event) {
    const { key } = event;
    if (["Shift", "Alt", "Control", "Meta"].includes(key)) return;
    if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey) {
      stop();
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.repeat) return;
    if (key === "Escape") return stop();
    prefix = key === "Backspace" ? prefix.slice(0, -1) : prefix + key.toLowerCase();
    const match = targets.find(t => t.label.startsWith(prefix));
    if (!match) return stop();
    if (match.label === prefix) {
      stop();
      run(match);
    } else {
      layer.filter(prefix);
    }
  }
  const options = { capture: true, signal: listeners.signal };
  host.addEventListener("keydown", keydown, options);
  for (const type of ["pointerdown", "scroll", "resize"]) {
    host.addEventListener(type, stop, options);
  }
  host.addEventListener("blur", stop, { signal: listeners.signal });
  return stop;
}

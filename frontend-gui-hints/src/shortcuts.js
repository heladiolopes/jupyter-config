function describe(commands, registry, { keys, command, args }) {
  return {
    strokes: keys.map(key => registry.formatKeystroke(key)),
    label: commands.label(command, args) || command,
  };
}

// Use the live registry for effective bindings. Settings only identify which
// rows were supplied by the user, including platform-specific overrides.
export function shortcuts(commands, user, registry) {
  const id = binding => JSON.stringify([binding.command, binding.selector, registry.normalizeKeys(binding)]);
  const custom = new Set(user.filter(b => !b.disabled && b.keys?.length).map(id));
  const rows = new Map();
  for (const binding of commands.keyBindings) {
    const { command, keys, args, selector } = binding;
    if (!keys.length || !commands.hasCommand(command)) continue;
    const context = custom.has(id(binding)) ? "user" : "jupyter";
    const key = JSON.stringify([context, command, keys, args]);
    const row = rows.get(key);
    if (row) row.selectors.add(selector);
    else rows.set(key, {
      ...describe(commands, registry, binding), context, command, selectors: new Set([selector]),
    });
  }
  return [...rows.values()].sort((a, b) => a.context === b.context
    ? a.label.localeCompare(b.label) : a.context === "user" ? -1 : 1);
}

// Lumino resolves equal chords by nearest ancestor, then selector specificity,
// then registration order. Do this before filtering disabled commands.
export function matchesForPrefix(commands, target, prefix, specificity) {
  const matches = new Map();
  for (const binding of commands.keyBindings) {
    const { keys, selector } = binding;
    if (keys.length <= prefix.length || !prefix.every((key, i) => keys[i] === key)) continue;
    let distance = 0;
    for (let node = target; node && !node.hasAttribute("data-lm-suppress-shortcuts"); node = node.parentElement) {
      if (node.matches(selector)) {
        const id = JSON.stringify(keys);
        const old = matches.get(id);
        if (!old || distance < old.distance ||
            (distance === old.distance && specificity(selector) >= specificity(old.binding.selector))) {
          matches.set(id, { distance, binding });
        }
        break;
      }
      distance++;
    }
  }
  return [...matches.values()].map(m => m.binding).filter(b => commands.isEnabled(b.command, b.args));
}

// Observe native chords without preventing, replaying or executing events.
export function nativeHints(commands, registry, specificity, show) {
  let prefix = [], delay, timeout, layer;
  function cancel() {
    clearTimeout(delay);
    clearTimeout(timeout);
    layer?.remove();
    layer = undefined;
    prefix = [];
  }
  function keydown(event) {
    if (registry.isModifierKeyPressed(event)) return;
    if (event.defaultPrevented || event.isComposing || !event.isTrusted) return cancel();
    const key = registry.keystrokeForKeydownEvent(event);
    const next = [...prefix, key];
    const visible = !!layer;
    cancel();
    if (!key) return;
    const matches = matchesForPrefix(commands, event.target, next, specificity);
    if (!matches.length) return;
    prefix = next;
    function reveal() {
      const rows = matches.map(binding => describe(commands, registry, binding));
      layer = show(rows, next.length);
    }
    if (visible) reveal();
    else delay = setTimeout(reveal, 300);
    // Lumino's native chord timeout is independent of GUI Hints settings.
    timeout = setTimeout(cancel, 1000);
  }
  return { cancel, keydown };
}

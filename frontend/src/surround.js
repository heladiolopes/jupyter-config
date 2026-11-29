const brackets = new Map([
  ["(", ["(", ")"]], [")", ["(", ")"]],
  ["[", ["[", "]"]], ["]", ["[", "]"]],
  ["{", ["{", "}"]], ["}", ["{", "}"]],
  ["<", ["<", ">"]], [">", ["<", ">"]],
]);
const quotes = new Set(["'", '"', "`"]);
const wordCharacter = /[\p{L}\p{N}_]/u;

function pair(key) {
  const bracket = brackets.get(key);
  if (bracket) {
    const [left, right] = bracket;
    return { left, right, spaced: key === left };
  }
  return quotes.has(key) ? { left: key, right: key, spaced: false } : null;
}

// Bracket pairs close in stack order, so the first enclosing closing
// delimiter identifies the innermost matching pair.
function enclosing(text, cursor, { left, right }) {
  const open = [];
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quote) {
      if (char === "\\") {
        i++;
      } else if (char === "\n" && quote.char !== "`") {
        quote = null;
      } else if (char === quote.char) {
        if (left === right && char === left && quote.start <= cursor && cursor <= i) {
          return { from: quote.start, to: i + 1 };
        }
        quote = null;
      }
    } else if (quotes.has(char)) {
      if (char === "'" && wordCharacter.test(text[i - 1] ?? "") &&
          wordCharacter.test(text[i + 1] ?? "")) {
        continue;
      }
      quote = { char, start: i };
    } else if (char === left) {
      open.push(i);
    } else if (char === right && open.length) {
      const from = open.pop();
      if (from <= cursor && cursor <= i) {
        return { from, to: i + 1 };
      }
    }
  }
  return null;
}

function wrap(text, target) {
  const space = target.spaced ? " " : "";
  return target.left + space + text + space + target.right;
}

export function editSurround(view, pending, key) {
  const chosen = pair(key);
  if (!chosen || view.state.readOnly || view.state.doc !== pending.doc) {
    return;
  }
  const { state } = view;
  if (pending.kind === "add") {
    const changes = pending.ranges.map(({ from, to }) => ({
      from, to, insert: wrap(state.sliceDoc(from, to), chosen),
    }));
    view.dispatch({ changes, userEvent: "input" });
    return;
  }

  const found = pending.found ?? enclosing(state.doc.toString(), pending.cursor, chosen);
  if (!found) {
    return;
  }
  if (pending.kind === "replace" && !pending.found) {
    return { ...pending, found, original: chosen };
  }
  const original = pending.original ?? chosen;
  let inner = state.sliceDoc(found.from + 1, found.to - 1);
  if (original.spaced) {
    inner = inner.replace(/^[ \t]+|[ \t]+$/g, "");
  }
  view.dispatch({
    changes: { ...found, insert: pending.kind === "delete" ? inner : wrap(inner, chosen) },
    selection: { anchor: found.from },
    userEvent: "input",
  });
}

const test = require("node:test");
const assert = require("node:assert/strict");

async function session() {
  const { startSession } = await import("../src/controller.js");
  const host = new EventTarget();
  const calls = [];
  const targets = Array.from({ length: 10 }, () => ({}));
  startSession(host, targets, () => ({
    filter: prefix => calls.push(prefix),
    remove: () => calls.push("removed"),
  }), target => calls.push(target.label));
  function key(key) {
    return host.dispatchEvent(Object.assign(new Event("keydown", { cancelable: true }), { key }));
  }
  return { host, calls, key };
}

test("filters, backtracks and cleans up before activation", async () => {
  const { calls, key } = await session();
  for (const letter of ["l", "Backspace", "l", "a"]) assert.equal(key(letter), false);
  assert.deepEqual(calls, ["l", "", "l", "removed", "la"]);
  assert.equal(key("l"), true);
});

test("invalid sequences and interrupted sessions never activate", async () => {
  for (const action of ["Escape", "z", "pointerdown", "scroll", "resize", "blur"]) {
    const { host, calls, key } = await session();
    key("l");
    if (["Escape", "z"].includes(action)) key(action);
    else host.dispatchEvent(new Event(action));
    assert.equal(key("a"), true);
    assert.deepEqual(calls, ["l", "removed"]);
  }
});

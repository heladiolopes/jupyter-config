const test = require("node:test");
const assert = require("node:assert/strict");

test("labels are deterministic and prefix-free across length boundaries", async () => {
  const { labels } = await import("../src/hints.js");
  for (const count of [0, 1, 9, 10, 81, 82, 1000]) {
    const list = labels(count);
    assert.equal(list.length, count);
    assert.deepEqual(list, labels(count));
    list.sort().forEach((code, i) => {
      assert.match(code, /^[asdfghjkl]+$/);
      assert.ok(!list[i + 1]?.startsWith(code));
    });
  }
});

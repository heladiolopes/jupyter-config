const { test } = require("node:test");
const assert = require("node:assert/strict");

test("Deep Ocean loads the dark base before its overrides on each switch", async () => {
  const { theme } = await import("../src/theme.js");
  const links = [];
  const ocean = theme({ loadCSS: async path => { links.push(path); } });
  assert.equal(ocean.name, "Material Deep Ocean");
  assert.equal(ocean.isLight, false);
  assert.equal(ocean.themeScrollbars, true);
  for (let i = 0; i < 2; i++) {
    await ocean.load();
    assert.deepEqual(links.splice(0), [
      "@jupyterlab/theme-dark-extension/index.css",
      "jlab-theme-deep-ocean/index.css",
    ]);
    await ocean.unload();
  }
});

test("syntax colors stay readable on the editor, active line and selection", () => {
  const css = require("node:fs").readFileSync(require.resolve("../src/index.css"), "utf8");
  const palette = new Map([...css.matchAll(/--ocean-([\w-]+): #([\da-f]{6});/gi)]
    .map(([, name, hex]) => [name, hex]));
  function luminance(name) {
    const channels = palette.get(name).match(/../g).map(pair => {
      const c = parseInt(pair, 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
  }
  for (const fg of ["text", "muted", "link", "green", "cyan", "purple", "gold", "red"]) {
    for (const bg of ["base", "surface", "overlay"]) {
      const ratio = (luminance(fg) + 0.05) / (luminance(bg) + 0.05);
      assert.ok(ratio >= 4.5, `${fg} on ${bg}: ${ratio}`);
    }
  }
});

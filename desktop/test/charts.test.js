import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const adapter = readFileSync(new URL('../charts/adapter.js', import.meta.url), 'utf8');

test('the offline chart adapter respects the HTML renderer and reports a missing bundle', async () => {
  class Node {
    replaceChild(replacement) { return replacement; }
  }
  class Element extends Node {}
  class HTMLScriptElement extends Element {
    getAttribute() { return null; }
    hasAttribute() { return false; }
  }
  const chart = {
    id: 'altair-viz-fixture',
    setAttribute(name, value) { this[name] = value; },
  };
  const source = `
  (function(spec, embedOpt){
    const paths = {"vega-lite": "https://cdn.jsdelivr.net/npm/vega-lite@6.4.1?noext"};
    vegaEmbed(outputDiv, spec, embedOpt);
  })({"$schema":"https://vega.github.io/schema/vega-lite/v6.4.1.json"}, {});
  `;
  const parent = new Element();
  parent.closest = () => null;
  const original = Object.assign(new HTMLScriptElement(), {
    textContent: source, parentNode: parent, previousElementSibling: chart,
  });
  const clone = () => Object.assign(new HTMLScriptElement(), { textContent: source });
  runInNewContext(adapter, { Node, Element, HTMLScriptElement, runtimes: {} });

  const outsideRenderer = parent.replaceChild(clone(), original);
  assert.equal(outsideRenderer.textContent, source);
  assert.equal(outsideRenderer.jlabRenderChart, undefined);
  assert.equal(chart.textContent, undefined);

  parent.closest = () => parent;
  const trustedReplacement = parent.replaceChild(clone(), original);
  assert.equal(trustedReplacement.textContent, 'document.currentScript.jlabRenderChart();');
  assert.equal(chart.textContent, undefined);
  await trustedReplacement.jlabRenderChart();
  assert.match(chart.textContent, /bundled chart runtime is unavailable/);
  assert.equal(chart.role, 'status');
});

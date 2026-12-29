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
  runInNewContext(adapter, { Node, Element, HTMLScriptElement, runtimes: {}, catalog: [], URL, window: {}, externalCharts: false });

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

test('only a matching three-script Altair declaration selects the approved runtime', async () => {
  class Node {
    replaceChild(replacement) { return replacement; }
  }
  class Element extends Node {}
  class HTMLScriptElement extends Element {
    getAttribute() { return null; }
    hasAttribute() { return false; }
  }
  const vega = 'https://cdn.jsdelivr.net/npm/vega@6?noext';
  const lite = 'https://cdn.jsdelivr.net/npm/vega-lite@6.4.1?noext';
  const embed = 'https://cdn.jsdelivr.net/npm/vega-embed@7?noext';
  const id = 'altair-test';
  const selected = [];
  const reports = [];
  const runtime = name => () => ({
    vega: {loader: () => ({})},
    vegaEmbed: () => selected.push(name),
  });
  runInNewContext(adapter, {
    Node, Element, HTMLScriptElement, URL, externalCharts: false,
    catalog: [{id, requests: [vega, lite, embed]}],
    runtimes: {[id]: runtime('approved'), vega6: runtime('bundled')},
    window: {webkit: {messageHandlers: {chartScripts: {
      async postMessage(message) { reports.push(message); },
    }}}},
  });
  const parent = new Element();
  const chart = {id: 'altair-viz-fixture'};
  function render(embedURL) {
    const textContent = `
    (function(spec, embedOpt){
      const paths = {
        "vega": "${vega}",
        "vega-lib": "https://cdn.jsdelivr.net/npm/vega-lib?noext",
        "vega-lite": "${lite}",
        "vega-embed": "${embedURL}",
      };
      vegaEmbed(outputDiv, spec, embedOpt);
    })({"$schema":"https://vega.github.io/schema/vega-lite/v6.4.1.json"}, {});
    `;
    const original = Object.assign(new HTMLScriptElement(), {
      textContent, parentNode: parent, previousElementSibling: chart,
    });
    return parent.replaceChild(Object.assign(new HTMLScriptElement(), {textContent}), original);
  }
  parent.closest = () => null;
  assert.equal(render(embed).jlabRenderChart, undefined);
  assert.deepEqual(reports, []);
  parent.closest = () => parent;
  await render(embed).jlabRenderChart();
  await render(embed).jlabRenderChart();
  await render('https://name:password@cdn.jsdelivr.net/npm/vega-embed@7?secret#hidden').jlabRenderChart();
  assert.deepEqual(selected, ['approved', 'approved', 'bundled']);
  assert.deepEqual(reports.map(report => report.id), [id, '']);
  assert.equal(reports[1].urls[2], 'https://cdn.jsdelivr.net/npm/vega-embed@7');
});

test('direct Plotly waits for its browser script and preserves the figure integrity attribute', async () => {
  class Node {
    replaceChild(replacement) { return replacement; }
  }
  class Element extends Node {}
  class HTMLScriptElement extends Element {
    constructor(attributes, textContent = '') {
      super();
      this.attributes = attributes;
      this.textContent = textContent;
    }
    getAttribute(name) { return this.attributes[name] ?? null; }
    hasAttribute(name) { return this.getAttribute(name) !== null; }
    remove() {}
  }
  const deployed = [];
  const window = {Plotly: {version: 'previous'}};
  const document = {
    createElement: () => new HTMLScriptElement({}),
    head: {appendChild: script => deployed.push(script)},
  };
  runInNewContext(adapter, {
    Node, Element, HTMLScriptElement, URL, externalCharts: true,
    catalog: [], runtimes: {}, document, window,
  });
  const parent = new Element();
  parent.closest = () => parent;
  const chart = {id: 'plot'};
  function figure(version, integrity) {
    const attributes = {src: 'https://cdn.plot.ly/plotly-' + version + '.min.js', integrity};
    const cdn = new HTMLScriptElement(attributes);
    cdn.parentNode = parent;
    parent.querySelector = selector => selector.startsWith('div') ? chart : cdn;
    const inert = parent.replaceChild(new HTMLScriptElement(attributes), cdn);
    assert.equal(inert.type, 'application/json');

    const source = 'Plotly.newPlot("plot", [])';
    const original = new HTMLScriptElement({}, source);
    original.parentNode = parent;
    const clone = parent.replaceChild(new HTMLScriptElement({}, source), original);
    return clone.jlabPlotly();
  }

  const first = figure('3.7.0', 'sha256-original');
  const repeated = figure('3.7.0', 'sha256-original');
  const second = figure('4.4.0', null);
  await Promise.resolve();
  assert.equal(deployed.length, 1);
  assert.equal(deployed[0].src, 'https://cdn.plot.ly/plotly-3.7.0.min.js');
  assert.equal(deployed[0].crossOrigin, 'anonymous');
  assert.equal(deployed[0].integrity, 'sha256-original');
  const firstExport = {newPlot() {}};
  window.Plotly = firstExport;
  deployed[0].onload();
  assert.deepEqual(await Promise.all([first, repeated]), [firstExport, firstExport]);
  assert.equal(deployed.length, 2);
  const secondExport = {newPlot() {}};
  window.Plotly = secondExport;
  deployed[1].onload();
  assert.equal(await second, secondExport);
  assert.equal(window.Plotly.version, 'previous');
});

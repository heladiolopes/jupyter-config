const loaded = new Map();

function runtime(name) {
  if (!loaded.has(name)) {
    if (!runtimes[name]) throw new Error("The bundled chart runtime is unavailable.");
    loaded.set(name, runtimes[name]());
    delete runtimes[name];
  }
  return loaded.get(name);
}

function report(chart, error) {
  chart.textContent = "JLab Desktop could not render this chart. " + error.message;
  chart.setAttribute("role", "status");
}

function localVegaLoader(vega, options) {
  const loader = vega.loader(options);
  function check(uri) {
    const url = new URL(uri, new URL(options?.baseURL || ".", document.baseURI));
    if (url.origin !== location.origin && url.protocol !== "data:") {
      throw new Error("Chart data must be available on the selected Jupyter server.");
    }
  }
  return {
    ...loader,
    async load(uri, options) {
      check(uri);
      return loader.load(uri, options);
    },
    async sanitize(uri, options) {
      check(uri);
      return loader.sanitize(uri, options);
    },
  };
}

function adaptAltair(script, original) {
  const source = script.textContent;
  if (!source.includes("function(spec, embedOpt)") || !source.includes("vegaEmbed(outputDiv, spec, embedOpt)")) return;
  const version = /"vega-lite":\s*"https:\/\/cdn\.jsdelivr\.net\/npm\/vega-lite@([56])\.[\d.]+\?noext"/.exec(source);
  const call = /\n\s*\}\)\(([\s\S]+)\);\s*$/.exec(source);
  const chart = original.previousElementSibling;
  if (!version || !call || !chart?.id.startsWith("altair-viz-")) return;
  let spec, options;
  try {
    [spec, options] = JSON.parse("[" + call[1] + "]");
  } catch {
    return;
  }
  const schema = new RegExp("^https://vega\\.github\\.io/schema/vega-lite/v" + version[1] + "\\.");
  if (!schema.test(spec?.$schema) || !options || typeof options !== "object") return;
  script.jlabRenderChart = async () => {
    try {
      const {vega, vegaEmbed} = runtime("vega" + version[1]);
      await vegaEmbed(chart, spec, {...options, loader: localVegaLoader(vega, options.loader)});
    } catch (error) {
      report(chart, error);
    }
  };
  script.textContent = "document.currentScript.jlabRenderChart();";
}

const plotlyCDN = /^https:\/\/cdn\.plot\.ly\/plotly-([234])\.\d+\.\d+(?:\.min)?\.js$/;
const plotlyInit = /^\s*import ["']https:\/\/cdn\.plot\.ly\/plotly-[234]\.\d+\.\d+(?:\.min)?(?:\.js)?["'];?\s*$/;
const plotlyRequire = /^\s*require\(\["plotly"\],\s*function\(Plotly\)\s*\{/;

function adaptPlotly(script, container) {
  // Recent Plotly.py also publishes a setup output with just this CDN import.
  // Each figure below already chooses its own local runtime.
  if (script.type === "module" && plotlyInit.test(script.textContent)) {
    script.textContent = "";
    return;
  }
  const chart = container.querySelector("div.plotly-graph-div[id]");
  if (!chart) return;
  // A standalone figure contains its own CDN loader. Keep the source attribute
  // on the inert clone so the subsequent plotting script can select its major.
  const cdn = container.querySelector('script[src^="https://cdn.plot.ly/plotly-"]');
  const version = plotlyCDN.exec(cdn?.getAttribute("src") || "");
  if (script.hasAttribute("src")) {
    if (version && (plotlyCDN.test(script.getAttribute("src")) ||
        script.getAttribute("src") === "https://cdnjs.cloudflare.com/ajax/libs/mathjax/2.7.5/MathJax.js?config=TeX-AMS-MML_SVG")) {
      script.type = "application/json";
    }
    return;
  }
  let source = script.textContent;
  if (!source.includes("Plotly.newPlot(") || !source.includes(JSON.stringify(chart.id))) return;
  // Plotly.py 5 emitted a separate RequireJS configuration output. The actual
  // figure uses this wrapper even when a saved notebook has no configuration.
  const legacy = plotlyRequire.test(source) && /\}\);\s*$/.test(source);
  if (!version && !legacy) return;
  if (legacy) {
    source = source.replace(plotlyRequire, "(function(Plotly) {").replace(/\}\);\s*$/, "})(Plotly);");
  }
  script.jlabPlotly = () => {
    try {
      return runtime("plotly" + (version?.[1] || "2"));
    } catch (error) {
      report(chart, error);
      return null;
    }
  };
  // Preserve Plotly's animation and post-render callbacks, with the bundled
  // runtime scoped to this script. The browser still applies its script CSP.
  script.textContent = "{ const Plotly = document.currentScript.jlabPlotly();\n" +
    "if (Plotly) {\n" + source + "\n} }";
}

// JupyterLab parses HTML with innerHTML, then replaces scripts with executable
// clones only for trusted output (or after the user explicitly selects Run).
// Adapt those clones only. Reading HTML from the DOM or notebook model earlier
// would bypass JupyterLab's decision about whether to execute it.
const replaceChild = Node.prototype.replaceChild;
Node.prototype.replaceChild = function (replacement, original) {
  if (original instanceof HTMLScriptElement && replacement instanceof HTMLScriptElement &&
      original.parentNode === this && original.textContent === replacement.textContent &&
      original.getAttribute("src") === replacement.getAttribute("src") &&
      this instanceof Element &&
      this.closest('.jp-RenderedHTML[data-mime-type="text/html"]')) {
    if (!replacement.hasAttribute("src")) adaptAltair(replacement, original);
    if (replacement.textContent === original.textContent) adaptPlotly(replacement, this);
  }
  return replaceChild.call(this, replacement, original);
};

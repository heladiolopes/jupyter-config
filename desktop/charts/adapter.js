const loaded = new Map();

function runtime(name) {
  if (!loaded.has(name)) {
    if (!runtimes[name]) throw new Error("The bundled chart runtime is unavailable.");
    loaded.set(name, runtimes[name]());
    delete runtimes[name];
  }
  return loaded.get(name);
}

const detected = new Set();

function detect(requests, bundled, display = requests) {
  const bundle = catalog.find(entry => bundled && entry.requests.length === requests.length &&
    entry.requests.every((url, i) => url === requests[i]));
  const urls = display.flatMap(value => {
    try {
      const url = new URL(value);
      if (!["https:", "http:"].includes(url.protocol)) return [];
      url.username = url.password = url.search = url.hash = "";
      return url.href.length <= 2048 ? [url.href] : [];
    } catch {
      return [];
    }
  });
  const message = {id: bundle?.id || "", urls, bundled};
  const key = JSON.stringify(message);
  if (urls.length && detected.size < 256 && !detected.has(key)) {
    detected.add(key);
    try {
      window.webkit?.messageHandlers?.chartScripts?.postMessage(message).catch(() => {});
    } catch {
      // Reporting is optional for rendering.
    }
  }
  return bundle?.id;
}

function chartRuntime(approved, fallback) {
  if (approved && (loaded.has(approved) || runtimes[approved])) {
    try {
      return runtime(approved);
    } catch {
      delete runtimes[approved];
    }
  }
  return runtime(fallback);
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
  if (externalCharts) return;
  const source = script.textContent;
  if (!source.includes("function(spec, embedOpt)") || !source.includes("vegaEmbed(outputDiv, spec, embedOpt)")) return;
  const paths = /\bconst paths = \{([\s\S]*?)\};/.exec(source)?.[1];
  const call = /\n\s*\}\)\(([\s\S]+)\);\s*$/.exec(source);
  const chart = original.previousElementSibling;
  if (!call || !chart?.id.startsWith("altair-viz-")) return;
  let spec, options;
  try {
    [spec, options] = JSON.parse("[" + call[1] + "]");
  } catch {
    return;
  }
  const version = /^https:\/\/vega\.github\.io\/schema\/vega-lite\/v([56])\./.exec(spec?.$schema);
  if (!options || typeof options !== "object") return;
  const entries = Array.from((paths || "").matchAll(/(?:^|,)\s*"(vega|vega-lite|vega-embed)"\s*:\s*"([^"\r\n]+)"(?=\s*(?:,|$))/g));
  const requests = ["vega", "vega-lite", "vega-embed"].map(name => {
    const urls = entries.filter(entry => entry[1] === name);
    return urls.length === 1 ? urls[0][2] : "";
  });
  const lite = /^https:\/\/cdn\.jsdelivr\.net\/npm\/vega-lite@([56])\.\d+\.\d+\?noext$/.exec(requests[1]);
  const bundled = !!version && version[1] === lite?.[1];
  const approved = detect(requests, bundled);
  if (!bundled) return;
  script.jlabRenderChart = async () => {
    try {
      const {vega, vegaEmbed} = chartRuntime(approved, "vega" + version[1]);
      await vegaEmbed(chart, spec, {...options, loader: localVegaLoader(vega, options.loader)});
    } catch (error) {
      report(chart, error);
    }
  };
  script.textContent = "document.currentScript.jlabRenderChart();";
}

const plotlyCDN = /^https:\/\/cdn\.plot\.ly\/plotly-([234])\.\d+\.\d+(?:\.min)?\.js(?:[?#].*)?$/;
const plotlyInit = /^\s*import ["'](https:\/\/cdn\.plot\.ly\/plotly-[234]\.\d+\.\d+(?:\.min)?(?:\.js)?)["'];?\s*$/;
const plotlyRequire = /^\s*require\(\["plotly"\],\s*function\(Plotly\)\s*\{/;

const externalPlotly = new Map();
let plotlyLoad = Promise.resolve();

function loadExternalPlotly(url, integrity) {
  const key = JSON.stringify([url, integrity]);
  if (externalPlotly.has(key)) return externalPlotly.get(key);

  // Plotly's classic bundle exports through window.Plotly. Serialize loads
  // so figures for different versions each capture their own export.
  const load = plotlyLoad.then(() => new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.crossOrigin = "anonymous";
    if (integrity) script.integrity = integrity;
    const previous = window.Plotly;
    script.onload = () => {
      script.remove();
      const Plotly = window.Plotly;
      if (previous === undefined) delete window.Plotly;
      else window.Plotly = previous;
      if (Plotly !== previous && typeof Plotly?.newPlot === "function") resolve(Plotly);
      else reject(new Error("The Plotly CDN script did not initialize."));
    };
    script.onerror = () => {
      script.remove();
      reject(new Error("Unable to load Plotly from the CDN."));
    };
    script.src = url;
    document.head.appendChild(script);
  }));
  externalPlotly.set(key, load);
  plotlyLoad = load.catch(() => { externalPlotly.delete(key); });
  return load;
}

function adaptPlotly(script, container) {
  // Recent Plotly.py also publishes a setup output with just this CDN import.
  // Each figure below loads the runtime it needs.
  const setup = script.type === "module" && plotlyInit.exec(script.textContent);
  if (setup) {
    // Plotly's initialization output omits the final .js used by its figure.
    const url = setup[1];
    detect([url.endsWith(".js") ? url : url + ".js"], true, [url]);
    script.textContent = "";
    return;
  }
  const chart = container.querySelector("div.plotly-graph-div[id]");
  if (!chart) {
    if (script.textContent.includes('require.undef("plotly")')) {
      const legacy = /'plotly': \['(https:\/\/cdn\.plot\.ly\/plotly-[^']+)'\]/.exec(script.textContent);
      if (legacy) {
        detect([legacy[1]], true);
        if (externalCharts) script.textContent = "";
      }
    }
    return;
  }
  // A standalone figure contains its own CDN loader. Keep the source attribute
  // on the inert clone so the subsequent plotting script can select its major.
  const cdn = container.querySelector('script[src^="https://cdn.plot.ly/plotly-"]');
  const request = cdn?.getAttribute("src");
  const version = plotlyCDN.exec(request || "");
  if (script.hasAttribute("src")) {
    const src = script.getAttribute("src");
    if (!plotlyCDN.test(src)) detect([src], false);
    if (version && (plotlyCDN.test(src) ||
        src === "https://cdnjs.cloudflare.com/ajax/libs/mathjax/2.7.5/MathJax.js?config=TeX-AMS-MML_SVG")) {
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
  if (externalCharts && version && !legacy) {
    const integrity = cdn.getAttribute("integrity");
    script.jlabPlotly = () => loadExternalPlotly(request, integrity).catch(error => {
      report(chart, error);
      return null;
    });
    script.textContent = "document.currentScript.jlabPlotly().then(Plotly => {\n" +
      "if (Plotly) {\n" + source + "\n} });";
    return;
  }
  const approved = version && detect([request], true);
  if (legacy) {
    source = source.replace(plotlyRequire, "(function(Plotly) {").replace(/\}\);\s*$/, "})(Plotly);");
  }
  script.jlabPlotly = () => {
    try {
      return chartRuntime(approved, "plotly" + (version?.[1] || "2"));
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

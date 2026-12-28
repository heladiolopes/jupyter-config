# Offline chart runtimes

JLab Desktop for macOS embeds the upstream browser builds below. The adapter
selects a Vega or Plotly.js major version from the recognized JupyterLab HTML
output. Legacy Plotly.py 5 RequireJS output uses Plotly.js 2.

| Runtime | Version | Upstream browser build |
| --- | --- | --- |
| Vega | 5.33.1 | [npm distribution](https://registry.npmjs.org/vega/-/vega-5.33.1.tgz) |
| Vega-Lite | 5.23.0 | [npm distribution](https://registry.npmjs.org/vega-lite/-/vega-lite-5.23.0.tgz) |
| Vega-Embed | 6.29.0 | [npm distribution](https://registry.npmjs.org/vega-embed/-/vega-embed-6.29.0.tgz) |
| Vega | 6.4.6 | [npm distribution](https://registry.npmjs.org/vega/-/vega-6.4.6.tgz) |
| Vega-Lite | 6.5.0 | [npm distribution](https://registry.npmjs.org/vega-lite/-/vega-lite-6.5.0.tgz) |
| Vega-Embed | 7.5.0 | [npm distribution](https://registry.npmjs.org/vega-embed/-/vega-embed-7.5.0.tgz) |
| Plotly.js | 2.35.3 | [npm distribution](https://registry.npmjs.org/plotly.js-dist-min/-/plotly.js-dist-min-2.35.3.tgz) |
| Plotly.js | 3.7.0 | [npm distribution](https://registry.npmjs.org/plotly.js-dist-min/-/plotly.js-dist-min-3.7.0.tgz) |
| Plotly.js | 4.4.0 | [npm distribution](https://registry.npmjs.org/plotly.js-dist-min/-/plotly.js-dist-min-4.4.0.tgz) |

The `.js.gz` files contain the unmodified minified JavaScript compressed with
`gzip -n -9`. Use `package/build/<name>.min.js` from the Vega distributions and
`package/plotly.min.js` from the Plotly distributions. Update the matching pins
in `charts.go` and the [license notices](THIRD-PARTY-LICENSES.txt) with each
runtime update.

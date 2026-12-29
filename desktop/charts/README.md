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

## Opt-in CDN catalog

[The catalog](catalog.go) maps the notebook renderer's declarations to exact
HTTPS download URLs and SHA-256 digests. Altair 5.5.0 emits Vega-Lite 5.20.1
and Altair 6.4.0 emits 6.4.1. The Plotly 6.9.0 fixture emits Plotly.js 3.7.0.
The catalog resolves Altair's Vega and Vega-Embed major aliases to pinned
builds. Each download must return HTTP 200 directly. Verify the hash against
the corresponding upstream distribution when adding a catalog entry.

On macOS 26 and 27, start with a fresh app profile and monitor outgoing
connections. Enable CDN mode and open the untrusted fixture before approving.
Check that enabling and opening the notebook produce no requests to the
catalog hosts. Execute a trusted fixture, review and allow its pinned URLs,
then relaunch in another project with external access blocked. Check the
approved state and chart rendering, revoke the approval, and relaunch again
to verify fallback. Repeat with CDN mode off. Check the failed-download
message and **Retry Download** with external access blocked.

The Altair and Plotly fixtures executed, saved and reopened in both paths in
a Linux Chromium check. Altair rendered identically in the two paths, and the
second origin received zero chart data requests. In both Altair versions the descending order was Zulu,
Bravo, Alpha, the widths in that order were about 333.14, 82.41 and 63.00,
and the labels were 10.47%, 2.59% and 1.98%. The original reported chart
was unavailable, so these measurements do not establish whether either
path reproduces or resolves the reported mismatch.

## Direct external chart mode

A Linux Chromium run executed, saved, and reopened the Altair and Plotly
fixtures with direct external loading and with bundled runtimes. The direct
path requested both chart CDNs and rendered the Vega barley dataset from
a separate HTTPS origin. Altair's bar widths, label values, and descending
order matched across the two paths. The original chart was unavailable,
so the fixture comparison leaves the reported mismatch unresolved.

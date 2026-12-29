"""Instrument a disposable JupyterLab server for the native WebKit smoke test."""

import json
import os
import sys
from pathlib import Path

import nbformat
from jupyter_server.serverapp import ServerApp
from jupyterlab.labapp import LabApp
from tornado.web import OutputTransform

from jupyter_bridge import DesktopContentPolicy


def write_notebooks(root, altair5_python, second_origin, external_charts="false"):
    import altair as alt

    def notebook(name, kernel, *sources):
        document = nbformat.v4.new_notebook(
            metadata={
                "kernelspec": {"name": kernel, "display_name": kernel, "language": "python"}
            },
            cells=[nbformat.v4.new_code_cell(source) for source in sources],
        )
        nbformat.write(document, root / name)

    kernel = root / "data" / "kernels" / "altair5"
    kernel.mkdir(parents=True)
    (kernel / "kernel.json").write_text(json.dumps({
        "argv": [altair5_python, "-m", "ipykernel_launcher", "-f", "{connection_file}"],
        "display_name": "Altair 5",
        "language": "python",
    }))
    altair_chart = """
import altair as alt
slider = alt.param("cutoff", value=1, bind=alt.binding_range(min=1, max=3, step=1))
data = alt.Data(values=[{"x": 1, "y": 2}, {"x": 2, "y": 3}, {"x": 3, "y": 1}])
alt.Chart(data).mark_point().encode(x="x:Q", y="y:Q").add_params(slider).transform_filter(alt.datum.x <= slider)
"""
    feature_importance = """
features = alt.Data(values=[
    {"feature": "Zulu", "importance": 0.1047},
    {"feature": "Alpha", "importance": 0.0198},
    {"feature": "Bravo", "importance": 0.0259},
])
base = alt.Chart(features).encode(
    x=alt.X("importance:Q", axis=None),
    y=alt.Y("feature:N", sort="-x"),
)
labels = base.mark_text(align="left", dx=2).encode(
    text=alt.Text("importance:Q", format=".2%")
)
(base.mark_bar() + labels).properties(width=350).display(renderer="svg")
"""
    notebook("altair5.ipynb", "altair5", altair_chart, feature_importance, """
import plotly.graph_objects as go
go.Figure(go.Bar(y=[1, 3, 2])).show(renderer="notebook_connected")
""")
    remote_chart = f"""
data = alt.UrlData({second_origin + "/chart-data.csv"!r}, format=alt.DataFormat(type="csv"))
alt.Chart(data).mark_point().encode(x="x:Q", y="y:Q")
"""
    if external_charts == "true":
        remote_chart = """
data = alt.UrlData("https://vega.github.io/vega-datasets/data/barley.json",
                   format=alt.DataFormat(type="json"))
(alt.Chart(data).mark_point().encode(x="yield:Q", y="site:N")
 .properties(title="HTTPS chart data fixture").display(renderer="svg"))
"""
    notebook(
        "native.ipynb", "python3", altair_chart, feature_importance, remote_chart,
        """
import plotly.graph_objects as go
fig = go.Figure(go.Bar(y=[1, 3, 2]))
fig.show()
fig.show(renderer="notebook_connected")
""",
        """
%matplotlib inline
from matplotlib_inline.backend_inline import set_matplotlib_formats
import matplotlib.pyplot as plt
set_matplotlib_formats("png")
plt.plot([1, 3, 2]); plt.show()
""",
        """
set_matplotlib_formats("svg")
plt.plot([1, 3, 2]); plt.show()
""",
        """
%matplotlib widget
plt.plot([1, 3, 2]); plt.show()
display(go.FigureWidget(go.Bar(y=[1, 3, 2])))
""",
    )
    chart = alt.Chart(alt.Data(values=[{"x": 1, "y": 2}])).mark_point().encode(x="x:Q", y="y:Q")
    output = nbformat.v4.new_output("display_data", data=chart._repr_mimebundle_())
    untrusted = nbformat.v4.new_code_cell("pass", execution_count=1, outputs=[output])
    nbformat.write(nbformat.v4.new_notebook(cells=[untrusted]), root / "untrusted.ipynb")


class NotebookProbe(OutputTransform):
    def __init__(self, request):
        self.request = request

    def transform_first_chunk(self, status_code, headers, chunk, finishing):
        if (
            finishing
            and self.request.path == "/lab"
            and b"</body>" in chunk
            and "JLabDesktop/1 Native" in self.request.headers.get("User-Agent", "")
        ):
            chunk = chunk.replace(b"</body>", b"<script>" + PROBE + b"</script></body>")
            headers["Content-Length"] = str(len(chunk))
        return status_code, headers, chunk


PROBE = br"""
(async () => {
    const externalCharts = navigator.userAgent.includes('JLabDesktopExternalCharts/1');
    const delay = () => new Promise(resolve => setTimeout(resolve, 100));
    async function until(test, message) {
        for (let i = 0; i < (externalCharts ? 300 : 150); i++) {
            if (test()) return;
            await delay();
        }
        throw new Error(message);
    }
    await until(() => window.jupyterapp, 'JupyterLab did not load');
    const requested = (origin, path) => performance.getEntriesByType('resource').some(entry => {
        const url = new URL(entry.name);
        return url.origin === origin && path.test(url.pathname);
    });
    const config = JSON.parse(document.getElementById("jupyter-config-data").textContent);
    if (config.token) throw new Error("Expected a cookie-only Lab session");
    const app = window.jupyterapp;
    await app.restored;
    const has = (panel, selector) => panel.node.querySelector(selector);
    const vega = '.vega-embed :is(canvas, svg.marks)';
    const plotly = '.js-plotly-plot .main-svg';
    const widget = '.jp-OutputArea-output.lm-Panel';
    const plotlyMime = '.jp-RenderedPlotly .main-svg';
    const png = '[data-mime-type="image/png"] img';
    const svg = '[data-mime-type="image/svg+xml"] img';
    async function open(path) {
        const panel = await app.commands.execute('docmanager:open', {path});
        await panel.context.ready;
        return panel;
    }
    async function run(panel, kernel) {
        await panel.sessionContext.ready;
        if (panel.sessionContext.session?.kernel?.name !== kernel) {
            await panel.sessionContext.changeKernel({name: kernel});
        }
        await app.commands.execute('notebook:run-all-cells');
    }
    function checkVegaControl(panel) {
        const slider = has(panel, '.vega-bind input[type="range"]');
        slider.value = '3';
        slider.dispatchEvent(new Event('input', {bubbles: true}));
        return until(() => has(panel, '.vega-bind label span:last-child')?.textContent === '3',
                     'Altair did not respond to the parameter control');
    }
    const featureMetrics = {};
    async function checkFeatureImportance(panel, phase) {
        await until(() => {
            const marks = has(panel, '.vega-embed svg.marks .mark-rect.role-mark');
            if (!marks) return false;
            const chart = marks.closest('svg.marks');
            const widths = [...marks.querySelectorAll('path, rect')].map(bar => bar.getBBox().width);
            const order = [...chart.querySelectorAll('.role-axis-label text')].map(label => label.textContent);
            const labels = [...chart.querySelectorAll('.mark-text.role-mark text')].map(label => label.textContent);
            if (widths.length !== 3 || !widths.every(width => width > 0) ||
                order.join(',') !== 'Zulu,Bravo,Alpha' ||
                labels.slice().sort().join(',') !== '1.98%,10.47%,2.59%') return false;
            const [shortest, middle, longest] = widths.slice().sort((x, y) => x - y);
            if (Math.abs(shortest / longest - 0.0198 / 0.1047) > 0.01 ||
                Math.abs(middle / longest - 0.0259 / 0.1047) > 0.01) return false;
            featureMetrics[phase] = {widths, labels, order};
            return true;
        }, 'Altair feature importance widths, labels, or descending order differ from the fixture values');
    }
    function checkPlotlyControl(panel) {
        const graph = has(panel, '.jp-RenderedHTML .js-plotly-plot');
        const range = graph._fullLayout.xaxis.range.join(',');
        graph.querySelector('[data-title="Zoom in"]').click();
        return until(() => graph._fullLayout.xaxis.range.join(',') !== range,
                     'Plotly did not respond to the zoom control');
    }
    async function saveAndReopen(panel, path) {
        await panel.context.save();
        await panel.sessionContext.shutdown();
        panel.dispose();
        return open(path);
    }

    const terminal = await app.serviceManager.terminals.startNew();
    terminal.send({type: 'stdin', content: ['echo connected > native-terminal.txt\n']});
    const untrusted = await open('untrusted.ipynb');
    await until(() => has(untrusted, '.jp-RenderedHTML'), 'Untrusted HTML output missing');
    if (has(untrusted, vega) || has(untrusted, '.vega-embed') ||
        has(untrusted, '.jp-RenderedHTML script')) throw new Error('Untrusted chart executed');
    if (externalCharts &&
        (requested('https://cdn.jsdelivr.net', /^\/npm\/vega/) || requested('https://cdn.plot.ly', /plotly/))) {
        throw new Error('Untrusted output requested a chart CDN');
    }
    untrusted.dispose();

    let older = await open('altair5.ipynb');
    await run(older, 'altair5');
    await until(() => has(older, vega) && has(older, plotly), 'Altair 5 or Plotly 5 did not render');
    await checkVegaControl(older);
    await checkFeatureImportance(older, 'Altair 5 executed');
    older = await saveAndReopen(older, 'altair5.ipynb');
    await until(() => has(older, vega) && has(older, plotly), 'Saved Altair 5 or Plotly 5 did not render');
    await checkFeatureImportance(older, 'Altair 5 reopened');
    older.dispose();

    let panel = await open('native.ipynb');
    await run(panel, 'python3');
    const staticCharts = () => panel.node.querySelectorAll(vega).length >= 3 && has(panel, plotlyMime) &&
        has(panel, '.jp-RenderedHTML ' + plotly) && has(panel, png) && has(panel, svg);
    const liveWidgets = () => has(panel, widget + ' ' + plotly) && has(panel, widget + ' canvas');
    await until(staticCharts, 'Altair 6, Plotly or Matplotlib inline output missing');
    await until(liveWidgets, 'Plotly FigureWidget or ipympl output missing');
    await checkVegaControl(panel);
    await checkFeatureImportance(panel, 'Altair 6 executed');
    await checkPlotlyControl(panel);
    if (externalCharts) {
        await until(() => panel.node.querySelectorAll('.vega-embed svg .mark-symbol.role-mark path').length >= 100,
                    'The external HTTPS dataset did not render');
        if (!requested('https://vega.github.io', /\/barley\.json$/) ||
            !requested('https://cdn.jsdelivr.net', /^\/npm\/vega-lite@5\./) ||
            !requested('https://cdn.jsdelivr.net', /^\/npm\/vega-lite@6\./) ||
            !requested('https://cdn.plot.ly', /\/plotly-3\.7\.0\.min\.js$/)) {
            throw new Error('Expected direct requests for the chart runtimes and data');
        }
    }

    panel = await saveAndReopen(panel, 'native.ipynb');
    await until(() => has(panel, '.jp-RenderedPlotly :is(.plot-img[src], .main-svg)'),
                'Saved Plotly MIME output missing');
    // The MIME renderer may use its saved PNG until the user hovers over it.
    has(panel, '.jp-RenderedPlotly .plot-img[src]')?.dispatchEvent(new MouseEvent('mouseenter'));
    await until(staticCharts, 'Saved static or interactive chart output missing');
    await checkFeatureImportance(panel, 'Altair 6 reopened');
    await run(panel, 'python3');
    await until(liveWidgets, 'Widgets did not reconnect after re-execution');
    await app.serviceManager.contents.save('native-rendered.json', {
        type: 'file', format: 'text', content: JSON.stringify(featureMetrics)
    });
})().catch(error => {
    console.error('Native notebook probe failed', error);
    window.jupyterapp?.serviceManager.contents.save('native-failed.txt', {
        type: 'file', format: 'text', content: String(error)
    });
});
"""


class TestServer(ServerApp):
    def init_webapp(self):
        super().init_webapp()
        # The probe modifies the uncompressed response before CSP and encoding.
        self.web_app.transforms.insert(0, NotebookProbe)
        self.web_app.add_transform(DesktopContentPolicy)


if __name__ == "__main__":
    if sys.argv[1:2] == ["--fixtures"]:
        write_notebooks(Path(sys.argv[2]), *sys.argv[3:])
    else:
        # Put the disposable Altair 5 kernel alongside the normal kernels.
        os.environ["JUPYTER_PATH"] = str(Path.cwd() / "data")
        LabApp.serverapp_class = TestServer
        LabApp.launch_instance()

"""Instrument a disposable JupyterLab server for the native WebKit smoke test."""

from jupyterlab.labapp import LabApp
from jupyter_server.serverapp import ServerApp
from tornado.web import OutputTransform

from jupyter_bridge import DesktopContentPolicy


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
    const delay = () => new Promise(resolve => setTimeout(resolve, 100));
    while (!window.jupyterapp) await delay();
    const config = JSON.parse(document.getElementById("jupyter-config-data").textContent);
    if (config.token) throw new Error("Expected a cookie-only Lab session");
    const app = window.jupyterapp;
    await app.restored;
    const panel = await app.commands.execute('docmanager:open', {path: 'native.ipynb'});
    await panel.context.ready;
    await panel.sessionContext.ready;
    if (!panel.sessionContext.session?.kernel) {
        await panel.sessionContext.changeKernel({name: 'python3'});
    }
    while (!panel.sessionContext.session?.kernel) await delay();
    await app.commands.execute('notebook:run-all-cells');
    await panel.context.save();
    const terminal = await app.serviceManager.terminals.startNew();
    terminal.send({type: 'stdin', content: ['echo connected > native-terminal.txt\n']});
    while (!panel.node.querySelector('.jp-OutputArea img') ||
           !panel.node.querySelector('.widget-slider')) await delay();
    await app.serviceManager.contents.save('native-rendered.json', {
        type: 'file', format: 'text', content: '{}'
    });
})().catch(error => console.error('Native notebook probe failed', error));
"""


class TestServer(ServerApp):
    def init_webapp(self):
        super().init_webapp()
        # The probe modifies the uncompressed response before CSP and encoding.
        self.web_app.transforms.insert(0, NotebookProbe)
        self.web_app.add_transform(DesktopContentPolicy)


LabApp.serverapp_class = TestServer
LabApp.launch_instance()

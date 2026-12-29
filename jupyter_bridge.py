"""Integrate the managed launcher with Jupyter's local kernel provisioner."""

import json
import os
import re
import sys
from pathlib import Path

from jupyter_client.kernelspec import KernelSpecManager
from jupyter_client.provisioning import KernelProvisionerFactory, LocalProvisioner
from jupyter_core.paths import jupyter_data_dir, jupyter_path
from tornado.web import OutputTransform
from traitlets import default
from traitlets.config.loader import PyFileConfigLoader


def configure_data_paths():
    # Capture existing data locations before redirecting Jupyter's writes.
    global_user_data = Path(jupyter_data_dir()).resolve()
    private_data = Path(os.environ.pop("JLAB_JUPYTER_DATA")).resolve()
    data_search = [str(private_data), *jupyter_path()]
    os.environ["JUPYTER_PATH"] = os.pathsep.join(dict.fromkeys(data_search))
    os.environ["JUPYTER_DATA_DIR"] = str(private_data)
    return private_data, global_user_data


def list_kernels(private_data, global_user_data):
    config_directory = os.environ["JUPYTER_CONFIG_DIR"]
    config = PyFileConfigLoader(
        "jupyter_server_config.py", path=config_directory
    ).load_config()
    prefix = Path(sys.prefix).resolve()

    def scope(directory):
        path = Path(directory).resolve()
        for root, label in (
            (private_data, "private"),
            (prefix, "environment"),
            (global_user_data, "user"),
            (Path("/usr/share/jupyter"), "system"),
            (Path("/usr/local/share/jupyter"), "system"),
        ):
            if path.is_relative_to(root):
                return label
        return "external"

    specs = KernelSpecManager(config=config).get_all_specs()
    print(json.dumps([
        {
            "name": name,
            "display": value["spec"]["display_name"],
            "scope": scope(value["resource_dir"]),
            "directory": value["resource_dir"],
        }
        for name, value in sorted(specs.items())
    ]))


class DesktopContentPolicy(OutputTransform):
    """Add a second, browser-enforced origin boundary for the native client."""

    def transform_first_chunk(self, status_code, headers, chunk, finishing):
        request = self.request
        agent = request.headers.get("User-Agent", "")
        if "JLabDesktop/1 Native" in agent:
            # Limit the explicit WebSocket source to a syntactically valid
            # loopback authority. Preserve any CSP installed by Jupyter.
            host = request.host.lower()
            connect = "'self'"
            if re.fullmatch(r"(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?", host):
                scheme = "wss" if request.protocol == "https" else "ws"
                connect += f" {scheme}://{host}"
            scripts = ""
            if "JLabDesktopExternalCharts/1" in agent.split():
                connect += " https:"
                scripts = " https://cdn.jsdelivr.net https://cdn.plot.ly"
            headers.add(
                "Content-Security-Policy",
                "default-src 'self'; "
                f"script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:{scripts}; "
                f"script-src-elem 'self' 'unsafe-inline' blob:{scripts}; "
                "style-src 'self' 'unsafe-inline'; font-src 'self' data:; "
                "img-src 'self' data: blob:; media-src 'self' data: blob:; "
                "frame-src 'self' data: blob:; worker-src 'self' blob:; "
                f"connect-src {connect}; "
                "object-src 'none'; base-uri 'self'; form-action 'self'",
            )
            headers["X-DNS-Prefetch-Control"] = "off"
        return status_code, headers, chunk

    def __init__(self, request):
        super().__init__(request)
        self.request = request


def serve(binary, state, name, generation, args):
    from jupyter_server.serverapp import ServerApp
    from jupyterlab import labapp
    from jupyterlab_server.config import get_static_page_config

    # Wrap the final command after Jupyter resolves the kernel interpreter.
    # LocalProvisioner still creates the POSIX session and sends interrupts
    # and shutdown signals using its regular process-group machinery.
    launcher = [binary, "__run", state, name, generation, "kernel"]

    class ManagedLocalProvisioner(LocalProvisioner):
        async def launch_kernel(self, cmd, **kwargs):
            return await super().launch_kernel([*launcher, *cmd], **kwargs)

    factory = KernelProvisionerFactory.instance()
    factory.provisioners["local-provisioner"] = LocalEntryPoint(
        ManagedLocalProvisioner
    )

    class ManagedServerApp(ServerApp):
        def migrate_config(self):
            # jlab init --from handles legacy configuration explicitly.
            pass

        def init_webapp(self):
            super().init_webapp()
            self.web_app.add_transform(DesktopContentPolicy)
            # KernelWebsocketHandler uses these legacy millisecond settings,
            # rather than ServerApp.websocket_ping_timeout (in seconds).
            settings = self.web_app.settings
            settings.setdefault("ws_ping_timeout", settings.get("ws_ping_interval", 30000))

    class ManagedLabApp(labapp.LabApp):
        # ExtensionApp derives the discovery package from this attribute.
        __module__ = labapp.LabApp.__module__

        @default("extension_manager")
        def default_extension_manager(self):
            return "readonly"

        def initialize_handlers(self):
            super().initialize_handlers()
            settings = self.serverapp.web_app.settings
            user_hook = settings.get("page_config_hook")

            def page_config_hook(handler, page_config):
                extension = "@jupyterlab/extensionmanager-extension"
                configured = get_static_page_config(logger=self.log, level="all")
                disabled = configured.get("disabledExtensions", {})
                # Explicitly enabling the extension or selecting the PyPI
                # provider restores the UI. User hooks can also override it.
                explicitly_enabled = (
                    isinstance(disabled, dict) and disabled.get(extension) is False
                )
                if self.extension_manager == "readonly" and not explicitly_enabled:
                    entries = page_config.setdefault("disabledExtensions", [])
                    if extension not in entries:
                        entries.append(extension)
                if user_hook:
                    page_config = user_hook(handler, page_config)
                if "JLabDesktop/1 Native" in handler.request.headers.get("User-Agent", ""):
                    # Lab otherwise passes the server's configured token to
                    # its API and WebSocket clients even on cookie logins.
                    page_config["token"] = ""
                    page_config["appendToken"] = False
                return page_config

            settings["page_config_hook"] = page_config_hook

    ManagedLabApp.serverapp_class = ManagedServerApp
    # Jupyter discovers a fresh app through jupyterlab's extension entry point.
    labapp.LabApp = ManagedLabApp
    # Keep the controller's token authoritative even with a custom config.
    token = os.environ["JUPYTER_TOKEN"]
    ManagedLabApp.launch_instance(argv=[*args, f"--IdentityProvider.token={token}"])


class LocalEntryPoint:
    def __init__(self, provisioner):
        self.provisioner = provisioner

    def load(self):
        return self.provisioner


if __name__ == "__main__":
    private_data, global_user_data = configure_data_paths()
    if sys.argv[1] == "kernels":
        list_kernels(private_data, global_user_data)
    else:
        serve(*sys.argv[2:6], sys.argv[6:])

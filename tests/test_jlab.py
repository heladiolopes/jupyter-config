"""Integration checks use temporary checkouts and never alter global kernels."""
import importlib.util
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import urllib.request

SOURCE = Path(__file__).resolve().parents[1]


def free_port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def fixture_kernel(data, name, display):
    target = data / "kernels" / name
    target.mkdir(parents=True)
    (target / "kernel.json").write_text(json.dumps({
        "argv": [sys.executable, "-m", "ipykernel_launcher", "-f", "{connection_file}"],
        "display_name": display, "language": "python",
    }))


class JlabTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="jlab test ")
        self.base = Path(self.temp.name)
        self.repo = self.base / "application"
        self.repo.mkdir()
        shutil.copy(SOURCE / "jlab.py", self.repo)
        shutil.copytree(SOURCE / "config", self.repo / "config")
        self.root = self.base / "project with spaces"
        self.root.mkdir()
        self.user = self.base / "user-data"
        self.external = self.base / "external-data"
        fixture_kernel(self.user, "global-test", "User global test")
        fixture_kernel(self.external, "external-test", "Inherited path test")
        self.env = dict(os.environ, JUPYTER_DATA_DIR=str(self.user),
                        JUPYTER_PATH=str(self.external), JUPYTER_PLATFORM_DIRS="1")
        self.env.pop("JUPYTER_CONFIG_PATH", None)
        self.command = [sys.executable, str(self.repo / "jlab.py")]

    def tearDown(self):
        try:
            self.run_cli("stop")
        finally:
            self.temp.cleanup()

    def run_cli(self, *args, success=True):
        result = subprocess.run(self.command + list(args), cwd=self.root, env=self.env,
                                text=True, capture_output=True, timeout=70)
        if success:
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        else:
            self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        return result

    def meta(self):
        return json.loads((self.repo / ".state/server.json").read_text())

    def api(self, path, data=None):
        meta = self.meta()
        req = urllib.request.Request(f"http://127.0.0.1:{meta['port']}{path}", data=data,
                                     headers={"Authorization": f"token {meta['token']}",
                                              "Content-Type": "application/json"})
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(req, timeout=5) as response:
            return json.load(response)

    def test_lifecycle_and_kernel_discovery(self):
        port = str(free_port())
        self.run_cli("start", "--port", port)
        original = self.meta()
        self.assertEqual(original["root"], str(self.root))
        self.assertEqual((self.repo / ".state").stat().st_mode & 0o777, 0o700)
        self.assertEqual((self.repo / ".state/server.json").stat().st_mode & 0o777, 0o600)
        self.assertIn("already running", self.run_cli("start").stdout)
        self.assertIn("running", self.run_cli("status").stdout)
        self.run_cli("start", "--root", str(self.base), success=False)
        listing = self.run_cli("kernel", "list").stdout
        available = self.api("/api/kernelspecs")["kernelspecs"]
        for name in ("global-test", "external-test"):
            self.assertIn(name, listing)
            self.assertIn(name, available)
        self.run_cli("kernel", "remove", "global-test", success=False)
        self.run_cli("kernel", "add", "global-test", "--python", sys.executable, success=False)
        self.run_cli("kernel", "add", "global-test", "--python", sys.executable,
                     "--display-name", "Private override", "--replace")
        self.assertRegex(self.run_cli("kernel", "list").stdout, r"Private override +private")
        self.assertEqual(self.api("/api/kernelspecs")["kernelspecs"]["global-test"]["spec"]["display_name"],
                         "Private override")
        self.run_cli("kernel", "remove", "global-test")
        self.assertIn("User global test", self.run_cli("kernel", "list").stdout)
        kernel = self.api("/api/kernels", b'{"name":"global-test"}')
        self.assertTrue(kernel["id"])
        settings = self.repo / "config/lab/user-settings/example.jupyterlab-settings"
        settings.write_text('{"example": true}\n')
        self.run_cli("restart")
        self.assertEqual(self.meta()["root"], original["root"])
        self.assertEqual(self.meta()["port"], original["port"])
        self.assertEqual(self.api("/api/kernels"), [])
        self.assertEqual(settings.read_text(), '{"example": true}\n')
        self.run_cli("stop")
        self.run_cli("stop")
        self.assertIn("stopped", self.run_cli("status", success=False).stdout)
        self.assertTrue((self.user / "kernels/global-test/kernel.json").exists())

    def test_concurrent_start_and_stale_metadata(self):
        state = self.repo / ".state"
        state.mkdir()
        # A live but unrelated PID must never be signaled or treated as our server.
        (state / "server.json").write_text(json.dumps({"pid": os.getpid(), "stamp": "stale",
                                                       "root": str(self.root), "port": free_port()}))
        self.run_cli("stop")
        port = str(free_port())
        processes = [subprocess.Popen(self.command + ["start", "--port", port], cwd=self.root,
                                     env=self.env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
                     for _ in range(2)]
        output = []
        for process in processes:
            stdout, stderr = process.communicate(timeout=70)
            self.assertEqual(process.returncode, 0, stdout + stderr)
            output.append(stdout)
        self.assertEqual(sum("already running" in result for result in output), 1)
        self.run_cli("status")

    def test_startup_errors(self):
        self.run_cli("start", "--root", str(self.base / "missing"), success=False)
        self.run_cli("start", "--port", "0", success=False)
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            sock.listen()
            result = self.run_cli("start", "--port", str(sock.getsockname()[1]), success=False)
            self.assertIn("Startup failed", result.stderr)
        self.assertIn("stopped", self.run_cli("status", success=False).stdout)

    def test_system_discovery_and_missing_ipykernel(self):
        spec = importlib.util.spec_from_file_location("jlab_under_test", self.repo / "jlab.py")
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        system = self.base / "system-data"
        fixture_kernel(system, "system-test", "System kernel")
        with patch.dict(os.environ, self.env), patch("jupyter_core.paths.SYSTEM_JUPYTER_PATH", [str(system)]):
            found = module.kernel_manager().find_kernel_specs()
            self.assertIn("system-test", found)
            self.assertIn("global-test", found)
            self.assertIn("external-test", found)
        subprocess.run([sys.executable, "-m", "venv", "--without-pip", str(self.base / "empty-env")], check=True)
        result = self.run_cli("kernel", "add", "empty", "--python",
                              str(self.base / "empty-env/bin/python"), success=False)
        self.assertIn("ipykernel is unavailable", result.stderr)

    def test_invalid_kernel_names_cannot_address_parent_directories(self):
        for name in (".", "..", "../outside", "has space"):
            self.run_cli("kernel", "add", name, "--python", sys.executable, success=False)
            self.run_cli("kernel", "remove", name, success=False)
        self.assertTrue((self.user / "kernels/global-test/kernel.json").exists())


if __name__ == "__main__":
    unittest.main()

"""Install this checkout from a file proxy with an empty Go module cache."""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile

REPO = Path(__file__).resolve().parents[2]
MODULE = "github.com/heladiolopes/jupyter-config"
DEPENDENCY = "golang.org/x/sys"
VERSION = "v0.0.0-desktop-ci"


def run(*args, env=None, cwd=REPO):
    return subprocess.check_output(args, env=env, cwd=cwd)


def pinned_version():
    checksums = (REPO / "go.sum").read_text().splitlines()
    return next(line.split()[1] for line in checksums
                if line.startswith(DEPENDENCY + " ") and "/go.mod" not in line)


def build_proxy(source_cache, proxy, pin):
    cache = source_cache / "cache" / "download"
    dependency = proxy / DEPENDENCY / "@v"
    dependency.mkdir(parents=True)
    for suffix in (".mod", ".zip", ".info"):
        name = pin + suffix
        shutil.copyfile(cache / DEPENDENCY / "@v" / name, dependency / name)
    checksums = proxy / "sumdb" / "sum.golang.org"
    shutil.copytree(cache / "sumdb" / "sum.golang.org", checksums)
    (checksums / "supported").touch()

    versions = proxy / MODULE / "@v"
    versions.mkdir(parents=True)
    info = json.dumps({"Version": VERSION, "Time": "2026-01-01T00:00:00Z"})
    (proxy / MODULE / "@latest").write_text(info)
    (versions / (VERSION + ".info")).write_text(info)
    (versions / "list").write_text(VERSION + "\n")
    shutil.copyfile(REPO / "go.mod", versions / (VERSION + ".mod"))
    with ZipFile(versions / (VERSION + ".zip"), "w", ZIP_DEFLATED) as archive:
        tracked = run("git", "ls-files", "--cached", "--others", "--exclude-standard", "-z").decode().rstrip("\0").split("\0")
        for name in sorted(set(tracked)):
            path = REPO / name
            if path.is_file() and not path.is_symlink():
                archive.write(path, f"{MODULE}@{VERSION}/{name}")


def main(destination, source_cache=None):
    base_env = dict(os.environ, GOTOOLCHAIN="local", GONOPROXY="none",
                    GOWORK="off", GONOSUMDB="", GOPRIVATE="")
    with TemporaryDirectory(prefix="jlab-versioned-install-") as temp:
        root = Path(temp)
        pin = pinned_version()
        if source_cache is None:
            source_cache = root / "upstream"
            # Populate only the pinned module and its public signed checksum
            # proof. This directory is separate from the installation cache.
            run("go", "mod", "download", DEPENDENCY + "@" + pin, cwd=root,
                env=dict(base_env, GOMODCACHE=str(source_cache), GOSUMDB="sum.golang.org",
                         GOPROXY="https://proxy.golang.org"))
        proxy = root / "proxy"
        build_proxy(source_cache, proxy, pin)
        # The unpublished snapshot is trusted as the checked-out CI input.
        # The dependency still goes through signed checksum verification.
        install_env = dict(
            base_env, GOMODCACHE=str(root / "modules"), GOPATH=str(root / "gopath"),
            GOBIN=str(destination), GOPROXY=proxy.as_uri(), GOVCS="*:off",
            GOSUMDB="sum.golang.org " + (proxy / "sumdb" / "sum.golang.org").as_uri(),
            GONOSUMDB=MODULE,
        )
        run("go", "install", MODULE + "/cmd/jlab@latest", env=install_env, cwd=root)


if __name__ == "__main__":
    source = Path(sys.argv[2]).resolve() if len(sys.argv) > 2 else None
    main(Path(sys.argv[1]).resolve(), source)

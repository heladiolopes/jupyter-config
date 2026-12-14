# Local JupyterLab

A shared JupyterLab environment for extensions, shortcuts, and settings. Run a
background session for each project and use the project's own Python environment
as a notebook kernel.

## Install

Requires Linux or macOS, Go 1.23+, and [uv](https://docs.astral.sh/uv/) on your
PATH. JupyterLab uses Python 3.14 by default. uv installs it if needed.

```sh
go install github.com/heladiolopes/jupyter-config/cmd/jlab@latest
jlab init
```

To build from this checkout, run `go install ./cmd/jlab`. Go puts the binary
in `GOBIN` or, by default, in `$(go env GOPATH)/bin`. Add that directory to
your PATH.

To migrate from the shell launcher, stop any running legacy server using the
old launcher first. Check that `command -v jlab` now points to the Go binary.
Import your old server settings, Lab preferences, extension dependencies, and
private kernels before initializing with the bundled defaults.

```sh
jlab init --from ~/dev/jupyterlab-config
```

The import preserves existing destination files and reports conflicts. Keep
the old checkout if you want to retrieve its workspaces or logs. Run `jlab init`
again to sync the installed environment after restoring your configuration.
To upgrade an existing installation, stop its sessions and run `jlab init`
with the updated binary. If sessions are still running, init lists their names
and the `jlab stop --session NAME` commands to stop them. Init uses copy mode
and repairs broken or out-of-root asset symlinks in JupyterLab, installed
extensions, and the application's kernelspecs by reinstalling their owning
Python packages. This repairs the associated 403 errors. The Python version is set
in `~/.config/jlab/.python-version`. An existing pin is preserved.

## Run sessions

```sh
cd ~/dev/my-project
jlab start
jlab status
jlab url
jlab logs --follow
jlab restart
jlab stop
```

Open the URL printed by `start`. Each session runs in the background and
listens on loopback. The first available port from 8888 is used by default.
Use `--port` to request a specific port, or `--root` to choose a project
directory. `restart` reuses the previous root and port unless you override
them.

Each named session keeps its authentication token across stops and restarts
for the same project. Restarting it with a different project root generates
a new token. The token is saved in
`~/.local/state/jlab/sessions/<name>/session.json` (or under `XDG_STATE_HOME`
when set), readable and writable only by your user. To rotate it manually,
stop the session and remove the `token` field from that file before starting
again. A stable token does not guarantee the same port: use `--port` with
`start` or reuse the previous port with `restart` to keep a bookmarked URL.

By default, commands select the session for your current directory. New
sessions use the directory basename as their name. Each project can have one
running session. Use `--session NAME` to start with a custom name or to
control a session from another directory. If projects share a basename, give
the second session a different name.

```sh
jlab start --root ~/dev/experiments --session experiments
jlab list
jlab status --session experiments
jlab stop --session experiments
jlab help
```

`stop` requests a graceful Jupyter shutdown and escalates to process signals
if the server or its local kernels get stuck. `jlab stop --force` skips
graceful shutdown. Use the same XDG data and state paths in shells that manage
the same sessions.

## Add a project kernel

Run from your project directory.

```sh
uv add --dev ipykernel
jlab kernel add my-project --python .venv/bin/python
jlab kernel list
```

Select **Python (my-project)** in the notebook. Install project libraries in
that environment. A project can use a different Python version from JupyterLab
as long as it has a compatible version of `ipykernel`. For widget layouts,
also install `ipywidgets` in the project.

```sh
jlab kernel add my-project --python .venv/bin/python --replace
jlab kernel remove my-project
```

Register again if the environment moves. Removal affects only the private
registration. Global kernels and project environments stay available.

## Files and customization

| Files | Default location |
| --- | --- |
| Server settings, Lab preferences, and extension manifests | `~/.config/jlab/` |
| Shared JupyterLab environment | `~/.local/share/jlab/app/` |
| Private kernels and persistent Jupyter data | `~/.local/share/jlab/jupyter/` |
| Logs, saved workspaces, and session state | `~/.local/state/jlab/sessions/<name>/` |
| uv cache | `~/.cache/jlab/uv/` |
| Live connection and runtime files | `$XDG_RUNTIME_DIR/jlab/`, or `~/.local/state/jlab/runtime/` |

The layout is the same on Linux and macOS. Set absolute `XDG_DATA_HOME`,
`XDG_STATE_HOME`, or `XDG_CACHE_HOME` paths to move the corresponding
directories. `XDG_RUNTIME_DIR`, when set, must be owned by you and have mode
`0700`. Keep `pyproject.toml` and `uv.lock` together when backing up configuration.

Change shortcuts and preferences in **Settings → Settings Editor**. Lab
writes settings to `~/.config/jlab/lab/user-settings/`. Server settings live in
`~/.config/jlab/jupyter_server_config.py`.

Click **Diagnostics (N)** on the right of the bottom status bar to open the LSP
diagnostics panel. The count includes all diagnostics in the active notebook or
file, including warnings, and updates as the LSP checks your edits.
The icon shows a red error symbol, an amber warning triangle, an information
symbol, or a check mark when the active document has no diagnostics.
Click a diagnostic to jump to its location in the notebook
or file. Run `jlab init` after upgrading to install the updated bundled extension.

Ruff formats Python cells. Basedpyright discovers `.venv` in the session's
root and uses it for import resolution. Its environment applies to the whole
session. If the project has no `.venv`, it uses the JupyterLab environment.

Stop active sessions before changing shared extensions. Use the following
commands with the default XDG paths, or substitute the corresponding paths
if you have moved them.

```sh
env UV_PROJECT_ENVIRONMENT="$HOME/.local/share/jlab/app/venv" \
    UV_PYTHON_INSTALL_DIR="$HOME/.local/share/jlab/app/python" \
    UV_CACHE_DIR="$HOME/.cache/jlab/uv" \
    uv add --link-mode copy --project "$HOME/.config/jlab" <extension-package>
```

Use `uv remove --link-mode copy` with the same environment to remove an
extension. Start JupyterLab again and reload the browser.

The browser's extension manager is disabled by default; manage extension
packages with uv. Its API uses a read-only backend without PyPI queries.
These defaults also apply to existing installations. To restore the browser
manager with PyPI installation support, add
`c.LabApp.extension_manager = "pypi"` to your server settings and restart your
sessions. To show the read-only manager instead, explicitly enable
`@jupyterlab/extensionmanager-extension` in
`~/.config/jlab/labconfig/page_config.json`:

```json
{"disabledExtensions": {"@jupyterlab/extensionmanager-extension": false}}
```

Merge this setting with any existing page configuration.

## GUI hints

Press `G` to label visible controls, then type a label to activate its
target. Try opening a notebook in the file browser, selecting a cell, and
activating the Run button. Use `G` again after opening a menu to label
its items. Each closable tab has a separate hint just left of its × button.
In a dialog, hints stay inside the dialog.

Use `Shift-G` to move focus without activating a control. Only focusable
targets get labels in this mode. Labels use `asdfghjkl` and narrow as you type.
`Backspace` undoes a letter and `Esc` cancels. Scrolling, resizing, clicking,
leaving the window, or typing an unmatched key also cancels.

The default keys leave typing and Vim motions available in editors, terminals,
and form fields. In a notebook, switch to command mode to use hints.
You can also search for **GUI Hints** in the command
palette or remap `jlab-gui-hints:activate` and `jlab-gui-hints:focus` in
**Settings → Settings Editor → Keyboard Shortcuts**.

The standalone `jlab-gui-hints` extension works with Vim enabled or disabled.
It covers JupyterLab menus, tabs, sidebars, toolbar buttons, file entries,
notebook cells, inputs, and standard links and buttons in rendered outputs.
Hints cannot reach inside embedded frames or canvas drawings.

Stop running sessions, run `jlab init` with the updated binary, then start
JupyterLab again. To rebuild and test the bundled extension from source before
building the Go binary, run

```sh
npm ci --prefix frontend-gui-hints
npm test --prefix frontend-gui-hints
npm run --prefix frontend-gui-hints build
```

## Vim shortcuts

| Keys | Action |
| --- | --- |
| `jj` in Insert | Return to Normal mode |
| `x` in Normal, `p` in Visual | Delete or replace text while keeping the last yank |
| `Alt-J/K` or `Alt-↓/↑` in Normal or Visual | Move lines down or up |
| `Ctrl-Alt-J/K` or `Ctrl-Alt-↓/↑` in Normal or Visual | Duplicate lines below or above |
| `saiw)`, Visual `sa)`, `sd)`, `sr)]` | Surround a word or selection, delete parentheses, or replace parentheses with brackets |
| `yf` in a notebook's Normal mode | Copy the active cell to the notebook clipboard. Paste with `V` in Jupyter Command mode |
| `Ctrl-N` or `Alt-N`, `Ctrl-↑/↓` | Select the next matching occurrence or add vertical cursors. Type to edit them together and press `Esc` to return to one cursor |
| `gA` in Visual | Add a cursor at the end of every selected line and enter Insert mode |
| `gI` in Visual | Add a cursor at the beginning of every selected line and enter Insert mode |

Use `Alt-N` if your browser reserves `Ctrl-N`. Edit `jj` in the Notebook Vim
settings. Run `jlab init` to install the bundled editing extension.

## Checks

```sh
go test ./...
JLAB_INTEGRATION=1 go test -v ./...
```

The integration suite initializes JupyterLab in a temporary home and uses
loopback ports. You can reuse an existing test virtual environment by setting
`JLAB_TEST_PYTHON` to its `bin/python` path.

To rebuild the prebuilt Vim extension after changing its source, run
`npm ci --prefix frontend` and `npm run --prefix frontend build`.

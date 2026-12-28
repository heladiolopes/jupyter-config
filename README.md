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

## JLab Desktop

Open a running session in its own window, with JupyterLab's menus, shortcuts,
extensions, and settings. The same Go executable includes the desktop UI.
For a checkout of this branch, install it with `go install ./cmd/jlab`.

```sh
cd ~/dev/my-project
jlab start
jlab desktop
```

On macOS, install with Apple Command Line Tools and cgo enabled. The native
client uses AppKit and system WebKit and connects only to the selected loopback
server. On Linux, the first desktop launch downloads and verifies Electron.
Closing the window leaves the project running. Use `jlab desktop --session NAME`
for a different project or `jlab desktop --config ~/lab.toml` for a configured
server. See the [desktop guide](desktop/README.md) for platform settings and
the Linux AppImage.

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

## Material Deep Ocean

Fresh installs use Material Deep Ocean. Existing installations keep their
theme when you run `jlab init`. To switch, choose **Settings → Theme →
Material Deep Ocean**. Set the terminal theme to **Inherit** to follow the
application colors. Terminal ANSI colors remain unchanged.

The [theme stylesheet](frontend-theme/src/index.css) loads after JupyterLab
Dark. Edit the `--ocean-*` palette to customize the workspace, notebook
syntax, Vim mode badge, and GUI hints. To rebuild and install from this
checkout, stop running `jlab` sessions and run

```sh
npm ci --prefix frontend-theme
npm test --prefix frontend-theme
npm run --prefix frontend-theme build
go install ./cmd/jlab
jlab init
```

The Go binary embeds the generated extension under
`_extensions/jlab-theme-deep-ocean`. Commit the rebuilt files with source
changes. Users installing the binary don't need Node.js.

## GUI hints

Use the standalone `jlab-gui-hints` extension with Vim enabled or disabled.
Press and release `Space` (the leader), then type the next key. Uppercase
letters in GUI Hints mappings mean Shift. Pause for 300 ms to see the current prefix and available
keys. Press `c` for code commands or `w` for window commands. Each valid prefix
restarts the five-second timeout. Press `Esc`, type an unmatched key,
click or change focus to cancel. Press `Space ?` for the shortcut reference
or search for **GUI Hints** in the command palette.

In `Space ?`, search by key, command, or context. **User shortcuts** lists
your JupyterLab Keyboard Shortcuts settings. **JupyterLab shortcuts** lists
the remaining registered bindings, including extension defaults. Hover over
a row to see its command ID and focus selectors. JupyterLab uses uppercase
key names and writes Shift explicitly, so `D D` means two lowercase d presses.

In notebook Command mode and the GUI, pause after the first key of a native
sequence to see its available continuations. For example, `0` shows restart
options, including `0 9` with the bundled settings. JupyterLab handles these
keys with its own one-second timeout. Single-key shortcuts run immediately.

These keys work in the GUI and in notebook command mode. In files and
notebook cells, leader shortcuts also work in idle Vim Normal mode.
`Space` starts a shortcut instead of moving the cursor. Try `Space e`
to visit the explorer and `Space i` to return. Vim keeps all `g` sequences
(including `gt` and `gT`), pending commands, counts, registers, searches
and surround operations. Cancel a leader sequence with `Esc` to stay in
Normal mode.

Visual, Insert and Replace modes, editors without Vim, terminals and text
inputs keep their own bindings. In menus and dialogs only the hint sequences
are active, and hints stay inside the menu or dialog.

The colored badge on the left of the status bar follows focus. It shows
`Edit:Normal`, `Edit:Visual`, `Edit:Insert` or `Edit:Replace` with Vim,
and `Edit` without it. Other contexts show `Command` for notebook command
mode, `Explorer`, `Terminal` or `GUI`.

| Keys | Action |
| --- | --- |
| `Space Space` | Open the file picker |
| `Space f` / `Space F` | Label controls to activate / focus only |
| `Space e` / `Space i` | Focus the file explorer / editor or active notebook cell in edit mode |
| `Esc` | From GUI controls or the explorer, return to the file editor or notebook in Command mode |
| `Space c f` | Format the current Python file or Python code cells |
| `Space c r` | Jump to the running cell in the active notebook |
| `gg` / `G` | First / last cell in notebook Command mode |
| `Space p` / `Space o` | Open the command palette / path dialog |
| `Space y p` / `Space y P` | Copy the active file path relative to the Jupyter server root / as an absolute path on the server |
| `gt` / `gT` | Next / previous tab |
| `Space wh` / `wj` / `wk` / `wl` | After Space, focus the panel left / below / above / right |
| `Space ww` / `Space wp` | Cycle tab bars / return to the previous main widget |
| `Space wv` / `Space ws` | Split the active tab right / below (requires multiple tabs in that panel) |
| `Space wq` | Close the active tab with JupyterLab's usual save prompt |

Press `Space Space` (the leader twice) and type part of a filename or path.
**Recent & Open** lists JupyterLab's recent files newest first, followed by
any remaining open tabs across splits. The **Open** label identifies live tabs.
The picker selects the first recent file other than the current one, falling
back to another open tab or the current file. When you type, the best match
comes first, with recent files winning ties. **Workspace** searches
from the file browser root, including subfolders, and follows the browser's
hidden-file setting. Results appear as folders load. Use **All**, **Notebooks**
or **Other files** to narrow the list. Switching sources keeps your search and filter.

The picker uses the explorer's file icons. Cycle panels and filters in either
direction while keeping the search field focused. You can also click a panel,
filter, or result. Remap the picker with the `picker` action.

In a local JLab Desktop session, picking an HTML file from either source opens
its absolute `file://` URL in your browser. In browser mode, the picker opens
Jupyter's file URL in a new tab.

| Picker keys | Action |
| --- | --- |
| `Tab` or `Ctrl+L` | Next panel |
| `Shift+Tab` or `Ctrl+H` | Previous panel |
| `Ctrl+Shift+L` / `Ctrl+Shift+H` | Next / previous file-type filter |
| `Ctrl+J`, `Ctrl+N` or `↓` | Next result |
| `Ctrl+K`, `Ctrl+P` or `↑` | Previous result |
| `Enter` or `Ctrl+Y` | Open selection |
| `Esc` | Close and restore focus |

The path shortcuts use the active document, including notebooks. For a remote
connection, the absolute path is on the server.

Type a hint label using `asdfghjkl`. `Backspace` undoes a letter. `Esc`,
scrolling, resizing, clicking, leaving the window or an unmatched key cancels.
Try labeling the file browser path to jump home, open a parent or collapsed
segment, or edit the path. Each closable tab has a separate label beside its
× button. Focus-only hints appear only on focusable targets. Hints cannot
reach inside embedded frames or canvas drawings.

From a toolbar, tab, sidebar or empty workspace, `Esc` focuses the current
document or the most recently used open editor. Use `Space i` to edit the
active notebook cell directly. Remap these actions with `return` and `editor`.

`Space c f` (the `format` action) uses JupyterLab Code Formatter. In notebook
Command mode it formats active or selected code cells. In Vim Normal mode
it formats only the active cell or the entire current Python file. The
bundled Python settings run Ruff fixes (import sorting by default) followed
by Ruff formatting. The shortcut leaves saving to you. The existing notebook
`F` shortcut is unchanged.

`Space c r` (`runningCell`) centers the cell currently executing in the active
notebook and switches to Command mode. Queued cells are skipped. If no cell
is running, focus and selection stay put. Remap notebook `gg` and `G` with
`firstCell` and `lastCell`. In Vim Normal mode these motions stay inside the cell.

### File explorer

These shortcuts apply while the directory listing has focus.

| Keys | Action |
| --- | --- |
| `j` / `k` | Next / previous entry |
| `h` / `l` or `Enter` | Go to parent / open selection |
| `gg` / `G` | First / last entry |
| `Ctrl-d` / `Ctrl-u` | Half page down / up |
| `/` / `.` | Focus the filter / toggle hidden files |
| `r` | Rename selection |
| `a` / `A` | Create file / directory |
| `d` | Delete selected entries after confirmation |
| `x` / `p` | Cut selected entries / paste into the current directory |

To move files, select them, press `x`, navigate to the destination with
`h`, `j`, `k` and `l`, then press `p`. The action names are `cut`, `paste`
and `delete`. When creating or renaming an entry, type the name and press
`Enter` to finish.

### Configure and install

In **Settings → Settings Editor → GUI Hints**, use the JSON editor to
change the leader, set `sequenceTimeout` in milliseconds (default 5000,
minimum 500) or replace an action's sequences. For example, these
settings assign the explorer to `, b` and disable the rename shortcut.

```json
{
  "leader": ",",
  "sequenceTimeout": 5000,
  "shortcuts": {
    "explorer": ["<leader> b"],
    "rename": []
  }
}
```

Use `Space` or one printable character other than `g` or `G` for the leader.
Separate keystrokes with spaces, as in `"<leader> w h"` or `"g T"`.
The [default mappings](frontend-gui-hints/src/keys.js) list the action names
in priority order. Avoid duplicate sequences or sequences that are prefixes
of others. The first mapping wins. The leader followed by `f` or `F` is
reserved for `jlab-gui-hints:activate` or `jlab-gui-hints:focus`.

The built extension ships in the Go binary. To rebuild from source, stop
running sessions before the final initialization step, then restart JupyterLab.

```sh
npm ci --prefix frontend-gui-hints
npm test --prefix frontend-gui-hints
npm run --prefix frontend-gui-hints build
go install ./cmd/jlab
jlab init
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

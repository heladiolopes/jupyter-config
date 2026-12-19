# JLab Desktop

JLab Desktop opens JupyterLab in a dedicated Electron window. It uses the
server's existing JupyterLab installation, settings, extensions and kernels.

## Install with Go

From this checkout, run `go install ./cmd/jlab` at the repository root.
Once this feature is published in the default branch or a release, use
`go install github.com/heladiolopes/jupyter-config/cmd/jlab@latest`.
Add `GOBIN` or `$(go env GOPATH)/bin` to your PATH. The Go executable includes
the UI. Node.js and npm are only needed for desktop development.

If you use the [project launcher](../README.md), run `jlab init` to set up
JupyterLab, then start a project as usual.

```sh
cd ~/dev/my-project
jlab start
jlab desktop
```

| Command | Connection |
| --- | --- |
| `jlab desktop` | Running session for the current project directory |
| `jlab desktop --session experiments` | Named running session |
| `jlab desktop --config ~/lab.toml` | Server specified by the TOML file |
| `jlab url \| jlab desktop --url-stdin` | Authenticated URL on the first line of stdin |

Open multiple projects from separate shells. Each command stays attached to
its window. Closing a window leaves existing servers and kernels running.
Use `jlab stop` to stop a project. Standalone connections work without
`jlab init`, uv, Python, or a local Jupyter installation.

On first use, the desktop command downloads the pinned Electron archive for
your platform from GitHub and verifies SHA-256 before extracting it. New
versions install alongside previous ones under `$XDG_DATA_HOME/jlab/desktop`
(default `~/.local/share/jlab/desktop` on both systems). Only the desktop
command downloads Electron. After installation the wrapper can start offline.
A remote server still needs a network connection. If a download fails, check
your connection, proxy and free disk space, then rerun the same command.

## Standalone application

On Linux x86_64, make the AppImage executable and launch it. A symlink named
`jlab-desktop` on your PATH is convenient for command-line use.

```sh
chmod +x JLab-Desktop-0.1.0-x86_64.AppImage
./JLab-Desktop-0.1.0-x86_64.AppImage
```

On macOS, open the DMG for Apple Silicon (arm64) or Intel (x64) and drag
**JLab Desktop** into Applications. The local-test builds have no Developer ID
signature or notarization. Apple Silicon uses an ad hoc application signature.
Gatekeeper may block downloaded builds. Build locally if necessary. For shell
use, call the executable inside the app.

```sh
jlab url | "/Applications/JLab Desktop.app/Contents/MacOS/JLab Desktop" --url-stdin
```

The standalone builds include Electron. Run `jlab-desktop` to use the default
configuration, `jlab-desktop --config PATH` for another file, or
`jlab url | jlab-desktop --url-stdin` for a running project. Use `--help`
or `--version` to inspect the standalone executable.

## Configuration and sign-in

Copy [config.example.toml](config.example.toml) to one of these locations.

| Platform | Configuration | Window state |
| --- | --- | --- |
| Linux | `$XDG_CONFIG_HOME/jlab-desktop/config.toml` | `$XDG_STATE_HOME/jlab-desktop/window.json` |
| macOS | `~/Library/Application Support/JLab Desktop/config.toml` | `~/Library/Application Support/JLab Desktop/window.json` |

The Linux roots default to `~/.config` and `~/.local/state`. Without a file,
the standalone app connects to `http://127.0.0.1:8888/lab`. A project session
or stdin URL takes precedence over the default server and suppresses automatic
startup. Window and browser preferences still apply.

For example, save the following as `~/remote.toml`, replace the sample origins,
and run `jlab desktop --config ~/remote.toml`.

```toml
[server]
url = "https://lab.example.org/user/me/lab"

[browser]
auth_origins = ["https://login.example.org"]
```

Use trusted servers and HTTPS for remote connections. Sign in on Jupyter's
login page with a password or token. Same-origin JupyterHub routes stay in the
window. List each additional sign-in origin explicitly, including nonstandard
ports. Redirect-based sign-in is supported. Providers requiring a separate
popup or an external browser may reject embedded sign-in. External HTTP(S)
links open in the system browser. Certificate errors require fixing the
certificate or its trust chain.

Every window starts a fresh in-memory session. Local browser storage, cookies
and browser-only extension preferences disappear on exit. Settings stored by
JupyterLab remain on the server. Keep tokens out of TOML, command arguments,
and shell history. For a token-bearing URL, pipe it directly to `--url-stdin`.
The wrapper strips the token before navigation and sends it as an authorization
header on the initial request. The existing Go launcher's private
[session state](../README.md#run-sessions) is unchanged.

## Optional local server

To own the server lifecycle, supply a **foreground** command in a trusted
standalone configuration. Set the working directory to your project. Relative
directories resolve against the TOML file. Use an absolute executable path
if your graphical login has a different PATH.

```toml
[server]
url = "http://127.0.0.1:8890/lab"
command = [
  "/home/me/project/.venv/bin/jupyter", "lab", "--no-browser",
  "--ip=127.0.0.1", "--port=8890", "--ServerApp.port_retries=0"
]
cwd = "/home/me/project"
startup_timeout = 30
shutdown_timeout = 10
```

Arguments are passed directly without shell expansion. Match the IP, port
and base path in the URL and command. Only loopback addresses are accepted
for startup. The command must honor `JUPYTER_TOKEN` and expose Jupyter's
authenticated kernelspecs API. An occupied port stops the launch without
touching its listener. On exit, the app sends SIGTERM to its own process
group and escalates to SIGKILL after the timeout in seconds if the foreground
process is still alive. A forced application or OS crash may prevent cleanup.
For background launchers such as `jlab start`, use the existing-session commands.

## Open local HTML in the browser

When you launch a project with `jlab desktop`, opening an `.html` or `.htm`
file opens its absolute `file://` URL in your default browser. The browser
chooses a tab or window, and relative references to nearby files still work.
Use **Open With → Editor** to edit the source in JupyterLab.

For a standalone app connected to a loopback server, set `server.local_root`
to the absolute path of the Jupyter server's file root. Both
`jlab url | jlab desktop --url-stdin` and `jlab url | jlab-desktop --url-stdin`
use the project root printed by `jlab url`. When piping just a URL to the
standalone app, specify `--local-root /absolute/path/to/project`.
On Linux, browser launch uses `xdg-mime` and `gtk-launch`. On macOS, it uses
the default web browser registered with the system.

## Desktop shortcuts

With the bundled GUI Hints extension, press `Space ?` to search shortcuts.
On macOS use Command in place of Ctrl except for tab cycling.

| Keys | Action |
| --- | --- |
| `Ctrl+N` | Create a notebook outside editors |
| `Ctrl+T` | Open the Launcher |
| `Ctrl+W` | Close the active tab with the usual save prompt |
| `Ctrl+O` | Open by path |
| `Ctrl+Shift+P` | Open the command palette |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | Next / previous tab |

These bindings leave terminals, dialogs and text fields alone. Vim keeps
`Ctrl+N` for multiple cursors. On macOS `Cmd+N` also works in editors.
JupyterLab already provides reopen (`Ctrl+Shift+T`), left and right sidebar
toggles (`Ctrl+B`, `Ctrl+J`), save (`Ctrl+S`) and find (`Ctrl+F`).

To remap desktop keys, edit **Settings → Settings Editor → GUI Hints**.
Use the command IDs shown on hover in `Space ?` and one Lumino keystroke
per command. For example, `"desktopShortcuts": {"launcher:create": "Accel L", "application:close": ""}`
moves the Launcher to Ctrl+L and disables the desktop close shortcut.

## Platform notes

- The window has native decorations. JupyterLab controls the page, context
  menus, editor keys, terminal, and file browser. macOS retains Quit and native
  Edit menu items. OS and compositor bindings can intercept keys before
  Chromium receives them. Examples include application switching, system
  screenshots, and window-manager close shortcuts. Use the window close
  control when a keyboard shortcut belongs to JupyterLab.
- Native Wayland lets the compositor choose placement. The app requests the
  previous dimensions and restores coordinates on X11 and macOS when the
  monitor is available. Disable `remember_size` or `remember_position` in
  `[window]` to ignore saved values.
- Linux requires a graphical session, Chromium's runtime libraries and a
  working sandbox. Check unprivileged user namespace support if launch fails.
  Keep sandboxing enabled. If FUSE is unavailable, try
  `APPIMAGE_EXTRACT_AND_RUN=1 ./JLab-Desktop-0.1.0-x86_64.AppImage`.
- Spellchecking and developer tools are disabled by default. The matching
  browser preferences are `spellcheck` and `devtools`. Only enable debugging
  when diagnosing a trusted server.

## Build and test

Use Node.js 24 or later. From the repository root, run `go test ./...` and
`go install ./cmd/jlab`. From this directory, run the following commands.

```sh
npm ci
npm test
npm start
npm run dist:linux       # Linux x86_64
npm run dist:mac:arm64   # macOS
npm run dist:mac:x64     # macOS
```

Packages are written to `dist/`. The [desktop workflow](../.github/workflows/desktop.yml)
builds each architecture on a native runner and uploads local-test artifacts
without publishing releases.

For integration tests use a graphical session, OpenSSL, and a disposable
Python environment. These tests use temporary Jupyter servers, the repository's
extensions, and the system clipboard. Prefer an isolated test display.

```sh
python3 -m venv /tmp/jlab-desktop-tests
/tmp/jlab-desktop-tests/bin/python -m pip install 'jupyterlab>=4.4,<5' jupyterlab-vim ipykernel ipywidgets matplotlib
export JLAB_TEST_PYTHON=/tmp/jlab-desktop-tests/bin/python
npm run test:e2e
node --test test/installed.js
```

The last command tests the Go-installed launcher with a fresh Electron
download and an offline relaunch. Set `JLAB_DESKTOP_EXECUTABLE` to the absolute
packaged executable path to repeat the integration suite against that build.
On Linux, install the NSS `certutil` utility and set `JLAB_TEST_TLS=1` to
exercise HTTPS and secure WebSockets with a temporary browser trust store.

For release checks, try a real remote account and its identity provider,
paste in a terminal, save a download through the native dialog, and reopen
the window after moving or disconnecting a display. Record any OS-reserved
keys and check both native Wayland and X11 on Linux.

When updating Electron, pin the same version in `package.json` and the Go
installer and refresh all three SHA-256 values from the official release.
For a TOML parser update, copy `node_modules/smol-toml/dist/index.cjs` and its
license to `app/smol-toml.cjs` and `app/smol-toml.LICENSE`. Commit these files
and the npm lockfile so Go builds remain self-contained.

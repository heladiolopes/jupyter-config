# JLab Desktop

JLab Desktop uses AppKit and system WebKit on macOS and Electron on Linux.
Both clients use the server's existing JupyterLab installation, settings,
extensions and kernels.

## Install with Go

From this checkout, run `go install ./cmd/jlab` at the repository root.
Once this feature is published in the default branch or a release, use
`go install github.com/heladiolopes/jupyter-config/cmd/jlab@latest`.
Add `GOBIN` or `$(go env GOPATH)/bin` to your PATH. On macOS, install Apple
Command Line Tools with `xcode-select --install` and build with `CGO_ENABLED=1`.
The installed Mac command uses the system WebKit and can open an already
provisioned session offline from its first launch.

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

On Linux, the first launch downloads the pinned Electron archive and verifies
its SHA-256 checksum. Later launches reuse the copy under
`$XDG_DATA_HOME/jlab/desktop` (default `~/.local/share/jlab/desktop`).

## Standalone application

On Linux x86_64, make the AppImage executable and launch it. A symlink named
`jlab-desktop` on your PATH is convenient for command-line use.

```sh
chmod +x JLab-Desktop-0.1.0-x86_64.AppImage
./JLab-Desktop-0.1.0-x86_64.AppImage
```

On Linux, run `jlab-desktop` to use the default configuration,
`jlab-desktop --config PATH` for another file, or
`jlab url | jlab-desktop --url-stdin` for a running project.
The Mac client launches through `jlab desktop` from the shell.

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

On macOS, choose an HTTP or HTTPS loopback address with host `127.0.0.1`,
`localhost`, or `[::1]`. Set the port and any Jupyter base path in
`server.url`. WebKit allows traffic to that origin and its matching WebSocket
endpoint. Managed Jupyter responses also carry a Content Security Policy.
Restart a session started by an older launcher to use the updated server policy.
Apply independent operating system or network controls when kernels, terminals,
or other processes must be restricted.

On Linux, remote connections and additional trusted sign-in origins remain
available. For example, save the following as `~/remote.toml` and run
`jlab desktop --config ~/remote.toml`.

```toml
[server]
url = "https://lab.example.org/user/me/lab"

[browser]
auth_origins = ["https://login.example.org"]
```

Each window starts a fresh in-memory session. JupyterLab settings stored on
the server persist. Use Jupyter's login page, or pipe an authenticated URL
directly to `--url-stdin`. The Mac launcher sends the token on one initial
request and imports the resulting cookies into WebKit before navigation.
Keep credentials out of TOML, command arguments and shell history.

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

On macOS, opening project HTML in the default browser requires an explicit
opt-in in the desktop configuration.

```toml
[browser]
open_local_html = true
```

The Mac client keeps other links inside the selected loopback origin. Once
the default browser opens a local HTML file, it uses its own network policy.
On Linux, local HTML opening is enabled by default and can be disabled with
`open_local_html = false`. Use **Open With → Editor** to edit HTML source
directly in JupyterLab.

For a standalone connection, set `server.local_root` to the absolute path of
the server's file root. A session supplies its project root automatically.
`jlab url | jlab desktop --url-stdin` uses the project root printed by
`jlab url`. The Linux standalone app also accepts `--local-root PATH` when
piping only a URL.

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

- On macOS, use **View → Zoom Out** (⌘−) and **View → Zoom In** (⌘+) to
  change the JupyterLab page zoom between 50% and 200%. Choose
  **View → Actual Size** (⌘0) to return to 100%. The last zoom is restored
  even when window size and position retention are disabled. The Go-installed
  launcher embeds the JLab Desktop Dock icon.
- The window has native decorations. JupyterLab controls the page, context
  menus, editor keys, terminal, and file browser. macOS provides native application, Edit, View and Window menus. OS and
  compositor bindings can intercept keys before the web view receives them. Examples include application switching, system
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

## Offline notebook charts on macOS

- Altair 5 and 6 default HTML output uses the bundled Vega runtimes. This
  covers newly executed cells and trusted saved output.
- Install Plotly 6 and `anywidget` in the selected JupyterLab server
  environment and in the kernel environment if they differ. JupyterLab's
  Plotly MIME renderer handles `fig.show()` and `anywidget` handles
  `FigureWidget`. A saved Plotly MIME chart can show a PNG preview until
  you hover over it. The desktop client also handles Plotly
  `notebook_connected` HTML output with bundled Plotly.js.
- Matplotlib inline PNG and SVG use JupyterLab's image renderers. Install
  `ipympl` on the server and in the kernel environment for
  `%matplotlib widget`.

The selected Jupyter server supplies extensions and same-origin chart data.
Store datasets and map tiles locally and point charts at those local URLs.
Use JupyterLab's normal notebook trust controls for saved HTML output and
re-execute live widgets when reopening a notebook to restore their kernel
connections. Other chart libraries can use their own local Lab extensions.
The [pinned runtime builds](charts/README.md) include their license notices.

### Approved chart CDN scripts

On macOS, open **View → Chart Scripts…** to see recognized external script
URLs from trusted notebook HTML. Turn on **Use approved CDN chart scripts**,
then choose **Allow…** beside an eligible runtime and review the exact URLs.
Altair approvals cover Vega, Vega-Lite and Vega-Embed together. Plotly
approvals cover `notebook_connected` HTML. The panel omits credentials,
query strings and fragments from detected URLs.

CDN mode starts off. The native app downloads on approval or retry, verifies
the files against the built-in SHA-256 pins, and caches verified bytes in
`~/Library/Application Support/JLab Desktop/Chart Scripts/`. Approvals apply
across projects. Relaunch to use a newly approved runtime, apply a revocation,
or turn off CDN mode. A verified cache works offline. Charts with unsupported
versions or an unavailable cache use their bundled compatibility runtime
where available. Chart data still comes from the selected Jupyter server.

### Direct external chart loading

Set `allow_external_charts = true` under `[browser]` in your macOS desktop
configuration and relaunch. The setting applies to project sessions,
`--config`, and `--url-stdin`. Restart a managed Jupyter session started by
an older launcher to pick up the matching server policy.

This mode lets Altair and Plotly load scripts directly from jsDelivr and
cdn.plot.ly. It also permits HTTPS fetches from the notebook page to any
origin. The data server must allow the browser's cross-origin request.
External images, stylesheets, fonts, frames, navigation, and WebSockets
remain restricted. Set `allow_external_charts = false` and relaunch to
return to bundled and approved offline runtimes.

## Build and test

The [desktop workflow](../.github/workflows/desktop.yml) builds and exercises
the native client on Apple silicon with macOS 26 and 27 and on Intel with
macOS 26. It installs a versioned CI snapshot through a local file proxy
with an empty module cache, no VCS fallback and signed checksum verification
for the pinned dependency. For a released version in a restricted environment,
point at the approved module proxy and its checksum mirror.

```sh
GOPROXY="$APPROVED_GO_PROXY" GONOPROXY=none GOTOOLCHAIN=local CGO_ENABLED=1   go install github.com/heladiolopes/jupyter-config/cmd/jlab@latest
```

On a graphical Mac, use the installed binary and the two Python environments
from the native workflow to exercise the WebKit network and notebook tests.
Set `JLAB_TEST_CHART_CDNS=1` to have the test harness verify and seed the
catalog and exercise bundled, approved-cache, and direct loading in separate
projects. It reports bar widths, labels and order for each path and checks
that direct loading can render an external HTTPS dataset.

```sh
go test ./...
JLAB_NATIVE_TEST_BINARY="$(command -v jlab)" \
  JLAB_TEST_PYTHON=/path/to/jupyter/bin/python \
  JLAB_TEST_ALTAIR5_PYTHON=/path/to/altair5/bin/python \
  JLAB_TEST_CHART_CDNS=1 \
  go test ./cmd/jlab -v -run '^TestNativeInstalled' -timeout 10m
```

Use Node.js 24 or later to work on the Electron client. In `desktop/`, run
`npm ci`, `npm test`, and `npm run test:e2e`. On Linux, `npm run dist:linux`
builds the AppImage and `node --test test/installed.js` exercises the installed
wrapper's first download and cached relaunch. The existing Mac Electron build
remains available through `npm start` and the development DMG scripts for
side-by-side acceptance testing.

For the native release, verify the platform and network behavior on target
hardware. Include physical display removal,
native keyboard and clipboard behavior, downloads and uploads, plots and
widgets, disconnected and expired sessions, and normal quit with unsaved work.
On macOS 26 and 27, confirm the title bar is free of zoom controls. Check the
View zoom commands and shortcuts, both zoom limits, zoom after quitting and
relaunching with geometry retention disabled, and the Dock icon after a clean
Go install.

Compare Electron and WebKit on each Mac using the same Python environment,
notebook, project count and extensions. Alternate client order and record
medians and p95 for cold and warm startup, time to interactive notebook, first
cell execution, typing latency and scrolling. Use Instruments to measure idle
CPU and attributable client and helper-process memory with one and three
projects. Record server and kernel memory separately. Mac timings and memory
figures are pending acceptance runs.

When updating Electron, pin the same version in `package.json` and the Go
installer. For a TOML parser update, copy `node_modules/smol-toml/dist/index.cjs`
and its BSD-3-Clause license to `app/smol-toml.cjs` and `app/smol-toml.LICENSE`.
Commit both files and the npm lockfile.

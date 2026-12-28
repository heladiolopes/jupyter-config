import { app, BrowserWindow, dialog, Menu, screen, session, shell } from 'electron';
import { join } from 'node:path';
import { loadConfig, name, options, paths, usage } from './config.js';
import { labPath, openInBrowser, registerLocalHTML } from './html.js';
import { navigation, secureSession } from './navigation.js';
import { startServer } from './server.js';
import { windowState } from './window.js';

app.setName(name);
// Some AppImage launchers try to fall back to --no-sandbox when user
// namespaces are unavailable. Never open remote content in that mode.
const sandboxDisabled = app.commandLine.hasSwitch('no-sandbox');
app.enableSandbox();
const icon = join(import.meta.dirname, 'icon.png');
const lifetime = new AbortController();
let server;
let win;

function menu() {
  if (process.platform !== 'darwin') {
    Menu.setApplicationMenu(null);
    return;
  }
  // Native editing roles keep Cocoa clipboard and text commands working.
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: name, submenu: [{ label: 'Quit ' + name, click: () => app.quit() }] },
    { label: 'Edit', submenu: [
      { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
      { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
    ] },
  ]));
  app.dock.setIcon(icon);
}

function showError(message) {
  dialog.showErrorBox(name, message);
}

function openWindow({ window: preferences, server, browser, target }) {
  const platform = app.commandLine.getSwitchValue('ozone-platform');
  const wayland = process.platform === 'linux' &&
    (platform === 'wayland' || (platform !== 'x11' && process.env.XDG_SESSION_TYPE === 'wayland'));
  const state = windowState(paths().state, preferences, screen, wayland);
  const memory = session.fromPartition('jlab', { cache: false });
  const localHTML = browser.open_local_html && server.local_root && labPath(target.url);
  secureSession(memory, target);
  win = new BrowserWindow({
    ...state.bounds, title: name, icon, show: false,
    webPreferences: {
      session: memory, nodeIntegration: false, contextIsolation: true, sandbox: true,
      webSecurity: true, webviewTag: false, devTools: browser.devtools, spellcheck: browser.spellcheck,
      ...(localHTML && { preload: join(import.meta.dirname, 'preload.cjs') }),
    },
  });
  const contents = win.webContents;
  if (localHTML) registerLocalHTML(contents, target.url, server.local_root, url => openInBrowser(app, url));
  contents.setUserAgent(contents.getUserAgent() + ' JLabDesktop/1');
  if (process.platform !== 'darwin') contents.setIgnoreMenuShortcuts(true);
  const origins = new Set([target.url.origin, ...browser.auth_origins]);
  navigation(contents, origins, url => shell.openExternal(url), showError);
  contents.on('will-prevent-unload', event => {
    const choice = dialog.showMessageBoxSync(win, {
      message: 'Leave JupyterLab?', detail: 'Unsaved changes may be lost.',
      buttons: ['Stay', 'Leave'], defaultId: 0, cancelId: 0, type: 'warning',
    });
    if (choice === 1) event.preventDefault();
  });
  win.on('close', () => state.save(win));
  win.once('closed', () => { win = undefined; });
  if (state.maximized) win.maximize();
  win.show();
  return contents.loadURL(target.url.href).catch(error => {
    // Closing or replacing a navigation aborts it. Electron errors may
    // contain complete URLs, so never pass them through to diagnostics.
    if (win && error.code !== 'ERR_ABORTED') {
      throw new Error('Unable to connect to Jupyter. Check the server URL, network and TLS certificate.');
    }
  });
}

async function run() {
  if (sandboxDisabled) throw new Error('JLab Desktop requires the Chromium sandbox. Check user namespace support.');
  const argv = process.argv.slice(process.defaultApp ? 2 : 1);
  // A packaged executable can also receive Chromium switches before "--".
  const args = options(argv.slice(argv.indexOf('--') + 1));
  if (args.help || args.version) {
    console.log(args.help ? usage : app.getVersion());
    app.quit();
    return;
  }
  menu();
  const config = await loadConfig(args);
  if (config.server.command.length) {
    server = startServer(config, lifetime.signal);
    const owned = await server;
    config.target.token = owned.token;
    owned.exited.then(() => {
      if (win && !lifetime.signal.aborted) showError('The local Jupyter server stopped.');
    });
  }
  if (!lifetime.signal.aborted) await openWindow(config);
}

async function finish(code) {
  if (lifetime.signal.aborted) return;
  lifetime.abort();
  try {
    const owned = await server;
    await owned?.stop();
  } catch {
    // A failed startup already stopped its child.
  }
  app.exit(code);
}

app.on('window-all-closed', () => app.quit());
app.on('will-quit', event => {
  event.preventDefault();
  void finish(0);
});
for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(signal, () => void finish(0));
}
app.whenReady().then(run).catch(error => {
  if (!lifetime.signal.aborted) {
    showError(error.message);
    void finish(1);
  }
});

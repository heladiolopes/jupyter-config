import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { launch, temporary } from './fixture.js';

const python = process.env.JLAB_TEST_PYTHON || 'python3';

async function freePort() {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  listener.close();
  return port;
}

// Trust the fixture CA only in a disposable Linux Chromium profile.
function secureFixture(dir) {
  const openssl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=Desktop test CA',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-keyout', 'ca.key', '-out', 'ca.pem');
  openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=lab.localhost', '-keyout', 'server.key', '-out', 'server.csr');
  writeFileSync(join(dir, 'ext'), 'subjectAltName=DNS:lab.localhost\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n');
  openssl('x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial',
    '-out', 'server.crt', '-days', '1', '-extfile', 'ext');
  const HOME = join(dir, 'browser');
  const XDG_DATA_HOME = join(HOME, '.local/share');
  for (const db of [join(HOME, '.pki/nssdb'), join(XDG_DATA_HOME, 'pki/nssdb')]) {
    mkdirSync(db, { recursive: true, mode: 0o700 });
    execFileSync('certutil', ['-N', '-d', 'sql:' + db, '--empty-password']);
    execFileSync('certutil', ['-A', '-d', 'sql:' + db, '-t', 'C,,', '-n', 'Desktop test CA', '-i', join(dir, 'ca.pem')]);
  }
  return { HOME, XDG_DATA_HOME };
}

async function testTerminal(t, page, files, protocol) {
  const socket = page.waitForEvent('websocket', {
    predicate: ws => ws.url().startsWith(protocol) && ws.url().includes('/terminals/'),
  });
  await page.evaluate(() => window.jupyterapp.commands.execute('terminal:create-new').then(() => undefined));
  await socket;
  await page.locator('.jp-Terminal .xterm-screen').first().click();
  await page.keyboard.type('echo desktop-terminal > terminal.txt');
  await page.keyboard.press('Enter');
  await t.waitFor(() => assert.equal(readFileSync(join(files, 'terminal.txt'), 'utf8').trim(), 'desktop-terminal'));
}

test('the notebook toolbar jumps to the executing cell in its own panel', { timeout: 90000 }, async t => {
  const dir = temporary(t);
  const files = join(dir, 'files');
  mkdirSync(files);
  const release = join(dir, 'release');
  const kernelspec = { name: 'python3', display_name: 'Python 3 (ipykernel)', language: 'python' };
  function writeNotebook(name, sources) {
    writeFileSync(join(files, name), JSON.stringify({
      nbformat: 4, nbformat_minor: 5, metadata: { kernelspec },
      cells: sources.map((source, index) => ({
        id: 'cell-' + index, cell_type: 'code', metadata: {}, source, outputs: [], execution_count: null,
      })),
    }));
  }
  writeNotebook('running.ipynb', [
    [
      'from pathlib import Path',
      'from time import monotonic, sleep',
      'deadline = monotonic() + 45',
      'print("working", flush=True)',
      'while not Path(' + JSON.stringify(release) + ').exists() and monotonic() < deadline:',
      '    sleep(0.05)',
    ].join('\n'),
    'print("queued cell finished")',
  ]);
  writeNotebook('other.ipynb', ['pass']);
  const repo = resolve(import.meta.dirname, '../..');
  cpSync(join(repo, '_extensions/jlab-gui-hints'), join(dir, 'data/labextensions/jlab-gui-hints'), { recursive: true });
  const port = await freePort();
  const url = 'http://127.0.0.1:' + port + '/lab/tree/running.ipynb';
  const command = [python, '-m', 'jupyterlab', '--no-browser', '--ip=127.0.0.1', '--port=' + port,
    '--ServerApp.port_retries=0', '--LabApp.expose_app_in_browser=True'];
  const config = '[server]\nurl="' + url + '"\ncommand=' + JSON.stringify(command) + '\ncwd=' + JSON.stringify(files);
  const { page } = await launch(t, config, {
    JUPYTERLAB_SETTINGS_DIR: join(dir, 'settings'), JUPYTERLAB_WORKSPACES_DIR: join(dir, 'workspaces'),
    JUPYTER_DATA_DIR: join(dir, 'data'), JUPYTER_PATH: join(dir, 'data'),
    JUPYTER_RUNTIME_DIR: join(dir, 'runtime'), JUPYTER_CONFIG_DIR: join(dir, 'config'),
    IPYTHONDIR: join(dir, 'ipython'),
  });
  await page.setViewportSize({ width: 1800, height: 900 });
  await page.waitForFunction(() => window.jupyterapp?.shell.currentWidget?.context?.path === 'running.ipynb');
  const runningId = await page.evaluate(async () => {
    await window.jupyterapp.restored;
    return window.jupyterapp.shell.currentWidget.id;
  });
  const running = page.locator('[id=' + JSON.stringify(runningId) + ']');
  const jump = running.getByRole('button', { name: 'Jump to running cell', exact: true });
  await t.waitFor(async () => assert.equal(await jump.isDisabled(), true));
  assert.equal(await jump.evaluate(button =>
    !!(button.getRootNode().host ?? button).querySelector('[data-icon="ui-components:search"]')), true);
  const toolbarNames = await page.evaluate(() => Array.from(window.jupyterapp.shell.currentWidget.toolbar.names()));
  const run = toolbarNames.indexOf('run');
  assert.deepEqual(toolbarNames.slice(run, run + 5),
    ['run', 'interrupt', 'restart', 'restart-and-run', 'jlab-gui-hints-running-cell']);
  await page.waitForFunction(() => window.jupyterapp.shell.currentWidget.sessionContext.session?.kernel?.status === 'idle');
  await page.evaluate(() => { void window.jupyterapp.commands.execute('notebook:run-all-cells'); });
  await running.locator('.jp-OutputArea').getByText('working', { exact: true }).waitFor();
  await page.waitForFunction(() =>
    window.jupyterapp.shell.currentWidget.content.widgets[1].model.executionState === 'running');
  const otherId = await page.evaluate(async runningId => {
    const { commands, shell } = window.jupyterapp;
    const other = await commands.execute('docmanager:open', { path: 'other.ipynb' });
    await commands.execute('application:split-tab', { id: other.id, direction: 'right' });
    const running = Array.from(shell.widgets('main')).find(panel => panel.id === runningId);
    running.content.activeCellIndex = 1;
    return other.id;
  }, runningId);
  const other = page.locator('[id=' + JSON.stringify(otherId) + ']');
  await other.locator('.jp-Cell').first().click();
  const otherJump = other.getByRole('button', { name: 'Jump to running cell', exact: true });
  assert.equal(await otherJump.isDisabled(), true);
  await jump.click();
  await page.waitForFunction(id => {
    const panel = window.jupyterapp.shell.currentWidget;
    return panel.id === id && panel.content.activeCellIndex === 0 && panel.content.mode === 'command'
      && panel.content.activeCell.node === document.activeElement;
  }, runningId);

  await running.locator('.jp-Cell').nth(1).click();
  await page.keyboard.press('Escape');
  assert.equal(await page.evaluate(() => window.jupyterapp.shell.currentWidget.content.activeCellIndex), 1);
  for (const stroke of ['Space', 'c', 'r']) await page.keyboard.press(stroke);
  await page.waitForFunction(() => window.jupyterapp.shell.currentWidget.content.activeCellIndex === 0);

  writeFileSync(release, '');
  await running.locator('.jp-OutputArea').getByText('queued cell finished', { exact: true }).waitFor();
  await t.waitFor(async () => assert.equal(await jump.isDisabled(), true));
});

test('a managed JupyterLab instance runs the project extensions and saves a real notebook', { timeout: 120000 }, async t => {
  const dir = temporary(t);
  const files = join(dir, 'files');
  const repo = resolve(import.meta.dirname, '../..');
  mkdirSync(files);
  cpSync(join(repo, '_extensions'), join(dir, 'data/labextensions'), { recursive: true });
  cpSync(join(repo, '_defaults/lab/user-settings'), join(dir, 'settings'), { recursive: true });
  const notebook = join(files, 'example.ipynb');
  const source = [
    'value = 6\n', 'print(value * 7)\n',
    'import matplotlib.pyplot as plt\n', 'plt.plot([1, 3, 2]); plt.show()\n',
    'import ipywidgets as widgets\n', 'display(widgets.IntSlider(description="Check"))',
  ];
  writeFileSync(notebook, JSON.stringify({
    nbformat: 4, nbformat_minor: 5,
    metadata: { kernelspec: { name: 'python3', display_name: 'Python 3 (ipykernel)', language: 'python' } },
    cells: [{ id: 'demo', cell_type: 'code', metadata: {}, source, outputs: [], execution_count: null }],
  }));
  const port = await freePort();
  const url = 'http://127.0.0.1:' + port + '/lab/tree/example.ipynb';
  const command = [python, '-m', 'jupyterlab', '--no-browser', '--ip=127.0.0.1', '--port=' + port,
    '--ServerApp.port_retries=0', '--LabApp.expose_app_in_browser=True'];
  const config = '[server]\nurl="' + url + '"\ncommand=' + JSON.stringify(command) + '\ncwd=' + JSON.stringify(files);
  const { application, page } = await launch(t, config, {
    JUPYTERLAB_SETTINGS_DIR: join(dir, 'settings'), JUPYTERLAB_WORKSPACES_DIR: join(dir, 'workspaces'),
    JUPYTER_DATA_DIR: join(dir, 'data'), JUPYTER_PATH: join(dir, 'data'),
    JUPYTER_RUNTIME_DIR: join(dir, 'runtime'), JUPYTER_CONFIG_DIR: join(dir, 'config'),
    IPYTHONDIR: join(dir, 'ipython'),
  });
  assert.equal(new URL(page.url()).searchParams.has('token'), false);
  await page.locator('.jp-Notebook .jp-Cell').first().waitFor();
  await page.evaluate(() => window.jupyterapp.restored);
  await page.locator('body[data-jp-theme-name="Material Deep Ocean"]').waitFor({ state: 'attached' });
  const conflict = page.locator('.jp-Dialog').filter({ hasText: 'Conflicts in user settings' });
  await page.addLocatorHandler(conflict, () => conflict.getByRole('button', { name: 'Ok' }).click());
  await page.locator('.jp-Notebook .jp-Cell').first().click();
  await page.waitForFunction(() => window.jupyterapp.shell.currentWidget?.sessionContext?.session?.kernel?.status === 'idle');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Space');
  await page.keyboard.press('?');
  const shortcuts = page.locator('.jlab-navigation');
  await shortcuts.waitFor();
  assert.match(await shortcuts.innerText(), /Copy Relative File Path/);
  assert.match(await shortcuts.innerText(), /Copy Absolute File Path/);
  await page.keyboard.press('Escape');

  // Select both occurrences through the project's Vim binding and rename them.
  const editor = page.locator('.jp-Notebook .jp-CodeCell .cm-content').first();
  await page.keyboard.press('Enter');
  await page.keyboard.press('g');
  await page.keyboard.press('g');
  await page.keyboard.press('Home');
  for (const key of ['Control+n', 'Control+n']) await page.keyboard.press(key);
  await page.keyboard.type('answer');
  await page.keyboard.press('Escape');
  assert.match(await editor.textContent(), /answer = 6.*print\(answer \* 7\)/s);
  await page.keyboard.press('Shift+Enter');
  const output = page.locator('.jp-Notebook .jp-OutputArea').first();
  await t.waitFor(async () => assert.match(await page.locator('.jp-Notebook').first().innerText(), /\n42\s/), { timeout: 15000 });
  await output.locator('img').first().waitFor();
  await output.locator('.widget-slider').waitFor();
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+s' : 'Control+s');
  await t.waitFor(() => {
    const cell = JSON.parse(readFileSync(notebook, 'utf8')).cells[0];
    assert.match(cell.source.join(''), /answer = 6/);
    assert.equal(cell.execution_count, 1);
    assert.ok(cell.outputs.some(item => item.data?.['image/png']));
  }, { timeout: 10000 });
  await page.reload();
  await page.locator('.jp-Notebook .jp-OutputArea img').first().waitFor();
  assert.ok((await editor.textContent()).includes('answer = 6'));
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
  await page.keyboard.press(mod + '+t');
  await page.locator('.jp-Launcher').first().waitFor();
  await page.keyboard.press('Control+Shift+Tab');
  await page.locator('.jp-Notebook').first().waitFor();
  await page.keyboard.press('Control+Tab');
  await page.locator('.jp-Launcher').first().waitFor();
  await page.keyboard.press(mod + '+w');
  await page.locator('.jp-Launcher').waitFor({ state: 'detached' });

  async function copyPath(key, expected) {
    for (const stroke of ['Space', 'y', key]) await page.keyboard.press(stroke);
    await t.waitFor(async () => assert.equal(
      await application.evaluate(({ clipboard }) => clipboard.readText()), expected));
  }
  await editor.first().focus();
  await page.keyboard.press('Escape');
  await copyPath('p', 'example.ipynb');
  await copyPath('Shift+KeyP', join(files, 'example.ipynb'));

  mkdirSync(join(files, 'nested dir'));
  writeFileSync(join(files, 'nested dir', 'notes.txt'), 'notes');
  await page.evaluate(() => window.jupyterapp.commands.execute('docmanager:open', {
    path: 'nested dir/notes.txt',
  }).then(() => undefined));
  await page.locator('.jp-FileEditor .cm-content').waitFor();
  await copyPath('p', 'nested dir/notes.txt');
  await copyPath('Shift+KeyP', join(files, 'nested dir', 'notes.txt'));

  const picker = page.locator('.jlab-picker');
  const selected = picker.locator('[aria-selected=true]');
  for (const key of ['Space', 'Space']) await page.keyboard.press(key);
  await picker.waitFor();
  const rows = picker.getByRole('option');
  assert.equal(await rows.count(), 2);
  assert.equal(await rows.getByText('Open', { exact: true }).count(), 2);
  assert.match(await rows.first().innerText(), /notes.txt/);
  assert.match(await selected.innerText(), /example.ipynb/);
  await selected.locator('svg[data-icon="ui-components:notebook"]').waitFor();
  for (const [down, up] of [['Control+n', 'Control+p'], ['Control+j', 'Control+k'], ['ArrowDown', 'ArrowUp']]) {
    await page.keyboard.press(up);
    assert.match(await selected.innerText(), /notes.txt/);
    await page.keyboard.press(down);
    assert.match(await selected.innerText(), /example.ipynb/);
  }
  await page.keyboard.press('Control+y');
  await page.locator('.jp-Notebook').first().waitFor();
  for (const key of ['Space', 'Space']) await page.keyboard.press(key);
  const search = picker.getByRole('combobox');
  await search.fill('nested/nt');
  async function cycle(key, name) {
    await page.keyboard.press(key);
    assert.equal(await picker.getByRole('button', { name, exact: true }).getAttribute('aria-pressed'), 'true');
    assert.equal(await search.inputValue(), 'nested/nt');
    assert.ok(await search.evaluate(input => input === document.activeElement));
  }
  await cycle('Control+h', 'Workspace');
  await cycle('Tab', 'Recent & Open');
  await cycle('Shift+Tab', 'Workspace');
  await cycle('Control+l', 'Recent & Open');
  await cycle('Control+Shift+h', 'Other files');
  await cycle('Control+Shift+l', 'All');
  await cycle('Control+Shift+l', 'Notebooks');
  await cycle('Control+h', 'Workspace');
  assert.equal(await selected.count(), 0);
  await picker.getByText('Other files', { exact: true }).click();
  await selected.filter({ hasText: 'notes.txt' }).waitFor();
  await selected.locator('svg[data-icon="ui-components:file"]').waitFor();
  await picker.getByText('Recent & Open', { exact: true }).click();
  await selected.filter({ hasText: 'notes.txt' }).waitFor();
  await page.keyboard.press('Enter');
  await page.locator('.jp-FileEditor .cm-content').waitFor();

  await page.evaluate(() => window.jupyterapp.serviceManager.contents.rename(
    'nested dir/notes.txt', 'nested dir/renamed.txt').then(() => undefined));
  await page.locator('.lm-TabBar-tab').filter({ hasText: 'renamed.txt' }).first().waitFor();
  await copyPath('p', 'nested dir/renamed.txt');
  await page.keyboard.press(mod + '+t');
  await page.locator('.jp-Launcher').first().waitFor();
  assert.equal(await page.evaluate(() =>
    window.jupyterapp.commands.isEnabled('jlab-gui-hints:copyRelativePath')), false);
  await copyPath('p', 'nested dir/renamed.txt');

  await testTerminal(t, page, files, 'ws:');
  await application.close();
  await assert.rejects(fetch(url, { signal: AbortSignal.timeout(1500) }));
});

test('local HTML opens in the default browser and stays editable in Lab', {
  timeout: 90000, skip: process.platform !== 'linux',
}, async t => {
  const dir = temporary(t);
  const files = join(dir, 'files');
  const repo = resolve(import.meta.dirname, '../..');
  const name = 'Report #1%.HTM';
  const file = join(files, 'nested', name);
  const legacy = 'nested/legacy.html';
  mkdirSync(join(files, 'nested'), { recursive: true });
  writeFileSync(file, '<h1>Local report</h1>');
  writeFileSync(join(files, legacy), '<h1>Previously viewed report</h1>');
  cpSync(join(repo, '_extensions'), join(dir, 'data/labextensions'), { recursive: true });

  const bin = join(dir, 'bin');
  const log = join(dir, 'browser.log');
  mkdirSync(bin);
  writeFileSync(log, '');
  writeFileSync(join(bin, 'xdg-mime'), '#!/bin/sh\nprintf "test-browser.desktop\\n"\n', { mode: 0o700 });
  writeFileSync(join(bin, 'gtk-launch'),
    '#!/bin/sh\ntest "$1" = "--" && test "$2" = "test-browser.desktop" || exit 1\nprintf "%s\\n" "$3" >> "$JLAB_BROWSER_LOG"\n',
    { mode: 0o700 });

  const port = await freePort();
  const url = 'http://127.0.0.1:' + port + '/lab';
  const command = [python, '-m', 'jupyterlab', '--no-browser', '--ip=127.0.0.1', '--port=' + port,
    '--ServerApp.port_retries=0', '--LabApp.expose_app_in_browser=True'];
  const config = '[server]\nurl=' + JSON.stringify(url) + '\ncommand=' + JSON.stringify(command) +
    '\ncwd=' + JSON.stringify(files) + '\nlocal_root=' + JSON.stringify(files);
  const { application, page } = await launch(t, config, {
    PATH: bin + delimiter + process.env.PATH, JLAB_BROWSER_LOG: log,
    JUPYTER_PATH: join(dir, 'data'), JUPYTER_DATA_DIR: join(dir, 'data'),
    JUPYTER_RUNTIME_DIR: join(dir, 'runtime'), JUPYTER_CONFIG_DIR: join(dir, 'config'),
  });
  await page.waitForFunction(() => window.jupyterapp?.commands.hasCommand('jlab-gui-hints:picker'));
  await page.evaluate(() => window.jupyterapp.restored);
  const listing = page.locator('.jp-DirListing');
  await listing.getByText('nested', { exact: true }).dblclick();
  const row = listing.locator('.jp-DirListing-item').filter({ hasText: name });
  const expected = pathToFileURL(realpathSync(file)).href;
  async function expectOpens(count) {
    await t.waitFor(() => assert.equal(readFileSync(log, 'utf8'), (expected + '\n').repeat(count)));
    assert.equal(await page.locator('.lm-TabBar-tab').filter({ hasText: name }).count(), 0);
  }
  await row.dblclick();
  await expectOpens(1);
  await row.click();
  await page.keyboard.press('Enter');
  await expectOpens(2);
  await page.evaluate(path => window.jupyterapp.commands.execute('filebrowser:open-path', { path })
    .then(() => undefined), '/nested/' + name);
  await expectOpens(3);

  await page.evaluate(() => window.jupyterapp.commands.execute('jlab-gui-hints:picker').then(() => undefined));
  const picker = page.locator('.jlab-picker');
  await picker.getByRole('button', { name: 'Workspace' }).click();
  await picker.getByRole('option').filter({ hasText: name }).click();
  await picker.waitFor({ state: 'detached' });
  await expectOpens(4);

  await row.click({ button: 'right' });
  const labels = page.locator('.lm-Menu-itemLabel');
  await labels.getByText('Open With', { exact: true }).hover();
  await labels.getByText('Editor', { exact: true }).click();
  await page.locator('.jp-FileEditor .cm-content').filter({ hasText: 'Local report' }).waitFor();
  assert.equal(readFileSync(log, 'utf8'), (expected + '\n').repeat(4));

  async function openViewer(lab) {
    await lab.evaluate(path => window.jupyterapp.commands.execute('docmanager:open', {
      path, factory: 'HTML Viewer',
    }).then(widget => widget.context.ready), legacy);
    await lab.locator('.jp-HTMLViewer').waitFor();
  }
  async function openFromPicker(lab, filename, workspace = false) {
    await lab.evaluate(() => window.jupyterapp.commands.execute('jlab-gui-hints:picker').then(() => undefined));
    const dialog = lab.locator('.jlab-picker');
    if (workspace) await dialog.getByRole('button', { name: 'Workspace' }).click();
    await dialog.getByRole('combobox').fill(filename);
    await dialog.getByRole('option').filter({ hasText: filename }).waitFor();
    await lab.keyboard.press('Enter');
    await dialog.waitFor({ state: 'detached' });
  }

  await openViewer(page);
  await openFromPicker(page, 'legacy.html');
  assert.equal(await page.locator('.jp-HTMLViewer').count(), 1);
  await page.locator('.lm-TabBar-tab').filter({ hasText: 'legacy.html' }).locator('.lm-TabBar-tabCloseIcon').click();
  await page.locator('.jp-HTMLViewer').waitFor({ state: 'detached' });
  await openFromPicker(page, 'legacy.html');
  await t.waitFor(() => assert.equal(readFileSync(log, 'utf8'),
    (expected + '\n').repeat(4) + (pathToFileURL(realpathSync(join(files, legacy))).href + '\n').repeat(2)));
  assert.equal(await page.locator('.jp-HTMLViewer').count(), 0);

  const executablePath = process.env.JLAB_TEST_BROWSER_EXECUTABLE || chromium.executablePath();
  await t.test('browser picker uses Jupyter file URLs for open and workspace HTML', {
    skip: !existsSync(executablePath),
  }, async t => {
    const browser = await chromium.launch({ executablePath });
    t.after(() => browser.close());
    const context = await browser.newContext();
    const cookies = await application.evaluate(({ BrowserWindow }, url) =>
      BrowserWindow.getAllWindows()[0].webContents.session.cookies.get({ url }), url);
    await context.addCookies(cookies.map(({ name, value, path, domain, httpOnly, secure }) =>
      ({ name, value, path, domain, httpOnly, secure })));
    const lab = await context.newPage();
    await lab.goto(url);
    assert.equal(new URL(lab.url()).pathname, '/lab');
    await lab.waitForFunction(() => window.jupyterapp?.commands.hasCommand('jlab-gui-hints:picker'));
    await lab.evaluate(() => window.jupyterapp.restored);
    await openViewer(lab);
    const expectedFiles = [
      ['legacy.html', false, '/files/nested/legacy.html', 'Previously viewed report'],
      [name, true, '/files/nested/Report%20%231%25.HTM', 'Local report'],
    ];
    for (const [filename, workspace, pathname, title] of expectedFiles) {
      const popup = context.waitForEvent('page');
      await openFromPicker(lab, filename, workspace);
      const tab = await popup;
      await tab.getByRole('heading', { name: title }).waitFor();
      assert.equal(new URL(tab.url()).pathname, pathname);
      assert.equal(await tab.evaluate(() => window.opener === null), true);
      await tab.close();
    }
    assert.equal(new URL(lab.url()).pathname, '/lab');
  });
});

test('password login, file operations and leaving an external Jupyter server running', { timeout: 90000 }, async t => {
  const dir = temporary(t);
  const port = await freePort();
  const files = join(dir, 'files');
  mkdirSync(files);
  const tls = process.platform === 'linux' && process.env.JLAB_TEST_TLS === '1';
  const profile = tls ? secureFixture(dir) : {};
  const origin = (tls ? 'https://lab.localhost:' : 'http://127.0.0.1:') + port;
  const password = randomBytes(18).toString('hex');
  const hash = execFileSync(python, ['-c', 'import sys; from jupyter_server.auth.security import passwd; print(passwd(sys.stdin.read()))'],
    { input: password, encoding: 'utf8' }).trim();
  const config = ['c.PasswordIdentityProvider.hashed_password = ' + JSON.stringify(hash)];
  if (tls) config.push('c.ServerApp.local_hostnames = ["lab.localhost", "localhost"]',
    'c.ServerApp.certfile = ' + JSON.stringify(join(dir, 'server.crt')),
    'c.ServerApp.keyfile = ' + JSON.stringify(join(dir, 'server.key')));
  writeFileSync(join(dir, 'jupyter_server_config.py'), config.join('\n'));
  const child = spawn(python, ['-m', 'jupyterlab', '--no-browser', '--ip=127.0.0.1', '--port=' + port,
    '--ServerApp.port_retries=0', '--ServerApp.base_url=/user/me/', '--LabApp.expose_app_in_browser=True'], {
    cwd: files, stdio: 'ignore', env: { ...process.env, HOME: dir, JUPYTER_CONFIG_DIR: dir,
      JUPYTER_RUNTIME_DIR: join(dir, 'runtime'), JUPYTER_DATA_DIR: join(dir, 'data'),
      JUPYTERLAB_SETTINGS_DIR: join(dir, 'settings'), JUPYTERLAB_WORKSPACES_DIR: join(dir, 'workspaces') },
  });
  const exited = once(child, 'exit');
  t.after(async () => {
    child.kill('SIGTERM');
    await exited;
  });
  await t.waitFor(() => readFileSync(join(dir, 'runtime', 'jpserver-' + child.pid + '.json')), { timeout: 30000 });
  const { application, page } = await launch(t, '[server]\nurl="' + origin + '/user/me/lab"', profile);
  const field = page.locator('#password_input');
  await field.fill('invalid');
  await page.locator('#login_submit').click();
  await page.locator('.message.error').waitFor();
  await field.fill(password);
  await page.locator('#login_submit').click();
  await page.locator('.jp-FileBrowser').first().waitFor();
  await page.keyboard.press('Escape');
  const chooser = page.waitForEvent('filechooser');
  await page.locator('.jp-FileBrowser [title*="Upload Files"]').first().click();
  await (await chooser).setFiles({ name: 'roundtrip.txt', mimeType: 'text/plain', buffer: Buffer.from('desktop upload') });
  const item = page.locator('.jp-DirListing-item').filter({ hasText: 'roundtrip.txt' }).first();
  await item.waitFor();
  assert.equal(readFileSync(join(files, 'roundtrip.txt'), 'utf8'), 'desktop upload');
  const destination = join(dir, 'download.txt');
  await application.evaluate(({ BrowserWindow }, path) => {
    BrowserWindow.getAllWindows()[0].webContents.session.once('will-download', (_, item) => item.setSavePath(path));
  }, destination);
  await item.click({ button: 'right' });
  await page.locator('.lm-Menu-itemLabel').getByText('Download', { exact: true }).first().click();
  await t.waitFor(() => assert.equal(readFileSync(destination, 'utf8'), 'desktop upload'));
  if (tls) await testTerminal(t, page, files, 'wss:');
  await application.close();
  assert.equal(child.exitCode, null);
  assert.equal(child.signalCode, null);
});

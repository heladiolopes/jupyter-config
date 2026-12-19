import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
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

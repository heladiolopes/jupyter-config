import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { listen, launch, temporary } from './fixture.js';

test('native shortcuts reach the page without opening browser controls', async t => {
  let loads = 0;
  const origin = await listen(t, (req, res) => {
    if (req.url === '/lab') loads++;
    res.setHeader('Content-Type', 'text/html');
    res.end('<input id="edit"><script>window.keys=[];addEventListener("keydown",e=>{if(e.isTrusted) keys.push(e.code)})</script>');
  });
  const { application, page } = await launch(t, '[server]\nurl="' + origin + '/lab"');
  await page.locator('#edit').waitFor();
  const properties = await application.evaluate(({ BrowserWindow, Menu }) => {
    const win = BrowserWindow.getAllWindows()[0];
    const prefs = win.webContents.getLastWebPreferences();
    win.webContents.openDevTools();
    return [prefs.nodeIntegration, prefs.sandbox, prefs.contextIsolation,
      win.webContents.session.isPersistent(), Menu.getApplicationMenu() === null];
  });
  assert.deepEqual(properties, [false, true, true, false, process.platform !== 'darwin']);
  assert.equal(await page.evaluate(() => typeof window.require), 'undefined');
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control';
  for (const key of ['r', 't', 'w', 'l', 'n', 'f', 'p', 's']) {
    await page.keyboard.press(mod + '+' + key);
    assert.ok(await page.evaluate(code => keys.includes(code), 'Key' + key.toUpperCase()), key);
  }
  for (const key of ['F5', 'F12', mod + '+Shift+r', 'Control+Shift+i', 'Meta+Alt+i']) {
    await page.keyboard.press(key);
  }
  assert.ok(await page.evaluate(() => keys.includes('F5') && keys.includes('F12')));
  assert.equal(await application.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows().some(w => w.webContents.isDevToolsOpened())), false);
  assert.equal(loads, 1);
  assert.equal(application.windows().length, 1);
  const edit = page.locator('#edit');
  await edit.fill('Clipboard test');
  await page.keyboard.press(mod + '+a');
  await page.keyboard.press(mod + '+x');
  assert.equal(await edit.inputValue(), '');
  await page.keyboard.press(mod + '+v');
  assert.equal(await edit.inputValue(), 'Clipboard test');
});

test('allowed authentication redirects stay inside and external links require input', async t => {
  const auth = await listen(t, (_, res) => {
    res.writeHead(302, { Location: origin + '/user/me/lab' }).end();
  });
  const origin = await listen(t, (req, res) => {
    if (req.url === '/hub/login') {
      res.writeHead(302, { Location: auth + '/login' }).end();
      return;
    }
    res.setHeader('Content-Type', 'text/html');
    res.end('<a href="https://example.org/one">Link</a><a target="_blank" href="https://example.org/two">Popup</a>');
  });
  const { application, page } = await launch(t, '[server]\nurl="' + origin + '/hub/login"\n[browser]\nauth_origins=["' + auth + '"]');
  await page.waitForURL(origin + '/user/me/lab');
  await application.evaluate(({ shell }) => {
    globalThis.opened = [];
    shell.openExternal = async url => { globalThis.opened.push(url); };
  });
  await page.evaluate(() => window.open('https://example.org/unsolicited'));
  await page.getByText('Popup').click();
  await page.getByText('Link').click({ noWaitAfter: true });
  // Playwright waits indefinitely for a cancelled cross-origin navigation.
  await t.waitFor(async () => assert.deepEqual(await application.evaluate(() => globalThis.opened),
    ['https://example.org/two', 'https://example.org/one']));
  assert.equal(page.url(), origin + '/user/me/lab');
  assert.equal(application.windows().length, 1);
});

test('a trusted navigation origin still requires a valid TLS certificate', async t => {
  const dir = temporary(t);
  const key = join(dir, 'key.pem');
  const cert = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  const tls = createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (_, res) => res.end('unsafe'));
  tls.listen(0, '127.0.0.1');
  await once(tls, 'listening');
  t.after(() => tls.close());
  const target = 'https://127.0.0.1:' + tls.address().port;
  const origin = await listen(t, (_, res) => res.end('hello'));
  const { application, page } = await launch(t, '[server]\nurl="' + origin + '"\n[browser]\nauth_origins=["' + target + '"]');
  await page.getByText('hello').waitFor();
  const error = await application.evaluate(async ({ BrowserWindow }, address) => {
    try {
      await BrowserWindow.getAllWindows()[0].loadURL(address);
    } catch (error) {
      return error.message;
    }
  }, target);
  assert.match(error, /^ERR_CERT_/);
});

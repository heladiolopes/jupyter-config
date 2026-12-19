import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { connection, options, parseConfig, paths, readURL } from '../app/config.js';
import { firstRequest, route, secureSession } from '../app/navigation.js';
import { geometry, windowState } from '../app/window.js';
import { temporary } from './fixture.js';

test('default paths, native platform conventions and window options', () => {
  assert.deepEqual(paths('linux', { XDG_CONFIG_HOME: '/conf', XDG_STATE_HOME: 'relative' }, '/home/me'), {
    config: '/conf/jlab-desktop/config.toml', state: '/home/me/.local/state/jlab-desktop/window.json',
  });
  assert.equal(paths('darwin', {}, '/Users/me').config, '/Users/me/Library/Application Support/JLab Desktop/config.toml');
  const config = parseConfig('', '/example');
  assert.equal(config.target.url.href, 'http://127.0.0.1:8888/lab');
  assert.deepEqual(config.server.command, []);
  assert.equal(config.window.width, 1440);
  assert.equal(config.browser.spellcheck || config.browser.devtools, false);
  assert.throws(() => options(['--config', 'file', '--url-stdin']));
  assert.throws(() => options(['--unknown']));
});

test('stdin parses jlab output without retaining the token in the destination', async () => {
  const input = Readable.from(['https://server/user/a/lab?foo=2&to', 'ken=secret#tab\nRoot: /abc\n']);
  const override = await readURL(input);
  const config = parseConfig('[server]\ncommand=["jupyter","lab"]\ncwd="project"\n[browser]\nauth_origins=["https://sso/"]', '/d/config.toml', override);
  assert.equal(config.target.url.href, 'https://server/user/a/lab?foo=2#tab');
  assert.equal(config.server.cwd, '/d/project');
  assert.deepEqual(config.browser.auth_origins, ['https://sso']);
  assert.deepEqual(config.server.command, []);
  assert.equal(config.server.local_root, '');
  const intercept = firstRequest(override);
  const handle = (url, resourceType = 'mainFrame') => {
    let result;
    intercept({ resourceType, url, requestHeaders: { Accept: '*' } }, value => { result = value; });
    return result;
  };
  const target = 'https://server/user/a/lab?foo=2';
  assert.deepEqual(handle('https://sso/login'), {});
  assert.deepEqual(handle(target, 'subFrame'), {});
  assert.deepEqual(handle(target).requestHeaders, { Accept: '*', Authorization: 'token secret' });
  assert.deepEqual(handle(target), {});
  await assert.rejects(readURL(Readable.from(['JupyterLab is stopped.\n'])));
});

test('configuration rejects unsafe URLs, credentials and invalid values without echoing secrets', () => {
  for (const line of [
    'server.url="https://server/lab?token=secret"', 'server.url="https://u:secret@host"',
    'server.url="https://lab/#access_token=secret"', 'server.url="https://lab/?password=secret"',
    'server.command=["jupyter","--ServerApp.token=secret"]', 'server.url="file:///secret"',
    'server.command="run secret"', 'server.token="secret"', 'server.startup_timeout=-1',
    'browser.auth_origins=["https://sso/path"]', 'window.remember_size=1',
    'window.height=0', 'browser.devtools="true"', '[server]\nurl="secret',
  ]) {
    assert.throws(() => parseConfig(line, '/config'), error => !error.message.includes('secret'), line);
  }
  assert.throws(() => connection('https://host/lab?token=a&token=b', true));
  assert.throws(() => connection('https://host/lab?token=a%0d%0aheader', true));
});

test('local HTML roots are scoped to loopback connections and follow jlab url through stdin', async () => {
  const root = '/my project';
  const config = 'server.local_root="' + root + '"';
  assert.equal(parseConfig(config, '/config').server.local_root, root);
  assert.equal(parseConfig(config + '\nserver.url="https://lab.example/lab"', '/config').server.local_root, '');
  const local = connection('http://localhost:8888/lab');
  assert.equal(parseConfig(config, '/config', local).server.local_root, '');
  assert.equal(parseConfig(config, '/config', local, root).server.local_root, root);
  assert.equal(parseConfig(config, '/config', connection('https://remote/lab'), root).server.local_root, '');
  const piped = await readURL(Readable.from(['http://localhost:8888/lab\nRo', 'ot: /project with spaces\n']));
  assert.equal(parseConfig(config, '/config', piped).server.local_root, '/project with spaces');
  assert.equal(parseConfig(config, '/config', piped, root).server.local_root, root);
  const urlOnly = await readURL(Readable.from(['http://localhost:8888/lab\n']));
  assert.equal(parseConfig(config, '/config', urlOnly).server.local_root, '');
  assert.equal(options(['--url-stdin', '--local-root', root])['local-root'], root);
  assert.throws(() => options(['--local-root', root]));
  assert.throws(() => options(['--url-stdin', '--local-root', 'relative']));
  assert.throws(() => parseConfig('server.local_root="relative"', '/config'));
});

test('navigation uses parsed origins, blocks arbitrary protocols and scopes permissions', () => {
  const origins = new Set(['https://lab', 'https://sso']);
  for (const value of ['https://lab/user/me/lab', 'https://sso/login']) assert.equal(route(value, origins), 'internal');
  for (const value of ['https://lab.example/', 'http://lab', 'https://lab:9999']) assert.equal(route(value, origins), 'external');
  for (const value of ['file:///tmp', 'javascript:alert(1)', 'data:text/plain,hello', 'https://lab@other', 'https://x/?token=a']) {
    assert.equal(route(value, origins), 'block');
  }
  let check;
  secureSession({
    setPermissionCheckHandler(listener) { check = listener; },
    setPermissionRequestHandler() {}, on() {},
  }, connection('https://lab'));
  assert.equal(check(null, 'clipboard-read', 'https://lab', { isMainFrame: true }), true);
  assert.equal(check(null, 'clipboard-read', 'https://lab', { isMainFrame: false }), false);
  assert.equal(check(null, 'clipboard-read', 'https://other', { isMainFrame: true }), false);
  assert.equal(check(null, 'openExternal', 'https://lab', { isMainFrame: true }), false);
});

test('geometry restores normal bounds, handles missing monitors and excludes Wayland position', t => {
  const prefs = parseConfig('', '/config').window;
  const displays = [{ workArea: { x: 0, y: 24, width: 1024, height: 768 } }];
  const previous = { x: 940, y: 690, width: 800, height: 600 };
  assert.deepEqual(geometry(prefs, previous, displays, false), { width: 800, height: 600, x: 224, y: 192 });
  assert.deepEqual(geometry(prefs, previous, displays, true), { width: 800, height: 600 });
  assert.deepEqual(geometry(prefs, { ...previous, x: -100 }, displays, false), { width: 800, height: 600 });
  const file = join(temporary(t), 'state.json');
  writeFileSync(file, '{');
  const screen = { getPrimaryDisplay: () => displays[0], getAllDisplays: () => displays };
  const state = windowState(file, prefs, screen, false);
  assert.deepEqual(state.bounds, { width: 1024, height: 768 });
  state.save({ getNormalBounds: () => previous, isMaximized: () => true });
  assert.deepEqual(JSON.parse(readFileSync(file)), { ...previous, maximized: true });
  assert.equal(windowState(file, prefs, screen, false).maximized, true);
});

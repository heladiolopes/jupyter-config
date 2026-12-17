// Run separately with a Go-installed jlab on PATH. Uses a clean, private
// installation to exercise the actual download, pipe and offline relaunch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { once } from 'node:events';
import { paths } from '../app/config.js';
import { listen, temporary } from './fixture.js';

test('Go-installed desktop authenticates from stdin, then reuses Electron offline', async t => {
  const home = temporary(t);
  const token = randomBytes(16).toString('hex');
  let visits = 0;
  let exposed = false;
  const sso = await listen(t, (req, res) => {
    if (req.headers.authorization || req.url.includes(token)) exposed = true;
    res.writeHead(302, { Location: origin + '/landing' }).end();
  });
  const config = paths(process.platform, { XDG_CONFIG_HOME: join(home, 'config') }, home).config;
  mkdirSync(dirname(config), { recursive: true });
  writeFileSync(config, '[browser]\nauth_origins=["' + sso + '"]');
  const origin = await listen(t, (req, res) => {
    if (req.url === '/lab' && !req.headers.cookie && req.headers.authorization === 'token ' + token) {
      res.setHeader('Set-Cookie', 'session=ok; HttpOnly; SameSite=Lax');
      res.writeHead(302, { Location: sso + '/login' }).end();
    } else if (req.url === '/landing') {
      res.setHeader('Content-Type', 'text/html');
      res.end('<script>fetch("/check").then(() => window.close())</script>');
    } else {
      if (req.url === '/check' && req.headers.cookie === 'session=ok' && !req.headers.authorization) visits++;
      res.end();
    }
  });
  for (let i = 1; i <= 2; i++) {
    const env = { ...process.env, HOME: home, XDG_DATA_HOME: join(home, 'data'),
      XDG_CONFIG_HOME: join(home, 'config'), XDG_STATE_HOME: join(home, 'state'), XDG_CACHE_HOME: join(home, 'cache') };
    if (i === 2) env.HTTPS_PROXY = 'http://127.0.0.1:1';
    const cli = spawn('jlab', ['desktop', '--url-stdin'], { env, timeout: 900000 });
    let log = '';
    for (const stream of [cli.stdout, cli.stderr]) stream.on('data', chunk => { log += chunk; });
    cli.stdin.end(origin + '/lab?token=' + token + '\nRoot: /example\n');
    const [code] = await once(cli, 'exit');
    assert.ok(!log.includes(token), 'token appeared in client output');
    assert.equal(exposed, false, 'credential leaked to sign-in origin');
    assert.equal(code, 0, log);
    assert.equal(visits, i);
    assert.equal(log.includes('Downloading Electron'), i === 1);
  }
});

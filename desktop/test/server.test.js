import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { startServer } from '../app/server.js';
import { connection } from '../app/config.js';
import { listen, temporary } from './fixture.js';

async function fixture(t, program) {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  return {
    target: connection('http://127.0.0.1:' + port + '/base/lab'),
    server: {
      command: [process.execPath, '-e', program, String(port)], cwd: temporary(t),
      startup_timeout: 4, shutdown_timeout: 1,
    },
  };
}

const serve = [
  'require("node:fs").writeFileSync("pid",String(process.pid));',
  'require("node:http").createServer((req,res)=>{',
  'if(req.url!=="/base/api/kernelspecs" || !process.env.JUPYTER_TOKEN ||',
  'req.headers.authorization!=="token "+process.env.JUPYTER_TOKEN) return res.writeHead(403).end();',
  'res.end(JSON.stringify({kernelspecs:{}}));',
  '}).listen(Number(process.argv[1]),"127.0.0.1");',
].join('\n');

function assertGone(config) {
  const pid = Number(readFileSync(join(config.server.cwd, 'pid'), 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
}

test('occupied ports and remote targets never spawn a local child', async t => {
  const existing = await listen(t, (_, res) => res.end('still alive'));
  const config = await fixture(t, serve);
  for (const value of [existing, 'https://example.org/lab']) {
    config.target = connection(value);
    await assert.rejects(startServer(config, new AbortController().signal), /loopback|port/);
  }
  assert.equal(existsSync(join(config.server.cwd, 'pid')), false);
  assert.equal(await (await fetch(existing)).text(), 'still alive');
});

test('authenticated readiness, graceful termination and forced shutdown', async t => {
  for (const ignore of [false, true]) {
    const config = await fixture(t, (ignore ? 'process.on("SIGTERM",()=>{});' : '') + serve);
    const owned = await startServer(config, new AbortController().signal);
    assert.match(owned.token, /^[0-9a-f]{64}$/);
    await Promise.all([owned.stop(), owned.stop()]);
    assertGone(config);
  }
});

test('startup failures, timeout and cancellation clean up the child', async t => {
  const config = await fixture(t, 'process.exit(1)');
  await assert.rejects(startServer(config, new AbortController().signal), /exited/);
  config.server.command = ['/missing/executable'];
  await assert.rejects(startServer(config, new AbortController().signal), /exited/);
  for (const abort of [true, false]) {
    const blocked = await fixture(t, 'require("node:fs").writeFileSync("pid", String(process.pid));setInterval(()=>{},1000)');
    blocked.server.startup_timeout = 1;
    const controller = new AbortController();
    const task = startServer(blocked, controller.signal);
    if (abort) {
      await t.waitFor(() => assert.ok(existsSync(join(blocked.server.cwd, 'pid'))));
      controller.abort();
    }
    await assert.rejects(task, abort ? /abort/i : /not ready/);
    assertGone(blocked);
  }
});

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { isLoopback } from './config.js';

async function checkPort(url) {
  const host = url.hostname === '[::1]' ? '::1' : url.hostname;
  if (!isLoopback(url)) {
    throw new Error('A managed server requires a loopback URL.');
  }
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
  for (const address of host === 'localhost' ? ['127.0.0.1', '::1'] : [host]) {
    const listener = createServer();
    try {
      listener.listen({ host: address, port, exclusive: true });
      await once(listener, 'listening');
    } catch (error) {
      if (host === 'localhost' && ['EADDRNOTAVAIL', 'EAFNOSUPPORT'].includes(error.code)) continue;
      throw new Error('Cannot start Jupyter on port ' + port + '. Check whether it is already in use.');
    } finally {
      listener.close();
    }
  }
}

async function ready(url, token, signal) {
  const endpoint = new URL(url);
  endpoint.pathname = endpoint.pathname.replace(/\/lab(?:\/.*)?$/, '').replace(/\/$/, '') + '/api/kernelspecs';
  endpoint.search = endpoint.hash = '';
  try {
    const response = await fetch(endpoint, {
      headers: { Authorization: 'token ' + token },
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return false;
    }
    return Boolean((await response.json()).kernelspecs);
  } catch {
    return false;
  }
}

// Only a foreground command spawned here can produce a shutdown handle.
export async function startServer({ server, target }, signal) {
  await checkPort(target.url);
  signal.throwIfAborted();
  const token = randomBytes(32).toString('hex');
  const [executable, ...args] = server.command;
  const child = spawn(executable, args, {
    cwd: server.cwd || undefined,
    env: { ...process.env, JUPYTER_TOKEN: token },
    detached: true,
    stdio: 'ignore', // Jupyter may print token-bearing URLs on either stream.
  });
  const exited = new Promise(resolve => {
    child.once('error', resolve);
    child.once('exit', resolve);
  });
  const live = () => child.pid > 1 && child.exitCode === null && child.signalCode === null;
  function signalGroup(signal) {
    // detached creates a new POSIX process group with the child's PID as
    // its ID. Never signal a group after its tracked leader has exited.
    if (!live()) return;
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if (error.code !== 'ESRCH') child.kill(signal);
    }
  }
  let stopping;
  function stop() {
    return stopping ??= (async () => {
      if (!live()) return;
      // Allow Jupyter itself to close kernels before escalating to its group.
      signalGroup('SIGTERM');
      const timer = setTimeout(() => signalGroup('SIGKILL'), server.shutdown_timeout * 1000);
      await exited;
      clearTimeout(timer);
    })();
  }
  try {
    const deadline = AbortSignal.timeout(server.startup_timeout * 1000);
    const startup = AbortSignal.any([signal, deadline]);
    while (!startup.aborted && live()) {
      if (await ready(target.url, token, startup) && live() && !startup.aborted) {
        return { token, stop, exited };
      }
      await Promise.race([sleep(150), exited]);
    }
    signal.throwIfAborted();
    if (!live()) throw new Error('Jupyter exited during startup. Check server.command and server.cwd.');
    throw new Error('Jupyter was not ready in time. Check its URL, port and startup timeout.');
  } catch (error) {
    await stop();
    throw error;
  }
}

import { _electron as electron } from 'playwright';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';

export function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), 'jlab-desktop-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export async function listen(t, handler) {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return 'http://127.0.0.1:' + server.address().port;
}

export async function launch(t, text, env = {}) {
  let application;
  const dir = mkdtempSync(join(tmpdir(), 'jlab-desktop-'));
  t.after(async () => {
    await application?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const config = join(dir, 'desktop.toml');
  writeFileSync(config, text);
  const executablePath = process.env.JLAB_DESKTOP_EXECUTABLE;
  const args = executablePath ? ['--'] : [resolve(import.meta.dirname, '..')];
  application = await electron.launch({
    args: [...args, '--config', config], executablePath, chromiumSandbox: true,
    env: {
      ...process.env, HOME: dir, XDG_CONFIG_HOME: join(dir, 'config'),
      XDG_DATA_HOME: join(dir, 'data'), XDG_STATE_HOME: join(dir, 'state'),
      XDG_CACHE_HOME: join(dir, 'cache'), ...env,
    },
    timeout: 30000,
  });
  application.once('close', () => { application = undefined; });
  const page = await application.firstWindow({ timeout: 45000 });
  // A failing test may leave an unsaved notebook in this disposable profile.
  await application.evaluate(({ dialog }) => { dialog.showMessageBoxSync = () => 1; });
  page.setDefaultTimeout(20000);
  return { application, page, dir };
}

import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);

export function labPath(url) {
  return url.pathname.match(/^(.*?\/lab)(?:\/(?:tree|workspaces)(?:\/.*)?|\/?)$/)?.[1];
}

export function registerLocalHTML(contents, target, root, open) {
  const lab = labPath(target);
  contents.ipc.handle('open-local-html', async ({ senderFrame }, path) => {
    const url = URL.parse(senderFrame?.url ?? '');
    if (!lab || senderFrame !== contents.mainFrame || url?.origin !== target.origin ||
        labPath(url) !== lab) {
      throw new Error('Local HTML files can only be opened from JupyterLab.');
    }
    let fileURL;
    try {
      fileURL = await localHTMLURL(root, path);
    } catch (error) {
      return error.message;
    }
    try {
      await open(fileURL);
    } catch {
      return 'Unable to open the HTML file in the default browser.';
    }
  });
}

export async function localHTMLURL(root, path) {
  if (typeof path !== 'string' || isAbsolute(path) || path.includes('\0') ||
      path.split('/').some(part => !part || part === '.' || part === '..') ||
      !['.html', '.htm'].includes(extname(path).toLowerCase())) {
    throw new Error('Expected a project-relative HTML file path.');
  }
  try {
    const directory = await realpath(root);
    const file = await realpath(resolve(directory, path));
    const fromRoot = relative(directory, file);
    if (!fromRoot || isAbsolute(fromRoot) || fromRoot === '..' || fromRoot.startsWith('../') ||
        !(await stat(file)).isFile()) {
      throw new Error();
    }
    return pathToFileURL(file).href;
  } catch {
    throw new Error('Unable to open an HTML file from the local project.');
  }
}

export async function openInBrowser(app, url) {
  const options = { timeout: 10000 };
  if (process.platform === 'darwin') {
    const { path } = await app.getApplicationInfoForProtocol('https://example.com/');
    if (!isAbsolute(path)) throw new Error('No default browser.');
    await run('/usr/bin/open', ['-a', path, url], options);
    return;
  }
  const { stdout } = await run('xdg-mime', ['query', 'default', 'x-scheme-handler/https'], options);
  const desktopId = stdout.trim();
  if (!/^[\w.-]+\.desktop$/.test(desktopId)) throw new Error('No default browser.');
  await run('gtk-launch', ['--', desktopId, url], options);
}

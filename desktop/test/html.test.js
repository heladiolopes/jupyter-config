import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { localHTMLURL, registerLocalHTML } from '../app/html.js';
import { temporary } from './fixture.js';

test('local HTML URLs preserve filename characters and stay inside the project', async t => {
  const directory = temporary(t);
  const root = join(directory, 'root');
  const name = 'nested/Report #1%.HTM';
  mkdirSync(join(root, 'nested'), { recursive: true });
  writeFileSync(join(root, name), '<html></html>');
  mkdirSync(join(root, 'folder.html'));
  writeFileSync(join(directory, 'outside.html'), '<html></html>');
  symlinkSync(join(directory, 'outside.html'), join(root, 'link.html'));
  assert.equal(await localHTMLURL(root, name), pathToFileURL(join(realpathSync(root), name)).href);
  for (const path of ['missing.htm', 'folder.html', 'link.html', 'nested/../inside.html',
    '../outside.html', '/tmp/outside.html', 'file:///tmp/outside.html', 'a.html\n', 'file.txt', 'null\0.html']) {
    await assert.rejects(localHTMLURL(root, path), /HTML file/, path);
  }
});

test('only the configured Lab main frame can request a local HTML launch', async t => {
  const root = temporary(t);
  writeFileSync(join(root, 'file.html'), '<html></html>');
  const target = new URL('http://127.0.0.1/user/me/lab/tree/notebook.ipynb');
  const mainFrame = { url: target.href };
  let invoke;
  const opened = [];
  registerLocalHTML({ mainFrame, ipc: { handle: (_, listener) => { invoke = listener; } } },
    target, root, async url => { opened.push(url); });
  await assert.rejects(invoke({ senderFrame: { url: target.href } }, 'file.html'), /only be opened/);
  await assert.rejects(invoke({ senderFrame: null }, 'file.html'), /only be opened/);
  for (const url of ['http://127.0.0.1/user/me/files/file.html', 'http://127.0.0.1/user/me/laboratory',
    'http://127.0.0.1/user/other/lab', 'http://localhost/user/me/lab']) {
    mainFrame.url = url;
    await assert.rejects(invoke({ senderFrame: mainFrame }, 'file.html'), /only be opened/);
  }
  mainFrame.url = 'http://127.0.0.1/user/me/lab/workspaces/project';
  assert.match(await invoke({ senderFrame: mainFrame }, 'missing.html'), /local project/);
  assert.equal(await invoke({ senderFrame: mainFrame }, 'file.html'), undefined);
  assert.deepEqual(opened, [pathToFileURL(join(realpathSync(root), 'file.html')).href]);
});

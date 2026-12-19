const { contextBridge, ipcRenderer } = require('electron');

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('jlabDesktop', {
    openLocalHTML: path => ipcRenderer.invoke('open-local-html', path),
  });
}

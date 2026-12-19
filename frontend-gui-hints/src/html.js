function htmlPath(contents, path) {
  const name = path.toLowerCase();
  if ((!name.endsWith(".html") && !name.endsWith(".htm")) || contents.driveName(path)) return;
  return contents.localPath(path);
}

export function installHTMLBrowserOpen(documents, contents, desktop, report) {
  if (!desktop?.openLocalHTML) return;

  function openHTML(path, factory) {
    if (factory && factory !== "default") return;
    const localPath = htmlPath(contents, path);
    if (!localPath) return;
    return desktop.openLocalHTML(localPath).then(error => {
      if (error) throw new Error(error);
    });
  }

  for (const method of ["open", "openOrReveal"]) {
    const original = documents[method].bind(documents);
    documents[method] = (path, factory, ...args) => {
      const opening = openHTML(path, factory);
      if (!opening) return original(path, factory, ...args);
      void opening.catch(error => report(error.message));
    };
  }
  return openHTML;
}

export function browserPickerOpen(contents, openTab, fileURL) {
  return (path, signal) => {
    const localPath = htmlPath(contents, path);
    if (!localPath) return;
    // Reserve the tab while the picker's click or keypress is still active.
    const tab = openTab();
    if (!tab) return Promise.reject(new Error("Allow pop-ups for JupyterLab to open HTML files."));
    tab.opener = null;
    return contents.get(path, { content: false }).then(model => {
      if (signal.aborted) {
        tab.close();
        return;
      }
      if (model.type === "directory") throw new Error("The selected path is a directory.");
      tab.location.replace(fileURL(localPath));
    }).catch(error => {
      tab.close();
      throw error;
    });
  };
}

function fuzzyScore(text, query) {
  let end = -1, gaps = 0;
  for (const letter of query) {
    const index = text.indexOf(letter, end + 1);
    if (index < 0) return Infinity;
    gaps += index - end - 1;
    end = index;
  }
  return gaps;
}

export function matches(files, input, filter) {
  const query = input.trim().toLowerCase();
  const results = [];
  for (const file of files) {
    const path = file.path.toLowerCase();
    if (filter !== "All" && path.endsWith(".ipynb") !== (filter === "Notebooks")) continue;
    const name = path.slice(path.lastIndexOf("/") + 1);
    let rank = 0, gaps = 0;
    if (query && name !== query) {
      rank = name.startsWith(query) ? 1 : 2;
      gaps = fuzzyScore(name, query);
      if (!Number.isFinite(gaps)) {
        rank = 3;
        gaps = fuzzyScore(path, query);
        if (!Number.isFinite(gaps)) continue;
      }
    }
    results.push({ file, rank, gaps });
  }
  results.sort((a, b) => a.rank - b.rank || a.gaps - b.gaps);
  return results.map(result => result.file);
}

export async function scanWorkspace(contents, root, hidden, signal, append) {
  const pending = [root], visited = new Set([root]);
  const running = new Set();
  let failed = 0;
  async function read(path) {
    let directory;
    try {
      directory = await contents.get(path, { type: "directory", content: true });
    } catch {
      failed++;
      return;
    }
    if (signal.aborted) return;
    const files = [];
    for (const item of directory.content) {
      if (!hidden && item.name.startsWith(".")) continue;
      if (visited.has(item.path)) continue;
      visited.add(item.path);
      if (item.type === "directory") pending.push(item.path);
      else files.push({ path: item.path });
    }
    if (files.length) append(files);
  }
  while (!signal.aborted && (pending.length || running.size)) {
    while (pending.length && running.size < 4) {
      const request = read(pending.pop()).finally(() => running.delete(request));
      running.add(request);
    }
    await Promise.race(running);
  }
  return failed;
}

export function openFiles(shell, documents, recent) {
  const main = new Set(shell.widgets("main"));
  const ordered = new Set([...recent].reverse().concat([...main]));
  const files = [];
  for (const widget of ordered) {
    if (!main.has(widget) || widget.isDisposed) continue;
    const path = documents.contextForWidget(widget)?.path;
    if (path) files.push({ path, widget });
  }
  return files;
}

export function recentAndOpen(history = [], opened) {
  // History identifies a path, while each live view needs its own selectable row.
  const recent = new Map();
  for (const item of history) {
    if (item.contentType !== "directory" && !recent.has(item.path)) recent.set(item.path, item);
  }
  const remaining = [];
  for (const file of opened) {
    const entry = recent.get(file.path);
    if (entry && !entry.widget) recent.set(file.path, file);
    else remaining.push(file);
  }
  return [...recent.values(), ...remaining];
}

export function initialSelection(files, current) {
  if (!current) return 0;
  const path = files.find(file => file.widget === current)?.path;
  const other = files.findIndex(file => file.path !== path);
  if (other !== -1) return other;
  return Math.max(0, files.findIndex(file => file.widget !== current));
}

export function showPicker(app, browser, documents, recents, recent, renderFileIcon, openHTML) {
  if (document.querySelector(".jlab-picker")) return;
  const dialog = document.createElement("dialog");
  dialog.className = "jlab-picker";
  dialog.setAttribute("aria-label", "Open file");
  dialog.innerHTML = `
    <style>
      .jlab-picker {
        width:min(680px,88vw); padding:16px; border:1px solid var(--jp-border-color1);
        border-radius:10px; background:var(--jp-layout-color1); color:var(--jp-ui-font-color1);
        font:var(--jp-ui-font-size1) var(--jp-ui-font-family); box-shadow:0 16px 60px #0006;
      }
      .jlab-picker::backdrop { background:#0005 }
      .jlab-picker header { display:flex; flex-wrap:wrap; justify-content:space-between; gap:10px }
      .jlab-picker button { background:none; color:inherit; border:0; padding:6px 9px; cursor:pointer; border-radius:5px }
      .jlab-picker button[aria-pressed=true], .jlab-picker [aria-selected=true] {
        background:var(--jp-brand-color1); color:white;
      }
      .jlab-picker input {
        width:100%; box-sizing:border-box; margin:12px 0; padding:10px; font:inherit;
        color:inherit; background:var(--jp-layout-color0); border:1px solid var(--jp-border-color1);
        border-radius:5px; outline-color:var(--jp-brand-color1);
      }
      .jlab-picker [role=listbox] { height:min(42vh,390px); overflow:auto }
      .jlab-picker [role=option] {
        display:flex; align-items:center; gap:10px; padding:7px 10px;
        cursor:pointer; border-radius:5px; overflow-wrap:anywhere;
      }
      .jlab-picker [role=option] > [aria-hidden] {
        display:grid; place-items:center; flex:0 0 24px; height:24px; border-radius:4px;
      }
      .jlab-picker [aria-selected=true] > [aria-hidden] { background:var(--jp-layout-color1) }
      .jlab-picker [role=option]:hover { box-shadow:inset 0 0 0 1px var(--jp-brand-color2) }
      .jlab-picker small { display:block; opacity:.8; margin-top:2px }
      .jlab-picker .jlab-picker-open { margin:0 0 0 auto; font-size:var(--jp-ui-font-size0) }
      .jlab-picker footer { display:flex; flex-wrap:wrap; gap:8px; justify-content:space-between;
        color:var(--jp-ui-font-color2); font-size:var(--jp-ui-font-size0); padding-top:10px }
    </style>
    <header></header>
    <input autofocus role="combobox" aria-label="Search files" aria-expanded="true"
      aria-controls="jlab-picker-files" placeholder="Search by filename or path" autocomplete="off">
    <div id="jlab-picker-files" role="listbox" aria-label="Files"></div>
    <footer>
      <span role="status"></span>
      <span>Tab / Ctrl+H/L panels</span><span>Ctrl+Shift+H/L filters</span>
      <span>↑ ↓ / Ctrl+J/K move</span><span>Enter / Ctrl+Y open</span><span>Esc cancel</span>
    </footer>`;
  const input = dialog.querySelector("input");
  const list = dialog.querySelector('[role="listbox"]');
  const status = dialog.querySelector('[role="status"]');
  const session = new AbortController();
  // The shell can lose its current widget when the modal takes focus.
  const currentWidget = app.shell.currentWidget;
  const sources = ["Recent & Open", "Workspace"];
  let source = sources[0], filter = "All", results = [], selected = 0;
  let workspace, scanning = false, failures = 0, opening = false, frame;
  const opened = () => openFiles(app.shell, documents, recent);

  function controls(label, choices, current, change) {
    const group = document.createElement("div");
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", label);
    for (const choice of choices) {
      const button = document.createElement("button");
      button.textContent = choice;
      button.setAttribute("aria-pressed", choice === current());
      button.onclick = () => {
        for (const other of group.children) other.setAttribute("aria-pressed", other === button);
        change(choice);
        input.focus();
        refresh();
      };
      group.append(button);
    }
    dialog.querySelector("header").append(group);
    return step => {
      const index = choices.indexOf(current());
      group.children[(index + step + choices.length) % choices.length].click();
    };
  }
  const cycleSource = controls("Source", sources, () => source, choice => {
    source = choice;
    if (source !== "Workspace" || workspace) return;
    workspace = [];
    scanning = true;
    function schedule() {
      if (frame || session.signal.aborted) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        if (source === "Workspace") refresh(true);
      });
    }
    scanWorkspace(app.serviceManager.contents, browser.model.rootPath, browser.showHiddenFiles,
      session.signal, files => {
        for (const file of files) workspace.push(file);
        schedule();
      }).then(count => {
        failures = count;
        scanning = false;
        schedule();
      });
  });
  const cycleFilter = controls("File type", ["All", "Notebooks", "Other files"], () => filter,
    choice => { filter = choice; });

  function refresh(preserve = false) {
    const previous = preserve && results[selected];
    const files = source === "Workspace" ? workspace : recentAndOpen(recents?.recentlyOpened, opened());
    results = matches(files, input.value, filter);
    selected = 0;
    if (preserve) selected = Math.max(0, results.indexOf(previous));
    else if (source !== "Workspace" && !input.value.trim()) selected = initialSelection(results, currentWidget);
    list.replaceChildren();
    input.removeAttribute("aria-activedescendant");
    select(selected);
    let message = results.length === 1 ? "1 file" : results.length + " files";
    if (!results.length) message = "No matching files";
    if (source === "Workspace" && scanning) message = "Searching… " + results.length;
    if (source === "Workspace" && failures) message += " · Some folders unavailable";
    status.textContent = message;
  }

  function more() {
    const end = Math.min(results.length, list.childElementCount + 80);
    for (let i = list.childElementCount; i < end; i++) {
      const file = results[i];
      const row = document.createElement("div");
      row.id = "jlab-picker-file-" + i;
      row.setAttribute("role", "option");
      const slash = file.path.lastIndexOf("/");
      const icon = document.createElement("span");
      icon.setAttribute("aria-hidden", "true");
      renderFileIcon(icon, file.path);
      const label = document.createElement("span");
      label.textContent = file.path.slice(slash + 1);
      const parent = document.createElement("small");
      parent.textContent = file.path.slice(0, slash + 1) || "/";
      label.append(parent);
      row.append(icon, label);
      if (file.widget) {
        const marker = document.createElement("small");
        marker.className = "jlab-picker-open";
        marker.textContent = "Open";
        row.append(marker);
      }
      row.onclick = () => open(file);
      list.append(row);
    }
  }
  list.onscroll = () => {
    if (list.scrollHeight - list.scrollTop - list.clientHeight < 100) more();
  };
  function select(index) {
    if (!results.length) return;
    list.children[selected]?.setAttribute("aria-selected", false);
    selected = Math.max(0, Math.min(index, results.length - 1));
    while (list.childElementCount <= selected) more();
    const row = list.children[selected];
    row.setAttribute("aria-selected", true);
    input.setAttribute("aria-activedescendant", row.id);
    row.scrollIntoView({ block: "nearest" });
  }
  function close() {
    session.abort();
    cancelAnimationFrame(frame);
    dialog.close();
    dialog.remove();
  }
  async function open(file) {
    if (!file || opening) return;
    opening = true;
    let external;
    try {
      external = openHTML?.(file.path, session.signal);
      if (external) {
        await external;
        if (!session.signal.aborted) close();
        return;
      }
      const widget = file.widget ?? opened().find(item => item.path === file.path)?.widget;
      if (widget && !widget.isDisposed) {
        close();
        app.shell.activateById(widget.id);
        return;
      }
      const target = await app.commands.execute("docmanager:open", { path: file.path, factory: file.factory });
      if (session.signal.aborted) return;
      if (!target) throw new Error("Unable to open file");
      close();
      app.shell.activateById(target.id);
    } catch (error) {
      if (session.signal.aborted) return;
      if (error.response?.status === 404) {
        recents?.removeRecent(file, "opened");
        workspace = workspace?.filter(item => item.path !== file.path);
        refresh();
        status.textContent = "File no longer exists";
      } else status.textContent = external ? error.message : "Could not open " + file.path;
    } finally {
      opening = false;
    }
  }

  input.oninput = () => refresh();
  dialog.oncancel = event => {
    event.preventDefault();
    close();
  };
  window.addEventListener("keydown", event => {
    if (event.isComposing || event.altKey || event.metaKey) return;
    const key = event.ctrlKey ? "Ctrl-" + event.key.toLowerCase() : event.key;
    if (key === "Tab") cycleSource(event.shiftKey ? -1 : 1);
    else if (key === "Ctrl-h" || key === "Ctrl-l") {
      const cycle = event.shiftKey ? cycleFilter : cycleSource;
      cycle(key === "Ctrl-h" ? -1 : 1);
    } else if (event.shiftKey) return;
    else if (key === "ArrowDown" || key === "Ctrl-n" || key === "Ctrl-j") select(selected + 1);
    else if (key === "ArrowUp" || key === "Ctrl-p" || key === "Ctrl-k") select(selected - 1);
    else if (key === "Ctrl-y" || (key === "Enter" && event.target === input)) open(results[selected]);
    else if (key === "Escape") close();
    else return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, { capture: true, signal: session.signal });
  document.body.append(dialog);
  dialog.showModal();
  refresh();
}

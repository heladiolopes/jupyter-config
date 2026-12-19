const test = require("node:test");
const assert = require("node:assert/strict");

test("filename matches outrank paths and ties keep source order", async () => {
  const { matches } = await import("../src/picker.js");
  const files = ["notes/x", "n_o_t_e_s", "notes.IPYNB", "z/notes", "a/notes"].map(path => ({ path }));
  assert.deepEqual(matches(files, "Notes", "All"), [files[3], files[4], files[2], files[1], files[0]]);
  assert.deepEqual(matches(files, "", "Notebooks"), [files[2]]);
  assert.deepEqual(matches(files, "nts", "Other files"), [files[3], files[4], files[1], files[0]]);
});

test("open results keep distinct views across splits and omit non-documents", async () => {
  const { openFiles } = await import("../src/picker.js");
  const current = { path: "a" }, split = { path: "a" }, other = { path: "b" };
  const shell = { currentWidget: current, widgets: () => [current, {}, other, split] };
  const documents = { contextForWidget: widget => widget };
  const recent = new Set([other, split, { path: "closed" }, current]);
  assert.deepEqual(openFiles(shell, documents, recent).map(file => file.widget), [current, split, other]);
});

test("recent paths keep their positions and open views appear exactly once", async () => {
  const { recentAndOpen, initialSelection } = await import("../src/picker.js");
  const current = { path: "a", widget: {} }, split = { path: "a", widget: {} };
  const other = { path: "other/a", widget: {} };
  const closed = { path: "b", factory: "Editor" };
  const history = [{ path: "a" }, { path: "other", contentType: "directory" }, closed, { path: "b" }];
  const files = recentAndOpen(history, [current, split, other]);
  assert.deepEqual(files, [current, closed, split, other]);
  assert.equal(initialSelection(files, current.widget), 1);
  assert.equal(initialSelection(files, other.widget), 0);
  assert.equal(initialSelection(files, undefined), 0);
  assert.deepEqual(recentAndOpen(history, []), [history[0], closed]);
});

test("missing history falls back to other documents, then another view or the only file", async () => {
  const { recentAndOpen, initialSelection } = await import("../src/picker.js");
  const current = { path: "a", widget: {} }, split = { path: "a", widget: {} };
  const other = { path: "b", widget: {} };
  const files = recentAndOpen(undefined, [current, split, other]);
  assert.deepEqual(files, [current, split, other]);
  assert.equal(initialSelection(files, current.widget), 2);
  assert.equal(initialSelection([current, split], current.widget), 1);
  assert.equal(initialSelection([current], current.widget), 0);
  assert.deepEqual(recentAndOpen([], []), []);
});

test("workspace keeps readable descendants and honors hidden folders", async () => {
  const { scanWorkspace } = await import("../src/picker.js");
  const get = async path => {
    if (path === "private") throw new Error("denied");
    if (path) return { content: [{ name: "test", path: path + "/test", type: "file" }] };
    return { content: ["private", "folder", ".hidden"].map(name => ({ name, path: name, type: "directory" })) };
  };
  for (const hidden of [true, false]) {
    const paths = [];
    const failures = await scanWorkspace({ get }, "", hidden, new AbortController().signal,
      files => paths.push(...files.map(file => file.path)));
    assert.equal(failures, 1);
    assert.deepEqual(paths.sort(), hidden ? [".hidden/test", "folder/test"] : ["folder/test"]);
  }
});

test("closing ignores pending responses and stops traversal", async () => {
  const { scanWorkspace } = await import("../src/picker.js");
  const session = new AbortController();
  const get = async () => {
    session.abort();
    return { content: [{ name: "late", path: "late", type: "file" }] };
  };
  await scanWorkspace({ get }, "", false, session.signal, () => assert.fail("late update"));
});

test("browser HTML opens reserve a tab before checking the file and close it on failure", async () => {
  const { browserPickerOpen } = await import("../src/html.js");
  const events = [];
  const tab = {
    location: { replace: url => events.push(url) },
    close: () => events.push("closed"),
  };
  const contents = {
    driveName: () => "",
    localPath: path => path,
    async get(path) {
      events.push("get");
      if (path === "missing.html") throw new Error("missing");
      return { type: "file" };
    },
  };
  const fileURL = path => "/files/" + encodeURIComponent(path);
  const openHTML = browserPickerOpen(contents, () => {
    events.push("popup");
    return tab;
  }, fileURL);
  const { signal } = new AbortController();
  assert.equal(openHTML("test.ipynb", signal), undefined);
  const opening = openHTML("report #1.htm", signal);
  assert.deepEqual(events, ["popup", "get"]);
  await opening;
  assert.equal(tab.opener, null);
  assert.equal(events.at(-1), "/files/report%20%231.htm");
  await assert.rejects(openHTML("missing.html", signal), /missing/);
  assert.equal(events.at(-1), "closed");
  const blocked = browserPickerOpen(contents, () => null, fileURL);
  await assert.rejects(blocked("test.html", signal), /Allow pop-ups/);
});

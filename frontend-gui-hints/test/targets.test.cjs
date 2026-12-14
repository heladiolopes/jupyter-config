const test = require("node:test");
const assert = require("node:assert/strict");

test("discovery filters, deduplicates, orders and rechecks targets", async () => {
  const { discover, runTarget } = await import("../src/targets.js");
  const actions = [];
  function button(top, disabled = false) {
    return {
      isConnected: true,
      closest: selector => selector.includes(":disabled") && disabled ? {} : null,
      matches: selector => selector.startsWith("a[href]"),
      contains: value => value === top,
      getBoundingClientRect: () => ({ left: 0, right: 20, top, bottom: top + 20 }),
      click: () => actions.push("click"),
      focus: () => actions.push("focus"),
    };
  }
  const first = button(10), last = button(60);
  const modal = {
    getClientRects: () => [1],
    querySelectorAll: () => [last, first, last, button(-30), button(100), button(30, true)],
    contains: () => true,
  };
  global.innerWidth = global.innerHeight = 100;
  global.document = {
    querySelectorAll: () => [modal],
    elementFromPoint: (x, y) => y < 30 ? 10 : 60,
  };
  const targets = discover(false);
  assert.deepEqual(targets.map(t => t.node), [first, last]);
  runTarget(targets[0]);
  runTarget(discover(true)[0]);
  last.isConnected = false;
  runTarget(targets[1]);
  assert.deepEqual(actions, ["click", "focus"]);
});

test("toolbar actions send one Enter without also clicking", async () => {
  const { discover, runTarget } = await import("../src/targets.js");
  const events = [];
  const button = {
    isConnected: true,
    closest: () => null,
    matches: selector => selector === ".jp-ToolbarButtonComponent",
    contains: node => node === button,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: 25, bottom: 25 }),
    dispatchEvent: event => events.push([event.type, event.key]),
  };
  global.KeyboardEvent = class extends Event {
    constructor(type, options) {
      super(type, options);
      this.key = options.key;
    }
  };
  global.innerWidth = global.innerHeight = 100;
  global.document = {
    querySelectorAll: () => [],
    body: { querySelectorAll: () => [button], contains: () => true },
    elementFromPoint: () => button,
  };
  runTarget(discover(false)[0]);
  assert.deepEqual(events, [["keydown", "Enter"]]);
});

test("a closable tab and its close icon get distinct activation hints", async () => {
  const { discover, runTarget } = await import("../src/targets.js");
  const events = [];
  function widget(left, selector) {
    const node = {
      isConnected: true,
      matches: selectors => selectors.split(",").includes(selector),
      closest: selectors => node.matches(selectors) ? node : null,
      contains: target => target === node,
      getBoundingClientRect: () => ({ left, right: left + 20, top: 0, bottom: 20, width: 20, height: 20 }),
      dispatchEvent: event => events.push([node, event.type]),
    };
    return node;
  }
  const tab = widget(0, ".lm-TabBar-tab");
  const icon = widget(60, ".lm-TabBar-tab.lm-mod-closable .lm-TabBar-tabCloseIcon");
  global.innerWidth = global.innerHeight = 100;
  global.MouseEvent = global.PointerEvent = Event;
  global.window = global;
  global.document = {
    querySelectorAll: () => [],
    body: {
      querySelectorAll: selector => icon.matches(selector) ? [tab, icon] : [tab],
      contains: () => true,
    },
    elementFromPoint: x => x < 60 ? tab : icon,
  };
  const targets = discover(false);
  assert.deepEqual(targets.map(t => t.node), [tab, icon]);
  assert.deepEqual(targets.map(t => t.isClose), [false, true]);
  runTarget(targets[1]);
  assert.deepEqual(events.map(([node, type]) => [node === icon, type]), [
    [true, "pointerdown"], [true, "mousedown"], [true, "pointerup"], [true, "mouseup"],
  ]);
});

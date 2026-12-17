import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { seedPreferences } from "./dirty-env-fixtures.mjs";
import {
  assertLayoutPhysics,
  inspectLayoutPhysics,
  inspectComposerToolbar,
  inspectStripPhysics,
  LAYOUT_ROLES,
} from "./layout-physics.mjs";

// 脚本单测不要求安装浏览器。这里仅提供盒模型输入，实际 CSS 排版由 browser-runtime-ux 验证。
globalThis.getComputedStyle = (el) => el.style;
globalThis.innerWidth = 800;
globalThis.innerHeight = 600;
function box(selector, left = 0, width = 100, top = 0, height = 30, position = "static") {
  return {
    localName: selector,
    dataset: {},
    textContent: "",
    children: [],
    get childNodes() {
      return [...this.children, { nodeType: 3, textContent: this.textContent }];
    },
    style: {
      position,
      display: "flex",
      overflowX: "visible",
      overflowY: "visible",
      flexShrink: "0",
      flexDirection: "row",
      borderRadius: "0px",
      borderTopWidth: "0px",
      borderBottomWidth: "0px",
      maskImage: "none",
    },
    clientWidth: width,
    scrollWidth: width,
    clientHeight: height,
    offsetHeight: height,
    clientTop: 0,
    clientLeft: 0,
    rect: { left, right: left + width, top, bottom: top + height, width, height },
    getBoundingClientRect() {
      return this.rect;
    },
    checkVisibility() {
      return true;
    },
    get childElementCount() {
      return this.children.length;
    },
    getAttribute(name) {
      return this[name];
    },
    matches(css) {
      return css
        .split(",")
        .some(
          (s) =>
            s === selector ||
            (s === '[role="tab"]' && this.role === "tab") ||
            (s === '[aria-hidden="true"]' && this.ariaHidden) ||
            (s === "[hidden]" && this.hidden) ||
            (s === "[inert]" && this.inert) ||
            (s === '[data-slot$="-content"]' && this.dataset.slot?.endsWith("-content")) ||
            s === '[data-slot="' + this.dataset.slot + '"]' ||
            (s === "[data-active]" && this.active) ||
            s === '[data-layout-role="' + this.dataset.layoutRole + '"]',
        );
    },
    contains(child) {
      return this === child || this.children.some((node) => node.contains(child));
    },
    closest(css) {
      return this.matches(css) ? this : this.parentElement?.closest(css);
    },
    querySelectorAll(css) {
      return this.children.filter((el) => el.matches(css.replace(":scope > ", "")));
    },
    querySelector(css) {
      return this.querySelectorAll(css)[0];
    },
    add(...children) {
      for (const child of children) {
        child.parentElement = this;
        this.children.push(child);
      }
      return this;
    },
  };
}
const rules = (root) => inspectLayoutPhysics(root).violations.map((v) => v.rule);
function strip() {
  const bar = box("bar", 0, 360);
  const list = box('[role="tablist"]', 0, 330);
  list.style.overflowX = "auto";
  const action = box("button", 330, 30);
  const tab = (left) =>
    box("[data-side-pane-tab-id]", left, 165).add(
      box("span.truncate", left, 130),
      box('button[aria-hidden="true"]', left + 135, 30),
    );
  const first = tab(0),
    second = tab(165);
  second.active = true;
  for (const item of [first, second]) item.children[0].style.overflowX = "hidden";
  bar.add(list.add(first, second), action);
  return { bar, list, first, second, action, label: second.children[0], close: second.children[1] };
}

test("valid strip retains item and action counts", () => {
  assert.deepEqual(inspectStripPhysics(strip().bar), { count: 2, actions: 1, violations: [] });
});
for (const [rule, mutate] of [
  ["aligned", ({ label }) => (label.rect.top += 2)],
  ["fixed", ({ action }) => (action.style.flexShrink = "1")],
  ["fixed", ({ action }) => action.rect.width--],
  ["separated", ({ second }) => (second.rect.left -= 0.25)],
  ["separated", ({ action }) => action.rect.left--],
  ["uniform", ({ second }) => (second.rect.height -= 1.5)],
  ["uniform", ({ close }) => close.rect.right++],
  ["uniform", ({ label }) => (label.rect.right += 6)],
  ["visible", ({ second }) => (second.rect.right += 2)],
  ["visible", ({ second }) => (second.active = false)],
  ["compact", ({ list }) => list.scrollWidth++],
  ["unclipped", ({ list }) => (list.style.borderRadius = "8px")],
  ["scrollbar-height-crowding", ({ list }) => (list.clientHeight -= 15)],
  ["unmanaged-text-clip", ({ label }) => (label.scrollWidth += 10)],
])
  test("strip reports " + rule + " for " + mutate, () => {
    const sample = strip();
    mutate(sample);
    const report = inspectStripPhysics(sample.bar);
    assert(report.violations.some((v) => v.rule === rule));
    assert.throws(() => assertLayoutPhysics(report, "fixture"), /fixture/);
  });

test("layer zero compares only visible siblings with more than epsilon overlap", () => {
  const a = box("div"),
    b = box("div", 99);
  const root = box("main").add(a.add(box("div")), b);
  assert.deepEqual(rules(root), []);
  b.rect.left--;
  assert.deepEqual(rules(root), ["flow-sibling-overlap"]);
  b.checkVisibility = () => false;
  assert.deepEqual(rules(root), []);
});
test("scrollport permits offscreen inactive items but protects focus and actual gutter height", () => {
  const tab = box('[role="tab"]', 120);
  const root = box('[role="tablist"]').add(tab);
  root.style.overflowX = "auto";
  root.style.overflowY = "auto";
  assert.deepEqual(rules(root), []);
  tab.active = true;
  root.clientHeight = 15;
  const failures = rules(root);
  for (const rule of ["parent-clip", "scrollbar-height-crowding", "uniform"])
    assert(failures.includes(rule));
  root.style.borderBottomWidth = "15px";
  assert(!rules(root).includes("scrollbar-height-crowding"));
});
test("layer one demands declared interactive overlays and enforces active label clearance", () => {
  const action = box("button", 70, 30, 0, 30, "absolute");
  const host = box("div").add(Object.assign(box("span"), { textContent: "label" }), action);
  assert.deepEqual(rules(host), ["undeclared-absolute-overlap"]);
  action.dataset.layoutRole = "overlay-affordance";
  assert.deepEqual(rules(host), []);
  host.active = true;
  assert.deepEqual(rules(host), ["affordance-label-overlap"]);
  action.rect.right += 10;
  assert(rules(host).includes("affordance-outside-host"));
});
test("sticky header and foreground roots keep internal flow checks without cross-layer collisions", () => {
  const sticky = box("header", 0, 110, 0, 30, "sticky");
  const dialog = box('[role="dialog"]', 0, 100, 590, 30).add(box("div"), box("div"));
  const root = box("div").add(box("div"), sticky, dialog, box("div", 0, 100, 0, 30, "fixed"));
  root.style.overflowY = "auto";
  assert.deepEqual(
    inspectLayoutPhysics(root).violations.map((v) => [v.rule, v.layer]),
    [
      ["sticky-overflow", 2],
      ["portal-viewport", 3],
      ["flow-sibling-overlap", 0],
    ],
  );
});
test("physical roles are closed and never suppress unrelated failures", () => {
  assert(Object.isFrozen(LAYOUT_ROLES));
  assert.deepEqual(LAYOUT_ROLES, [
    "clipped-media",
    "clipped-preview",
    "fade-mask",
    "overlay-affordance",
    "badge-anchor",
    "edge-resizer",
    "bleed-divider",
  ]);
  const root = box("main");
  const child = box("div", 0, 30, 0, 30, "absolute");
  root.add(child);
  for (const role of ["badge-anchor", "edge-resizer", "fade-mask", "bleed-divider", "skip"]) {
    child.dataset.layoutRole = role;
    assert.deepEqual(rules(root), [role === "skip" ? "unknown-layout-role" : role]);
  }
  child.role = "separator";
  child.dataset.layoutRole = "edge-resizer";
  child.rect.left = -8;
  child.rect.right = 8;
  assert.deepEqual(rules(root), []);
  assert.deepEqual(rules(child), []);
  child.rect.right = 17;
  assert.deepEqual(rules(child), ["edge-resizer"]);
});
test("media crop, preview clamp and mask do not excuse horizontal control clipping", () => {
  const label = Object.assign(box("span"), { textContent: "long label", scrollWidth: 140 });
  label.style.overflowX = "hidden";
  const control = box("button", 0, 120).add(label);
  const host = box("div").add(control);
  host.style.overflowX = "hidden";
  host.style.overflowY = "hidden";
  const root = box("main").add(host);
  for (const role of ["clipped-media", "clipped-preview"]) {
    host.dataset.layoutRole = role;
    assert.deepEqual(rules(root), ["parent-clip", "unmanaged-text-clip"]);
  }
  label.style.textOverflow = "ellipsis";
  assert.deepEqual(rules(root), ["parent-clip"]);
  host.dataset.layoutRole = "fade-mask";
  host.style.maskImage = "linear-gradient(...)";
  label.style.textOverflow = "clip";
  assert.deepEqual(rules(root), ["parent-clip", "unmanaged-text-clip"]);
  control.dataset.layoutRole = "fade-mask";
  control.style.maskImage = "linear-gradient(...)";
  assert.deepEqual(rules(root), ["parent-clip"]);
});

test("strip masks cannot hide clipped tab labels from either inspector", () => {
  const { bar, list, second, label } = strip();
  list.dataset.layoutRole = "fade-mask";
  list.style.maskImage = "linear-gradient(...)";
  second.role = "tab";
  label.textContent = "long tab title";
  label.scrollWidth += 10;
  const clipped = () => [
    inspectStripPhysics(bar).violations.some((v) => v.rule === "unmanaged-text-clip"),
    rules(bar).includes("unmanaged-text-clip"),
  ];
  assert.deepEqual(clipped(), [true, true]);
  label.dataset.layoutRole = "fade-mask";
  label.style.maskImage = "linear-gradient(...)";
  assert.deepEqual(clipped(), [false, false]);
});

test("only overlay content slots form foreground roots", () => {
  const content = box("div", 750);
  const root = box("main").add(box("div", 750), content);
  for (const slot of ["tabs", "card"]) {
    content.dataset.slot = slot + "-content";
    assert.deepEqual(rules(root), ["flow-sibling-overlap"]);
  }
  for (const slot of [
    "dialog",
    "sheet",
    "popover",
    "select",
    "tooltip",
    "dropdown-menu",
    "dropdown-menu-sub",
    "context-menu",
    "context-menu-sub",
  ]) {
    content.dataset.slot = slot + "-content";
    assert.deepEqual(rules(root), ["portal-viewport"], slot);
  }
});

test("aria-hidden controls and declared roles remain subject to geometry, hidden and inert controls do not", () => {
  const child = box("button", 80, 30, 0, 30, "absolute");
  child.ariaHidden = true;
  const host = box("div").add(box("span"), child);
  assert.deepEqual(rules(host), ["undeclared-absolute-overlap"]);
  child.hidden = true;
  assert.deepEqual(rules(host), []);
  child.hidden = false;
  child.inert = true;
  assert.deepEqual(rules(host), []);
  const badge = box("div", 80, 30, 0, 30, "absolute");
  badge.ariaHidden = true;
  badge.dataset.layoutRole = "badge-anchor";
  assert.deepEqual(rules(host.add(badge)), ["badge-anchor"]);
});

test("active overlay clearance uses visible leaf labels inside padded peers", () => {
  const label = Object.assign(box("span", 5, 60), { textContent: "label" });
  const wrapper = Object.assign(box("button").add(box("div").add(label)), { textContent: "label" });
  const close = box("button", 70, 30, 0, 30, "absolute");
  close.dataset.layoutRole = "overlay-affordance";
  const host = box("div").add(wrapper, close);
  host.active = true;
  assert.deepEqual(rules(host), []);
  label.rect.right = 90;
  assert.deepEqual(rules(host), ["affordance-label-overlap"]);
  label.checkVisibility = () => false;
  assert.deepEqual(rules(host), []);
  label.checkVisibility = () => true;
  label.parentElement.dataset.layoutRole = "fade-mask";
  label.parentElement.style.maskImage = "linear-gradient(...)";
  assert.deepEqual(rules(host), []);
});

test("only real horizontal gutter loss crowds a strip", () => {
  const child = box("div");
  const root = box("div").add(child);
  root.style.overflowX = "auto";
  root.style.overflowY = "auto";
  root.clientHeight = 15;
  assert.deepEqual(rules(root), ["scrollbar-height-crowding"]);
  child.rect.height = 60;
  assert.deepEqual(rules(root), []);
  child.rect.height = 30;
  root.style.overflowY = "hidden";
  assert.deepEqual(rules(root), ["scrollbar-height-crowding"]);
  child.rect.height = 15.5;
  assert.deepEqual(rules(root), []);
  child.rect.height = 30;
  root.style.borderBottomWidth = "14.5px";
  assert.deepEqual(rules(root), []);
  const { bar, list } = strip();
  list.clientHeight = 15;
  list.style.borderBottomWidth = "14.5px";
  assert(!inspectStripPhysics(bar).violations.some((v) => v.rule === "scrollbar-height-crowding"));
});

test("clip detection includes direct text alongside icons but requires clipped overflow", () => {
  const button = box("button").add(box("svg", 0, 16));
  button.textContent = "Read more";
  button.scrollWidth = 150;
  button.style.overflowX = "hidden";
  assert.deepEqual(rules(button), ["unmanaged-text-clip"]);
  button.textContent = " ";
  assert.deepEqual(rules(button), []);
  const label = Object.assign(box("span"), { textContent: "Visible", scrollWidth: 150 });
  assert.deepEqual(rules(box("button").add(label)), []);
  const sample = strip();
  sample.label.style.overflowX = "visible";
  sample.label.scrollWidth += 10;
  assert.deepEqual(inspectStripPhysics(sample.bar).violations, []);
});

test("vertical tablists skip horizontal alignment and height comparisons only", () => {
  const tabs = box('[role="tablist"]', 0, 100, 0, 80).add(box("div"), box("div", 0, 100, 30, 50));
  assert(rules(tabs).includes("uniform"));
  tabs["aria-orientation"] = "vertical";
  assert.deepEqual(rules(tabs), []);
  delete tabs["aria-orientation"];
  tabs.style.flexDirection = "column-reverse";
  assert.deepEqual(rules(tabs), []);
  tabs.children[1].rect.top = 20;
  assert.deepEqual(rules(tabs), ["flow-sibling-overlap"]);
});

test("focused resizer straddles the clip edge but still requires a valid seam", () => {
  const resizer = box("div", -8, 16, 0, 30, "absolute");
  resizer.dataset.layoutRole = "edge-resizer";
  resizer.role = "separator";
  resizer.active = true;
  const host = box("div").add(resizer);
  host.style.overflowX = "hidden";
  assert.deepEqual(rules(host), []);
  resizer.rect.left = -18;
  assert.deepEqual(rules(host), ["edge-resizer"]);
});

test("preference init survives opaque frames and replaces corrupt JSON without losing valid preferences", () => {
  const seed = "(" + seedPreferences.toString() + ")({fontSize:18})";
  const denied = {
    get localStorage() {
      throw new DOMException("opaque origin", "SecurityError");
    },
  };
  assert.doesNotThrow(() => runInNewContext(seed, denied));
  const values = new Map();
  const localStorage = {
    getItem: (key) => values.get(key),
    setItem: (key, value) => values.set(key, value),
  };
  const key = "areal-gui:application-preferences";
  for (const raw of ["{", '{"locale":"en"}']) {
    values.set(key, raw);
    runInNewContext(seed, { localStorage });
    assert.equal(values.get("areal-gui:font-size"), "18");
    assert.deepEqual(
      JSON.parse(values.get(key)),
      raw === "{" ? { contentSize: 18 } : { locale: "en", contentSize: 18 },
    );
  }
});

test("strip crowding tolerates fractional item height above a reserved gutter", () => {
  const { bar, list, first, second } = strip();
  list.offsetHeight += 15;
  first.rect.height = second.rect.height = 30.5;
  const crowded = () =>
    inspectStripPhysics(bar).violations.some((v) => v.rule === "scrollbar-height-crowding");
  assert.equal(crowded(), false);
  assert(!inspectStripPhysics(bar).violations.some((v) => v.rule === "uniform"));
  second.rect.height = 29.5;
  assert(!inspectStripPhysics(bar).violations.some((v) => v.rule === "uniform"));
  assert(inspectStripPhysics(bar, { epsilonPx: 0 }).violations.some((v) => v.rule === "uniform"));
  first.rect.height = second.rect.height = 31.5;
  assert.equal(crowded(), true);
});

test("composer checks required actions, cross-group overlap, clipping and actual hits", () => {
  const toolbar = box("toolbar", 0, 80);
  const button = (name, left) => {
    const item = box("button", left, 28);
    item.dataset.testid = name;
    item.getClientRects = () => [item.rect];
    item.matches = (selector) => selector === "button" || selector === "#" + name;
    return item;
  };
  const first = button("left", 0);
  const second = button("right", 40);
  const hidden = button("hidden", 0);
  hidden.getClientRects = () => [];
  toolbar.add(first, second, hidden);
  toolbar.ownerDocument = {
    elementFromPoint: (x) => (x >= second.rect.left ? second : first),
  };
  const inspect = (...selectors) => inspectComposerToolbar(toolbar, selectors);
  assert.deepEqual(inspect("#left", "#right"), { buttons: ["left", "right"], violations: [] });
  assert.deepEqual(inspect("#hidden").violations, [
    { rule: "composer-missing", selector: "#hidden" },
  ]);
  second.rect = box("button", 10, 28).rect;
  assert.deepEqual(inspect().violations, [
    { rule: "composer-hit", selector: "left" },
    { rule: "composer-overlap", selector: "left / right" },
  ]);
  second.rect = box("button", 60, 28).rect;
  assert.deepEqual(inspect().violations, [{ rule: "composer-bounds", selector: "right" }]);
});

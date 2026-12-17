import assert from "node:assert/strict";
import test from "node:test";
import {
  assertLayoutPhysics,
  inspectLayoutPhysics,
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
    style: {
      position,
      display: "flex",
      overflowX: "visible",
      overflowY: "visible",
      flexShrink: "0",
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
            (s === "[data-active]" && this.active) ||
            s === '[data-layout-role="' + this.dataset.layoutRole + '"]',
        );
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
  ["uniform", ({ second }) => second.rect.height--],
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
});
test("media crop, preview clamp and mask do not excuse horizontal control clipping", () => {
  const label = Object.assign(box("span"), { textContent: "long label", scrollWidth: 140 });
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
  assert.deepEqual(rules(root), ["parent-clip"]);
});

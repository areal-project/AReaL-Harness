import assert from "node:assert/strict";
import test from "node:test";
import { checkFrames } from "./workspace-frames.mjs";

const base = {
  time: 0,
  id: "B",
  active: ["B"],
  anchor: "B-14",
  scroll: 400,
  top: -4,
  width: 910,
  column: 768,
  left: 391,
  sidebar: [0, 320],
  gap: 0,
  lock: false,
  animations: 0,
};
const frames = [base, { ...base, time: 17 }, { ...base, time: 34 }];

test("transition samples must be present and detect a freeze even with identical geometry", () => {
  assert.deepEqual(checkFrames(frames, "route", base), [17, 17]);
  assert.throws(() => checkFrames([], "route", base), /Missing transition samples/);
  assert.throws(
    () => checkFrames([...frames, { ...base, time: 534 }], "route", base),
    /Frame interval 500ms/,
  );
});
for (const [kind, change, expected] of [
  ["rapid", { active: ["C", "B"] }, /Multiple active/],
  ["route", { lock: true }, /Route motion/],
  ["route", { animations: 1 }, /Route motion/],
  ["route", { width: 916 }, /Route width/],
  ["route", { scroll: 410 }, /Scroll restore/],
  ["route", { gap: 3 }, /Panel seam/],
  ["resize", { top: -9 }, /Anchor drift/],
  ["resize", { anchor: "B-15" }, /Anchor identity/],
]) {
  test(kind + " detects a transient " + Object.keys(change)[0] + " regression", () => {
    assert.throws(
      () => checkFrames([base, { ...frames[1], ...change }, frames[2]], kind, base),
      expected,
    );
  });
}
test("motion crosses the breakpoint without a reversal or sidebar drift", () => {
  const middle = { ...frames[1], width: 800, column: 710, left: 365, animations: 4 };
  const end = { ...frames[2], width: 560, column: 538, left: 331 };
  const toggle = (change) => checkFrames([base, { ...middle, ...change }, end], "toggle", base);
  assert.deepEqual(toggle({}), [17, 17]);
  assert.throws(() => toggle({ left: 394 }), /Reverse motion/);
  assert.throws(() => toggle({ sidebar: [0, 321] }), /Sidebar drift/);
});

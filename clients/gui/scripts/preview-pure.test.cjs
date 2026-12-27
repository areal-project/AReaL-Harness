"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");

const { bounded, Pages } = require("../../../packages/browser-automation/dist/modeBPages.cjs");
for (const viewport of [
  { width: 1, height: 1, scale: 0.5 },
  { width: 1920, height: 1080, scale: 4 },
  { width: 390, height: 844, scale: 1.5 },
]) {
  test("Host sends CSS and device metrics separately " + JSON.stringify(viewport), async () => {
    const calls = [];
    const tab = {
      side: {
        page: { viewportSize: () => calls[0], setViewportSize: async (v) => calls.push(v) },
        input: {
          send: async (m, v) => {
            calls.push([m, v]);
            return {
              cssLayoutViewport: { clientWidth: viewport.width - 1, clientHeight: viewport.height },
            };
          },
        },
      },
    };
    const pages = new Pages({}, {});
    pages.tabs.set("a", tab);
    assert.ok(bounded(viewport));
    await pages.command("a", { op: "setViewport", ...viewport });
    assert.equal(calls[1][1].deviceScaleFactor, viewport.scale);
    assert.equal(calls[0].width, viewport.width);
    assert.deepEqual(tab.viewport, viewport);
  });
}
test("invalid viewport fails before dispatch", async () => {
  const pages = new Pages({}, {});
  pages.tabs.set("a", { side: {} });
  for (const patch of [
    { width: 0 },
    { height: -1 },
    { width: 1921 },
    { height: 1081 },
    { scale: 0.49 },
    { scale: 4.01 },
    { scale: NaN },
    { width: 2.3 },
    { height: "33" },
  ])
    await assert.rejects(
      pages.command("a", { op: "setViewport", width: 800, height: 600, scale: 1, ...patch }),
      /LIMIT_EXCEEDED/,
    );
});

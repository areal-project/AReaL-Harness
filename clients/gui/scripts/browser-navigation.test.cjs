"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");

const { Pages } = require("../../../packages/browser-automation/dist/modeBPages.cjs");
function fixture() {
  const calls = [];
  const page = {
    goto: async (url, options) => {
      calls.push([url, options]);
      if (url.endsWith("/fail")) throw Error("net::ERR_ABORTED ?secret");
    },
    close: async () => calls.push("closed"),
  };
  const input = {
    send: async (method) => {
      calls.push(method);
      return { entries: [{}], currentIndex: 0 };
    },
  };
  const pages = new Pages({}, { ports: async () => [3155] });
  const tab = { side: { page, input }, loading: false };
  pages.tabs.set("a", tab);
  return { calls, pages, tab };
}
test("navigation stops at commit, stop cancels loading, failed requests omit URL details", async () => {
  const { pages, calls, tab } = fixture();
  assert.equal(await pages.command("a", { op: "navigate", url: "https://site.example/good" }), "a");
  assert.equal(calls[0][1].waitUntil, "commit");
  assert.ok(tab.loading);
  await pages.command("a", { op: "stop" });
  assert.equal(calls.at(-1), "Page.stopLoading");
  assert.equal(tab.loading, false);
  await assert.rejects(pages.command("a", { op: "navigate", url: "https://site.example/fail" }), {
    message: "net::ERR_ABORTED",
  });
  assert.equal(tab.loading, false);
  assert.equal(calls.at(-1), "Page.stopLoading");
});
test("no history, stale tabs and forbidden URLs cannot reach the target", async () => {
  const { pages, calls, tab } = fixture();
  for (const url of [
    "file:///bad",
    "chrome://settings",
    "http://alias.example:3155",
    "https://user:pass@example.org",
  ])
    await assert.rejects(pages.command("a", { op: "navigate", url }), /FORBIDDEN/);
  assert.deepEqual(calls, []);
  for (const op of ["back", "forward"])
    await assert.rejects(pages.command("a", { op }), /INVALID_PARAMS/);
  for (const op of ["selectPage", "closeTab"])
    await assert.rejects(pages.command("a", { op, pageId: "other" }), /STALE_GENERATION/);
  pages.tabs.set("b", tab);
  assert.equal(await pages.command("a", { op: "selectPage", pageId: "b" }), "b");
  assert.equal(await pages.command("b", { op: "closeTab", pageId: "b" }), "a");
  assert.equal(calls.at(-1), "closed");
  assert.equal(pages.tabs.size, 1);
});

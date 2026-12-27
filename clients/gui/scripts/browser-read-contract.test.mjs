import assert from "node:assert/strict";
import { test } from "node:test";
import { CoreClient } from "../packages/runtime-client/core.js";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { validToolInput } = require("../../../packages/browser-automation/dist/host-tool.cjs");

test("browser observation and capture accept only bounded declared parameters", () => {
  const pageId = "00000000-0000-4000-8000-000000000001";
  assert.equal(
    validToolInput({
      operation: "observe",
      parameters: { pageId, scope: "document", budget: { nodes: 20, textBytes: 1024 } },
    }),
    true,
  );
  assert.equal(
    validToolInput({ operation: "observe", parameters: { pageId, scope: "viewport" } }),
    false,
  );
  assert.equal(
    validToolInput({ operation: "capture", parameters: { pageId, scope: "viewport" } }),
    true,
  );
  assert.equal(
    validToolInput({ operation: "observe", parameters: { pageId, budget: { nodes: 1001 } } }),
    false,
  );
  assert.equal(
    validToolInput({ operation: "capture", parameters: { pageId, scope: "full" } }),
    false,
  );
  assert.equal(
    validToolInput({
      operation: "act",
      parameters: { pageId, snapshotId: pageId, action: { kind: "click", ref: "r1" } },
    }),
    true,
  );
  assert.equal(
    validToolInput({
      operation: "act",
      parameters: {
        pageId,
        snapshotId: pageId,
        action: { kind: "click", ref: "r1", preparedActionId: "forged" },
      },
    }),
    false,
  );
  assert.equal(
    validToolInput({
      operation: "act",
      parameters: {
        pageId,
        snapshotId: pageId,
        action: { kind: "fill", ref: "r1", value: "ok", allow: true },
      },
    }),
    false,
  );
  assert.equal(
    validToolInput({
      operation: "act",
      parameters: { pageId, snapshotId: pageId, action: { kind: "clickAt", x: 320, y: 180 } },
    }),
    true,
  );
  assert.equal(
    validToolInput({
      operation: "act",
      parameters: {
        pageId,
        snapshotId: pageId,
        action: { kind: "drag", fromX: 10, fromY: 20, toX: 300, toY: 210, steps: 4 },
      },
    }),
    true,
  );
  assert.equal(
    validToolInput({
      operation: "act",
      parameters: {
        pageId,
        snapshotId: pageId,
        action: { kind: "pressAt", x: 320, y: 180, key: "ArrowRight" },
      },
    }),
    true,
  );
  assert.equal(
    validToolInput({
      operation: "act",
      parameters: { pageId, snapshotId: pageId, action: { kind: "clickAt", x: -1, y: 180 } },
    }),
    false,
  );
  assert.equal(
    validToolInput({
      operation: "act",
      parameters: {
        pageId,
        snapshotId: pageId,
        action: { kind: "drag", fromX: 1, fromY: 1, toX: 2, toY: 2, steps: 101 },
      },
    }),
    false,
  );
  assert.equal(
    validToolInput({
      operation: "act",
      parameters: {
        pageId,
        snapshotId: pageId,
        action: { kind: "clickAt", x: 320, y: 180, approved: true },
      },
    }),
    false,
  );
  assert.equal(
    validToolInput({ operation: "wait", parameters: { pageId, timeoutMs: 30001 } }),
    false,
  );
  assert.equal(
    validToolInput({
      operation: "navigate",
      parameters: { pageId, url: "http://localhost:3000/next" },
    }),
    true,
  );
  assert.equal(
    validToolInput({ operation: "openDocument", parameters: { pageId, path: "/tmp/report.html" } }),
    true,
  );
  assert.equal(
    validToolInput({
      operation: "openDocument",
      parameters: { pageId, path: "/tmp/report.html", workspacePath: "/tmp" },
    }),
    false,
  );
  assert.equal(
    validToolInput({
      operation: "navigate",
      parameters: { pageId, url: "file:///tmp/report.html" },
    }),
    false,
  );
  assert.equal(
    validToolInput({
      operation: "newPage",
      parameters: { pageId, url: "http://localhost:3000/new" },
    }),
    true,
  );
  assert.equal(
    validToolInput({ operation: "newPage", parameters: { pageId, url: "javascript:alert(1)" } }),
    false,
  );
  assert.equal(
    validToolInput({
      operation: "navigate",
      parameters: { pageId, url: "http://localhost:3000", allow: true },
    }),
    false,
  );
});

test("native browser controls accept bounded intent and reject injected execution details", () => {
  const pageId = "00000000-0000-4000-8000-000000000001";
  const act = (action) =>
    validToolInput({ operation: "act", parameters: { pageId, snapshotId: pageId, action } });
  const wait = (condition) =>
    validToolInput({ operation: "wait", parameters: { pageId, timeoutMs: 500, condition } });
  for (const action of [
    { kind: "scroll", target: "viewport", deltaX: 0, deltaY: 512 },
    { kind: "hover", ref: "r1" },
    { kind: "selectOption", ref: "r1", value: "exact" },
    { kind: "setChecked", ref: "r1", checked: true },
  ]) {
    assert.equal(act(action), true, JSON.stringify(action));
    for (const injected of [{ selector: "#control" }, { backendNodeId: 42 }, { code: "alert(1)" }])
      assert.equal(act({ ...action, ...injected }), false);
  }
  for (const delta of [0.5, 4097, -4097, Infinity, NaN, "10"])
    assert.equal(act({ kind: "scroll", target: "viewport", deltaX: 0, deltaY: delta }), false);
  assert.equal(act({ kind: "scroll", target: "viewport", deltaX: 0, deltaY: 0 }), false);
  assert.equal(act({ kind: "selectOption", ref: "r1", value: "x".repeat(257) }), false);
  assert.equal(act({ kind: "setChecked", ref: "r1", checked: "true" }), false);
  for (const kind of ["checked", "enabled"]) {
    assert.equal(wait({ kind, ref: "r1", value: false }), true);
    assert.equal(wait({ kind, ref: "r1", value: true }), true);
    assert.equal(wait({ kind, ref: "r1", value: "false" }), false);
    assert.equal(wait({ kind, ref: "r1", value: false, selector: "#control" }), false);
  }
});

test("batch accepts only eight observed same-page actions or bounded waits", () => {
  const pageId = "00000000-0000-4000-8000-000000000001";
  const snapshotId = "00000000-0000-4000-8000-000000000002";
  const click = { operation: "act", snapshotId, action: { kind: "click", ref: "r1" } };
  const wait = { operation: "wait", timeoutMs: 50 };
  const input = (steps) => ({ operation: "runBatch", parameters: { pageId, snapshotId, steps } });
  assert.equal(validToolInput(input([click, wait])), true);
  assert.equal(validToolInput(input(Array(8).fill(wait))), true);
  assert.equal(validToolInput(input([])), false);
  assert.equal(validToolInput(input(Array(9).fill(wait))), false);
  assert.equal(validToolInput(input([{ operation: "navigate", url: "http://localhost/" }])), false);
  assert.equal(validToolInput(input([{ ...click, pageId }])), false);
  assert.equal(
    validToolInput(
      input([click, { operation: "act", snapshotId, action: { kind: "clickAt", x: 1, y: 1 } }]),
    ),
    false,
  );
  assert.equal(
    validToolInput({
      operation: "runBatch",
      parameters: { pageId, snapshotId, steps: [click], approved: true },
    }),
    false,
  );
});

test("bound client may answer a browser tool request while ordinary clients reject it", async () => {
  const replies = [];
  const socket = { readyState: 1, send: (data) => replies.push(JSON.parse(data)) };
  const request = {
    id: 9,
    method: "item/tool/call",
    params: {
      threadId: "thread-1",
      turnId: "turn-1",
      callId: "call-1",
      tool: "browser_v1",
      arguments: { operation: "observe", parameters: { pageId: "page-1" } },
    },
  };
  const ordinary = new CoreClient({ createSocket: () => socket });
  ordinary.socket = socket;
  ordinary.receive(JSON.stringify(request));
  assert.equal(replies.at(-1).error.code, -32601);

  const bound = new CoreClient({
    createSocket: () => socket,
    onServerRequest: async () => ({
      success: true,
      contentItems: [{ type: "inputText", text: "fixture sentinel" }],
    }),
  });
  bound.socket = socket;
  bound.receive(JSON.stringify(request));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(replies.at(-1).id, 9);
  assert.equal(replies.at(-1).result.contentItems[0].text, "fixture sentinel");
});

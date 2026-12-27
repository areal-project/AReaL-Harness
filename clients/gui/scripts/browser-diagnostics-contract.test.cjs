"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { validToolInput } = require("../../../packages/browser-automation/dist/host-tool.cjs");
require("../../../packages/browser-automation/acceptance/crash-tail.test.cjs");

test("browser_v1 exposes a bounded diagnostics read without script or unbounded options", () => {
  const pageId = "12345678-1234-1234-1234-123456789abc";
  assert.equal(
    validToolInput({
      operation: "diagnostics",
      parameters: { pageId, kind: "console", limit: 50 },
    }),
    true,
  );
  assert.equal(
    validToolInput({
      operation: "diagnostics",
      parameters: { pageId, kind: "network", cursor: 2, limit: 200 },
    }),
    true,
  );
  for (const parameters of [
    { pageId, kind: "network", limit: 201 },
    { pageId, kind: "network", cursor: -1 },
    { pageId, kind: "network", script: 'fetch("/private")' },
    { pageId, kind: "headers" },
  ])
    assert.equal(validToolInput({ operation: "diagnostics", parameters }), false);
});

test("Host discovery offers only guarded methods", () => {
  const {
    methods,
    parseCommand,
  } = require("../../../packages/browser-automation/dist/modeBCommands.cjs");
  const { supportedMethods } = require("../../../packages/browser-automation/dist/index.cjs");
  const blocked = ["evaluate", "recordingStart", "recordingStatus", "recordingCancel"];
  assert.equal(supportedMethods.length, 47);
  assert.deepEqual(new Set(methods), new Set(supportedMethods.filter((m) => !blocked.includes(m))));
  const pageId = crypto.randomUUID();
  const request = {
    operation: "command",
    parameters: { pageId, command: { method: "screenshot" } },
  };
  assert.throws(() => parseCommand(request, crypto.randomUUID()), /INVALID_PARAMS/);
  assert.throws(() => parseCommand({ ...request, script: "alert()" }, pageId), /INVALID_PARAMS/);
});

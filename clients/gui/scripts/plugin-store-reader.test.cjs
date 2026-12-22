"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { validateCommand, commandSemantics } = require("@areal/workbench/desktop-contract");
const { validateManagementResponse } = require("@areal/workbench/desktop-contract/management");
const snapshot = {
  revision: 0,
  scope: { kind: "user" },
  observedAt: 1,
  runtimeObserved: false,
  list: { revision: 0, data: [], marketplaces: [], errors: [] },
  detail: null,
};

test("offline requests allow a projectless read and reject caller supplied filesystem roots", () => {
  for (const operation of ["pluginStoreSnapshot", "pluginStoreDoctor"]) {
    const request = { operation };
    assert.doesNotThrow(() => validateCommand("manage", request));
    assert.equal(commandSemantics("manage", request).effect, "read");
    for (const field of ["configHome", "workspace", "root", "credentials"])
      assert.throws(() => validateCommand("manage", { ...request, [field]: "/untrusted" }));
  }
  assert.throws(() => validateCommand("manage", { operation: "plugins" }));
  // 直接添加的 MCP 是用户级插件：没有选中项目时也能读、存、删。
  for (const request of [
    { operation: "mcp" },
    {
      operation: "mcpSave",
      name: "docs",
      server: { url: "https://mcp.example.test" },
      expectedRevision: 0,
    },
    { operation: "mcpRemove", name: "docs", expectedRevision: 1 },
  ])
    assert.doesNotThrow(() => validateCommand("manage", request));
});
test("user marketplace writes require a revision but no project", () => {
  for (const fields of [
    { operation: "marketplaceAdd", root: "/market" },
    { operation: "marketplaceAddGit", url: "https://example.test/market.git" },
    { operation: "marketplaceRemove", root: "/market" },
    { operation: "marketplaceUpdate" },
  ]) {
    const request = { ...fields, expectedRevision: 0 };
    assert.doesNotThrow(() => validateCommand("manage", request));
    assert.equal(commandSemantics("manage", request).effect, "mutation");
    assert.throws(() => validateCommand("manage", fields));
  }
  assert.throws(() =>
    validateCommand("manage", {
      operation: "pluginConfigure",
      scope: "project",
      id: "plugin@market",
      expectedRevision: 0,
      enabled: true,
    }),
  );
});
test("default marketplace sync validates user store requests without a desktop IPC operation", () => {
  const request = { operation: "marketplaceSyncDefault", expectedRevision: 0 };
  assert.doesNotThrow(() => validateCommand("manage", request));
  assert.throws(() => validateCommand("manage", { operation: request.operation }));
  assert.throws(() => commandSemantics("manage", request), { code: "INVALID_DESKTOP_REQUEST" });
});
test("read failures and unobserved runtime cannot masquerade as an empty healthy result", () => {
  const request = { operation: "pluginStoreSnapshot" };
  assert.doesNotThrow(() => validateManagementResponse(request, snapshot));
  for (const bad of [
    { ...snapshot, runtimeObserved: true },
    { ...snapshot, list: {} },
    { ...snapshot, revision: -1 },
    { ...snapshot, observedAt: null },
    { ...snapshot, detail: {} },
  ])
    assert.throws(() => validateManagementResponse(request, bad));
});

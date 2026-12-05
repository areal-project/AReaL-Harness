"use strict";
// 桌面壳能力清单与 preload、命令表保持一致；业务走 IPC 的入口只减不增。
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const gui = join(__dirname, "..");
const capabilities = require(
  join(gui, "packages/workbench/client/desktop-contract/shell-capabilities.cjs"),
);
const { commandDefinitions } = require(
  join(gui, "packages/workbench/client/desktop-contract/transport.cjs"),
);

const count = (record) =>
  Object.values(record).filter((item) => item.kind === "transitional").length;

test("preload 暴露的每个成员都已归类", () => {
  const source = readFileSync(join(gui, "app/src/core/preload.cjs"), "utf8");
  const body = source.slice(
    source.indexOf("const desktopBridge = {"),
    source.indexOf("contextBridge.exposeInMainWorld"),
  );
  const members = [...body.matchAll(/^ {2}(\w+):/gm)].map((match) => match[1]).sort();
  assert.deepEqual(members, Object.keys(capabilities.bridge).sort());
});

test("主进程自己处理的每条命令都已归类", () => {
  const main = Object.entries(commandDefinitions)
    .filter(([, definition]) => definition[0] === "main")
    .map(([name]) => name)
    .sort();
  assert.deepEqual(main, Object.keys(capabilities.mainCommands).sort());
});

test("业务走 IPC 的入口只减不增", () => {
  assert.deepEqual(
    Object.keys(capabilities.bridge).filter(
      (name) => capabilities.bridge[name].kind === "transitional",
    ),
    ["command"],
  );
  assert.ok(count(capabilities.mainCommands) <= capabilities.transitionalLimit.mainCommands);
  assert.equal(
    count(capabilities.bridge),
    capabilities.transitionalLimit.bridge,
    "迁走后把上限一起调低",
  );
  assert.equal(
    count(capabilities.mainCommands),
    capabilities.transitionalLimit.mainCommands,
    "迁走后把上限一起调低",
  );
});

test("通用 IPC 不再持有桌面操作或本机生命周期", () => {
  assert.deepEqual(capabilities.desktopOperations, {});
  assert.deepEqual(capabilities.mainCommands, {});
  for (const method of ["hostLifecycle", "hostUpdate", "hostInstallation", "terminalProcess"])
    assert.equal(capabilities.bridge[method].kind, "shell");
});

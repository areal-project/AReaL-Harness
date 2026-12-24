#!/usr/bin/env node
"use strict";

const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const root = path.resolve(__dirname, "../../..");
const workbench = "clients/gui/packages/workbench";

function registry(rootDir) {
  const client = path.join(rootDir, workbench, "client");
  const old = path.join(client, "desktop-contract.cjs");
  const file = fs.existsSync(old) ? old : path.join(client, "desktop-contract.ts");
  // 历史提交只有源码。两端都用各自的包导出装载实际桌面命令表。
  const definitions = JSON.parse(
    execFileSync(
      process.execPath,
      [
        "--conditions=browser",
        "-p",
        "JSON.stringify(require(process.argv[1]).commandDefinitions)",
        file,
      ],
      { encoding: "utf8" },
    ),
  );
  return new Map(
    Object.entries(definitions).map(([name, definition]) => {
      const semantics = definition[2];
      return [
        name,
        typeof semantics.effect === "string" ? new Set() : new Set(Object.keys(semantics)),
      ];
    }),
  );
}

function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== "--base" || !/^[0-9a-f]{40}$/.test(args[1])) {
    throw new Error(
      "Usage: node clients/gui/scripts/check-desktop-ipc-freeze.cjs --base <40-character commit SHA>",
    );
  }
  const base = execFileSync("git", ["rev-parse", "--verify", `${args[1]}^{commit}`], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  if (base !== args[1]) throw new Error("Base must be an immutable commit SHA");
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "areal-ipc-base-"));
  try {
    const archive = execFileSync(
      "git",
      [
        "archive",
        base,
        `${workbench}/client`,
        `${workbench}/package.json`,
        "clients/gui/packages/runtime-client",
      ],
      {
        cwd: root,
        maxBuffer: 32 * 1024 * 1024,
      },
    );
    const extract = spawnSync("tar", ["-xf", "-", "-C", temp], { input: archive });
    if (extract.status !== 0) throw new Error(`Cannot extract base contract: ${extract.stderr}`);
    // 归档只含源码。静态导入的校验器需从工作台包解析已安装的外部依赖。
    fs.symlinkSync(
      path.join(root, workbench, "node_modules"),
      path.join(temp, workbench, "node_modules"),
      "dir",
    );
    const previous = registry(temp);
    const current = registry(root);
    let added = [];
    for (const [name, operations] of current) {
      if (!previous.has(name)) {
        added.push(`command ${name}`);
        continue;
      }
      for (const operation of operations) {
        if (!previous.get(name).has(operation)) added.push(`operation ${name}.${operation}`);
      }
    }
    // 与 gui-health 共用同一条一次性换基线记录：只对登记的基点放行逐条列出的名字。
    const baseline = path.join(root, "clients/gui/health-baseline.json");
    const rebaseline = fs.existsSync(baseline)
      ? JSON.parse(fs.readFileSync(baseline, "utf8")).$rebaseline
      : null;
    if (rebaseline?.base === base)
      added = added.filter((entry) => !(rebaseline.ipcAdded ?? []).includes(entry));
    const contract = fs.readFileSync(
      path.join(root, workbench, "client/desktop-contract.ts"),
      "utf8",
    );
    if (contract.includes("areal-core:terminal-process")) added.push("retired terminal IPC");
    const nativePath = path.join(root, "clients/gui/app/src/core/native-host-transport.ts");
    if (fs.existsSync(nativePath)) {
      const native = fs.readFileSync(nativePath, "utf8");
      // 一个事件订阅和一个逐请求创建、finally 关闭的客户端。
      if (
        (native.match(/new +HostClient *[(]/g) ?? []).length > 2 ||
        /desktop[.]core[.]callback|onCallback|shell[.]subscribe|ShellView/.test(native)
      )
        added.push("retired native callback or duplicate Host transport");
    }
    const { bridge } = require(
      path.join(root, workbench, "client/desktop-contract/shell-capabilities.ts"),
    );
    if (Object.keys(bridge).length > 45) added.push("desktop bridge grew past 45 members");
    if (added.length) {
      console.error(`Desktop IPC freeze violation against ${base}:\n${added.sort().join("\n")}`);
      process.exitCode = 1;
    } else {
      console.log(`Desktop IPC freeze passed against ${base}`);
    }
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

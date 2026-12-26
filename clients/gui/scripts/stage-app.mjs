import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import {
  cp,
  glob,
  mkdir,
  mkdtemp,
  readFile,
  writeFile,
  realpath,
  readdir,
  rm,
  stat,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { createHash } from "node:crypto";

// 解包进 app.asar.unpacked 的独立脚本与原生绑定清单，由 package.mjs、verifyCoreApp 与打包依赖测试共享。
export const DESKTOP_ASAR_UNPACK = Object.freeze([
  "src/core/snapshots/build/SnapShotAccessibilityWorker.cjs",
  "node_modules/@crowecawcaw/xa11y*/**/*",
]);

// Only these public workspace entrypoints run in the Core distribution.
// Third-party packages retain their declared dependency and required peer closure.
const forbidden = new Set([
  "electron",
  "playwright-core",
  "dsh-builtin-browser",
  "dsh-ego-browser",
  "@deepseek-ai/dsh-credentials",
  "@areal/harness-runtime-host",
  "@areal/dsh-game-bundle",
  "@areal/workbench-service",
]);
function manifestAt(name, parent) {
  const req = createRequire(join(parent, "package.json"));
  const file = req.resolve
    .paths(name)
    ?.map((path) => join(path, name, "package.json"))
    .find(existsSync);
  if (!file) throw new Error(`Missing release dependency ${name} from ${parent}`);
  return file;
}
async function manifest(path) {
  return JSON.parse(await readFile(path, "utf8"));
}
const json = (path, data) => writeFile(path, JSON.stringify(data, null, 2) + "\n");
function required(pkg) {
  const result = new Set(Object.keys(pkg.dependencies ?? {}));
  for (const name of Object.keys(pkg.peerDependencies ?? {}))
    if (!pkg.peerDependenciesMeta?.[name]?.optional) result.add(name);
  for (const name of Object.keys(pkg.optionalDependencies ?? {})) result.delete(name);
  if (pkg.name === "@crowecawcaw/xa11y") {
    assert.equal(process.platform, "darwin", "SnapShots packaging requires macOS");
    assert.equal(process.arch, "arm64", "SnapShots packaging requires arm64");
    result.add("@crowecawcaw/xa11y-darwin-arm64");
  }
  return [...result];
}

export async function stageCoreApp({ root, destination }) {
  root = resolve(root);
  destination = resolve(destination);
  assert.ok(!existsSync(destination), "Core stage must be a new directory");
  const desktop = join(root, "app");
  await mkdir(destination, { recursive: true });
  // Small desktop resources stay intact; no global docs/spec/README deletion.
  for (const path of ["src", "assets"])
    await cp(join(desktop, path), join(destination, path), { recursive: true });
  await cp(join(root, "../../LICENSE"), join(destination, "LICENSE"));
  await cp(join(desktop, "LICENSE"), join(destination, "CAXSON-LICENSE"));
  await cp(join(root, "renderer/ZCODE-LICENSE"), join(destination, "ZCODE-LICENSE"));
  const sourcePackage = await manifest(join(desktop, "package.json"));
  const app = {
    name: sourcePackage.name,
    version: sourcePackage.version,
    description: sourcePackage.description,
    author: sourcePackage.author,
    license: sourcePackage.license,
    main: "src/main.cjs",
    packageManager: "npm@10.8.2",
    dependencies: {},
  };
  await json(join(destination, "package.json"), app);
  const placed = new Map(),
    report = [];
  async function install(name, sourceParent, targetParent) {
    assert.ok(!forbidden.has(name), `Legacy dependency entered Core release: ${name}`);
    const source = dirname(await realpath(manifestAt(name, sourceParent)));
    const pkg = await manifest(join(source, "package.json"));
    const top = join(destination, "node_modules", name);
    const target =
      !placed.has(top) || placed.get(top) === source
        ? top
        : join(targetParent, "node_modules", name);
    if (placed.has(target)) {
      assert.equal(placed.get(target), source, `Conflicting dependency ${name}`);
      return pkg.version;
    }
    placed.set(target, source);
    await mkdir(target, { recursive: true });
    const validation = name === "@areal/browser-automation" ? pkg.desktopValidation : undefined;
    await cp(source, target, {
      recursive: true,
      dereference: true,
      filter: (path) => {
        const rel = relative(source, path);
        if (validation && rel) return validation.files.includes(rel) || rel === "dist";
        return (
          !rel
            .split("/")
            .some((part) =>
              [
                "node_modules",
                ".git",
                ".github",
                "test",
                "tests",
                "__tests__",
                "examples",
              ].includes(part),
            ) &&
          !/\.(map|d\.ts|d\.mts|d\.cts|tsbuildinfo)$/.test(rel) &&
          (pkg.name.startsWith("@areal/") || !/\.(ts|mts|cts|wat|flow)$/i.test(rel)) &&
          (pkg.name.startsWith("@areal/") ||
            !/\.md$/i.test(rel) ||
            /^(licen[cs]e|notice|copying)(\.|$)/i.test(rel.split("/").pop()))
        );
      },
    });
    const deps = validation ? validation.dependencies : required(pkg);
    const optional = Object.keys(pkg.optionalDependencies ?? {}).filter((dep) => {
      try {
        manifestAt(dep, source);
        return true;
      } catch {
        return false;
      }
    });
    const staged = { ...pkg };
    // Record the resolved runtime closure; dev/peer hooks must not pull legacy
    // packages back in when electron-builder walks this isolated app directory.
    delete staged.devDependencies;
    delete staged.peerDependencies;
    delete staged.peerDependenciesMeta;
    delete staged.optionalDependencies;
    delete staged.scripts;
    if (validation) {
      delete staged.desktopValidation;
      delete staged.files;
      staged.exports = {
        ".": pkg.exports["."].default,
        "./host-tool": pkg.exports["./host-tool"].default,
      };
    }
    staged.dependencies = {};
    for (const dep of new Set([...deps, ...optional]))
      staged.dependencies[dep] = await install(dep, source, target);
    await json(join(target, "package.json"), staged);
    report.push({
      name,
      version: pkg.version,
      path: relative(destination, target),
      sourceManifestSha256: createHash("sha256")
        .update(await readFile(join(source, "package.json")))
        .digest("hex"),
    });
    return pkg.version;
  }
  for (const name of Object.keys(sourcePackage.dependencies))
    app.dependencies[name] = await install(name, desktop, destination);
  await json(join(destination, "package.json"), app);
  await cp(join(root, "licenses"), join(destination, "licenses"), { recursive: true });
  await cp(join(root, "THIRD-PARTY-NOTICES.md"), join(destination, "THIRD-PARTY-NOTICES.md"));
  await verifyCoreApp(destination);
  return report.sort((a, b) => a.path.localeCompare(b.path));
}

export async function verifyCoreApp(appRoot) {
  appRoot = await realpath(appRoot);
  const visited = new Set();
  async function visit(path) {
    path = await realpath(path);
    assert.ok(path.startsWith(appRoot + "/"), `Dependency escapes package: ${path}`);
    if (visited.has(path)) return;
    visited.add(path);
    const pkg = await manifest(path);
    assert.ok(!forbidden.has(pkg.name), `Unexpected package ${pkg.name}`);
    for (const dep of required(pkg)) {
      const child = manifestAt(dep, dirname(path));
      const version = (await manifest(child)).version;
      assert.equal(
        version,
        pkg.dependencies[dep],
        `Resolved wrong version of ${dep} from ${pkg.name}`,
      );
      await visit(child);
    }
  }
  await visit(join(appRoot, "package.json"));
  assert.ok(
    existsSync(join(appRoot, "src/core/snapshots/build/SnapShotAccessibilityWorker.cjs")),
    "Missing SnapShot accessibility worker",
  );
  async function inspectModules(dir) {
    if (!existsSync(dir)) return;
    for (const item of await readdir(dir)) {
      const child = join(dir, item);
      if (item.startsWith("@")) {
        await inspectModules(child);
        continue;
      }
      if (item.startsWith(".")) continue;
      const file = join(child, "package.json");
      assert.ok(
        existsSync(file) && visited.has(await realpath(file)),
        `Untracked dependency in Core distribution: ${child}`,
      );
      await inspectModules(join(child, "node_modules"));
    }
  }
  await inspectModules(join(appRoot, "node_modules"));
  // 模拟 app.asar.unpacked 的独立隔离目录（仅包含 DESKTOP_ASAR_UNPACK 匹配项），
  // 验证解包 worker 在不依赖 app.asar 内 node_modules 时可正常加载并完成原生就绪握手。
  const unpackedStage = await mkdtemp(join(tmpdir(), "areal-verify-unpacked-"));
  try {
    const unpackedRoot = join(unpackedStage, "app.asar.unpacked");
    let matchedCount = 0;
    for await (const rel of glob([...DESKTOP_ASAR_UNPACK], { cwd: appRoot })) {
      const source = join(appRoot, rel);
      if ((await stat(source)).isDirectory()) continue;
      const target = join(unpackedRoot, rel);
      await mkdir(dirname(target), { recursive: true });
      await cp(source, target, { dereference: true });
      matchedCount++;
    }
    assert.ok(matchedCount > 0, "DESKTOP_ASAR_UNPACK matched no staged files");
    const unpackedWorker = join(
      unpackedRoot,
      "src/core/snapshots/build/SnapShotAccessibilityWorker.cjs",
    );
    assert.ok(existsSync(unpackedWorker), "Missing unpacked SnapShot accessibility worker");
    execFileSync(process.execPath, [unpackedWorker], {
      cwd: unpackedRoot,
      stdio: "inherit",
      timeout: 15000,
    });
    if (process.platform === "darwin" && process.arch === "arm64") {
      await new Promise((resolveReady, rejectReady) => {
        const child = fork(unpackedWorker, ["read"], {
          cwd: unpackedRoot,
          stdio: ["ignore", "pipe", "pipe", "ipc"],
        });
        let stderr = "";
        let ready = false;
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          rejectReady(
            new Error(
              `Timed out waiting for unpacked SnapShotAccessibilityWorker ready signal${stderr ? `:\n${stderr}` : ""}`,
            ),
          );
        }, 15000);
        child.stderr?.on("data", (chunk) => {
          stderr += String(chunk);
        });
        child.once("error", (error) => {
          clearTimeout(timer);
          rejectReady(error);
        });
        child.on("message", (message) => {
          if (message !== "ready") return;
          ready = true;
          child.disconnect();
        });
        child.once("exit", (code, signal) => {
          clearTimeout(timer);
          if (ready && code === 0 && !signal) resolveReady();
          else
            rejectReady(
              new Error(
                `Unpacked SnapShotAccessibilityWorker failed (ready=${ready}, code=${code}, signal=${signal})${stderr ? `:\n${stderr}` : ""}`,
              ),
            );
        });
      });
    }
  } finally {
    await rm(unpackedStage, { recursive: true, force: true });
  }
  // 用暂存目录解析运行时依赖，避免源码目录掩盖安装包内缺失的导入。
  execFileSync(
    process.execPath,
    [
      "--input-type=commonjs",
      "-e",
      `const { createRequire } = require("node:module");
const stagedRequire = createRequire(process.argv[1]);
const assert = require("node:assert/strict");
assert.equal(typeof stagedRequire("@areal/workbench/desktop-contract").desktopError, "function");
assert.equal(typeof stagedRequire("@areal/client/node").HostClient, "function");
assert.equal(typeof stagedRequire("@areal/client/node").DesktopHostOwner, "function");
assert.equal(typeof stagedRequire("@areal/client/desktop-source").GuiSourceSession, "function");
const {validToolInput,describeCommands} = stagedRequire("@areal/browser-automation/host-tool");
const command = method=>({operation:"command",parameters:{pageId:"a".repeat(36),command:{method}}});
assert.ok(validToolInput(command("list")));
assert.ok(!validToolInput(command("invalid")));
assert.ok(describeCommands("command.navigate").commandSchema);
assert.equal(typeof stagedRequire("@areal/workbench/history-projection").mergeHistory, "function");
assert.equal(typeof stagedRequire("@areal/workbench/model-selection").resolveModelEffort, "function");
const native = stagedRequire("./src/core/generated/native-host-transport.cjs");
if (typeof native.createNativeHostTransport !== "function") throw new Error("Native Host transport unavailable");`,
      join(appRoot, "package.json"),
    ],
    { stdio: "inherit", timeout: 30000 },
  );
  return visited.size;
}

// ASAR 头是两个 Pickle，第二个包含 JSON 文件树。直接查封包结果，避免依赖源码目录解析。
export function verifyMainArchive(asar) {
  const header = JSON.parse(asar.toString("utf8", 16, 16 + asar.readUInt32LE(12)));
  const modules = header.files.node_modules.files;
  const validation = modules["@areal"].files["browser-automation"].files;
  assert.deepEqual(Object.keys(validation.dist.files).sort(), ["host-tool.cjs", "index.cjs"]);
  function inspect(files) {
    for (const [name, entry] of Object.entries(files)) {
      assert.ok(
        !["playwright-core", "modeBWorker.cjs", "modeBTools.cjs"].includes(name),
        "Worker dependency in Main: " + name,
      );
      if (entry.files) inspect(entry.files);
    }
  }
  inspect(modules);
}

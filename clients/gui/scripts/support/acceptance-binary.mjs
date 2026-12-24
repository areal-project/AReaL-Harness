import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { access, constants, lstat, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export async function resolveAcceptanceBinary(root, explicitBinary) {
  // 源码 Host 依赖 target/debug 的相对位置发现工作台服务，不能搬动可执行文件。
  const workspace = fileURLToPath(new URL("../../../../", import.meta.url));
  const source = resolve(explicitBinary || join(root, "target/debug/areal"));
  if (
    process.env.AREAL_CORE_BIN === "/nonexistent/areal-forbidden-in-portable-suite" &&
    ["debug", "release"].some((profile) => source === join(workspace, "target", profile, "areal"))
  )
    throw new Error("Portable suites cannot resolve workspace Core binaries");
  let binary;
  try {
    binary = await realpath(source);
  } catch (error) {
    throw new Error(`Cannot find Core at ${source}; run make build first`, { cause: error });
  }
  const expected = JSON.parse(
    await readFile(join(root, "clients/gui/package.json"), "utf8"),
  ).version;
  const version = execFileSync(binary, ["--version"], { encoding: "utf8", timeout: 10000 })
    .trim()
    .replace(/^areal /, "");
  assert.equal(
    version,
    expected,
    `Core ${version} does not match GUI ${expected}; run make build and remove stale AREAL_CORE_BIN overrides`,
  );
  return binary;
}

export async function resolveBrowserWorker(root, core, build = execFileSync) {
  const name = "areal-browser-worker";
  let worker = resolve(core, "..", name);
  let info;
  try {
    info = await lstat(worker);
    console.log("Using prebuilt browser worker:", worker);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    // 自定义 Core 目录可能没有测试工具。仅在本地构建目录补齐，不写入外部目录。
    build("cargo", ["build", "--locked", "-p", "areal-runtime-exec-native", "--bin", name], {
      cwd: root,
      stdio: ["ignore", "inherit", "inherit"],
    });
    worker = join(root, "target/debug", name);
    info = await lstat(worker);
  }
  assert.ok(info.isFile(), `Expected regular browser worker: ${worker}`);
  await access(worker, constants.X_OK);
  if (process.platform === "darwin")
    execFileSync("/usr/bin/lipo", [
      worker,
      "-verify_arch",
      process.arch === "x64" ? "x86_64" : process.arch,
    ]);
  return worker;
}

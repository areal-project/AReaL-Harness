// 浏览器 smoke 入口的离线前置检查。这里只读取本地工具、产物和指纹，不下载浏览器或依赖。
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { access, lstat, readFile, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PINNED_NODE_VERSION = "24.22.1";
const ROOT = resolve(fileURLToPath(new URL("../../../", import.meta.url)));

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const repair = {
  node: "nvm install 24.22.1 && nvm use 24.22.1",
  cargo: "rustup toolchain install stable && rustup default stable",
  browsersPath: 'export PLAYWRIGHT_BROWSERS_PATH="$PWD/.cache/ms-playwright" && mkdir -p "$PLAYWRIGHT_BROWSERS_PATH"',
  skipDownload: "export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1",
  worker: "cargo build --locked -p areal-runtime-exec-native --bin areal-browser-worker",
  runtime: "make build",
  gui: "pnpm --dir clients/gui run build",
};

function commandAvailable(command, run) {
  try {
    return run(command, ["--version"], { stdio: "ignore" }).status === 0;
  } catch {
    return false;
  }
}

async function executable(path) {
  try {
    const info = await lstat(path);
    if (!info.isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function readFingerprint(path, expectedFiles = []) {
  let receipt;
  try {
    receipt = JSON.parse(await readFile(path, "utf8"));
  } catch {
    return { ok: false, detail: `missing or invalid fingerprint ${path}` };
  }
  if (!/^[a-f0-9]{64}$/.test(receipt.inputHash ?? "") || !receipt.files || typeof receipt.files !== "object")
    return { ok: false, detail: `invalid fingerprint fields ${path}` };
  for (const name of expectedFiles) {
    const expected = receipt.files[name];
    const file = join(dirname(path), name);
    if (!/^[a-f0-9]{64}$/.test(expected ?? ""))
      return { ok: false, detail: `fingerprint does not include ${name}` };
    try {
      if (digest(await readFile(file)) !== expected)
        return { ok: false, detail: `fingerprint mismatch ${file}` };
    } catch {
      return { ok: false, detail: `fingerprinted artifact is missing ${file}` };
    }
  }
  return { ok: true, detail: path };
}

export async function checkBrowserPreflight({
  root = ROOT,
  env = process.env,
  nodeVersion = process.versions.node,
  run = spawnSync,
} = {}) {
  root = resolve(root);
  const core = resolve(env.AREAL_CORE_BIN || join(root, "target/debug/areal"));
  const worker = resolve(dirname(core), "areal-browser-worker");
  const runtime = resolve(env.AREAL_RUNTIME_BIN || join(root, "target/debug/areal-runtime"));
  const browserPath = env.PLAYWRIGHT_BROWSERS_PATH;
  const checks = [];
  const add = (id, passed, detail, key = id) => checks.push({ id, passed, detail, repair: passed ? undefined : repair[key] });

  add("node", nodeVersion === PINNED_NODE_VERSION, `Node ${nodeVersion}, expected ${PINNED_NODE_VERSION}`);
  add("cargo", commandAvailable("cargo", run), "cargo is available", "cargo");
  let browserPathReady = false;
  if (typeof browserPath === "string" && browserPath.length > 0 && browserPath !== "0" && browserPath !== "1") {
    try {
      browserPathReady = (await stat(browserPath)).isDirectory();
    } catch {
      browserPathReady = false;
    }
  }
  add(
    "playwright-browsers-path",
    browserPathReady,
    browserPath ? `PLAYWRIGHT_BROWSERS_PATH=${browserPath}` : "PLAYWRIGHT_BROWSERS_PATH is unset",
    "browsersPath",
  );
  add(
    "playwright-skip-browser-download",
    env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD === "1",
    `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=${env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD ?? "unset"}`,
    "skipDownload",
  );
  add("browser-worker", await executable(worker), `browser worker ${worker}`, "worker");
  add("runtime-build", await executable(runtime), `runtime ${runtime}`, "runtime");

  const runtimeFingerprint = await readFingerprint(
    join(root, "target/debug/verification-build.json"),
    ["areal-runtime"],
  );
  add("runtime-fingerprint", runtimeFingerprint.ok, runtimeFingerprint.detail, "runtime");
  const guiFingerprint = await readFingerprint(
    join(root, "clients/gui/renderer/dist/verification-build.json"),
    ["index.html"],
  );
  add("gui-fingerprint", guiFingerprint.ok, guiFingerprint.detail, "gui");

  return { passed: checks.every((check) => check.passed), checks };
}

export function formatBrowserPreflight(result) {
  const lines = result.checks.map((check) => `${check.passed ? "PASS" : "FAIL"} ${check.id}: ${check.detail}`);
  const missing = result.checks.filter((check) => !check.passed);
  if (missing.length) {
    lines.push("Repair commands:");
    for (const check of missing) lines.push(`  ${check.id}: ${check.repair}`);
  }
  return lines.join("\n");
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const result = await checkBrowserPreflight();
  console.log(formatBrowserPreflight(result));
  if (!result.passed) process.exitCode = 1;
}

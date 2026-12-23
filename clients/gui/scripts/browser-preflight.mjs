// 浏览器 smoke 入口的离线前置检查。这里只读取本地工具、产物和指纹，不下载浏览器或依赖。
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { access, lstat, readFile, readdir, stat, statfs } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { constants } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("../../../", import.meta.url)));
export const PINNED_NODE_VERSION = readFileSync(join(ROOT, ".node-version"), "utf8").trim();

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const repair = {
  node: `nvm install ${PINNED_NODE_VERSION} && nvm use ${PINNED_NODE_VERSION}`,
  cargo: "rustup toolchain install stable && rustup default stable",
  browsersPath:
    'export PLAYWRIGHT_BROWSERS_PATH="$PWD/.cache/ms-playwright" && mkdir -p "$PLAYWRIGHT_BROWSERS_PATH"',
  skipDownload: "export PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1",
  worker: "cargo build --locked -p areal-runtime-exec-native --bin areal-browser-worker",
  runtime: "make build",
  gui: "pnpm --dir clients/gui run build",
  shells: "python3 scripts/prepare-runtime-shell.py --profile debug",
  target: "make build",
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
  if (
    !/^[a-f0-9]{64}$/.test(receipt.inputHash ?? "") ||
    !receipt.files ||
    typeof receipt.files !== "object"
  )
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

async function directoryHasFiles(path, names) {
  try {
    const entries = new Set(await readdir(path));
    return names.every((name) => entries.has(name));
  } catch {
    return false;
  }
}

export async function checkBrowserPreflight({
  root = ROOT,
  env = process.env,
  nodeVersion = process.versions.node,
  run = spawnSync,
  mode = "browser",
  platform = process.platform,
} = {}) {
  root = resolve(root);
  const core = resolve(env.AREAL_CORE_BIN || join(root, "target/debug/areal"));
  const artifactDirectory = dirname(core);
  const runtime = resolve(env.AREAL_RUNTIME_BIN || join(artifactDirectory, "areal-runtime"));
  const strictOffline =
    env.PLAYWRIGHT_STRICT_OFFLINE === "1" || env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD === "1";
  const browserPath =
    env.PLAYWRIGHT_BROWSERS_PATH ||
    join(
      env.HOME || process.env.HOME || "",
      platform === "darwin" ? "Library/Caches/ms-playwright" : ".cache/ms-playwright",
    );
  const checks = [];
  const add = (id, passed, detail, key = id) =>
    checks.push({ id, passed, detail, repair: passed ? undefined : repair[key] });

  add(
    "node",
    nodeVersion === PINNED_NODE_VERSION,
    `Node ${nodeVersion}, expected ${PINNED_NODE_VERSION}`,
  );
  add("cargo", commandAvailable("cargo", run), "cargo is available", "cargo");
  let targetReady = false;
  try {
    const target = join(root, "target");
    const targetInfo = await lstat(target);
    targetReady =
      targetInfo.isDirectory() ||
      (targetInfo.isSymbolicLink() && (await stat(target)).isDirectory());
  } catch {
    targetReady = false;
  }
  add("target", targetReady, `target directory ${join(root, "target")}`, "target");
  if (mode === "browser") {
    let browserPathReady = false;
    if (
      typeof browserPath === "string" &&
      browserPath.length > 0 &&
      browserPath !== "0" &&
      browserPath !== "1"
    ) {
      try {
        browserPathReady =
          (await stat(browserPath)).isDirectory() && (await readdir(browserPath)).length > 0;
      } catch {
        browserPathReady = false;
      }
    }
    add(
      "playwright-browsers-path",
      browserPathReady,
      `PLAYWRIGHT_BROWSERS_PATH=${browserPath}`,
      "browsersPath",
    );
    if (strictOffline)
      add(
        "playwright-skip-browser-download",
        env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD === "1",
        `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=${env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD ?? "unset"}`,
        "skipDownload",
      );
    if (platform === "darwin") {
      const worker = resolve(artifactDirectory, "areal-browser-worker");
      add("browser-worker", await executable(worker), `browser worker ${worker}`, "worker");
    }
  }
  add("runtime-build", await executable(runtime), `runtime ${runtime}`, "runtime");
  if (platform === "darwin") {
    const shellDirectory = join(artifactDirectory, "shells");
    add(
      "shell-build",
      await directoryHasFiles(shellDirectory, [
        "bash",
        "sh",
        "build.json",
        "COPYING",
        "corresponding-source.tar.gz",
      ]),
      `runtime shells ${shellDirectory}`,
      "shells",
    );
  }

  const runtimeFingerprint = await readFingerprint(
    join(artifactDirectory, "verification-build.json"),
    [
      "areal-runtime",
      ...(platform === "darwin"
        ? [
            "shells/bash",
            "shells/sh",
            "shells/build.json",
            "shells/COPYING",
            "shells/corresponding-source.tar.gz",
          ]
        : []),
    ],
  );
  add("runtime-fingerprint", runtimeFingerprint.ok, runtimeFingerprint.detail, "runtime");

  try {
    const filesystem = await statfs(root);
    const freeGiB = (filesystem.bavail * filesystem.bsize) / 1024 ** 3;
    checks.push({
      id: "disk-space",
      passed: true,
      detail: `free disk ${freeGiB.toFixed(1)} GiB`,
      warning: freeGiB < 40 ? "below 40 GiB" : undefined,
    });
  } catch {
    checks.push({
      id: "disk-space",
      passed: true,
      detail: "free disk unavailable",
      warning: "could not inspect free disk",
    });
  }
  const origin = run("git", ["-C", root, "remote", "get-url", "--push", "origin"], {
    encoding: "utf8",
  });
  const originUrl = origin.status === 0 ? String(origin.stdout ?? "").trim() : "";
  checks.push({
    id: "origin-url",
    passed: true,
    detail: originUrl || "origin push URL unavailable",
    warning: originUrl.startsWith("git@github.com:") ? "use the HTTPS origin push URL" : undefined,
  });

  return { passed: checks.every((check) => check.passed), checks };
}

export function formatBrowserPreflight(result) {
  const lines = result.checks.map(
    (check) =>
      `${check.passed ? "PASS" : "FAIL"} ${check.id}: ${check.detail}${check.warning ? ` (warning: ${check.warning})` : ""}`,
  );
  const missing = result.checks.filter((check) => !check.passed);
  if (missing.length) {
    for (const check of missing) lines.push(`FIX ${check.repair}`);
  }
  return lines.join("\n");
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const result = await checkBrowserPreflight();
  console.log(formatBrowserPreflight(result));
  if (!result.passed) process.exitCode = 1;
}

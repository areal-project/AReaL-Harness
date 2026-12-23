import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checkBrowserPreflight, formatBrowserPreflight } from "./browser-preflight.mjs";
import { createHash } from "node:crypto";

const sha = (value) => createHash("sha256").update(value).digest("hex");
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "browser-preflight-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "target/debug"), { recursive: true });
  await mkdir(join(root, "target/debug/shells"), { recursive: true });
  await mkdir(join(root, "clients/gui/renderer/dist"), { recursive: true });
  await mkdir(join(root, ".cache/ms-playwright/browser"), { recursive: true });
  const runtime = "runtime fixture";
  const index = "index fixture";
  await writeFile(join(root, "target/debug/areal-runtime"), runtime, { mode: 0o755 });
  await writeFile(join(root, "target/debug/areal-browser-worker"), "worker", { mode: 0o755 });
  for (const name of ["bash", "sh", "COPYING", "corresponding-source.tar.gz"])
    await writeFile(join(root, "target/debug/shells", name), name, { mode: 0o755 });
  await writeFile(join(root, "target/debug/shells/build.json"), "{}");
  await writeFile(join(root, "clients/gui/renderer/dist/index.html"), index);
  const shellFiles = {};
  for (const name of ["bash", "sh", "build.json", "COPYING", "corresponding-source.tar.gz"])
    shellFiles[`shells/${name}`] = sha(await readFile(join(root, "target/debug/shells", name)));
  await writeFile(
    join(root, "target/debug/verification-build.json"),
    JSON.stringify({
      inputHash: "a".repeat(64),
      files: { "areal-runtime": sha(runtime), ...shellFiles },
    }),
  );
  await writeFile(
    join(root, "clients/gui/renderer/dist/verification-build.json"),
    JSON.stringify({ inputHash: "b".repeat(64), files: { "index.html": sha(index) } }),
  );
  return root;
}

const cargo = () => ({ status: 0 });

test("browser preflight passes with pinned offline environment and matching fingerprints", async (t) => {
  const root = await fixture(t);
  const result = await checkBrowserPreflight({
    root,
    nodeVersion: "24.22.1",
    env: {
      PLAYWRIGHT_BROWSERS_PATH: join(root, ".cache/ms-playwright"),
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
    },
    run: cargo,
  });
  assert.equal(result.passed, true, formatBrowserPreflight(result));
  assert.equal(result.checks.filter((check) => !check.passed).length, 0);
});

test("missing browser worker fails fast with one local repair command", async (t) => {
  const root = await fixture(t);
  await rm(join(root, "target/debug/areal-browser-worker"));
  const result = await checkBrowserPreflight({
    root,
    nodeVersion: "24.22.1",
    env: {
      PLAYWRIGHT_BROWSERS_PATH: join(root, ".cache/ms-playwright"),
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
    },
    run: cargo,
  });
  assert.equal(result.passed, false);
  const worker = result.checks.find((check) => check.id === "browser-worker");
  assert.equal(worker.passed, false);
  assert.equal(
    worker.repair,
    "cargo build --locked -p areal-runtime-exec-native --bin areal-browser-worker",
  );
  assert.match(formatBrowserPreflight(result), /FIX cargo build --locked/);
});

test("missing verification receipt fails before an Electron launch", async (t) => {
  const root = await fixture(t);
  await rm(join(root, "target/debug/verification-build.json"));
  const result = await checkBrowserPreflight({
    root,
    nodeVersion: "24.22.1",
    env: {
      PLAYWRIGHT_BROWSERS_PATH: join(root, ".cache/ms-playwright"),
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
    },
    run: cargo,
  });
  assert.equal(result.passed, false);
  assert.match(formatBrowserPreflight(result), /FIX make build/);
});

test("dangling target symlink fails fast", async (t) => {
  const root = await fixture(t);
  await rm(join(root, "target"), { recursive: true, force: true });
  const { symlink } = await import("node:fs/promises");
  await symlink(join(root, "evicted-target"), join(root, "target"));
  const result = await checkBrowserPreflight({
    root,
    nodeVersion: "24.22.1",
    env: {
      PLAYWRIGHT_BROWSERS_PATH: join(root, ".cache/ms-playwright"),
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
    },
    run: cargo,
  });
  assert.equal(result.checks.find((check) => check.id === "target").passed, false);
});

test("missing Playwright cache fails fast", async (t) => {
  const root = await fixture(t);
  const result = await checkBrowserPreflight({
    root,
    nodeVersion: "24.22.1",
    env: {
      PLAYWRIGHT_BROWSERS_PATH: join(root, "missing-cache"),
      PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
    },
    run: cargo,
  });
  assert.equal(
    result.checks.find((check) => check.id === "playwright-browsers-path").passed,
    false,
  );
});

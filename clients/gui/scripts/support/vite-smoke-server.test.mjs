import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  WORKBENCH_BROWSER_OPTIMIZE_DEPS,
  createRendererSmokeServer,
  isColdSmokeRun,
  resolveWorkbenchOptimizeDeps,
} from "./vite-smoke-server.mjs";

const gui = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

test("WORKBENCH_BROWSER_OPTIMIZE_DEPS only contains concrete browser-safe workbench exports", async () => {
  const pkg = JSON.parse(await readFile(join(gui, "packages/workbench/package.json"), "utf8"));
  assert.ok(WORKBENCH_BROWSER_OPTIMIZE_DEPS.length > 0);
  for (const specifier of WORKBENCH_BROWSER_OPTIMIZE_DEPS) {
    assert.ok(specifier.startsWith("@areal/workbench/"));
    const subpath = `./${specifier.slice("@areal/workbench/".length)}`;
    assert.ok(subpath in pkg.exports, `${specifier} must exist in packages/workbench/package.json`);
    assert.equal(specifier.includes("*"), false);
    assert.equal(specifier.endsWith(".json"), false);
    assert.notEqual(subpath, "./desktop-profile");
    assert.equal(subpath.startsWith("./node/"), false);
    assert.equal(subpath.startsWith("./builtin-skills/"), false);
  }
});

test("resolveWorkbenchOptimizeDeps deduplicates extras and rejects JSON or wildcard entries", () => {
  const deps = resolveWorkbenchOptimizeDeps([
    "@areal/workbench/history-projection",
    "react",
    "react",
  ]);
  assert.equal(deps.filter((entry) => entry === "@areal/workbench/history-projection").length, 1);
  assert.equal(deps.filter((entry) => entry === "react").length, 1);

  for (const invalid of [
    "@areal/workbench/desktop-profile",
    "@areal/workbench/node/*",
    "@areal/workbench/builtin-skills/*",
    "@areal/workbench/desktop-contract/generated/*",
    "some-pkg/data.json",
    "",
  ]) {
    assert.throws(() => resolveWorkbenchOptimizeDeps([invalid]));
  }
});

test("isColdSmokeRun respects explicit flag and AREAL_SMOKE_COLD=1", () => {
  const previous = process.env.AREAL_SMOKE_COLD;
  try {
    delete process.env.AREAL_SMOKE_COLD;
    assert.equal(isColdSmokeRun(), false);
    assert.equal(isColdSmokeRun(true), true);
    process.env.AREAL_SMOKE_COLD = "1";
    assert.equal(isColdSmokeRun(), true);
    assert.equal(isColdSmokeRun(false), false);
  } finally {
    if (previous === undefined) delete process.env.AREAL_SMOKE_COLD;
    else process.env.AREAL_SMOKE_COLD = previous;
  }
});

test("createRendererSmokeServer isolates cacheDir in cold mode and cleans it up on close", async () => {
  const server = await createRendererSmokeServer({
    configFile: false,
    entries: [],
    include: ["react"],
    cold: true,
  });
  const cacheDir = server.coldCacheDir;
  assert.ok(cacheDir, "cold mode must allocate an isolated cacheDir");
  assert.equal(server.config.cacheDir, cacheDir);
  assert.equal(server.config.optimizeDeps.force, true);
  await access(cacheDir);
  await server.close();
  await assert.rejects(() => access(cacheDir));
});

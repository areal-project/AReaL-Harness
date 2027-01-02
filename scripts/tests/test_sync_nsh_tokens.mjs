import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveTokenPaths, syncNshTokens } from "../sync-nsh-tokens.mjs";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const canonicalScript = join(repoRoot, "scripts/sync-nsh-tokens.mjs");
const guiShimScript = join(repoRoot, "clients/gui/scripts/sync-nsh-tokens.mjs");

test("resolveTokenPaths anchors packages/ui-tokens and clients/nsh to repo root", () => {
  const paths = resolveTokenPaths();
  assert.equal(
    fileURLToPath(paths.uiTokensExport),
    join(repoRoot, "packages/ui-tokens/dist/nsh-export.js"),
  );
  assert.equal(fileURLToPath(paths.nshRoot), join(repoRoot, "clients/nsh/"));
  assert.equal(
    fileURLToPath(paths.desktopTokens),
    join(repoRoot, "clients/nsh/ui-kit/desktopTokens.ts"),
  );
});

test("canonical script and GUI forwarding shim pass --check identically from any cwd", () => {
  for (const [scriptPath, cwd] of [
    [canonicalScript, repoRoot],
    [canonicalScript, join(repoRoot, "clients/nsh")],
    [guiShimScript, join(repoRoot, "clients/gui")],
    [guiShimScript, repoRoot],
  ]) {
    const proc = spawnSync(process.execPath, [scriptPath, "--check"], {
      cwd,
      encoding: "utf8",
    });
    assert.equal(proc.status, 0, `${scriptPath} in ${cwd} failed:\n${proc.stderr}`);
  }
});

test("syncNshTokens detects drift, regenerates identically, and fails closed if ui-tokens dist is missing", async (t) => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), "sync-nsh-tokens-"));
  t.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));

  mkdirSync(join(fixtureRoot, "packages/ui-tokens/dist"), { recursive: true });
  mkdirSync(join(fixtureRoot, "clients/nsh/ui-kit"), { recursive: true });
  for (const rel of [
    "packages/ui-tokens/dist/nsh-export.js",
    "clients/nsh/nsh.json",
    "clients/nsh/theme.json",
    "clients/nsh/ui-kit/tokens.ts",
    "clients/nsh/ui-kit/desktopTokens.ts",
  ]) {
    copyFileSync(join(repoRoot, rel), join(fixtureRoot, rel));
  }
  const rootUrl = pathToFileURL(fixtureRoot + "/");

  await syncNshTokens({ check: true, repoRoot: rootUrl });

  const tokensPath = join(fixtureRoot, "clients/nsh/ui-kit/tokens.ts");
  const themePath = join(fixtureRoot, "clients/nsh/theme.json");
  const originalTokens = readFileSync(tokensPath, "utf8");
  const originalTheme = readFileSync(themePath, "utf8");

  writeFileSync(tokensPath, originalTokens + "\n// drift\n");
  await assert.rejects(
    () => syncNshTokens({ check: true, repoRoot: rootUrl }),
    /Regenerate ui-kit\/tokens\.ts/,
  );

  writeFileSync(tokensPath, originalTokens);
  writeFileSync(themePath, originalTheme + " ");
  await assert.rejects(
    () => syncNshTokens({ check: true, repoRoot: rootUrl }),
    /Regenerate theme\.json/,
  );

  await syncNshTokens({ check: false, repoRoot: rootUrl });
  assert.equal(readFileSync(tokensPath, "utf8"), originalTokens);
  assert.equal(readFileSync(themePath, "utf8"), originalTheme);

  rmSync(join(fixtureRoot, "packages/ui-tokens/dist/nsh-export.js"));
  await assert.rejects(
    () => syncNshTokens({ check: true, repoRoot: rootUrl }),
    /packages\/ui-tokens\/dist\/nsh-export\.js/,
  );
});

test("syncNshTokens enforces theme.json and tokens.ts drift directly from ui-tokens source without dist build", async (t) => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), "sync-nsh-tokens-source-"));
  t.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));

  for (const rel of [
    "packages/ui-tokens/tokens.json",
    "packages/ui-tokens/scripts/nsh-export.mts",
    "packages/ui-tokens/src/theme.ts",
    "packages/ui-tokens/src/generated/theme-defaults.ts",
    "packages/ui-tokens/src/generated/palette.ts",
    "clients/nsh/nsh.json",
    "clients/nsh/theme.json",
    "clients/nsh/ui-kit/tokens.ts",
    "clients/nsh/ui-kit/desktopTokens.ts",
  ]) {
    const dest = join(fixtureRoot, rel);
    mkdirSync(join(dest, ".."), { recursive: true });
    copyFileSync(join(repoRoot, rel), dest);
  }
  const rootUrl = pathToFileURL(fixtureRoot + "/");

  await syncNshTokens({ check: true, repoRoot: rootUrl });

  const themePath = join(fixtureRoot, "clients/nsh/theme.json");
  const originalTheme = readFileSync(themePath, "utf8");
  const driftedTheme = JSON.parse(originalTheme);
  driftedTheme.cssVars.theme["shimmer-duration"] = "9999";
  writeFileSync(themePath, JSON.stringify(driftedTheme, null, 2) + "\n");
  await assert.rejects(
    () => syncNshTokens({ check: true, repoRoot: rootUrl }),
    /Regenerate theme\.json/,
  );

  writeFileSync(themePath, originalTheme);
  await syncNshTokens({ check: true, repoRoot: rootUrl });

  const tokensPath = join(fixtureRoot, "clients/nsh/ui-kit/tokens.ts");
  const originalTokens = readFileSync(tokensPath, "utf8");
  writeFileSync(tokensPath, originalTokens + "\n// rogue edit\n");
  await assert.rejects(
    () => syncNshTokens({ check: true, repoRoot: rootUrl }),
    /Regenerate ui-kit\/tokens\.ts/,
  );
});

test("relocated B4 shared scripts and GUI forwarding shims expose identical exports", async () => {
  const req = createRequire(import.meta.url);
  assert.deepEqual(
    req(join(repoRoot, "clients/gui/scripts/host-protocol-schema-registry.cjs")),
    req(join(repoRoot, "scripts/host-protocol-schema-registry.cjs")),
  );
  assert.deepEqual(
    req(join(repoRoot, "clients/gui/scripts/support/host-cleanup.cjs")),
    req(join(repoRoot, "scripts/support/host-cleanup.cjs")),
  );
  const canonicalUx = await import(pathToFileURL(join(repoRoot, "scripts/ux-checks.mjs")).href);
  const shimUx = await import(
    pathToFileURL(join(repoRoot, "clients/gui/scripts/ux-checks.mjs")).href
  );
  assert.deepEqual(Object.keys(shimUx).sort(), Object.keys(canonicalUx).sort());
  for (const key of Object.keys(canonicalUx)) {
    assert.strictEqual(shimUx[key], canonicalUx[key], `ux-checks export mismatch for ${key}`);
  }
});

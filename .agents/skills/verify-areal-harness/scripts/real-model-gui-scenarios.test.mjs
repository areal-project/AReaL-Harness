import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildScenarioPlan,
  parseScenarioSelection,
  scanDirectoryForSecretLeak,
} from "./real-model-gui-scenarios.mjs";

test("parseScenarioSelection supports subset filtering and rejects invalid values", () => {
  assert.deepEqual(parseScenarioSelection(undefined), [1, 2, 3, 4]);
  assert.deepEqual(parseScenarioSelection("4,3"), [3, 4]);
  assert.throws(() => parseScenarioSelection("5"), /Invalid --scenarios/);
  assert.throws(() => parseScenarioSelection("foo"), /Invalid --scenarios/);
});

test("buildScenarioPlan defaults to deterministic fixture mode", () => {
  const plan = buildScenarioPlan({});
  assert.equal(plan.modelMode, "fixture");
  assert.deepEqual(plan.launchArgs, ["launch", "--mode", "web"]);
  assert.match(plan.prompts.toolEdit, /\[real-edit-clamp\]/);
  assert.match(plan.prompts.slowStream, /\[slow-rich-stream\]/);
});

test("buildScenarioPlan validates live mode flags without embedding secrets", () => {
  assert.throws(
    () => buildScenarioPlan({ "model-mode": "live" }),
    /--live-config <toml> or --live-endpoint/,
  );

  const plan = buildScenarioPlan({
    "model-mode": "live",
    "live-endpoint": "https://api.example.invalid/v1/chat/completions",
    "live-model": "demo-live-model",
    "live-api-key-env": "DEMO_LIVE_API_KEY",
  });
  assert.equal(plan.modelMode, "live");
  assert.ok(plan.launchArgs.includes("--live-api-key-env"));
  assert.ok(plan.launchArgs.includes("DEMO_LIVE_API_KEY"));
  assert.doesNotMatch(plan.prompts.toolEdit, /\[real-edit-clamp\]/);
});

test("scanDirectoryForSecretLeak detects leaked secrets and passes clean dirs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "areal-secret-scan-"));
  const fakeSecret = "example-canary-credential-9876543210";
  try {
    await writeFile(join(dir, "clean.json"), JSON.stringify({ apiKeyEnv: "DEMO_LIVE_API_KEY" }));
    const clean = await scanDirectoryForSecretLeak(dir, fakeSecret);
    assert.equal(clean.checked, true);
    assert.equal(clean.leaked, false);
    assert.equal(clean.filesScanned, 1);

    await writeFile(join(dir, "oops.log"), `Authorization: Bearer ${fakeSecret}\n`);
    const leaked = await scanDirectoryForSecretLeak(dir, fakeSecret);
    assert.equal(leaked.checked, true);
    assert.equal(leaked.leaked, true);
    assert.equal(leaked.leakedFiles.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

import assert from "node:assert/strict";
import test from "node:test";
import { computePatrolDelta, parsePatrolConfig, renderPatrolMarkdown } from "./patrol-runner.mjs";

test("parsePatrolConfig defaults to both suites in fixture mode and validates live flags", () => {
  const def = parsePatrolConfig({});
  assert.deepEqual(def.suites, ["hunter", "scenarios"]);
  assert.equal(def.modelMode, "fixture");
  assert.deepEqual(def.scenarios, [1, 2, 3, 4]);

  assert.throws(
    () => parsePatrolConfig({ suites: "invalid" }),
    /Invalid --suites/,
  );
  assert.throws(
    () => parsePatrolConfig({ "model-mode": "live" }),
    /--live-config <toml> or --live-endpoint/,
  );

  const live = parsePatrolConfig({
    suites: "scenarios",
    "model-mode": "live",
    "live-endpoint": "https://api.example.invalid/v1/responses",
    "live-model": "demo-live",
    "live-protocol": "responses",
    "live-api-key-env": "DEMO_LIVE_API_KEY",
    scenarios: "2,3,4",
  });
  assert.deepEqual(live.suites, ["scenarios"]);
  assert.equal(live.modelMode, "live");
  assert.deepEqual(live.scenarios, [2, 3, 4]);
  assert.ok(live.scenarioArgs.includes("--live-api-key-env"));
  assert.ok(live.scenarioArgs.includes("DEMO_LIVE_API_KEY"));
});

test("computePatrolDelta identifies new regressions and resolved findings", () => {
  const baseline = {
    runId: "patrol-prev",
    passed: true,
    totals: { invariantsFailed: 0 },
    findingSignatures: ["hunter::EP-04::VISUAL_POLISH"],
  };
  const regressed = computePatrolDelta(
    {
      runId: "patrol-cur",
      passed: false,
      totals: { invariantsFailed: 1 },
      findingSignatures: ["scenarios::02-slow-stream::markdown-table-4col-no-horizontal-clip"],
    },
    baseline,
  );
  assert.equal(regressed.hasBaseline, true);
  assert.equal(regressed.regressed, true);
  assert.deepEqual(regressed.newFindings, [
    "scenarios::02-slow-stream::markdown-table-4col-no-horizontal-clip",
  ]);
  assert.deepEqual(regressed.resolvedFindings, ["hunter::EP-04::VISUAL_POLISH"]);
  assert.equal(regressed.invariantFailedDelta, 1);
});

test("renderPatrolMarkdown renders summary table, baseline delta, and Oracle brief entrypoints", () => {
  const md = renderPatrolMarkdown({
    runId: "patrol-demo",
    startedAt: "2026-12-04T00:00:00.000Z",
    finishedAt: "2026-12-04T00:01:00.000Z",
    durationMs: 60_000,
    modelMode: "fixture",
    modelId: "fixture",
    passed: true,
    notVerified: ["desktop-shell", "mobile-remote", "packaged-app", "real-provider"],
    credentialLeakCheck: { checked: false, leaked: false, filesScanned: 0 },
    suites: [
      {
        name: "hunter",
        passed: true,
        durationMs: 30_000,
        metricSummary: "30/30 steps, 0-Token probes",
        findingsCount: 0,
        evidencePacksCount: 30,
        manifestPath: "/tmp/p/hunter/evidence-packs/manifest.json",
        oracleBriefPath: "/tmp/p/hunter/oracle-brief.md",
      },
    ],
    findings: [],
    delta: { hasBaseline: true, baselineRunId: "patrol-prev", newFindings: [], resolvedFindings: [], regressed: false },
  });
  assert.match(md, /AReaL-Harness 端到端巡检日报（patrol-demo）/);
  assert.match(md, /\| hunter \| PASS \| 30s \|/);
  assert.match(md, /oracle-brief\.md/);
});

test("parsePatrolConfig and computePatrolDelta support soak suite and resource deltas", () => {
  const cfg = parsePatrolConfig({
    suites: "soak",
    "soak-mode": "desktop",
    "soak-cycles": "6",
    "soak-warmup": "1",
    "skip-build-check": true,
  });
  assert.deepEqual(cfg.suites, ["soak"]);
  assert.equal(cfg.soakMode, "desktop");
  assert.ok(cfg.soakArgs.includes("--mode"));
  assert.ok(cfg.soakArgs.includes("desktop"));
  assert.ok(cfg.soakArgs.includes("--cycles"));
  assert.ok(cfg.soakArgs.includes("6"));

  const delta = computePatrolDelta(
    {
      runId: "patrol-today",
      passed: true,
      totals: { invariantsFailed: 0 },
      findingSignatures: [],
      soakMetrics: { peakHeapMb: 64.5, peakRssMb: 140, maxFdCount: 52 },
    },
    {
      runId: "patrol-yesterday",
      passed: true,
      totals: { invariantsFailed: 0 },
      findingSignatures: [],
      soakMetrics: { peakHeapMb: 60, peakRssMb: 132.5, maxFdCount: 48 },
    },
  );
  assert.equal(delta.regressed, false);
  assert.deepEqual(delta.soakDelta, {
    peakHeapMbDelta: 4.5,
    peakRssMbDelta: 7.5,
    maxFdDelta: 4,
  });
});

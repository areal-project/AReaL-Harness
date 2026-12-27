import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  computeLinearSlope,
  countTrailingMonotonicIncreases,
  evaluateStabilityMetrics,
  parseSoakConfig,
  renderSoakMarkdown,
} from "./long-task-soak.mjs";

function makeSample(index, overrides = {}) {
  return {
    label: index === 0 ? "T0-baseline" : `cycle-${String(index).padStart(2, "0")}`,
    phase: index === 0 ? "baseline" : "steady",
    host: { pid: 4242, hostId: "host-a", generation: "gen-1", ...(overrides.host ?? {}) },
    renderer: {
      jsHeapUsedMb: 48,
      jsHeapTotalMb: 72,
      nodes: 1200,
      jsEventListeners: 310,
      documents: 1,
      ...(overrides.renderer ?? {}),
    },
    serviceTree: {
      totalRssMb: 110,
      totalFdCount: 42,
      strayRuntimeChildren: 0,
      ...(overrides.serviceTree ?? {}),
    },
    transport: {
      activeSockets: 1,
      totalSocketsOpened: index + 1,
      ...(overrides.transport ?? {}),
    },
  };
}

test("parseSoakConfig selects desktop on darwin and web on linux, validating bounds", () => {
  const mac = parseSoakConfig({}, "darwin");
  assert.equal(mac.mode, "desktop");
  assert.equal(mac.cycles, 8);
  assert.equal(mac.warmup, 1);

  const linux = parseSoakConfig({}, "linux");
  assert.equal(linux.mode, "web");

  const custom = parseSoakConfig({
    mode: "web",
    cycles: "12",
    warmup: "2",
    "max-heap-growth-mb": "64",
    "max-fd-growth": "20",
    strict: true,
  });
  assert.equal(custom.mode, "web");
  assert.equal(custom.cycles, 12);
  assert.equal(custom.warmup, 2);
  assert.equal(custom.thresholds.maxHeapGrowthMb, 64);
  assert.equal(custom.thresholds.maxFdGrowth, 20);
  assert.equal(custom.strict, true);

  assert.throws(() => parseSoakConfig({ mode: "mobile" }), /Unsupported --mode/);
  assert.throws(() => parseSoakConfig({ cycles: "0" }), /Invalid --cycles/);
});

test("computeLinearSlope and countTrailingMonotonicIncreases compute exact leak signals", () => {
  assert.equal(Math.round(computeLinearSlope([10, 12, 14, 16]) * 100) / 100, 2);
  assert.equal(computeLinearSlope([42]), 0);
  assert.equal(countTrailingMonotonicIncreases([10, 9, 11, 13, 15, 17], 0.5), 4);
  assert.equal(countTrailingMonotonicIncreases([10, 12, 12.1], 0.5), 0);
});

test("evaluateStabilityMetrics passes steady samples and catches each leak/drift fault class", () => {
  const { thresholds } = parseSoakConfig({});

  // 稳态波动：无泄漏，全绿
  const steady = [
    makeSample(0, { renderer: { jsHeapUsedMb: 50, jsEventListeners: 300 }, serviceTree: { totalRssMb: 100, totalFdCount: 40 } }),
    makeSample(1, { renderer: { jsHeapUsedMb: 54, jsEventListeners: 308 }, serviceTree: { totalRssMb: 108, totalFdCount: 44 } }),
    makeSample(2, { renderer: { jsHeapUsedMb: 51, jsEventListeners: 302 }, serviceTree: { totalRssMb: 105, totalFdCount: 42 } }),
    makeSample(3, { renderer: { jsHeapUsedMb: 53, jsEventListeners: 305 }, serviceTree: { totalRssMb: 107, totalFdCount: 43 } }),
    makeSample(4, { renderer: { jsHeapUsedMb: 52, jsEventListeners: 304 }, serviceTree: { totalRssMb: 106, totalFdCount: 42 } }),
  ];
  const ok = evaluateStabilityMetrics(steady, thresholds);
  assert.equal(ok.passed, true);
  assert.equal(ok.violations.length, 0);

  // 反例 1：Host 发生非预期崩溃换代
  const drifted = [
    makeSample(0),
    makeSample(1, { host: { generation: "gen-2", pid: 9999 } }),
  ];
  const driftRes = evaluateStabilityMetrics(drifted, thresholds);
  assert.equal(driftRes.passed, false);
  assert.ok(driftRes.violations.some((v) => v.metric === "host-continuity"));

  // 反例 2：Renderer GC 堆持续单调上涨 + 斜率超限
  const heapLeak = [0, 1, 2, 3, 4, 5].map((i) =>
    makeSample(i, { renderer: { jsHeapUsedMb: 50 + i * 10 } }),
  );
  const heapRes = evaluateStabilityMetrics(heapLeak, thresholds);
  assert.equal(heapRes.passed, false);
  assert.ok(heapRes.violations.some((v) => v.metric === "renderer-heap-slope"));
  assert.ok(heapRes.violations.some((v) => v.metric === "renderer-heap-monotonic"));

  // 反例 3：关窗重开导致 WebSocket 连接累积 + Runtime 孤儿进程 + FD 泄漏 + 游离监听器比例暴涨
  const resourceLeak = [
    makeSample(0, {
      renderer: { nodes: 1000, jsEventListeners: 800 },
      serviceTree: { totalFdCount: 40, strayRuntimeChildren: 0 },
      transport: { activeSockets: 1 },
    }),
    makeSample(1, {
      renderer: { nodes: 1020, jsEventListeners: 1900 },
      serviceTree: { totalFdCount: 85, strayRuntimeChildren: 2 },
      transport: { activeSockets: 4 },
    }),
  ];
  const resLeak = evaluateStabilityMetrics(resourceLeak, thresholds);
  assert.equal(resLeak.passed, false);
  assert.ok(resLeak.violations.some((v) => v.metric === "websocket-connection-leak"));
  assert.ok(resLeak.violations.some((v) => v.metric === "service-fd-growth"));
  assert.ok(resLeak.violations.some((v) => v.metric === "runtime-stray-children"));
  assert.ok(resLeak.violations.some((v) => v.metric === "renderer-listener-ratio-leak"));
});

test("renderSoakMarkdown formats resource summary and cycle table", () => {
  const md = renderSoakMarkdown({
    runId: "soak-test",
    passed: true,
    mode: "desktop",
    surface: "Electron Desktop",
    durationMs: 120_000,
    sourceRevision: "abc1234",
    coreBin: "/abs/areal",
    notVerified: ["mobile-remote", "packaged-app", "real-provider"],
    config: { warmup: 1, cycles: 2 },
    stability: {
      passed: true,
      violations: [],
      summary: {
        baselineHeapMb: 48,
        latestHeapMb: 50,
        peakHeapMb: 52,
        heapGrowthMb: 2,
        heapSlopeMbPerCycle: 1,
        baselineRssMb: 100,
        latestRssMb: 104,
        peakRssMb: 108,
        rssGrowthMb: 4,
        rssSlopeMbPerCycle: 2,
        baselineFdCount: 40,
        latestFdCount: 41,
        maxFdCount: 43,
        fdGrowth: 1,
        baselineListeners: 300,
        latestListeners: 305,
        listenerGrowth: 5,
        maxDocuments: 1,
        maxActiveSockets: 1,
        maxStrayChildren: 0,
      },
    },
    cycles: [
      {
        label: "cycle-01",
        faults: ["tool-soak", "electron-bg-residency", "ws-disconnect-reconnect"],
        passed: true,
        durationMs: 45_000,
        backgroundResidency: "PASS (hidden ticks 1->5)",
        transportFault: "PASS (reconnect(a->b))",
        reconciled: true,
        metrics: { renderer: { jsHeapUsedMb: 50 }, serviceTree: { totalRssMb: 104 } },
      },
    ],
    findings: [],
  });
  assert.match(md, /GUI 长任务稳定性巡检报告（soak-test）/);
  assert.match(md, /cycle-01/);
  assert.match(md, /electron-bg-residency/);
});

test("long-task-soak uses Host V2 native desktop parent without retired desktop-source export", async () => {
  const source = await readFile(new URL("./long-task-soak.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(source, /@areal\/client\/desktop-source/);
  assert.doesNotMatch(source, /\bGuiSourceSession\b/);
  assert.doesNotMatch(source, /desktop\.core\.subscribe/);
  assert.doesNotMatch(source, /packages\/workbench\/assets\/desktop-profile\.json/);
  assert.match(source, /new HostClient\(\{\s*nativeDesktop:\s*true\s*\}\)/);
  assert.match(source, /host\.shellSettings\.read/);
  assert.match(source, /host\.sessionEnv\.replace/);
});

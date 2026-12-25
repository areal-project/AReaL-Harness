#!/usr/bin/env node
/**
 * GUI 长任务稳定性巡检器（Electron 后台驻留 + 断连/UNKNOWN 恢复 + 全栈内存/句柄泄漏检测）
 *
 * 在完全隔离的一次性目录中运行真实 Host + Core + Runtime + 生产 Renderer（Electron 桌面或共享 Web 工作台），
 * 搭配确定性本地慢流式 + 真实工具执行模型，执行“预热 -> N 轮稳态循环 -> 终态对账与优雅退场”：
 *   1. Electron 后台驻留（--mode desktop）：长任务执行中关闭主窗口隐藏到后台，验证无窗口期间任务持续推进，
 *      再通过 app.emit("activate") 唤醒窗口续看同一 Host/generation 与实时流式输出。
 *   2. 传输断连与 UNKNOWN 恢复：经 Playwright routeWebSocket 注入流式中断连重连，以及 session.send
 *      已受理后丢回包（UNKNOWN），验证自动重连补齐增量且绝不重放副作用。
 *   3. 全栈资源与泄漏门禁：每轮结算后执行 CDP GC，采集 Renderer（JSHeap/Nodes/Listeners/Documents）、
 *      Electron Main/GPU、Host/Core/Runtime 进程树（RSS/FD/子进程数）与交互延迟，写入 metrics.jsonl 并
 *      基于稳态基线 T0 判定斜率、单调递增与绝对增长上限。
 *
 * 用法：
 *   # 本机 macOS Electron 日常长任务验证（默认 8 轮，约 8~12 分钟）
 *   .agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/long-task-soak.mjs \
 *     --mode desktop --cycles 8 --name daily-mac --evidence /tmp/areal-soak-daily --strict
 *
 *   # 快速冒烟（2 轮稳态 + 1 轮预热，约 1~2 分钟）
 *   .agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/long-task-soak.mjs \
 *     --mode desktop --cycles 2 --warmup 1 --name soak-fast --evidence /tmp/areal-soak-fast --strict
 *
 *   # Linux / 无头共享 Web 工作台模式（覆盖断连 + UNKNOWN + 全栈内存/句柄）
 *   .agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/long-task-soak.mjs \
 *     --mode web --cycles 8 --name daily-linux --evidence /tmp/areal-soak-web --strict
 */
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, chmod, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPTS_DIR = dirname(SCRIPT_PATH);
const REPO_ROOT = resolve(SCRIPTS_DIR, "../../../..");
const GUI_ROOT = join(REPO_ROOT, "clients/gui");

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      flags[key] = true;
    } else {
      flags[key] = next;
      i += 1;
    }
  }
  return flags;
}

function parsePositiveInt(raw, fallback, name, { min = 0, max = 10_000_000 } = {}) {
  if (raw === undefined || raw === null || raw === "" || raw === true) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`Invalid --${name} '${raw}' (expected integer in ${min}..${max})`);
  }
  return value;
}

function parsePositiveFloat(raw, fallback, name, { min = 0, max = 1_000_000 } = {}) {
  if (raw === undefined || raw === null || raw === "" || raw === true) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new Error(`Invalid --${name} '${raw}' (expected number in ${min}..${max})`);
  }
  return value;
}

/** 解析长任务稳定性巡检配置（纯函数，供单测校验） */
export function parseSoakConfig(flags = {}, platform = process.platform) {
  const defaultMode = platform === "darwin" ? "desktop" : "web";
  const mode = flags.mode === undefined || flags.mode === true ? defaultMode : String(flags.mode);
  if (!["desktop", "web"].includes(mode)) {
    throw new Error(`Unsupported --mode '${mode}' (expected 'desktop' or 'web')`);
  }
  const cycles = parsePositiveInt(flags.cycles, 8, "cycles", { min: 1, max: 100 });
  const warmup = parsePositiveInt(flags.warmup, 1, "warmup", { min: 0, max: 5 });
  const streamIntervalMs = parsePositiveInt(flags["stream-interval-ms"], 300, "stream-interval-ms", {
    min: 20,
    max: 10_000,
  });
  const toolWorkMs = parsePositiveInt(flags["tool-work-ms"], 1200, "tool-work-ms", {
    min: 100,
    max: 60_000,
  });
  const bgDwellMs = parsePositiveInt(flags["bg-dwell-ms"], 2200, "bg-dwell-ms", {
    min: 300,
    max: 60_000,
  });
  const runId =
    typeof flags.name === "string" && flags.name.trim()
      ? flags.name.trim().replace(/[^a-zA-Z0-9._-]/g, "-")
      : `soak-${Date.now().toString(36)}`;
  const evidenceDir = resolve(
    typeof flags.evidence === "string"
      ? flags.evidence
      : typeof flags.out === "string"
        ? flags.out
        : join("/tmp", `areal-soak-evidence-${runId}`),
  );
  const coreBin =
    typeof flags["core-bin"] === "string" && flags["core-bin"].trim()
      ? resolve(flags["core-bin"].trim())
      : null;

  const thresholds = {
    maxHeapSlopeMbPerCycle: parsePositiveFloat(
      flags["max-heap-slope-mb"],
      8,
      "max-heap-slope-mb",
      { min: 0.1, max: 1024 },
    ),
    maxHeapGrowthMb: parsePositiveFloat(flags["max-heap-growth-mb"], 80, "max-heap-growth-mb", {
      min: 1,
      max: 4096,
    }),
    maxRssGrowthMb: parsePositiveFloat(flags["max-rss-growth-mb"], 160, "max-rss-growth-mb", {
      min: 1,
      max: 8192,
    }),
    maxFdGrowth: parsePositiveInt(flags["max-fd-growth"], 32, "max-fd-growth", {
      min: 1,
      max: 4096,
    }),
    maxListenerGrowth: parsePositiveInt(flags["max-listener-growth"], 1500, "max-listener-growth", {
      min: 1,
      max: 50_000,
    }),
    maxListenersPerNodeDrift: parsePositiveFloat(
      flags["max-listeners-per-node-drift"],
      0.8,
      "max-listeners-per-node-drift",
      { min: 0.1, max: 50 },
    ),
    maxMonotonicStreak: parsePositiveInt(
      flags["max-monotonic-streak"],
      5,
      "max-monotonic-streak",
      { min: 2, max: 50 },
    ),
    maxInteractionLatencyMs: parsePositiveInt(
      flags["max-latency-ms"],
      600,
      "max-latency-ms",
      { min: 50, max: 10_000 },
    ),
  };

  return {
    mode,
    cycles,
    warmup,
    streamIntervalMs,
    toolWorkMs,
    bgDwellMs,
    runId,
    evidenceDir,
    coreBin,
    skipBuildCheck: Boolean(flags["skip-build-check"]),
    strict: Boolean(flags.strict),
    thresholds,
  };
}

/** 计算序列普通最小二乘斜率（每周期净变化），长度 < 2 返回 0 */
export function computeLinearSlope(values) {
  const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  const n = nums.length;
  if (n < 2) return 0;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (let i = 0; i < n; i += 1) {
    sumX += i;
    sumY += nums[i];
    sumXY += i * nums[i];
    sumXX += i * i;
  }
  const denom = n * sumXX - sumX * sumX;
  if (denom === 0) return 0;
  return (n * sumXY - sumX * sumY) / denom;
}

/** 统计数组末尾连续严格单调递增的步数（相邻增量 > epsilon 计为递增） */
export function countTrailingMonotonicIncreases(values, epsilon = 0) {
  const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (nums.length < 2) return 0;
  let streak = 0;
  for (let i = nums.length - 1; i >= 1; i -= 1) {
    if (nums[i] - nums[i - 1] > epsilon) {
      streak += 1;
    } else {
      break;
    }
  }
  return streak;
}

function round2(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

/**
 * 基于稳态基线 T0 及后续全部周期样本评估资源稳定性与泄漏门禁（纯函数，便于单测）。
 * samples 约定：首项为 warmup 完成后的稳态基线（phase === "baseline"），其后为各稳态周期样本。
 */
export function evaluateStabilityMetrics(samples, thresholds) {
  const violations = [];
  if (!Array.isArray(samples) || samples.length === 0) {
    return {
      passed: false,
      summary: { sampleCount: 0 },
      violations: [{ metric: "samples", severity: "P0", message: "No stability metric samples collected" }],
    };
  }

  const baseline = samples[0];
  const latest = samples.at(-1);
  const heapSeries = samples.map((s) => s.renderer?.jsHeapUsedMb ?? 0);
  const rssSeries = samples.map((s) => s.serviceTree?.totalRssMb ?? 0);
  const fdSeries = samples.map((s) => s.serviceTree?.totalFdCount ?? 0);
  const listenerSeries = samples.map((s) => s.renderer?.jsEventListeners ?? 0);
  const nodeSeries = samples.map((s) => s.renderer?.nodes ?? 0);
  const docSeries = samples.map((s) => s.renderer?.documents ?? 0);
  const activeWsSeries = samples.map((s) => s.transport?.activeSockets ?? 0);
  const strayChildSeries = samples.map((s) => s.serviceTree?.strayRuntimeChildren ?? 0);

  const heapGrowthMb = round2(heapSeries.at(-1) - heapSeries[0]);
  const heapSlopeMb = round2(computeLinearSlope(heapSeries));
  const heapMonotonic = countTrailingMonotonicIncreases(heapSeries, 0.5);

  const rssGrowthMb = round2(rssSeries.at(-1) - rssSeries[0]);
  const rssSlopeMb = round2(computeLinearSlope(rssSeries));
  const fdGrowth = Math.round(fdSeries.at(-1) - fdSeries[0]);
  const listenerGrowth = Math.round(listenerSeries.at(-1) - listenerSeries[0]);
  const listenerMonotonic = countTrailingMonotonicIncreases(listenerSeries, 5);
  const baseListenersPerNode = nodeSeries[0] > 0 ? round2(listenerSeries[0] / nodeSeries[0]) : 0;
  const latestListenersPerNode =
    nodeSeries.at(-1) > 0 ? round2(listenerSeries.at(-1) / nodeSeries.at(-1)) : 0;
  const listenersPerNodeDrift = round2(latestListenersPerNode - baseListenersPerNode);
  const maxDocuments = Math.max(...docSeries);
  const maxActiveSockets = Math.max(...activeWsSeries);
  const maxStrayChildren = Math.max(...strayChildSeries);
  const peakHeapMb = round2(Math.max(...heapSeries));
  const peakRssMb = round2(Math.max(...rssSeries));
  const maxFdCount = Math.max(...fdSeries);

  // 1. Host 身份连续性：全周期内不得发生非预期崩溃重启或换代。
  const baseHostId = baseline.host?.hostId ?? null;
  const baseGen = baseline.host?.generation ?? null;
  const baseHostPid = baseline.host?.pid ?? null;
  for (const sample of samples) {
    if (
      (baseHostId && sample.host?.hostId !== baseHostId) ||
      (baseGen && sample.host?.generation !== baseGen) ||
      (baseHostPid && sample.host?.pid !== baseHostPid)
    ) {
      violations.push({
        metric: "host-continuity",
        severity: "P0",
        message: `Host identity drifted at ${sample.label}: expected ${baseHostId}/${baseGen} (pid ${baseHostPid}), got ${sample.host?.hostId}/${sample.host?.generation} (pid ${sample.host?.pid})`,
      });
      break;
    }
  }

  // 2. Renderer GC 后堆净增与斜率门禁
  if (heapGrowthMb > thresholds.maxHeapGrowthMb) {
    violations.push({
      metric: "renderer-heap-growth",
      severity: "P0",
      message: `Post-GC renderer JS heap grew by ${heapGrowthMb} MiB (limit ${thresholds.maxHeapGrowthMb} MiB)`,
    });
  }
  if (samples.length >= 4 && heapSlopeMb > thresholds.maxHeapSlopeMbPerCycle) {
    violations.push({
      metric: "renderer-heap-slope",
      severity: "P1",
      message: `Post-GC renderer JS heap slope ${heapSlopeMb} MiB/cycle exceeds limit ${thresholds.maxHeapSlopeMbPerCycle} MiB/cycle`,
    });
  }
  if (
    samples.length >= thresholds.maxMonotonicStreak + 1 &&
    heapMonotonic >= thresholds.maxMonotonicStreak &&
    heapGrowthMb > 16
  ) {
    violations.push({
      metric: "renderer-heap-monotonic",
      severity: "P1",
      message: `Post-GC renderer JS heap increased monotonically for ${heapMonotonic} trailing cycles (+${heapGrowthMb} MiB)`,
    });
  }

  // 3. Renderer EventListeners / Documents / WebSocket 连接泄漏
  if (listenerGrowth > thresholds.maxListenerGrowth) {
    violations.push({
      metric: "renderer-listener-growth",
      severity: "P1",
      message: `Renderer JSEventListeners grew by ${listenerGrowth} (limit ${thresholds.maxListenerGrowth})`,
    });
  }
  if (
    listenerGrowth > 200 &&
    listenersPerNodeDrift > (thresholds.maxListenersPerNodeDrift ?? 0.8)
  ) {
    violations.push({
      metric: "renderer-listener-ratio-leak",
      severity: "P1",
      message: `Renderer listeners/node drifted by +${listenersPerNodeDrift} (${baseListenersPerNode} -> ${latestListenersPerNode}, +${listenerGrowth} listeners)`,
    });
  }
  if (
    samples.length >= thresholds.maxMonotonicStreak + 1 &&
    listenerMonotonic >= thresholds.maxMonotonicStreak &&
    listenerGrowth > 40
  ) {
    violations.push({
      metric: "renderer-listener-monotonic",
      severity: "P1",
      message: `Renderer JSEventListeners increased monotonically for ${listenerMonotonic} trailing cycles (+${listenerGrowth})`,
    });
  }
  const baseDocs = docSeries[0] || 1;
  if (maxDocuments > baseDocs + 2) {
    violations.push({
      metric: "renderer-documents-leak",
      severity: "P1",
      message: `Renderer Documents peaked at ${maxDocuments} (baseline ${baseDocs}, possible detached document leak)`,
    });
  }
  if (maxActiveSockets > 2) {
    violations.push({
      metric: "websocket-connection-leak",
      severity: "P0",
      message: `Active Host WebSocket connections peaked at ${maxActiveSockets} (expected <= 2, possible zombie reconnect/reopen socket)`,
    });
  }

  // 4. Host + Core + Runtime 进程树 RSS、FD 与孤儿业务子进程
  if (rssGrowthMb > thresholds.maxRssGrowthMb) {
    violations.push({
      metric: "service-rss-growth",
      severity: "P0",
      message: `Host/Core/Runtime combined RSS grew by ${rssGrowthMb} MiB (limit ${thresholds.maxRssGrowthMb} MiB)`,
    });
  }
  if (fdGrowth > thresholds.maxFdGrowth) {
    violations.push({
      metric: "service-fd-growth",
      severity: "P0",
      message: `Host/Core/Runtime combined open FDs grew by ${fdGrowth} (limit ${thresholds.maxFdGrowth})`,
    });
  }
  if (maxStrayChildren > 0) {
    violations.push({
      metric: "runtime-stray-children",
      severity: "P0",
      message: `Detected ${maxStrayChildren} lingering child process(es) under areal-runtime after turn settlement`,
    });
  }

  const summary = {
    sampleCount: samples.length,
    baselineLabel: baseline.label,
    latestLabel: latest.label,
    baselineHeapMb: round2(heapSeries[0]),
    latestHeapMb: round2(heapSeries.at(-1)),
    peakHeapMb,
    heapGrowthMb,
    heapSlopeMbPerCycle: heapSlopeMb,
    heapMonotonicStreak: heapMonotonic,
    baselineRssMb: round2(rssSeries[0]),
    latestRssMb: round2(rssSeries.at(-1)),
    peakRssMb,
    rssGrowthMb,
    rssSlopeMbPerCycle: rssSlopeMb,
    baselineFdCount: fdSeries[0],
    latestFdCount: fdSeries.at(-1),
    maxFdCount,
    fdGrowth,
    baselineListeners: listenerSeries[0],
    latestListeners: listenerSeries.at(-1),
    listenerGrowth,
    baselineListenersPerNode: baseListenersPerNode,
    latestListenersPerNode,
    listenersPerNodeDrift,
    baselineNodes: nodeSeries[0],
    latestNodes: nodeSeries.at(-1),
    maxDocuments,
    maxActiveSockets,
    maxStrayChildren,
  };

  return {
    passed: violations.length === 0,
    summary,
    violations,
  };
}

function fmtSigned(value) {
  const n = Number(value) || 0;
  return n >= 0 ? `+${n}` : `${n}`;
}

/** 渲染可读的中文长任务稳定性报告 */
export function renderSoakMarkdown(report) {
  const lines = [];
  lines.push(`# AReaL-Harness GUI 长任务稳定性巡检报告（${report.runId}）`);
  lines.push("");
  lines.push(`- **总体结论**：${report.passed ? "PASS" : "FAIL"}`);
  lines.push(`- **运行形态**：\`${report.mode}\`（${report.surface}）`);
  lines.push(
    `- **执行周期**：预热 ${report.config.warmup} 轮 + 稳态 ${report.config.cycles} 轮（耗时 ${Math.round((report.durationMs ?? 0) / 1000)}s）`,
  );
  lines.push(`- **源码与产物**：\`${report.sourceRevision ?? "unknown"}\` / \`${report.coreBin ?? "unknown"}\``);
  lines.push(`- **未覆盖边界**：${(report.notVerified ?? []).join(", ") || "无"}`);
  lines.push("");

  const s = report.stability?.summary ?? {};
  lines.push("## 全栈资源与泄漏门禁汇总（相对稳态基线 T0）");
  lines.push("");
  lines.push("| 指标 | T0 基线 | 终态 | 峰值 | 净增 / 斜率 | 状态 |");
  lines.push("| --- | --- | --- | --- | --- | --- |");
  lines.push(
    `| Renderer GC 堆 (MiB) | ${s.baselineHeapMb ?? "-"} | ${s.latestHeapMb ?? "-"} | ${s.peakHeapMb ?? "-"} | ${fmtSigned(s.heapGrowthMb)} MiB (${s.heapSlopeMbPerCycle ?? 0}/轮) | ${report.stability?.violations?.some((v) => v.metric.startsWith("renderer-heap")) ? "FAIL" : "PASS"} |`,
  );
  lines.push(
    `| Host+Core+Runtime RSS (MiB) | ${s.baselineRssMb ?? "-"} | ${s.latestRssMb ?? "-"} | ${s.peakRssMb ?? "-"} | ${fmtSigned(s.rssGrowthMb)} MiB (${s.rssSlopeMbPerCycle ?? 0}/轮) | ${report.stability?.violations?.some((v) => v.metric === "service-rss-growth") ? "FAIL" : "PASS"} |`,
  );
  lines.push(
    `| 服务端打开 FD 数 | ${s.baselineFdCount ?? "-"} | ${s.latestFdCount ?? "-"} | ${s.maxFdCount ?? "-"} | ${fmtSigned(s.fdGrowth)} | ${report.stability?.violations?.some((v) => v.metric === "service-fd-growth") ? "FAIL" : "PASS"} |`,
  );
  lines.push(
    `| Renderer Listeners / Nodes | ${s.baselineListeners ?? "-"} / ${s.baselineNodes ?? "-"} | ${s.latestListeners ?? "-"} / ${s.latestNodes ?? "-"} | Docs=${s.maxDocuments ?? "-"} | ${fmtSigned(s.listenerGrowth)} (ratio ${fmtSigned(s.listenersPerNodeDrift)}) | ${report.stability?.violations?.some((v) => v.metric.includes("listener") || v.metric.includes("documents")) ? "FAIL" : "PASS"} |`,
  );
  lines.push(
    `| 活跃 Host WS / 残留子进程 | - | - | WS=${s.maxActiveSockets ?? "-"}, 子进程=${s.maxStrayChildren ?? "-"} | - | ${report.stability?.violations?.some((v) => v.metric.includes("websocket") || v.metric.includes("stray")) ? "FAIL" : "PASS"} |`,
  );
  lines.push("");

  lines.push("## 周期执行与故障注入明细");
  lines.push("");
  lines.push("| 周期 | 故障注入类型 | 状态 | 耗时 | 后台推进 | 断连/UNKNOWN | 磁盘&Core对账 | GC堆(MiB) | 服务RSS(MiB) |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const c of report.cycles ?? []) {
    lines.push(
      `| ${c.label} | ${c.faults.join(", ") || "steady-tool"} | ${c.passed ? "PASS" : "FAIL"} | ${Math.round((c.durationMs ?? 0) / 1000)}s | ${c.backgroundResidency ?? "-"} | ${c.transportFault ?? "-"} | ${c.reconciled ? "PASS" : "FAIL"} | ${c.metrics?.renderer?.jsHeapUsedMb ?? "-"} | ${c.metrics?.serviceTree?.totalRssMb ?? "-"} |`,
    );
  }
  lines.push("");

  if (report.findings?.length) {
    lines.push("## 失败与告警明细");
    lines.push("");
    for (const f of report.findings) {
      lines.push(`- **[${f.severity ?? "P0"}]** \`${f.scenario ?? f.metric ?? "soak"}\` / \`${f.oracle ?? f.metric ?? "check"}\`: ${f.message ?? JSON.stringify(f.detail ?? {}).slice(0, 240)}`);
    }
    lines.push("");
  }

  return `${lines.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// 进程树与系统资源采样工具（仅按本次归属 hostPid 采样，不按名称批量扫描外部进程）
// ---------------------------------------------------------------------------

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
}

async function sampleProcessTree(rootPids) {
  const seeds = rootPids.filter((pid) => Number.isSafeInteger(pid) && pid > 1);
  if (seeds.length === 0) {
    return { processes: [], totalRssMb: 0, totalFdCount: 0, strayRuntimeChildren: 0 };
  }
  const { stdout } = await execFileAsync("ps", ["-axo", "pid=,ppid=,rss=,comm="], {
    timeout: 10_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const all = stdout
    .trim()
    .split("\n")
    .map((line) => {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/);
      if (!m) return null;
      return {
        pid: Number(m[1]),
        ppid: Number(m[2]),
        rssKb: Number(m[3]),
        comm: m[4].trim(),
      };
    })
    .filter(Boolean);

  const owned = new Set(seeds);
  let prevSize = 0;
  while (owned.size !== prevSize) {
    prevSize = owned.size;
    for (const proc of all) {
      if (owned.has(proc.ppid)) owned.add(proc.pid);
    }
  }

  const tree = all.filter((proc) => owned.has(proc.pid));
  const runtimePids = new Set(
    tree.filter((p) => /(?:^|\/)areal-runtime$/.test(p.comm)).map((p) => p.pid),
  );
  // 排除受管常驻助手（areal-runtime-fs / areal-runtime-reaper），其余子进程若在回合结算后仍存活即视为泄漏。
  const strayChildren = tree.filter(
    (p) =>
      runtimePids.has(p.ppid) &&
      !/(?:^|\/)areal-runtime-(?:fs|reaper)$/.test(p.comm),
  );

  let totalFdCount = 0;
  for (const proc of tree) {
    if (process.platform === "linux") {
      const entries = await readdir(`/proc/${proc.pid}/fd`).catch(() => []);
      proc.fdCount = entries.length;
      totalFdCount += entries.length;
    } else if (process.platform === "darwin") {
      const fdOut = await execFileAsync("lsof", ["-n", "-P", "-p", String(proc.pid), "-F", "f"], {
        timeout: 8_000,
        maxBuffer: 4 * 1024 * 1024,
      })
        .then((r) => r.stdout)
        .catch(() => "");
      const count = fdOut
        .split("\n")
        .filter((line) => /^f\d+$/.test(line.trim())).length;
      proc.fdCount = count;
      totalFdCount += count;
    } else {
      proc.fdCount = 0;
    }
  }

  const totalRssKb = tree.reduce((sum, p) => sum + p.rssKb, 0);
  return {
    processes: tree.map((p) => ({
      pid: p.pid,
      ppid: p.ppid,
      comm: p.comm,
      rssMb: round2(p.rssKb / 1024),
      fdCount: p.fdCount,
    })),
    totalRssMb: round2(totalRssKb / 1024),
    totalFdCount,
    strayRuntimeChildren: strayChildren.length,
  };
}

// ---------------------------------------------------------------------------
// 确定性长任务本地模型服务器（支持耗时工具、后台推进哨兵、UNKNOWN 单次幂等校验）
// ---------------------------------------------------------------------------

async function startSoakModelServer({ logFile, streamIntervalMs, toolWorkMs, bgDwellMs }) {
  const workRequests = [];
  const heldResponses = new Set();

  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, pid: process.pid }));
      return;
    }
    if (req.method === "GET" && req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "fixture", object: "model" }] }));
      return;
    }
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const request = JSON.parse(body || "{}");
      const messages = request.messages ?? [];
      const extractText = (content) =>
        Array.isArray(content)
          ? content
              .filter((part) => part.type === "text")
              .map((part) => part.text)
              .join("")
          : String(content ?? "");
      const isRuntimeContext = (text) =>
        text.startsWith("AReaL runtime context (not a user request):");
      let lastUser = -1;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i].role === "user" && !isRuntimeContext(extractText(messages[i].content))) {
          lastUser = i;
          break;
        }
      }
      if (lastUser === -1) lastUser = messages.map((m) => m.role).lastIndexOf("user");
      const userText = lastUser >= 0 ? extractText(messages[lastUser].content) : "";
      const naming = messages.some(
        (m) =>
          m.role === "system" &&
          JSON.stringify(m.content).includes("Generate a concise semantic session title"),
      );
      const auxiliarySuggestion =
        !naming && String(userText).trimStart().startsWith('{"conversation":');
      const toolResults = lastUser >= 0 ? messages.slice(lastUser).filter((m) => m.role === "tool").length : 0;

      const meta = {
        ts: new Date().toISOString(),
        model: request.model ?? null,
        naming: naming || auxiliarySuggestion,
        toolResults,
        userText: String(userText).slice(0, 160),
      };
      if (!naming && !auxiliarySuggestion) workRequests.push(meta);
      void appendFile(logFile, JSON.stringify(meta) + "\n").catch(() => {});

      const chunk = (delta, finish = null) =>
        `data: ${JSON.stringify({ id: "soak", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      const call = (id, name, args) =>
        chunk({
          tool_calls: [
            { index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } },
          ],
        }) + chunk({}, "tool_calls");

      const streamChunks = (parts, intervalMs) => {
        heldResponses.add(res);
        let idx = 0;
        res.write(chunk({ content: parts[idx] }));
        idx += 1;
        const timer = setInterval(() => {
          if (res.writableEnded || res.destroyed) {
            clearInterval(timer);
            heldResponses.delete(res);
            return;
          }
          if (idx < parts.length) {
            res.write(chunk({ content: parts[idx] }));
            idx += 1;
          } else {
            clearInterval(timer);
            heldResponses.delete(res);
            res.write(chunk({}, "stop"));
            res.end("data: [DONE]\n\n");
          }
        }, intervalMs);
        res.once("close", () => {
          clearInterval(timer);
          heldResponses.delete(res);
        });
      };

      res.writeHead(200, { "content-type": "text/event-stream" });

      if (naming || auxiliarySuggestion) {
        res.write(chunk({ content: naming ? "Soak stability session" : "" }) + chunk({}, "stop"));
        res.end("data: [DONE]\n\n");
        return;
      }

      // 1. 常规长任务周期：先跑真实 Runtime 耗时命令（写哨兵 + 产出大体积 stdout 压测分页），再慢流式总结。
      const cycleMatch = userText.match(/\[soak-cycle:([^\]]+)\]/);
      if (cycleMatch) {
        const tag = cycleMatch[1];
        if (toolResults === 0) {
          const safeTag = tag.replace(/[^a-zA-Z0-9._-]/g, "_");
          const script = [
            `const fs = require('fs');`,
            `const start = Date.now();`,
            `const target = ${JSON.stringify(`soak-cycle-${safeTag}.txt`)};`,
            `const steps = 4;`,
            `const wait = Math.max(80, Math.floor(${toolWorkMs} / steps));`,
            `let i = 0;`,
            `const tick = () => {`,
            `  i += 1;`,
            `  console.log('soak-step ' + ${JSON.stringify(safeTag)} + ' #' + i + ' ' + 'x'.repeat(1024));`,
            `  fs.appendFileSync(target, 'step-' + i + '\\n');`,
            `  if (i < steps) setTimeout(tick, wait);`,
            `  else { fs.appendFileSync(target, 'DONE:' + (Date.now() - start) + '\\n'); }`,
            `};`,
            `tick();`,
          ].join(" ");
          res.write(call(`soak-cmd-${safeTag}`, "run_command", { argv: ["node", "-e", script] }));
          res.end("data: [DONE]\n\n");
          return;
        }
        streamChunks(
          [
            `### 稳定性周期 \`${tag}\` 执行汇报\n\n`,
            `- 已完成真实 Runtime 多步耗时命令与大体积输出落盘（\`soak-cycle-${tag.replace(/[^a-zA-Z0-9._-]/g, "_")}.txt\`）。\n`,
            `- 持续流式分片 1/4：核对 DOM 与滚动视口稳定性。\n`,
            `- 持续流式分片 2/4：核对 Host WebSocket 增量投影与状态机一致。\n`,
            `- 持续流式分片 3/4：核对 Core Store 持久化记录完整性。\n`,
            `- 结论：\`SOAK_CYCLE_${tag}_DONE\`\n`,
          ],
          streamIntervalMs,
        );
        return;
      }

      // 2. Electron 后台驻留周期：真实命令持续按节拍往 bg-progress-<tag>.txt 写心跳，供关窗期间验证持续推进。
      const bgMatch = userText.match(/\[soak-bg:([^\]]+)\]/);
      if (bgMatch) {
        const tag = bgMatch[1];
        const safeTag = tag.replace(/[^a-zA-Z0-9._-]/g, "_");
        if (toolResults === 0) {
          const totalMs = Math.max(bgDwellMs + 1500, 3500);
          const script = [
            `const fs = require('fs');`,
            `const file = ${JSON.stringify(`bg-progress-${safeTag}.txt`)};`,
            `const ticks = 8;`,
            `const interval = Math.max(150, Math.floor(${totalMs} / ticks));`,
            `let n = 0;`,
            `const run = () => {`,
            `  n += 1;`,
            `  fs.appendFileSync(file, JSON.stringify({ tick: n, ts: Date.now() }) + '\\n');`,
            `  console.log('bg-tick-' + n);`,
            `  if (n < ticks) setTimeout(run, interval);`,
            `};`,
            `run();`,
          ].join(" ");
          res.write(call(`soak-bg-${safeTag}`, "run_command", { argv: ["node", "-e", script] }));
          res.end("data: [DONE]\n\n");
          return;
        }
        streamChunks(
          [
            `### 后台驻留周期 \`${tag}\` 收口\n\n`,
            `- 关窗隐藏到后台期间，Core 与 Runtime 持续完成了全部推进节拍。\n`,
            `- 唤醒窗口后流式增量继续正常投递。\n`,
            `- 结论：\`SOAK_BG_${tag}_DONE\`\n`,
          ],
          streamIntervalMs,
        );
        return;
      }

      // 3. 断连期间长流式输出（不调用工具，专注测试流式中途 WS 断连重连后增量补齐）
      const disconnectMatch = userText.match(/\[soak-disconnect:([^\]]+)\]/);
      if (disconnectMatch) {
        const tag = disconnectMatch[1];
        streamChunks(
          [
            `### 断连恢复周期 \`${tag}\`\n\n`,
            `第一段：开始慢流式输出，准备承受 WebSocket 断连重连冲击。\n\n`,
            `第二段：断连窗口期间服务侧持续产生文本增量，客户端重连后必须完整补齐。\n\n`,
            `第三段：校验旧连接退出、新 connectionId 建立、且无重复消息渲染。\n\n`,
            `第四段：持续输出以拉长流式观察窗口。\n\n`,
            `第五段：校验与 Core 权威 thread/read 内容完全一致。\n\n`,
            `结论：\`SOAK_DISCONNECT_${tag}_DONE\`\n`,
          ],
          Math.max(streamIntervalMs, 450),
        );
        return;
      }

      // 4. UNKNOWN 幂等验证：调用一次 run_command 追加单行标记，若客户端误重放会多写一行。
      const unknownMatch = userText.match(/\[soak-unknown:([^\]]+)\]/);
      if (unknownMatch) {
        const tag = unknownMatch[1];
        const safeTag = tag.replace(/[^a-zA-Z0-9._-]/g, "_");
        if (toolResults === 0) {
          const script = `require('fs').appendFileSync(${JSON.stringify(`unknown-once-${safeTag}.txt`)}, 'ONCE:' + Date.now() + '\\n'); console.log('unknown-once-ok');`;
          res.write(call(`soak-unk-${safeTag}`, "run_command", { argv: ["node", "-e", script] }));
          res.end("data: [DONE]\n\n");
          return;
        }
        streamChunks(
          [
            `### UNKNOWN 恢复周期 \`${tag}\`\n\n`,
            `- 已核对原提交仅执行一次，无重复副作用。\n`,
            `- 结论：\`SOAK_UNKNOWN_${tag}_DONE\`\n`,
          ],
          Math.min(streamIntervalMs, 250),
        );
        return;
      }

      res.write(chunk({ content: `SOAK_FALLBACK_OK:${userText.slice(0, 40)}` }) + chunk({}, "stop"));
      res.end("data: [DONE]\n\n");
    });
  });

  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address();
  return {
    port,
    workRequests,
    async close() {
      for (const r of heldResponses) {
        try {
          r.destroy();
        } catch {}
      }
      heldResponses.clear();
      if (typeof server.closeAllConnections === "function") server.closeAllConnections();
      await new Promise((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

// ---------------------------------------------------------------------------
// 主运行器
// ---------------------------------------------------------------------------

async function resolveCoreBinary(explicitBin) {
  const candidates = [
    explicitBin,
    process.env.AREAL_CORE_BIN,
    join(REPO_ROOT, "target/debug/areal"),
    join(REPO_ROOT, "target/release-local/areal"),
  ].filter(Boolean);
  for (const candidate of candidates) {
    const abs = resolve(candidate);
    const info = await stat(abs).catch(() => null);
    if (info?.isFile()) return abs;
  }
  throw new Error(
    `Could not locate areal Core binary (checked ${candidates.join(", ")}); run 'make build' or pass --core-bin`,
  );
}

async function until(predicate, label, timeoutMs = 60_000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timeout (${timeoutMs}ms): ${label}${lastError ? ` (${lastError.message})` : ""}`);
}

async function readJsonOptional(filePath) {
  try {
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  const cfg = parseSoakConfig(flags);
  const coreBin = await resolveCoreBinary(cfg.coreBin);
  const startedAt = new Date().toISOString();
  const runStart = performance.now();

  await mkdir(cfg.evidenceDir, { recursive: true });
  const shortId = randomUUID().slice(0, 8);
  const rawScratch = `/tmp/areal-s-${shortId}`;
  await mkdir(rawScratch, { recursive: true, mode: 0o700 });
  const scratch = await realpath(rawScratch);
  const workspace = join(scratch, "demo");
  await mkdir(join(workspace, "src"), { recursive: true });
  await writeFile(join(workspace, "README.md"), "# soak demo\n");
  await writeFile(
    join(workspace, "src/math.ts"),
    "export const add = (a: number, b: number) => a + b;\n",
  );
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: workspace });
  execFileSync("git", ["add", "."], { cwd: workspace });
  execFileSync(
    "git",
    ["-c", "user.name=soak", "-c", "user.email=soak@example.invalid", "commit", "-qm", "init"],
    { cwd: workspace },
  );

  const sourceRevision = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  }).trim();

  const metricsFile = join(cfg.evidenceDir, "metrics.jsonl");
  const modelLogFile = join(cfg.evidenceDir, "model-requests.jsonl");
  const eventsPath = join(scratch, "electron-events.jsonl");

  const report = {
    schemaVersion: 1,
    runId: cfg.runId,
    startedAt,
    finishedAt: null,
    durationMs: 0,
    mode: cfg.mode,
    surface:
      cfg.mode === "desktop"
        ? "Electron Desktop (source build) + real Host/Core/Runtime + deterministic local model"
        : "Shared Web Workbench (Chromium) + real Host/Core/Runtime + deterministic local model",
    notVerified: [
      ...(cfg.mode === "desktop" ? ["mobile-remote", "packaged-app", "real-provider"] : ["desktop-shell", "mobile-remote", "packaged-app", "real-provider"]),
    ],
    sourceRevision,
    coreBin,
    config: cfg,
    evidenceDir: cfg.evidenceDir,
    doctor: null,
    originalHost: null,
    reached: [],
    unreached: [],
    firstFailure: null,
    cycles: [],
    stability: null,
    reconciliation: null,
    runtimeErrors: {
      pageErrors: [],
      consoleErrors: [],
      reactWarnings: [],
    },
    findings: [],
    cleanup: null,
    passed: false,
  };

  // 构建身份体检（与 verify-env.mjs 一致）
  if (!cfg.skipBuildCheck) {
    const buildReport = join(cfg.evidenceDir, "doctor-build.json");
    const res = await execFileAsync(
      "python3",
      [join(REPO_ROOT, "scripts/verification.py"), "doctor", "--core", coreBin, "--report", buildReport],
      { cwd: REPO_ROOT, timeout: 30_000 },
    ).catch((error) => ({ error, stdout: error.stdout, stderr: error.stderr }));
    if (res.error) {
      throw new Error(`Build doctor failed: ${res.stdout || res.stderr || res.error.message}`);
    }
    report.doctor = JSON.parse(res.stdout);
    assert.equal(report.doctor.passed, true, "verification.py doctor must pass before soak");
  }

  const model = await startSoakModelServer({
    logFile: modelLogFile,
    streamIntervalMs: cfg.streamIntervalMs,
    toolWorkMs: cfg.toolWorkMs,
    bgDwellMs: cfg.bgDwellMs,
  });

  const configPath = join(scratch, "config.toml");
  await writeFile(
    configPath,
    `schema_version=1\n[model]\ncatalog_version=1\nprovider="fixture"\nname="fixture"\n[model.providers.fixture]\nname="fixture"\nprotocol="chat-completions"\nendpoint="http://127.0.0.1:${model.port}/v1/chat/completions"\nmodels=[{id="fixture",enabled=true}]\n`,
    { mode: 0o600 },
  );

  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(AREAL_|OPENAI_|ANTHROPIC_)/.test(key) || key === "ELECTRON_RUN_AS_NODE") {
      delete env[key];
    }
  }
  Object.assign(env, {
    HOME: join(scratch, "home"),
    TMPDIR: "/tmp",
    NO_PROXY: "127.0.0.1,localhost,::1",
    no_proxy: "127.0.0.1,localhost,::1",
    AREAL_GUI: "workbench",
    AREAL_BACKEND: "areal",
    AREAL_CORE_BIN: coreBin,
    AREAL_CORE_HOME: join(scratch, "core"),
    AREAL_CORE_USER_HOME: join(scratch, "home"),
    AREAL_HARNESS_HOME: join(scratch, "runtime"),
    AREAL_HARNESS_CONFIG: configPath,
    AREAL_HARNESS_SERVICE_HOME: join(scratch, "registry"),
    AREAL_CORE_CONFIG: configPath,
    AREAL_GUI_USER_DATA: join(scratch, "electron"),
    AREAL_WEB_UI_ROOT: join(GUI_ROOT, "renderer/dist"),
  });
  for (const dir of [
    env.HOME,
    env.AREAL_CORE_HOME,
    env.AREAL_HARNESS_HOME,
    env.AREAL_HARNESS_SERVICE_HOME,
    env.AREAL_GUI_USER_DATA,
    join(scratch, "legacy"),
  ]) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
  }

  const appRequire = createRequire(join(GUI_ROOT, "app/package.json"));
  const { _electron: electron, chromium } = appRequire("playwright-core");
  const { HostClient } = appRequire("@areal/client/node");
  const { GuiSourceSession } = appRequire("@areal/client/desktop-source");
  const { readOfflineHostReceipt } = appRequire("../scripts/support/host-cleanup.cjs");

  const { readCoreThread } = await import(
    pathToFileURL(join(GUI_ROOT, "scripts/support/core-observation.mjs")).href
  );
  const {
    assertApplicationStopped,
    readFixtureHost,
    stopAndAssertFixtureHost,
  } = await import(pathToFileURL(join(GUI_ROOT, "scripts/application-cleanup.mjs")).href);
  const { applicationFixture } = await import(
    pathToFileURL(join(GUI_ROOT, "scripts/application-fixture.mjs")).href
  );
  const { inspectPage, recordToasts } = await import(
    pathToFileURL(join(GUI_ROOT, "scripts/ux-checks.mjs")).href
  );

  // 传输层观察与受控故障注入（通过 Playwright routeWebSocket，不 monkey-patch 生产原型）
  const wsPairs = [];
  const unknownDrop = {
    armed: false,
    dropped: false,
    commandId: null,
    frameId: null,
    connectionId: null,
    commandReadSeen: false,
  };

  function traceSocket(socket) {
    const server = socket.connectToServer();
    const pair = { socket, server, identity: null, closed: false };
    wsPairs.push(pair);
    const requests = new Map();
    const markClosed = () => {
      pair.closed = true;
    };
    socket.onClose(markClosed);
    server.onClose(markClosed);

    socket.onMessage((bytes) => {
      try {
        const frame = JSON.parse(bytes.toString());
        if (frame.method) {
          requests.set(frame.id, {
            method: frame.method,
            commandId: frame.commandId ?? null,
            queriedCommandId: frame.method === "command.read" ? frame.params?.commandId : null,
          });
        }
        if (frame.method === "command.read" && unknownDrop.commandId && frame.params?.commandId === unknownDrop.commandId) {
          unknownDrop.commandReadSeen = true;
        }
        if (unknownDrop.armed && frame.method === "session.send") {
          unknownDrop.armed = false;
          unknownDrop.dropped = false;
          unknownDrop.commandId = frame.commandId ?? null;
          unknownDrop.frameId = frame.id;
          unknownDrop.connectionId = pair.identity?.connectionId ?? null;
          unknownDrop.commandReadSeen = false;
        }
      } catch {}
      server.send(bytes);
    });

    server.onMessage((bytes) => {
      try {
        const frame = JSON.parse(bytes.toString());
        const entry = requests.get(frame.id);
        if (entry) {
          if (entry.method === "hello" && !frame.error && frame.result) {
            pair.identity = {
              hostId: frame.result.hostId,
              generation: frame.result.generation,
              connectionId: frame.result.connectionId,
              gatewayGeneration: frame.result.gatewayGeneration,
            };
          }
          requests.delete(frame.id);
        }
        if (
          unknownDrop.frameId !== null &&
          !unknownDrop.dropped &&
          pair.identity?.connectionId === unknownDrop.connectionId &&
          entry?.method === "session.send" &&
          frame.id === unknownDrop.frameId &&
          frame.result?.admissionState === "accepted" &&
          !frame.error
        ) {
          unknownDrop.dropped = true;
          pair.closed = true;
          socket.close();
          server.close();
          return;
        }
      } catch {}
      socket.send(bytes);
    });
  }

  function activeWsPairs() {
    return wsPairs.filter((p) => p.identity && !p.closed);
  }

  async function injectTransportDisconnect() {
    const pair = activeWsPairs().at(-1);
    assert.ok(pair, "Expected an active authenticated Host WebSocket before injecting disconnect");
    const oldConnId = pair.identity.connectionId;
    pair.closed = true;
    pair.socket.close();
    pair.server.close();
    const replacement = await until(
      () =>
        wsPairs.findLast(
          (item) => item.identity && !item.closed && item.identity.connectionId !== oldConnId,
        ),
      "WebSocket reconnect with new connectionId",
      30_000,
    );
    return {
      previousConnectionId: oldConnId,
      newConnectionId: replacement.identity.connectionId,
    };
  }

  let application = null;
  let electronApp = null;
  let electronChild = null;
  let browser = null;
  let webSource = null;
  let page = null;
  let cdp = null;
  let currentStep = "init";
  let originalHost = null;
  let activeThreadId = null;
  const metricSamples = [];

  function attachPageListeners(targetPage) {
    targetPage.on("pageerror", (err) => {
      report.runtimeErrors.pageErrors.push({ step: currentStep, message: err.message });
    });
    targetPage.on("console", (msg) => {
      const text = msg.text();
      if (msg.type() === "error" && !/404 \(Not Found\)|WebSocket|ERR_CONNECTION/.test(text)) {
        report.runtimeErrors.consoleErrors.push({ step: currentStep, text: text.slice(0, 400) });
      } else if (
        msg.type() === "warning" &&
        /(Each child in a list|Warning:|hydration|Cannot update a component|maximum update depth)/i.test(text)
      ) {
        report.runtimeErrors.reactWarnings.push({ step: currentStep, text: text.slice(0, 400) });
      }
    });
  }

  async function collectMetricsSample(label, phase) {
    // 连续触发两轮 V8 + Blink Oilpan GC，回收跨堆的已卸载 DOM 包装器与事件监听，避免瞬时抖动误报。
    if (page && !page.isClosed()) {
      await page.evaluate(() => {
        if (typeof globalThis.gc === "function") globalThis.gc();
      }).catch(() => {});
    }
    if (cdp) {
      await cdp.send("HeapProfiler.collectGarbage").catch(() => {});
      await new Promise((r) => setTimeout(r, 150));
      await cdp.send("HeapProfiler.collectGarbage").catch(() => {});
      await new Promise((r) => setTimeout(r, 150));
    }
    const perfResult = cdp ? await cdp.send("Performance.getMetrics").catch(() => ({ metrics: [] })) : { metrics: [] };
    const perfMap = Object.fromEntries((perfResult.metrics ?? []).map((m) => [m.name, m.value]));

    const hostDesc = await readFixtureHost(env);
    const serviceTree = hostDesc?.pid
      ? await sampleProcessTree([hostDesc.pid])
      : { processes: [], totalRssMb: 0, totalFdCount: 0, strayRuntimeChildren: 0 };

    let electronMetrics = null;
    if (electronApp) {
      const appMetrics = await electronApp.evaluate(({ app }) => app.getAppMetrics()).catch(() => []);
      electronMetrics = {
        processCount: appMetrics.length,
        totalWorkingSetMb: round2(
          appMetrics.reduce((sum, m) => sum + (m.memory?.workingSetSize ?? 0), 0) / 1024,
        ),
      };
    }

    const sample = {
      ts: new Date().toISOString(),
      label,
      phase,
      host: hostDesc
        ? { pid: hostDesc.pid, hostId: hostDesc.hostId, generation: hostDesc.generation }
        : null,
      renderer: {
        jsHeapUsedMb: round2((perfMap.JSHeapUsedSize ?? 0) / (1024 * 1024)),
        jsHeapTotalMb: round2((perfMap.JSHeapTotalSize ?? 0) / (1024 * 1024)),
        nodes: Math.round(perfMap.Nodes ?? 0),
        jsEventListeners: Math.round(perfMap.JSEventListeners ?? 0),
        documents: Math.round(perfMap.Documents ?? 0),
      },
      electron: electronMetrics,
      serviceTree,
      transport: {
        activeSockets: activeWsPairs().length,
        totalSocketsOpened: wsPairs.length,
      },
    };
    metricSamples.push(sample);
    await appendFile(metricsFile, JSON.stringify(sample) + "\n");
    return sample;
  }

  async function waitForLatestTurnCompleted(expectedSubstring, timeoutMs = 90_000) {
    await until(
      async () => {
        const latest = page.locator('[data-turn-status="completed"][data-latest-turn="true"]').last();
        if (!(await latest.isVisible().catch(() => false))) return false;
        const text = await latest.innerText().catch(() => "");
        return text.includes(expectedSubstring);
      },
      `latest turn completed containing '${expectedSubstring}'`,
      timeoutMs,
      200,
    );
  }

  async function sendPrompt(text) {
    const input = page.getByTestId("chat-input").first();
    await input.waitFor({ timeout: 30_000 });
    await input.click();
    await input.fill(text);
    const sendBtn = page.locator('button[aria-label="发送"]:not([disabled])').first();
    await sendBtn.waitFor({ timeout: 20_000 });
    const t0 = performance.now();
    await input.press("Enter");
    return Math.round(performance.now() - t0);
  }

  try {
    // -----------------------------------------------------------------------
    // Stage 0：隔离启动（Electron Desktop 或 Shared Web Workbench）
    // -----------------------------------------------------------------------
    currentStep = "stage-0-launch";
    if (cfg.mode === "desktop") {
      const bootstrap = `
const { appendFileSync } = require('node:fs');
const record = (value) => appendFileSync(${JSON.stringify(eventsPath)}, JSON.stringify(value) + '\\n');
const electronMod = require('electron');
electronMod.dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [${JSON.stringify(workspace)}] });
electronMod.dialog.showMessageBox = async (...args) => {
  const options = args.at(-1) || {};
  record({ event: 'dialog', message: options.message, buttons: options.buttons });
  return { response: Array.isArray(options.buttons) && options.buttons.length > 1 ? 1 : 0 };
};
const { SharedCoreBackend } = require(${JSON.stringify(join(GUI_ROOT, "app/src/core/service-client.cjs"))});
const origStop = SharedCoreBackend.prototype.requestHostStop;
SharedCoreBackend.prototype.requestHostStop = async function(options) {
  record({ event: 'stop-request', options });
  try {
    const result = await origStop.call(this, options);
    record({ event: 'stop-receipt', result });
    return result;
  } catch (error) {
    record({ event: 'stop-error', message: error.message });
    throw error;
  }
};
`;
      application = await applicationFixture(GUI_ROOT, join(scratch, "app-fixture"), bootstrap);
      const { testBrowserArgs } = await import(
        pathToFileURL(join(GUI_ROOT, "scripts/support/test-browser-args.mts")).href
      );
      electronApp = await electron.launch({
        executablePath: appRequire("electron"),
        args: testBrowserArgs([
          ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
          "--js-flags=--expose-gc",
          application.path,
        ]),
        env,
        timeout: 120_000,
      });
      electronChild = electronApp.process();
      electronChild.stderr?.on("data", (chunk) => {
        void appendFile(join(cfg.evidenceDir, "electron.log"), chunk).catch(() => {});
      });

      const ctx = electronApp.context();
      await ctx.routeWebSocket(/\/host\/socket$/, traceSocket);
      await ctx.addInitScript(recordToasts);
      page = await electronApp.firstWindow();
      page.setDefaultTimeout(30_000);
      attachPageListeners(page);

      await page.locator('[data-testid="areal-workbench"][data-startup-ready="true"]').waitFor({
        timeout: 120_000,
      });
      // 若首连 WS 早于 routeWebSocket 挂载，重载一次以纳入传输观测与可控断连屏障。
      if (activeWsPairs().length === 0) {
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.locator('[data-testid="areal-workbench"][data-startup-ready="true"]').waitFor({
          timeout: 60_000,
        });
      }
      await until(() => activeWsPairs().length > 0, "Electron Renderer WebSocket authenticated", 30_000);
      cdp = await ctx.newCDPSession(page);
      await cdp.send("Performance.enable");
      await cdp.send("HeapProfiler.enable");

      // 通过真实桌面入口打开项目目录 demo
      const createBtn = page.locator('button[aria-label="在项目 demo 中新建对话"]');
      const categories = page.locator('button[aria-label="项目分类"]');
      if ((await categories.getAttribute("aria-expanded").catch(() => null)) === "false") {
        await categories.click();
      }
      if (!(await createBtn.isVisible().catch(() => false))) {
        const openBtn = page.locator('button[aria-label="打开项目"]');
        if (await openBtn.isVisible().catch(() => false)) {
          await openBtn.click();
          const menuItem = page.getByRole("menuitem").first();
          if (await menuItem.isVisible().catch(() => false)) {
            await menuItem.click();
          }
        } else {
          await page.getByRole("button", { name: "不在项目中工作", exact: true }).click();
          await page.getByRole("menuitem", { name: "新建项目", exact: true }).click();
        }
        await createBtn.waitFor({ timeout: 60_000 });
      }
      await page.waitForFunction(
        () => {
          const b = document.querySelector('button[aria-label="在项目 demo 中新建对话"]');
          return b instanceof HTMLButtonElement && !b.disabled;
        },
        undefined,
        { timeout: 45_000 },
      );
      await createBtn.click({ force: true });
    } else {
      // Shared Web Workbench 模式（Linux / 无头 CI 主力路径）
      // 显式先以与 client.rs 一致的最小隔离环境拉起 Host，并附带 AREAL_WEB_UI_ROOT，
      // 既兼容 debug/release 二进制的静态页面查找，又避免泄露多余 AREAL_* 变量干扰项目 Core 启动。
      const hostRunner = spawn(coreBin, ["host", "run"], {
        env: {
          HOME: env.HOME,
          PATH: env.PATH,
          TMPDIR: env.TMPDIR,
          LANG: env.LANG ?? "en_US.UTF-8",
          NO_PROXY: env.NO_PROXY,
          no_proxy: env.no_proxy,
          AREAL_HARNESS_HOME: env.AREAL_HARNESS_SERVICE_HOME,
          AREAL_HARNESS_SERVICE_HOME: env.AREAL_HARNESS_SERVICE_HOME,
          AREAL_WEB_UI_ROOT: env.AREAL_WEB_UI_ROOT,
        },
        detached: true,
        stdio: "ignore",
      });
      hostRunner.unref();
      await until(
        () => readJsonOptional(join(env.AREAL_HARNESS_SERVICE_HOME, "host/host.json")),
        "Host host.json ready",
        30_000,
      );
      await execFileAsync(coreBin, ["web", "--json"], { env, timeout: 30_000 });
      webSource = new GuiSourceSession({
        binary: coreBin,
        home: env.AREAL_HARNESS_SERVICE_HOME,
        source: {
          profile: env.AREAL_GUI_USER_DATA,
          coreHome: env.AREAL_CORE_HOME,
          legacyServiceHome: join(scratch, "legacy"),
        },
        singletonHeld: true,
      });
      await webSource.publish();
      const nativeLaunch = await webSource.prepareNative(
        {
          binary: coreBin,
          home: env.AREAL_CORE_HOME,
          guiProfile: env.AREAL_GUI_USER_DATA,
          hostHome: env.AREAL_HARNESS_SERVICE_HOME,
          harnessHome: join(scratch, "legacy"),
          userHome: env.AREAL_CORE_USER_HOME,
          configHome: env.AREAL_CORE_USER_HOME,
          config: configPath,
          desktopConfig: join(GUI_ROOT, "packages/workbench/assets/desktop-profile.json"),
          desktopProcesses: true,
          defaultProfile: { id: "areal-standard", revision: "v2" },
        },
        env,
      );
      webSource.client.desktopCoreEvent = () => {};
      const { attachmentId } = await webSource.client.request("desktop.core.subscribe", {
        sourceId: webSource.sourceId,
        options: nativeLaunch.options,
        environmentCredentials: nativeLaunch.environmentCredentials,
      });
      assert.ok(attachmentId, "Headless Web workbench source attachmentId is required");
      const endpoint = await until(
        () => readJsonOptional(join(env.AREAL_HARNESS_SERVICE_HOME, "host/endpoint.json")),
        "Host endpoint.json ready",
        30_000,
      );

      const chromiumPath = process.env.AREAL_CHROMIUM || process.env.AREAL_GUI_TEST_BROWSER;
      browser = await chromium.launch({
        ...(chromiumPath ? { executablePath: chromiumPath } : { channel: "chrome" }),
        headless: true,
        args: [
          ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
          "--js-flags=--expose-gc",
        ],
      });
      const ctx = await browser.newContext({
        viewport: { width: 1440, height: 900 },
        locale: "zh-CN",
        colorScheme: "dark",
      });
      await ctx.routeWebSocket(/\/host\/socket$/, traceSocket);
      await ctx.addInitScript(recordToasts);
      page = await ctx.newPage();
      page.setDefaultTimeout(30_000);
      attachPageListeners(page);
      cdp = await ctx.newCDPSession(page);
      await cdp.send("Performance.enable");
      await cdp.send("HeapProfiler.enable");

      await page.goto(`${endpoint.origin}/`);
      const pending = page.getByText(/areal host web approve [0-9a-f-]{36}/);
      await pending.waitFor({ timeout: 30_000 });
      const approveId = (await pending.innerText()).match(/approve ([0-9a-f-]{36})/)[1];
      await execFileAsync(
        coreBin,
        ["host", "web", "approve", approveId, "--scope", "observe,submit,approve,manage"],
        { env, timeout: 15_000 },
      );
      await page.getByText("检查批准状态").click();
      await page.getByTestId("chat-input").first().waitFor({ timeout: 30_000 });
      await until(() => activeWsPairs().length > 0, "Web Renderer WebSocket authenticated", 30_000);

      const categories = page.locator('button[aria-label="项目分类"]');
      if ((await categories.getAttribute("aria-expanded").catch(() => null)) === "false") {
        await categories.click();
      }
      const createBtn = page.locator('button[aria-label="在项目 demo 中新建对话"]');
      if (!(await createBtn.isVisible().catch(() => false))) {
        await page.locator('button[aria-label="打开项目"]').click();
        const choice = page.getByRole("menuitem").first();
        if (await choice.isVisible().catch(() => false)) await choice.click();
        const folder = page.getByRole("dialog").getByRole("textbox");
        await folder.fill(workspace);
        await folder.press("Enter");
        await createBtn.waitFor({ timeout: 45_000 });
      }
      await page.waitForFunction(
        () => {
          const b = document.querySelector('button[aria-label="在项目 demo 中新建对话"]');
          return b instanceof HTMLButtonElement && !b.disabled;
        },
        undefined,
        { timeout: 45_000 },
      );
      await createBtn.click({ force: true });
    }

    await page.getByTestId("areal-workbench").waitFor({ timeout: 30_000 });
    await page.getByRole("button", { name: /^选择模型/ }).click();
    const fixtureRadio = page.getByRole("radio", { name: "fixture", exact: true });
    if (await fixtureRadio.waitFor({ timeout: 5_000 }).then(() => true).catch(() => false)) {
      await fixtureRadio.click();
    } else {
      await page.getByRole("radio").first().click();
    }

    originalHost = await readFixtureHost(env);
    assert.ok(originalHost?.pid && originalHost.hostId && originalHost.generation, "Original Host identity must be readable");
    report.originalHost = originalHost;
    // 等待目标项目 demo 的 Core 真正进入 ready 状态后再发起首个回合，避免冷激活窗口触发 CORE_UNAVAILABLE。
    await until(
      async () => {
        const out = await execFileAsync(coreBin, ["service", "list", "--json"], {
          env,
          timeout: 15_000,
        })
          .then((r) => JSON.parse(r.stdout))
          .catch(() => []);
        const list = Array.isArray(out) ? out : [out];
        return list.some((rec) => rec?.workspace === workspace && rec?.state === "ready");
      },
      "demo project Core service ready",
      45_000,
      250,
    );
    report.reached.push("stage-0-ready");

    // -----------------------------------------------------------------------
    // Warmup 预热周期：完成冷启动、JIT 与缓存建池后采集稳态基线 T0
    // -----------------------------------------------------------------------
    for (let w = 1; w <= cfg.warmup; w += 1) {
      const tag = `w${w}`;
      currentStep = `warmup-${tag}`;
      console.log(`[soak] running ${currentStep}`);
      await sendPrompt(`[soak-cycle:${tag}] 预热周期 ${w}`);
      await waitForLatestTurnCompleted(`SOAK_CYCLE_${tag}_DONE`);
      const sentinel = await readFile(join(workspace, `soak-cycle-${tag}.txt`), "utf8");
      assert.match(sentinel, /DONE:/, `Warmup sentinel soak-cycle-${tag}.txt must complete`);
      activeThreadId =
        (await page.getByTestId("areal-workbench").getAttribute("data-thread-id")) || activeThreadId;
    }

    const baselineSample = await collectMetricsSample("T0-baseline", "baseline");
    console.log(
      `[soak] baseline T0: heap=${baselineSample.renderer.jsHeapUsedMb}MiB rss=${baselineSample.serviceTree.totalRssMb}MiB fd=${baselineSample.serviceTree.totalFdCount} listeners=${baselineSample.renderer.jsEventListeners}`,
    );
    report.reached.push("warmup-baseline-T0");

    // -----------------------------------------------------------------------
    // 稳态长任务循环（Cycle 1 .. cfg.cycles）
    // -----------------------------------------------------------------------
    const expectedMarkers = [];
    for (let i = 1; i <= cfg.cycles; i += 1) {
      const cycleStart = performance.now();
      const label = `cycle-${String(i).padStart(2, "0")}`;
      currentStep = label;
      const runBgResidency = cfg.mode === "desktop" && (i === 1 || i % 2 === 1);
      const runDisconnect = i === 1 || i % 2 === 0;
      const runUnknown = i === cfg.cycles || i % 3 === 0;

      const cycleRecord = {
        index: i,
        label,
        faults: [
          "tool-soak",
          ...(runBgResidency ? ["electron-bg-residency"] : []),
          ...(runDisconnect ? ["ws-disconnect-reconnect"] : []),
          ...(runUnknown ? ["unknown-no-replay"] : []),
        ],
        backgroundResidency: runBgResidency ? "pending" : "skipped",
        transportFault: runDisconnect || runUnknown ? "pending" : "skipped",
        reconciled: false,
        uxProblems: [],
        metrics: null,
        durationMs: 0,
        passed: false,
      };
      console.log(`[soak] starting ${label} (${cycleRecord.faults.join(", ")})`);

      // 1) 真实耗时 Runtime 工具 + 慢流式输出
      const tag = `c${i}`;
      await sendPrompt(`[soak-cycle:${tag}] 稳态长任务周期 ${i}`);
      await waitForLatestTurnCompleted(`SOAK_CYCLE_${tag}_DONE`);
      const sentinelText = await readFile(join(workspace, `soak-cycle-${tag}.txt`), "utf8");
      assert.match(sentinelText, /step-4[\s\S]*DONE:/, `${label} tool sentinel incomplete`);
      expectedMarkers.push(`SOAK_CYCLE_${tag}_DONE`);
      activeThreadId =
        (await page.getByTestId("areal-workbench").getAttribute("data-thread-id")) || activeThreadId;

      // 2) Electron 后台驻留验证：任务运行中关闭窗口 -> 后台持续推进 -> activate 重开无缝接续
      if (runBgResidency) {
        const bgTag = `c${i}`;
        const bgFile = join(workspace, `bg-progress-${bgTag}.txt`);
        await sendPrompt(`[soak-bg:${bgTag}] 后台驻留周期 ${i}`);
        // 等待任务已真正进入 Runtime 并落出第 1 条进度，再执行关窗隐藏
        await until(
          async () => {
            const content = await readFile(bgFile, "utf8").catch(() => "");
            return content.trim().split("\n").filter(Boolean).length >= 1;
          },
          `${label} background task started writing progress`,
          30_000,
          150,
        );
        const linesBeforeClose = (await readFile(bgFile, "utf8")).trim().split("\n").filter(Boolean).length;

        // 真实触发 BrowserWindow.close()（window-controller 拦截后隐藏到后台，不杀 Host）
        await electronApp.evaluate(({ BrowserWindow }) => {
          const win = BrowserWindow.getAllWindows()[0];
          if (win && !win.isDestroyed()) win.close();
        });
        await until(
          () =>
            electronApp.evaluate(({ BrowserWindow }) => {
              const win = BrowserWindow.getAllWindows()[0];
              return Boolean(win && !win.isDestroyed() && !win.isVisible());
            }),
          `${label} Electron window hidden to background`,
          15_000,
        );

        // 在零可见窗口期间，核实 Host 存活且代际不变，且任务在后台持续产出真实进度
        const hiddenHost = await readFixtureHost(env);
        assert.equal(hiddenHost?.hostId, originalHost.hostId, "Host hostId drifted while hidden");
        assert.equal(hiddenHost?.generation, originalHost.generation, "Host generation drifted while hidden");
        assert.equal(isPidAlive(hiddenHost.pid), true, "Host PID died while window hidden");

        await until(
          async () => {
            const content = await readFile(bgFile, "utf8").catch(() => "");
            const count = content.trim().split("\n").filter(Boolean).length;
            return count >= Math.min(8, linesBeforeClose + 3);
          },
          `${label} background task kept progressing with zero visible windows`,
          Math.max(cfg.bgDwellMs + 15_000, 30_000),
          200,
        );
        const linesWhileHidden = (await readFile(bgFile, "utf8")).trim().split("\n").filter(Boolean).length;
        assert.ok(
          linesWhileHidden > linesBeforeClose,
          `${label}: expected background progress while hidden (${linesWhileHidden} > ${linesBeforeClose})`,
        );

        // 模拟用户点击 macOS Dock 图标触发 activate 重新唤起窗口
        await electronApp.evaluate(({ app }) => {
          app.emit("activate");
        });
        await until(
          () =>
            electronApp.evaluate(({ BrowserWindow }) => {
              const win = BrowserWindow.getAllWindows()[0];
              return Boolean(win && !win.isDestroyed() && win.isVisible());
            }),
          `${label} Electron window revealed on activate`,
          15_000,
        );
        await waitForLatestTurnCompleted(`SOAK_BG_${bgTag}_DONE`, 60_000);
        expectedMarkers.push(`SOAK_BG_${bgTag}_DONE`);
        cycleRecord.backgroundResidency = `PASS (hidden ticks ${linesBeforeClose}->${linesWhileHidden})`;
      }

      // 3) 断连与重连恢复：流式输出中途强断 WebSocket，核对自动换连接并补齐完整正文
      const transportNotes = [];
      if (runDisconnect) {
        const dcTag = `c${i}`;
        await sendPrompt(`[soak-disconnect:${dcTag}] 断连恢复周期 ${i}`);
        // 必须匹配当前最新 Turn 里的唯一周期标签，避免命中上一轮历史文本导致在 session.send 受理前误断连。
        await until(
          async () => {
            const latest = page.locator('[data-latest-turn="true"]').last();
            if (!(await latest.isVisible().catch(() => false))) return false;
            const text = await latest.innerText().catch(() => "");
            return text.includes(`断连恢复周期 ${dcTag}`) && text.includes("第一段：开始慢流式输出");
          },
          `${label} streaming started before disconnect injection`,
          25_000,
          100,
        );
        const dcInfo = await injectTransportDisconnect();
        await waitForLatestTurnCompleted(`SOAK_DISCONNECT_${dcTag}_DONE`, 60_000);
        expectedMarkers.push(`SOAK_DISCONNECT_${dcTag}_DONE`);
        transportNotes.push(`reconnect(${dcInfo.previousConnectionId.slice(0, 6)}->${dcInfo.newConnectionId.slice(0, 6)})`);
      }

      // 4) UNKNOWN 提交丢回包：核对原请求仅执行一次（绝不重放产生双份文件副作用）
      if (runUnknown) {
        const unkTag = `c${i}`;
        const unkFile = join(workspace, `unknown-once-${unkTag}.txt`);
        const priorModelHits = model.workRequests.filter((r) => r.userText.includes(`[soak-unknown:${unkTag}]`)).length;
        unknownDrop.armed = true;
        unknownDrop.dropped = false;
        unknownDrop.commandId = null;
        unknownDrop.frameId = null;
        unknownDrop.connectionId = null;
        unknownDrop.commandReadSeen = false;

        await sendPrompt(`[soak-unknown:${unkTag}] UNKNOWN 幂等验证 ${i}`);
        await until(() => unknownDrop.dropped, `${label} UNKNOWN response drop intercepted`, 25_000, 100);
        // 等待自动重连并恢复原 Turn 完成
        await until(() => activeWsPairs().length > 0, `${label} reconnected after UNKNOWN drop`, 30_000, 150);
        await waitForLatestTurnCompleted(`SOAK_UNKNOWN_${unkTag}_DONE`, 60_000);

        const unkLines = (await readFile(unkFile, "utf8")).trim().split("\n").filter(Boolean);
        assert.equal(
          unkLines.length,
          1,
          `${label}: UNKNOWN submit must execute side effect exactly once, observed ${unkLines.length}`,
        );
        const newModelHits =
          model.workRequests.filter((r) => r.userText.includes(`[soak-unknown:${unkTag}]`)).length -
          priorModelHits;
        // 1 次工具调用 + 1 次工具回传总结 = 2 次模型请求；若重放提交会变成 >= 3 次。
        assert.ok(
          newModelHits <= 2,
          `${label}: UNKNOWN submit replayed model requests (${newModelHits} hits)`,
        );
        expectedMarkers.push(`SOAK_UNKNOWN_${unkTag}_DONE`);
        transportNotes.push(`unknown-once(cmdRead=${unknownDrop.commandReadSeen})`);
      }
      if (transportNotes.length) {
        cycleRecord.transportFault = `PASS (${transportNotes.join(", ")})`;
      }

      // 5) UX 确定性探针 + 权威 Core 对账 + GC 后全栈采样
      const ux = await inspectPage(page, label, { locale: "zh-CN" });
      cycleRecord.uxProblems = ux.problems ?? [];
      if (cycleRecord.uxProblems.length > 0) {
        report.findings.push({
          severity: "P1",
          scenario: label,
          oracle: "ux-checks.inspectPage",
          detail: cycleRecord.uxProblems,
        });
      }

      assert.ok(activeThreadId, `${label}: activeThreadId must be known for Core reconciliation`);
      const coreThread = await readCoreThread({
        binary: coreBin,
        env,
        gui: GUI_ROOT,
        workspace,
        threadId: activeThreadId,
      });
      const coreText = JSON.stringify(coreThread);
      for (const marker of expectedMarkers.slice(-3)) {
        assert.ok(coreText.includes(marker), `${label}: Core thread missing marker ${marker}`);
      }
      cycleRecord.reconciled = true;

      const sample = await collectMetricsSample(label, "steady");
      cycleRecord.metrics = sample;
      cycleRecord.durationMs = Math.round(performance.now() - cycleStart);
      cycleRecord.passed = cycleRecord.uxProblems.length === 0 && cycleRecord.reconciled;
      report.cycles.push(cycleRecord);
      console.log(
        `[soak] ${label} PASS (${Math.round(cycleRecord.durationMs / 1000)}s) heap=${sample.renderer.jsHeapUsedMb}MiB rss=${sample.serviceTree.totalRssMb}MiB fd=${sample.serviceTree.totalFdCount} ws=${sample.transport.activeSockets}`,
      );
    }

    report.reached.push("all-steady-cycles");

    // -----------------------------------------------------------------------
    // 终态权威 Core 全量对账 + 稳定性/泄漏门禁评估
    // -----------------------------------------------------------------------
    currentStep = "final-reconciliation";
    const finalThread = await readCoreThread({
      binary: coreBin,
      env,
      gui: GUI_ROOT,
      workspace,
      threadId: activeThreadId,
    });
    await writeFile(join(cfg.evidenceDir, "core-thread.json"), JSON.stringify(finalThread, null, 2));
    const finalSerialized = JSON.stringify(finalThread);
    const missingMarkers = expectedMarkers.filter((m) => !finalSerialized.includes(m));
    report.reconciliation = {
      threadId: activeThreadId,
      expectedMarkersCount: expectedMarkers.length,
      missingMarkers,
      passed: missingMarkers.length === 0,
    };
    if (missingMarkers.length > 0) {
      report.findings.push({
        severity: "P0",
        scenario: "final-reconciliation",
        oracle: "core-thread-markers",
        message: `Core thread missing ${missingMarkers.length} expected markers: ${missingMarkers.join(", ")}`,
      });
    }
    await page.screenshot({ path: join(cfg.evidenceDir, "final-state.png") }).catch(() => {});

    report.stability = evaluateStabilityMetrics(metricSamples, cfg.thresholds);
    for (const v of report.stability.violations) {
      report.findings.push({
        severity: v.severity,
        scenario: "stability-metrics",
        oracle: v.metric,
        message: v.message,
      });
    }
    if (report.runtimeErrors.pageErrors.length > 0) {
      report.findings.push({
        severity: "P0",
        scenario: "runtime-errors",
        oracle: "pageerror",
        message: `Observed ${report.runtimeErrors.pageErrors.length} uncaught page errors`,
        detail: report.runtimeErrors.pageErrors.slice(0, 5),
      });
    }
    if (report.runtimeErrors.consoleErrors.length > 0) {
      report.findings.push({
        severity: "P1",
        scenario: "runtime-errors",
        oracle: "console-error",
        message: `Observed ${report.runtimeErrors.consoleErrors.length} console errors`,
        detail: report.runtimeErrors.consoleErrors.slice(0, 5),
      });
    }
    if (report.runtimeErrors.reactWarnings.length > 0) {
      report.findings.push({
        severity: "P1",
        scenario: "runtime-errors",
        oracle: "react-warning",
        message: `Observed ${report.runtimeErrors.reactWarnings.length} React warnings`,
        detail: report.runtimeErrors.reactWarnings.slice(0, 5),
      });
    }
    report.reached.push("final-reconciliation");
  } catch (error) {
    report.firstFailure = error.stack || error.message;
    report.findings.push({
      severity: "P0",
      scenario: currentStep,
      oracle: "uncaught-failure",
      message: error.message,
    });
    if (page && !page.isClosed()) {
      await page.screenshot({ path: join(cfg.evidenceDir, "failure.png") }).catch(() => {});
    }
  } finally {
    // -----------------------------------------------------------------------
    // 严格优雅退场：仅停止本次启动并记录的 PID / 原始 hostId+generation，绝不批量杀进程
    // -----------------------------------------------------------------------
    const cleanup = { status: "pending", mode: cfg.mode, hostStopReceipt: null, error: null };
    try {
      if (cdp) await cdp.detach().catch(() => {});
      if (cfg.mode === "desktop" && electronApp) {
        // 先尝试真实应用退出流程（CmdOrCtrl+Q），核对权威停止回执
        await electronApp
          .evaluate(({ Menu }) => {
            const quitItem = Menu.getApplicationMenu()
              ?.items?.[0]?.submenu?.items?.find((item) => item.accelerator === "CmdOrCtrl+Q");
            if (quitItem) quitItem.click();
          })
          .catch(() => {});
        const exitedCleanly = await until(
          () => electronChild && (electronChild.exitCode !== null || electronChild.signalCode !== null),
          "Electron clean exit",
          30_000,
          150,
        )
          .then(() => true)
          .catch(() => false);
        if (!exitedCleanly) {
          await electronApp.close().catch(() => {});
        }
        const recordedEvents = (await readFile(eventsPath, "utf8").catch(() => ""))
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            try {
              return JSON.parse(line);
            } catch {
              return null;
            }
          })
          .filter(Boolean);
        const stopReceiptEvent = recordedEvents.find((e) => e.event === "stop-receipt");
        if (stopReceiptEvent?.result?.operation?.requestId && originalHost) {
          const ref = {
            kind: "stopHost",
            requestId: stopReceiptEvent.result.operation.requestId,
            home: env.AREAL_HARNESS_SERVICE_HOME,
            hostId: originalHost.hostId,
            generation: originalHost.generation,
            strategy: "cancel",
          };
          cleanup.hostStopReceipt = await readOfflineHostReceipt(coreBin, ref);
        } else {
          cleanup.hostStopReceipt = await stopAndAssertFixtureHost(coreBin, env, cfg.evidenceDir, {
            pid: electronChild?.pid,
          });
        }
        if (originalHost?.pid) {
          await assertApplicationStopped(coreBin, env, {
            pid: electronChild?.pid,
            hostPid: originalHost.pid,
          });
        }
      } else {
        if (browser) await browser.close().catch(() => {});
        if (webSource) await Promise.resolve().then(() => webSource.close()).catch(() => {});
        cleanup.hostStopReceipt = await stopAndAssertFixtureHost(coreBin, env, cfg.evidenceDir, {});
        if (originalHost?.pid) {
          await assertApplicationStopped(coreBin, env, { hostPid: originalHost.pid });
        }
      }
      cleanup.status = "passed";
      report.reached.push("clean-shutdown");
    } catch (cleanupErr) {
      cleanup.status = "failed";
      cleanup.error = cleanupErr.stack || cleanupErr.message;
      report.findings.push({
        severity: "P0",
        scenario: "cleanup",
        oracle: "graceful-shutdown",
        message: cleanupErr.message,
      });
    } finally {
      await Promise.resolve().then(() => application?.close()).catch(() => {});
      await model.close().catch(() => {});
    }

    await rm(scratch, { recursive: true, force: true }).catch(() => {});

    if (!report.stability && metricSamples.length > 0) {
      report.stability = evaluateStabilityMetrics(metricSamples, cfg.thresholds);
    }
    const allStages = ["stage-0-ready", "warmup-baseline-T0", "all-steady-cycles", "final-reconciliation", "clean-shutdown"];
    report.unreached = allStages.filter((s) => !report.reached.includes(s));
    report.cleanup = cleanup;
    report.finishedAt = new Date().toISOString();
    report.durationMs = Math.round(performance.now() - runStart);
    report.passed =
      !report.firstFailure &&
      cleanup.status === "passed" &&
      Boolean(report.reconciliation?.passed) &&
      Boolean(report.stability?.passed) &&
      report.cycles.length === cfg.cycles &&
      report.cycles.every((c) => c.passed) &&
      report.findings.length === 0;

    const jsonPath = join(cfg.evidenceDir, "soak-report.json");
    const mdPath = join(cfg.evidenceDir, "soak-report.md");
    await writeFile(join(cfg.evidenceDir, "cleanup.json"), JSON.stringify(cleanup, null, 2) + "\n");
    await writeFile(jsonPath, JSON.stringify(report, null, 2) + "\n");
    await writeFile(mdPath, renderSoakMarkdown(report));

    console.log(
      JSON.stringify({
        runId: report.runId,
        mode: report.mode,
        passed: report.passed,
        cyclesPassed: report.cycles.filter((c) => c.passed).length,
        cyclesTotal: cfg.cycles,
        findingsCount: report.findings.length,
        stability: report.stability?.summary ?? null,
        jsonPath,
        mdPath,
        metricsFile,
      }),
    );

    if (cfg.strict && !report.passed) {
      process.exitCode = 1;
    }
  }
}

const isDirectRun =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  await main();
}

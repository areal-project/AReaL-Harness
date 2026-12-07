#!/usr/bin/env node
/**
 * 定时 / 按需端到端巡检编排器（Option C Patrol Orchestrator）
 *
 * 串联执行：
 *   1. live-gui-hunter.mjs（0-Token 确定性全量界面探针 + Action-Delta Evidence Packs）
 *   2. real-model-gui-scenarios.mjs（fixture 或真实外部模型高熵交互场景 + Core 对账 + 凭据零泄漏扫描）
 *   3. oracle-verdict.mjs prepare-prompt（自动生成零源码「失忆缺陷裁判」简报，供定时 Agent 或人工盲审）
 *   4. 汇总产出 patrol-summary.json 与 patrol-report.md（支持 --baseline 历史基线回归比对）
 *
 * 用法：
 *   # 本地 0 外部费用完整巡检（推荐日常/PR/夜间基线）
 *   .agents/scripts/with-ci-env.sh .agents/skills/verify-areal-harness/scripts/patrol-runner.mjs \
 *     --name nightly-fixture --out /tmp/areal-patrol-nightly --strict
 *
 *   # 接入真实外部模型巡检（凭据仅通过环境变量透传，绝不写入日志或报告）
 *   LIVE_API_KEY=... .agents/scripts/with-ci-env.sh \
 *     .agents/skills/verify-areal-harness/scripts/patrol-runner.mjs \
 *     --model-mode live --live-endpoint https://... --live-model gpt-6.1-terra \
 *     --live-protocol responses --live-api-key-env LIVE_API_KEY \
 *     --scenarios 2,3,4 --name nightly-live --out /tmp/areal-patrol-live --strict
 */
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { parseScenarioSelection, scanDirectoryForSecretLeak } from "./real-model-gui-scenarios.mjs";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPTS_DIR = dirname(SCRIPT_PATH);
const REPO_ROOT = resolve(SCRIPTS_DIR, "../../../..");
const HUNTER_SCRIPT = join(SCRIPTS_DIR, "live-gui-hunter.mjs");
const SCENARIOS_SCRIPT = join(SCRIPTS_DIR, "real-model-gui-scenarios.mjs");
const SOAK_SCRIPT = join(SCRIPTS_DIR, "long-task-soak.mjs");
const ORACLE_SCRIPT = join(SCRIPTS_DIR, "oracle-verdict.mjs");

const ALLOWED_SUITES = new Set(["hunter", "scenarios", "soak"]);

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

/** 解析巡检编排参数并构造子脚本命令行，纯函数便于单测 */
export function parsePatrolConfig(flags) {
  const rawSuites =
    flags.suites === undefined || flags.suites === true || flags.suites === ""
      ? "hunter,scenarios"
      : String(flags.suites);
  const suiteTokens = rawSuites
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const suites = [...new Set(suiteTokens)];
  if (suites.length === 0 || suites.some((s) => !ALLOWED_SUITES.has(s))) {
    throw new Error(
      `Invalid --suites '${rawSuites}' (expected comma-separated 'hunter', 'scenarios', 'soak')`,
    );
  }

  const modelMode =
    flags["model-mode"] ?? (flags["live-config"] || flags["live-endpoint"] ? "live" : "fixture");
  if (!["fixture", "live"].includes(modelMode)) {
    throw new Error(`Unsupported --model-mode '${modelMode}' (expected 'fixture' or 'live')`);
  }
  if (modelMode === "live" && suites.includes("scenarios")) {
    if (!flags["live-config"] && !flags["live-endpoint"]) {
      throw new Error(
        "--model-mode live requires --live-config <toml> or --live-endpoint <url> --live-model <id>",
      );
    }
  }

  const scenarios = parseScenarioSelection(flags.scenarios);
  const runId = flags.name ?? `patrol-${new Date().toISOString().replace(/[:.]/g, "").slice(0, 15)}`;
  const outDir = resolve(flags.out ?? flags.evidence ?? join("/tmp", `areal-patrol-${runId}`));

  const scenarioArgs = ["--model-mode", modelMode, "--scenarios", scenarios.join(",")];
  if (modelMode === "live") {
    if (flags["live-config"]) scenarioArgs.push("--live-config", resolve(flags["live-config"]));
    if (flags["live-endpoint"]) scenarioArgs.push("--live-endpoint", String(flags["live-endpoint"]));
    if (flags["live-model"]) scenarioArgs.push("--live-model", String(flags["live-model"]));
    if (flags["live-provider"]) scenarioArgs.push("--live-provider", String(flags["live-provider"]));
    if (flags["live-protocol"]) scenarioArgs.push("--live-protocol", String(flags["live-protocol"]));
    if (flags["live-api-key-env"]) {
      scenarioArgs.push("--live-api-key-env", String(flags["live-api-key-env"]));
    }
  }
  if (flags["skip-build-check"]) {
    scenarioArgs.push("--skip-build-check");
  }

  const soakMode =
    typeof flags["soak-mode"] === "string" && flags["soak-mode"].trim()
      ? flags["soak-mode"].trim()
      : process.platform === "darwin"
        ? "desktop"
        : "web";
  if (!["desktop", "web"].includes(soakMode)) {
    throw new Error(`Unsupported --soak-mode '${soakMode}' (expected 'desktop' or 'web')`);
  }
  const soakArgs = ["--mode", soakMode];
  for (const [flagKey, targetKey] of [
    ["soak-cycles", "--cycles"],
    ["soak-warmup", "--warmup"],
    ["soak-stream-interval-ms", "--stream-interval-ms"],
    ["soak-tool-work-ms", "--tool-work-ms"],
    ["soak-bg-dwell-ms", "--bg-dwell-ms"],
    ["core-bin", "--core-bin"],
  ]) {
    if (flags[flagKey] !== undefined && flags[flagKey] !== true && String(flags[flagKey]).trim()) {
      soakArgs.push(targetKey, String(flags[flagKey]).trim());
    }
  }
  if (flags["skip-build-check"]) {
    soakArgs.push("--skip-build-check");
  }

  return {
    runId,
    outDir,
    suites,
    modelMode,
    scenarios,
    scenarioArgs,
    soakMode,
    soakArgs,
    liveApiKeyEnv: flags["live-api-key-env"] ? String(flags["live-api-key-env"]) : null,
    baselinePath: flags.baseline ? resolve(String(flags.baseline)) : null,
    skipBuildCheck: Boolean(flags["skip-build-check"]),
    strict: Boolean(flags.strict),
  };
}

function findingSignature(entry) {
  const suite = entry.suite ?? "unknown";
  const scope = entry.scenario ?? entry.step ?? entry.routeKey ?? "global";
  const oracle = entry.oracle ?? entry.defectType ?? "finding";
  return `${suite}::${scope}::${oracle}`;
}

/** 对比本次巡检汇总与历史基线，识别新增回归与已修复项 */
export function computePatrolDelta(current, baseline) {
  if (!baseline || typeof baseline !== "object") {
    return { hasBaseline: false, baselineRunId: null, newFindings: [], resolvedFindings: [], regressed: false };
  }
  const prevSigs = new Set((baseline.findingSignatures ?? []).map(String));
  const curSigs = new Set((current.findingSignatures ?? []).map(String));
  const newFindings = [...curSigs].filter((sig) => !prevSigs.has(sig));
  const resolvedFindings = [...prevSigs].filter((sig) => !curSigs.has(sig));
  const prevFailedInvariants = Number(baseline.totals?.invariantsFailed ?? 0);
  const curFailedInvariants = Number(current.totals?.invariantsFailed ?? 0);
  const soakDelta =
    current.soakMetrics && baseline.soakMetrics
      ? {
          peakHeapMbDelta:
            Math.round(
              ((current.soakMetrics.peakHeapMb ?? 0) - (baseline.soakMetrics.peakHeapMb ?? 0)) * 100,
            ) / 100,
          peakRssMbDelta:
            Math.round(
              ((current.soakMetrics.peakRssMb ?? 0) - (baseline.soakMetrics.peakRssMb ?? 0)) * 100,
            ) / 100,
          maxFdDelta: (current.soakMetrics.maxFdCount ?? 0) - (baseline.soakMetrics.maxFdCount ?? 0),
        }
      : null;
  const regressed =
    newFindings.length > 0 ||
    curFailedInvariants > prevFailedInvariants ||
    (baseline.passed === true && current.passed === false);
  return {
    hasBaseline: true,
    baselineRunId: baseline.runId ?? null,
    newFindings,
    resolvedFindings,
    invariantFailedDelta: curFailedInvariants - prevFailedInvariants,
    soakDelta,
    regressed,
  };
}

/** 渲染简洁、可读的每日/按需巡检 Markdown 报告 */
export function renderPatrolMarkdown(summary) {
  const lines = [];
  lines.push(`# AReaL-Harness 端到端巡检日报（${summary.runId}）`);
  lines.push("");
  lines.push(`- **总体结论**：${summary.passed ? "PASS" : "FAIL"}`);
  lines.push(`- **时间**：${summary.startedAt} → ${summary.finishedAt}（耗时 ${Math.round(summary.durationMs / 1000)}s）`);
  lines.push(`- **模型模式**：\`${summary.modelMode}\`${summary.modelId ? `（\`${summary.modelId}\`）` : ""}`);
  lines.push(`- **凭据零泄漏检查**：${summary.credentialLeakCheck.checked ? (summary.credentialLeakCheck.leaked ? "FAIL（检测到泄漏）" : `PASS（扫描 ${summary.credentialLeakCheck.filesScanned} 个文件，0 泄漏）`) : "未启用真实凭据"}`);
  lines.push(`- **未覆盖边界**：${summary.notVerified.join(", ")}`);
  lines.push("");

  lines.push("## 套件执行汇总");
  lines.push("");
  lines.push("| 套件 | 状态 | 耗时 | 核心指标 | Findings | Evidence Packs | 零源码裁判简报 |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- |");
  for (const suite of summary.suites) {
    const statusText = suite.passed ? "PASS" : "FAIL";
    const dur = `${Math.round((suite.durationMs ?? 0) / 1000)}s`;
    const brief = suite.oracleBriefPath ? `\`${suite.oracleBriefPath}\`` : "-";
    lines.push(
      `| ${suite.name} | ${statusText} | ${dur} | ${suite.metricSummary} | ${suite.findingsCount} | ${suite.evidencePacksCount} | ${brief} |`,
    );
  }
  lines.push("");

  if (summary.delta?.hasBaseline) {
    lines.push(`## 基线回归对比（基准：\`${summary.delta.baselineRunId ?? "unknown"}\`）`);
    lines.push("");
    lines.push(`- **是否出现新回归**：${summary.delta.regressed ? "是" : "否"}`);
    lines.push(`- **新增告警**：${summary.delta.newFindings.length ? summary.delta.newFindings.join("; ") : "无"}`);
    lines.push(`- **已消除告警**：${summary.delta.resolvedFindings.length ? summary.delta.resolvedFindings.join("; ") : "无"}`);
    if (summary.delta.soakDelta) {
      lines.push(
        `- **长任务资源变化**：Renderer 峰值堆 ${summary.delta.soakDelta.peakHeapMbDelta >= 0 ? "+" : ""}${summary.delta.soakDelta.peakHeapMbDelta} MiB，服务峰值 RSS ${summary.delta.soakDelta.peakRssMbDelta >= 0 ? "+" : ""}${summary.delta.soakDelta.peakRssMbDelta} MiB，最大 FD ${summary.delta.soakDelta.maxFdDelta >= 0 ? "+" : ""}${summary.delta.soakDelta.maxFdDelta}`,
      );
    }
    lines.push("");
  }

  if (summary.findings.length > 0) {
    lines.push("## 确定性探针告警明细");
    lines.push("");
    for (const f of summary.findings) {
      lines.push(`- **[${f.severity ?? "P1"}]** \`${f.suite}\` / \`${f.scenario ?? f.step ?? "-"}\` / \`${f.oracle ?? "finding"}\`: ${JSON.stringify(f.detail ?? f.message ?? {}).slice(0, 240)}`);
    }
    lines.push("");
  }

  const briefs = summary.suites.filter((s) => s.oracleBriefPath);
  if (briefs.length > 0) {
    lines.push("## 下一步：零源码「失忆缺陷裁判」盲审入口");
    lines.push("");
    lines.push("将以下 `oracle-brief.md` 及其引用的 PNG 截图交给**禁止读源码**的独立裁判 Agent，再用 `oracle-verdict.mjs validate` 校验并生成分诊报告：");
    for (const s of briefs) {
      lines.push(`- \`${s.name}\`：\`${s.oracleBriefPath}\`（manifest: \`${s.manifestPath}\`）`);
    }
    lines.push("");
  }

  return `${lines.join("\n")}\n`;
}

function runNodeScript(scriptPath, args) {
  const start = performance.now();
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    env: process.env,
  });
  return {
    status: res.status ?? 1,
    durationMs: Math.round(performance.now() - start),
    stdoutTail: (res.stdout || "").trim().slice(-1500),
    stderrTail: (res.stderr || "").trim().slice(-1500),
  };
}

async function readJsonSafe(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

async function generateOracleBrief(manifestPath, outPath) {
  const manifest = await readJsonSafe(manifestPath);
  if (!manifest || !Array.isArray(manifest.packs) || manifest.packs.length === 0) {
    return null;
  }
  const res = runNodeScript(ORACLE_SCRIPT, ["prepare-prompt", "--packs", manifestPath, "--out", outPath]);
  return res.status === 0 ? outPath : null;
}

async function main() {
  const flags = parseFlags(process.argv.slice(2));
  const cfg = parsePatrolConfig(flags);
  await mkdir(cfg.outDir, { recursive: true });

  const startedAt = new Date().toISOString();
  const patrolStart = performance.now();
  const suiteResults = [];
  const allFindings = [];
  let modelId = null;
  let totalInvariants = 0;
  let totalInvariantsPassed = 0;
  let totalInvariantsFailed = 0;
  let soakMetrics = null;
  let desktopVerified = false;

  if (cfg.suites.includes("hunter")) {
    const hunterDir = join(cfg.outDir, "hunter");
    await mkdir(hunterDir, { recursive: true });
    const hunterArgs = ["--name", `${cfg.runId}-hunter`, "--evidence", hunterDir];
    if (cfg.strict) hunterArgs.push("--strict");
    console.log(`[patrol] running live-gui-hunter -> ${hunterDir}`);
    const exec = runNodeScript(HUNTER_SCRIPT, hunterArgs);
    const report = await readJsonSafe(join(hunterDir, "hunter-report.json"));
    const manifestPath = join(hunterDir, "evidence-packs", "manifest.json");
    const oracleBriefPath = await generateOracleBrief(manifestPath, join(hunterDir, "oracle-brief.md"));
    const findings = (report?.findings ?? []).map((f) => ({ suite: "hunter", ...f }));
    allFindings.push(...findings);
    const stepsTotal = report?.summary?.totalSteps ?? report?.steps?.length ?? 0;
    const stepsPassed = report?.summary?.passedSteps ?? stepsTotal;
    const packsCount = report?.summary?.evidencePacks ?? (await readJsonSafe(manifestPath))?.packs?.length ?? 0;
    const passed = exec.status === 0 && findings.length === 0 && (report?.summary?.pageErrors ?? 0) === 0;
    suiteResults.push({
      name: "hunter",
      passed,
      exitCode: exec.status,
      durationMs: exec.durationMs,
      reportPath: join(hunterDir, "hunter-report.json"),
      manifestPath,
      oracleBriefPath,
      findingsCount: findings.length,
      evidencePacksCount: packsCount,
      metricSummary: `${stepsPassed}/${stepsTotal} steps, 0-Token probes`,
      errorTail: passed ? null : exec.stderrTail || exec.stdoutTail,
    });
  }

  if (cfg.suites.includes("scenarios")) {
    const scenDir = join(cfg.outDir, "scenarios");
    await mkdir(scenDir, { recursive: true });
    const scenArgs = [
      ...cfg.scenarioArgs,
      "--name",
      `${cfg.runId}-scenarios`,
      "--evidence",
      scenDir,
    ];
    if (cfg.strict) scenArgs.push("--strict");
    console.log(`[patrol] running real-model-gui-scenarios (${cfg.modelMode}, S=${cfg.scenarios.join(",")}) -> ${scenDir}`);
    const exec = runNodeScript(SCENARIOS_SCRIPT, scenArgs);
    const report = await readJsonSafe(join(scenDir, "real-model-gui-report.json"));
    const manifestPath = join(scenDir, "evidence-packs", "manifest.json");
    const oracleBriefPath = await generateOracleBrief(manifestPath, join(scenDir, "oracle-brief.md"));
    const findings = (report?.findings ?? []).map((f) => ({ suite: "scenarios", ...f }));
    allFindings.push(...findings);
    const invTotal = report?.summary?.invariantsTotal ?? 0;
    const invPassed = report?.summary?.invariantsPassed ?? 0;
    const invFailed = report?.summary?.invariantsFailed ?? 0;
    totalInvariants += invTotal;
    totalInvariantsPassed += invPassed;
    totalInvariantsFailed += invFailed;
    modelId = report?.summary?.modelId ?? report?.modelId ?? modelId;
    const packsCount = report?.summary?.evidencePacks ?? (await readJsonSafe(manifestPath))?.packs?.length ?? 0;
    const passed =
      exec.status === 0 &&
      Boolean(report?.summary?.passed) &&
      findings.length === 0 &&
      invFailed === 0;
    suiteResults.push({
      name: "scenarios",
      passed,
      exitCode: exec.status,
      durationMs: exec.durationMs,
      reportPath: join(scenDir, "real-model-gui-report.json"),
      manifestPath,
      oracleBriefPath,
      findingsCount: findings.length,
      evidencePacksCount: packsCount,
      metricSummary: `${invPassed}/${invTotal} invariants (${cfg.modelMode})`,
      errorTail: passed ? null : exec.stderrTail || exec.stdoutTail,
    });
  }

  if (cfg.suites.includes("soak")) {
    const soakDir = join(cfg.outDir, "soak");
    await mkdir(soakDir, { recursive: true });
    const soakArgs = [
      ...cfg.soakArgs,
      "--name",
      `${cfg.runId}-soak`,
      "--evidence",
      soakDir,
    ];
    if (cfg.strict) soakArgs.push("--strict");
    console.log(`[patrol] running long-task-soak (${cfg.soakMode}) -> ${soakDir}`);
    const exec = runNodeScript(SOAK_SCRIPT, soakArgs);
    const report = await readJsonSafe(join(soakDir, "soak-report.json"));
    const findings = (report?.findings ?? []).map((f) => ({ suite: "soak", ...f }));
    allFindings.push(...findings);
    const cyclesTotal = report?.config?.cycles ?? 0;
    const cyclesPassed = (report?.cycles ?? []).filter((c) => c.passed).length;
    const stab = report?.stability?.summary ?? null;
    if (stab) {
      soakMetrics = {
        mode: report?.mode ?? cfg.soakMode,
        cyclesPassed,
        cyclesTotal,
        peakHeapMb: stab.peakHeapMb ?? 0,
        heapSlopeMbPerCycle: stab.heapSlopeMbPerCycle ?? 0,
        peakRssMb: stab.peakRssMb ?? 0,
        maxFdCount: stab.maxFdCount ?? 0,
        maxActiveSockets: stab.maxActiveSockets ?? 0,
        maxStrayChildren: stab.maxStrayChildren ?? 0,
      };
    }
    if ((report?.mode ?? cfg.soakMode) === "desktop" && report?.passed) {
      desktopVerified = true;
    }
    const passed = exec.status === 0 && Boolean(report?.passed) && findings.length === 0;
    suiteResults.push({
      name: "soak",
      passed,
      exitCode: exec.status,
      durationMs: exec.durationMs,
      reportPath: join(soakDir, "soak-report.json"),
      manifestPath: null,
      oracleBriefPath: null,
      findingsCount: findings.length,
      evidencePacksCount: 0,
      metricSummary: stab
        ? `${cyclesPassed}/${cyclesTotal} cycles (${cfg.soakMode}), heap=${stab.peakHeapMb}MiB, rss=${stab.peakRssMb}MiB`
        : `${cyclesPassed}/${cyclesTotal} cycles (${cfg.soakMode})`,
      errorTail: passed ? null : exec.stderrTail || exec.stdoutTail,
    });
  }

  const secretValue = cfg.liveApiKeyEnv ? process.env[cfg.liveApiKeyEnv] : null;
  const credentialLeakCheck = await scanDirectoryForSecretLeak(cfg.outDir, secretValue);
  if (credentialLeakCheck.leaked) {
    allFindings.push({
      suite: "patrol",
      severity: "P0",
      scenario: "security",
      oracle: "credential-leak-scan",
      detail: { leakedFiles: credentialLeakCheck.leakedFiles },
    });
  }

  const findingSignatures = [...new Set(allFindings.map(findingSignature))].sort();
  const passed =
    suiteResults.length > 0 &&
    suiteResults.every((s) => s.passed) &&
    allFindings.length === 0 &&
    !credentialLeakCheck.leaked;

  const summary = {
    schemaVersion: 1,
    runId: cfg.runId,
    startedAt,
    finishedAt: new Date().toISOString(),
    durationMs: Math.round(performance.now() - patrolStart),
    outDir: cfg.outDir,
    modelMode: cfg.modelMode,
    modelId,
    notVerified: [
      ...(desktopVerified ? [] : ["desktop-shell"]),
      "mobile-remote",
      "packaged-app",
      ...(cfg.modelMode === "live" ? [] : ["real-provider"]),
    ],
    suites: suiteResults,
    soakMetrics,
    totals: {
      suitesTotal: suiteResults.length,
      suitesPassed: suiteResults.filter((s) => s.passed).length,
      invariantsTotal: totalInvariants,
      invariantsPassed: totalInvariantsPassed,
      invariantsFailed: totalInvariantsFailed,
      findingsTotal: allFindings.length,
      evidencePacksTotal: suiteResults.reduce((acc, s) => acc + (s.evidencePacksCount ?? 0), 0),
    },
    findingSignatures,
    findings: allFindings,
    credentialLeakCheck,
    passed,
    delta: null,
  };

  const baseline = cfg.baselinePath ? await readJsonSafe(cfg.baselinePath) : null;
  summary.delta = computePatrolDelta(summary, baseline);

  const summaryPath = join(cfg.outDir, "patrol-summary.json");
  const reportPath = join(cfg.outDir, "patrol-report.md");
  await writeFile(summaryPath, JSON.stringify(summary, null, 2));
  await writeFile(reportPath, renderPatrolMarkdown(summary));

  console.log(
    JSON.stringify({
      runId: summary.runId,
      passed: summary.passed,
      totals: summary.totals,
      credentialLeaked: summary.credentialLeakCheck.leaked,
      summaryPath,
      reportPath,
    }),
  );

  if (cfg.strict && !summary.passed) {
    process.exitCode = 1;
  }
}

const isDirectRun =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  await main();
}

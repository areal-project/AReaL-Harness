import { execFileSync, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync, renameSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { availableParallelism, homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { detectCapabilities } from "./agent-capabilities.mjs";
import { readTestManifest } from "./test-manifest.mjs";

// 显式会构建或改写共享 dist/ 产物的测试脚本（以及含 400ms 严格进程时序断言的 test:core-process），
// 必须在 Phase 1 串行跑完，防止与 Phase 2 只读并发测试产生 writer-reader 或 CPU 争抢竞态。
export const PHASE1_SERIAL_SCRIPTS = new Set([
  "test:worktree",
  "test:service-connection",
  "test:browser-tasks",
  "test:snapshots-native",
  "test:host-client",
  "test:ci-budget-counterexample",
  "test:regressions",
  "test:unit",
  "test:core-process",
]);

const BUILD_MUTATING_COMMAND_PATTERN = /\b(?:vp\s+(?:run|build)|vite\s+build)\b/;

function readFlagValue(argv, name) {
  const prefix = `${name}=`;
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (value.startsWith(prefix)) return value.slice(prefix.length);
    if (value === name) return argv[index + 1] ?? "";
  }
  return undefined;
}

export function parseConcurrency({
  argv = process.argv.slice(2),
  env = process.env,
  coreContracts = false,
  cpuCount = availableParallelism(),
} = {}) {
  const cliValue = readFlagValue(argv, "--concurrency");
  const envValue = !coreContracts ? env.AREAL_PORTABLE_CONCURRENCY : undefined;
  const raw =
    cliValue !== undefined
      ? cliValue
      : envValue !== undefined && envValue !== ""
        ? envValue
        : undefined;
  if (raw !== undefined) {
    const trimmed = String(raw).trim();
    if (!/^[1-9]\d*$/.test(trimmed)) {
      throw new Error(`Invalid concurrency value: ${raw}`);
    }
    return Number.parseInt(trimmed, 10);
  }
  if (coreContracts) return 1;
  return Math.min(4, Math.max(1, cpuCount));
}

export function isPhase1SerialScript(script, packageScripts = {}) {
  if (PHASE1_SERIAL_SCRIPTS.has(script)) return true;
  const command = packageScripts?.[script];
  return typeof command === "string" && BUILD_MUTATING_COMMAND_PATTERN.test(command);
}

export function partitionPortableScripts(
  selected,
  packageScripts = {},
  { coreContracts = false } = {},
) {
  if (coreContracts) {
    return { phase1: [...selected], phase2: [] };
  }
  const phase1 = [];
  const phase2 = [];
  for (const script of selected) {
    if (isPhase1SerialScript(script, packageScripts)) {
      phase1.push(script);
    } else {
      phase2.push(script);
    }
  }
  return { phase1, phase2 };
}

function killProcessGroup(child) {
  if (!child?.pid) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-child.pid, "SIGKILL");
      return;
    } catch (error) {
      if (error?.code === "ESRCH") return;
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // 进程已退出时忽略 ESRCH。
  }
}

function spawnScriptProcess({ script, cwd, env, activeChildren, isCanceled }) {
  return new Promise((resolveResult) => {
    const child = spawn("pnpm", ["run", script], {
      cwd,
      detached: process.platform !== "win32",
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;
    let exitInfo = null;
    let forceCloseTimer = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (forceCloseTimer) clearTimeout(forceCloseTimer);
      activeChildren.delete(child);
      resolveResult({
        ...result,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
      });
    };

    activeChildren.set(child, { child, script });

    if (isCanceled()) {
      killProcessGroup(child);
    }

    child.stdout?.on("data", (chunk) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk) => stderrChunks.push(chunk));

    child.once("error", (error) => {
      finish({ status: null, signal: null, error });
    });

    child.once("exit", (code, signal) => {
      exitInfo = { status: code, signal, error: null };
      if (isCanceled()) {
        killProcessGroup(child);
        forceCloseTimer = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(exitInfo);
        }, 500);
        forceCloseTimer.unref();
      }
    });

    child.once("close", (code, signal) => {
      finish(exitInfo ?? { status: code, signal, error: null });
    });
  });
}

function flushChildOutput({ stdout, stderr }) {
  if (stdout.length > 0) process.stdout.write(stdout);
  if (stderr.length > 0) process.stderr.write(stderr);
}

export async function runPortableTests(argv = process.argv.slice(2)) {
  const gui = fileURLToPath(new URL("../", import.meta.url));
  const manifest = await readTestManifest(gui);
  const packageJson = JSON.parse(await readFile(resolve(gui, "package.json"), "utf8"));
  const packageScripts = packageJson.scripts ?? {};
  const coreContracts = argv.includes("--core-contracts");
  const concurrency = parseConcurrency({ argv, env: process.env, coreContracts });
  const available = detectCapabilities({
    env: coreContracts ? process.env : { ...process.env, AREAL_CORE_BIN: undefined },
  });
  const coreAvailable = available.includes("core-binary");
  const planPath = readFlagValue(argv, "--plan");
  const plan = planPath ? JSON.parse(await readFile(planPath, "utf8")) : null;
  const item = plan?.items.find((entry) => entry.id === readFlagValue(argv, "--item"));
  if (plan && !item) throw new Error("Runner item is absent from the verification plan");

  const candidates = manifest.filter(
    (entry) =>
      entry.layer !== "e2e" &&
      entry.platforms.includes(process.platform) &&
      (coreContracts
        ? entry.requires.includes("core-binary")
        : !entry.requires.includes("core-binary") &&
          entry.script !== "test:remote-relay" &&
          entry.script !== "test:relay-service" &&
          !entry.requires.includes("macos-tools")),
  );
  const selected = item
    ? item.expectedTests[process.platform]
    : candidates.map((entry) => entry.script);
  if (
    !Array.isArray(selected) ||
    new Set(selected).size !== selected.length ||
    selected.some((script) => !candidates.some((entry) => entry.script === script))
  ) {
    throw new Error("Verification plan contains an invalid runner test set");
  }
  if (!selected.length) throw new Error(`No portable tests registered for ${process.platform}`);

  const { phase1, phase2 } = partitionPortableScripts(selected, packageScripts, { coreContracts });
  const mode = coreContracts ? "core-contracts" : "portable";
  const runId = randomUUID();
  const output = resolve(
    process.env.AREAL_PORTABLE_TEST_REPORT ??
      resolve(gui, `../../target/ci/gui/${mode}/${runId}/report.json`),
  );
  await mkdir(dirname(output), { recursive: true });

  const report = {
    schemaVersion: 1,
    planHash: plan?.planHash ?? null,
    itemId: item?.id ?? null,
    mode,
    runId,
    concurrency,
    phases: {
      phase1,
      phase2,
    },
    sourceRevision: execFileSync("git", ["rev-parse", "HEAD"], { cwd: gui }).toString().trim(),
    trackedDiffSha256: createHash("sha256")
      .update(
        execFileSync("git", ["diff", "HEAD", "--binary", "--no-ext-diff", "--no-textconv"], {
          cwd: gui,
        }),
      )
      .digest("hex"),
    ciRunId: process.env.GITHUB_RUN_ID ?? null,
    ciAttempt: process.env.GITHUB_RUN_ATTEMPT ?? null,
    coreSha256: coreAvailable
      ? createHash("sha256")
          .update(await readFile(process.env.AREAL_CORE_BIN))
          .digest("hex")
      : null,
    status: "running",
    passed: false,
    canceledBy: null,
    platform: process.platform,
    node: process.version,
    startedAt: new Date().toISOString(),
    available,
    scripts: selected,
    excluded: manifest
      .filter((entry) => entry.layer !== "e2e" && !selected.includes(entry.script))
      .map((entry) => ({
        script: entry.script,
        platformSupported: entry.platforms.includes(process.platform),
        missingRequirements: entry.requires.filter(
          (requirement) => !available.includes(requirement),
        ),
      })),
    firstFailure: null,
    reached: [],
    unreached: [...selected],
    cleanup: {
      status: "passed",
      removedDirs: [],
      errors: [],
    },
    results: [],
  };

  const started = performance.now();
  const manifestByScript = new Map(manifest.map((entry) => [entry.script, entry]));
  const resultsByScript = new Map();
  const activeChildren = new Map();
  const activeTempDirs = new Set();
  let canceledBy = null;
  let currentPhase = phase1.length > 0 ? "phase1-serial" : "phase2-parallel";
  let writeSeq = 0;
  let writeQueue = Promise.resolve();

  const syncReportState = ({ finalized = false } = {}) => {
    report.results = selected
      .filter((script) => resultsByScript.has(script))
      .map((script) => resultsByScript.get(script));
    report.reached = selected.filter((script) => {
      const entry = resultsByScript.get(script);
      return entry !== undefined && entry.status !== "blocked";
    });
    report.unreached = selected.filter((script) => {
      const entry = resultsByScript.get(script);
      return entry === undefined || entry.status === "blocked";
    });
    report.elapsedMs = Math.round(performance.now() - started);
    report.canceledBy = canceledBy;
    const allCompleted = report.results.length === selected.length;
    const allPassed =
      allCompleted &&
      report.results.every((entry) => entry.passed) &&
      report.cleanup.status === "passed";
    report.passed = !canceledBy && allPassed;
    if (canceledBy) {
      report.status = "canceled";
    } else if (!finalized && !allCompleted) {
      report.status = "running";
    } else if (report.passed) {
      report.status = "passed";
    } else if (report.results.some((entry) => entry.status === "blocked")) {
      report.status = "blocked";
    } else {
      report.status = "failed";
    }
  };

  const saveReport = () => {
    const snapshot = JSON.stringify(report, null, 2) + "\n";
    const task = writeQueue.then(async () => {
      const tempPath = `${output}.tmp.${process.pid}.${++writeSeq}`;
      try {
        await writeFile(tempPath, snapshot);
        renameSync(tempPath, output);
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => {});
        throw error;
      }
    });
    writeQueue = task.catch(() => {});
    return task;
  };

  const cleanupWorkerDir = async (dir) => {
    if (!dir || !activeTempDirs.has(dir)) return;
    activeTempDirs.delete(dir);
    try {
      await rm(dir, { recursive: true, force: true });
      report.cleanup.removedDirs.push(dir);
    } catch (error) {
      report.cleanup.errors.push({ dir, error: error?.message ?? String(error) });
      report.cleanup.status = "failed";
      process.exitCode = 1;
    }
  };

  const onSignal = (signal) => {
    if (canceledBy) return;
    canceledBy = signal;
    process.exitCode = signal === "SIGINT" ? 130 : 143;
    for (const active of activeChildren.values()) {
      killProcessGroup(active.child);
    }
  };

  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);

  const executeScript = async (script, phase) => {
    if (canceledBy) return;
    const began = performance.now();
    const missing = manifestByScript
      .get(script)
      .requires.filter((requirement) => !available.includes(requirement));

    let result;
    let workerTmpDir = null;
    try {
      if (missing.length > 0) {
        result = {
          status: null,
          signal: null,
          error: null,
          stdout: Buffer.alloc(0),
          stderr: Buffer.alloc(0),
        };
      } else {
        // 使用短前缀避免 macOS Unix socket SUN_LEN (104 字节) 限制。
        const base = process.platform === "darwin" && tmpdir().length > 32 ? "/tmp" : tmpdir();
        workerTmpDir = await mkdtemp(join(base, "ap-"));
        activeTempDirs.add(workerTmpDir);
        const childTmpDir = join(workerTmpDir, "t");
        const childScratchDir = join(workerTmpDir, "s");
        const childArealHome = join(workerTmpDir, "a");
        await Promise.all([
          mkdir(childTmpDir, { recursive: true }),
          mkdir(childScratchDir, { recursive: true }),
          mkdir(childArealHome, { recursive: true }),
        ]);

        if (canceledBy) {
          return;
        }

        const childEnv = {
          ...process.env,
          TMPDIR: childTmpDir,
          TEMP: childTmpDir,
          TMP: childTmpDir,
          AREAL_TEST_TMPDIR: childTmpDir,
          AREAL_TEST_SCRATCH_DIR: childScratchDir,
          AREAL_HOME: childArealHome,
        };
        if (!coreContracts && !manifestByScript.get(script).requires.includes("rust")) {
          const home = join(workerTmpDir, "home");
          const config = join(home, ".config");
          await mkdir(config, { recursive: true });
          // 仅复用 Playwright 下载的浏览器，配置和用户数据仍归各自的临时 HOME。
          const cache =
            process.platform === "darwin"
              ? join(homedir(), "Library/Caches")
              : process.env.XDG_CACHE_HOME || join(homedir(), ".cache");
          if (process.platform === "darwin") {
            const preferences = join(home, "Library/Preferences");
            await mkdir(preferences, { recursive: true });
            await writeFile(
              join(preferences, ".GlobalPreferences.plist"),
              '<plist version="1.0"><dict><key>AppleShowScrollBars</key><string>Always</string></dict></plist>',
            );
          }
          Object.assign(childEnv, {
            HOME: home,
            XDG_CONFIG_HOME: config,
            AREAL_CORE_BIN: "/nonexistent/areal-forbidden-in-portable-suite",
            PLAYWRIGHT_BROWSERS_PATH:
              process.env.PLAYWRIGHT_BROWSERS_PATH || join(cache, "ms-playwright"),
            ...(process.platform === "darwin" && { CFFIXED_USER_HOME: home }),
          });
          // 显式 home 会使打包启动逻辑绕过升级预检。让它使用隔离的默认目录。
          for (const key of [
            "AREAL_TEST_BIN_DIR",
            "AREAL_CORE_HOME",
            "AREAL_GUI_USER_DATA",
            "AREAL_HARNESS_HOME",
            "AREAL_HARNESS_SERVICE_HOME",
            "AREAL_CORE_USER_HOME",
          ])
            delete childEnv[key];
        }
        if (phase === "phase2-parallel" && concurrency > 1) {
          childEnv.NODE_TEST_CONCURRENCY = "1";
        } else {
          delete childEnv.NODE_TEST_CONCURRENCY;
        }

        result = await spawnScriptProcess({
          script,
          cwd: gui,
          env: childEnv,
          activeChildren,
          isCanceled: () => canceledBy !== null,
        });
        flushChildOutput(result);
      }
    } finally {
      await cleanupWorkerDir(workerTmpDir);
    }

    const canceled =
      canceledBy !== null &&
      (result.status !== 0 || result.signal !== null || Boolean(result.error));
    const passed = !missing.length && !canceled && result.status === 0 && !result.error;
    const entry = {
      script,
      phase,
      passed,
      status: missing.length ? "blocked" : canceled ? "canceled" : passed ? "passed" : "failed",
      missingRequirements: missing,
      exitCode: result.status,
      signal: result.signal ?? (canceled ? canceledBy : null),
      error: result.error?.message,
      elapsedMs: Math.round(performance.now() - began),
    };
    resultsByScript.set(script, entry);
    if (!passed && report.firstFailure === null) {
      report.firstFailure = {
        script: entry.script,
        phase: entry.phase,
        status: entry.status,
        exitCode: entry.exitCode,
        signal: entry.signal,
        error: entry.error ?? null,
        missingRequirements: entry.missingRequirements,
      };
    }
    if (!passed && !canceled) {
      process.exitCode = 1;
    }
    syncReportState();
    await saveReport();
  };

  try {
    syncReportState();
    await saveReport();
    console.log(JSON.stringify(report));

    // Phase 1: 严格串行执行所有构建/改写共享产物的测试脚本，必须 100% 完成后才进入 Phase 2。
    currentPhase = "phase1-serial";
    for (const script of phase1) {
      if (canceledBy) break;
      await executeScript(script, "phase1-serial");
    }

    // Phase 2: 仅在 Phase 1 全部结束后，针对冻结的 dist/ 并发执行只读测试池。
    // 按脚本命令中的测试文件数量降序派发（LPT），减少尾部慢脚本拖尾；report.results 仍严格按 selected 排序。
    if (!canceledBy && phase2.length > 0) {
      currentPhase = "phase2-parallel";
      const weightOf = (script) => {
        const command = packageScripts[script];
        if (typeof command !== "string") return 1;
        return Math.max(1, (command.match(/scripts\/[\w./*-]+\.(?:[cm]?js|ts)\b/g) ?? []).length);
      };
      const phase2Queue = phase2
        .map((script, order) => ({ script, order, weight: weightOf(script) }))
        .sort((left, right) => right.weight - left.weight || left.order - right.order)
        .map((entry) => entry.script);
      const workerCount = Math.min(concurrency, phase2Queue.length);
      let nextIndex = 0;
      const runWorker = async () => {
        while (!canceledBy) {
          const index = nextIndex++;
          if (index >= phase2Queue.length) break;
          await executeScript(phase2Queue[index], "phase2-parallel");
        }
      };
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
    }
  } finally {
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    for (const dir of activeTempDirs) {
      await cleanupWorkerDir(dir);
    }
    if (canceledBy && report.firstFailure === null) {
      report.firstFailure = {
        script: selected.find((script) => !resultsByScript.has(script)) ?? null,
        phase: currentPhase,
        status: "canceled",
        exitCode: null,
        signal: canceledBy,
        error: `Canceled by ${canceledBy}`,
        missingRequirements: [],
      };
    }
    syncReportState({ finalized: true });
    if (!report.passed && !process.exitCode) {
      process.exitCode = 1;
    }
    await saveReport();
  }

  console.log(
    JSON.stringify({ report: output, passed: report.passed, elapsedMs: report.elapsedMs }),
  );
  return { report, output };
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMainModule()) {
  await runPortableTests();
}

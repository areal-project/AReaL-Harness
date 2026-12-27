import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, constants } from "node:fs";
import { access, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { resolveTestBrowserExecutable } from "../test-browser-launch.mjs";
import { coreBin, gui, playwright } from "../journey-fixture.mjs";
import { makeFixtureDirectoriesWritable, readFixtureHost } from "../../application-cleanup.mjs";
import {
  scenarioHandles,
  settle,
  validCleanup,
  type CleanupEvidence,
  type HostGeneration,
} from "./cleanup.mts";

import { validatePlan, type Plan, type Failure, type Observation } from "./plan.mts";

const mac = process.platform === "darwin";
const browser =
  resolveTestBrowserExecutable().executablePath ||
  (existsSync(playwright.chromium.executablePath())
    ? playwright.chromium.executablePath()
    : undefined) ||
  (mac ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "/usr/bin/google-chrome");
const path = [
  dirname(process.execPath),
  "/usr/bin",
  "/bin",
  "/usr/sbin",
  "/sbin",
  "/usr/local/bin",
  "/opt/homebrew/bin",
].join(":");

// 将隔离施加到整个子树，涵盖 Playwright、CLI 与 setsid 后的 Host。
export const linuxIsolation = [
  "/usr/bin/bwrap",
  "--dev-bind",
  "/",
  "/",
  "--unshare-user",
  "--unshare-net",
  "--die-with-parent",
  "--",
];
const isolation = mac
  ? [
      "/usr/bin/sandbox-exec",
      "-p",
      `
(version 1)
(allow default)
(deny network-outbound (remote ip "*:*"))
(allow network-outbound (remote ip "localhost:*"))
(deny mach-lookup (global-name "com.apple.securityd") (global-name "com.apple.securityd.xpc"))
`,
    ]
  : linuxIsolation;

export async function preflight(name?: string) {
  assert(process.getuid?.() !== 0, "unprivileged-user-required");
  const directory = dirname(coreBin);
  const files = [
    ["core-binary", coreBin],
    ["browser", browser],
    [mac ? "loopback-isolation" : "bwrap", isolation[0]],
    ...[
      "areal-runtime",
      "areal-runtime-fs",
      ...(mac ? ["shells/bash"] : ["areal-runtime-reaper"]),
    ].map((name) => [name, join(directory, name)]),
  ];
  for (const [name, file] of files) {
    await access(file, constants.X_OK).catch(() => {
      throw Error("missing-" + name);
    });
  }
  for (const name of ["git", "python3"]) {
    try {
      execFileSync(name, ["--version"], { env: { PATH: path }, stdio: "ignore", timeout: 5000 });
    } catch {
      throw Error("missing-" + name);
    }
  }
  try {
    execFileSync(
      isolation[0],
      [
        ...isolation.slice(1),
        process.execPath,
        "-e",
        'const server=require("node:net").createServer(); server.listen(0,"127.0.0.1",()=>server.close())',
      ],
      {
        env: { PATH: path },
        stdio: "ignore",
        timeout: 5000,
      },
    );
  } catch {
    throw Error(mac ? "missing-loopback-isolation" : "missing-bwrap");
  }
  await access(join(gui, "renderer/dist/index.html")).catch(() => {
    throw Error("missing-gui-build");
  });
  if (name === "loopback-dead-page") {
    for (const module of ["modeBPages", "modeBPolicy"]) {
      await access(join(gui, "../../packages/browser-automation/dist", module + ".cjs")).catch(
        () => {
          throw Error("missing-browser-pages");
        },
      );
    }
  }
}

export function environment(root: string, negative = false) {
  const home = join(root, "web/home");
  return {
    PATH: path,
    LANG: "en_US.UTF-8",
    HOME: home,
    TMPDIR: join(root, "tmp"),
    XDG_CONFIG_HOME: join(home, "config"),
    XDG_CACHE_HOME: join(home, "cache"),
    XDG_DATA_HOME: join(home, "data"),
    XDG_STATE_HOME: join(home, "state"),
    XDG_RUNTIME_DIR: join(root, "run"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    AREAL_CORE_BIN: resolve(coreBin),
    AREAL_CHROMIUM: resolve(browser),
    AREAL_HARNESS_SERVICE_HOME: join(root, "web/registry"),
    AREAL_CORE_HOME: join(root, "web/core"),
    AREAL_CORE_USER_HOME: home,
    AREAL_HARNESS_HOME: join(root, "web/runtime"),
    AREAL_GUI_USER_DATA: join(root, "web/electron"),
    ...(negative
      ? { AREAL_COCKPIT: "1", AREAL_TEST_COCKPIT: "1", VITE_COCKPIT: "1", NODE_ENV: "test" }
      : {}),
  };
}

export type Result = {
  stage: string;
  cleanup: CleanupEvidence;
  passed: boolean;
  browserVersion?: string;
  step?: string;
  failure?: Failure;
  events?: Observation[];
  stats?: {
    dispatches: number;
    hits: number;
    reads: number;
    withheld: number;
    redispatches: number;
    invalid: boolean;
  };
  requests?: { attempt: number; ordinal: number; closed: boolean; finished: boolean }[];
  pid?: number;
  browserPid?: number;
  port?: number;
};

export function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

// 只回收本次 IPC 登记且仍使用私有用户目录的浏览器，避免 PID 复用误伤。
async function settleBrowser(pid: number, tmp: string) {
  if (!alive(pid)) return;
  try {
    const command = execFileSync("/bin/ps", ["-ww", "-p", String(pid), "-o", "command="], {
      encoding: "utf8",
      timeout: 3000,
    });
    assert(command.includes("--user-data-dir=" + tmp + "/"));
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (alive(pid)) throw error;
  }
  const end = Date.now() + 5000;
  while (alive(pid) && Date.now() < end) await pause(25);
  assert(!alive(pid));
}

export async function attempt(
  kind: "boot" | "partial" | "interrupt" | "watchdog" | Plan,
  signal?: AbortSignal,
  ordinal = 1,
) {
  const plan = typeof kind === "object" ? validatePlan(kind) : undefined;
  const root = await mkdtemp(join(await realpath("/tmp"), "ck-"));
  const env = environment(root, kind === "boot");
  let result: Result = {
    stage: "worker",
    passed: false,
    cleanup: { completed: [], failures: [], status: "failed" },
  };
  let interrupted = false;
  let browserPid: number | undefined;
  let workerPid: number | undefined;
  let crashed: HostGeneration | undefined;
  try {
    for (const dir of [env.HOME, env.TMPDIR, env.XDG_RUNTIME_DIR])
      await mkdir(dir, { recursive: true, mode: 0o700 });
    const entry = fileURLToPath(new URL("worker.mts", import.meta.url));
    const child = spawn(
      isolation[0],
      [
        ...isolation.slice(1),
        process.execPath,
        entry,
        typeof kind === "string" ? kind : "scenario",
        String(ordinal),
      ],
      {
        cwd: root,
        detached: !mac,
        env,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      },
    );

    // Linux 下 child.pid 属于 bwrap 监控进程。等已安装信号处理器的 Node 经 IPC 上报自身 PID。
    const interrupt = () => {
      interrupted = true;
      if (workerPid && child.connected) {
        try {
          process.kill(workerPid, "SIGTERM");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH")
            result.cleanup.failures.push("signal");
        }
      }
    };
    const deadline = setTimeout(interrupt, 150000);
    const force = setTimeout(() => child.kill("SIGKILL"), 210000);
    signal?.addEventListener("abort", interrupt);
    if (signal?.aborted) interrupt();
    try {
      child.on("message", (message) => {
        if (message === "ready" && kind === "interrupt") interrupt();
        if (!message || typeof message !== "object") return;
        if (
          "workerPid" in message &&
          typeof message.workerPid === "number" &&
          message.workerPid > 1
        ) {
          workerPid = message.workerPid;
          if (interrupted) interrupt();
        } else if (
          "browserPid" in message &&
          typeof message.browserPid === "number" &&
          message.browserPid > 1
        ) {
          browserPid = message.browserPid;
          if (kind === "watchdog") {
            process.kill(browserPid, "SIGSTOP");
            child.kill("SIGKILL");
          }
        } else if (plan?.case === "host-restart-retirement" && "crashed" in message) {
          crashed = message.crashed as HostGeneration;
        } else if ("cleanup" in message) result = message as Result;
      });
      const code = await new Promise<number | null>((done, fail) => {
        child.once("error", fail);
        child.once("close", done);
        if (plan) child.send(plan, () => {});
      });
      if (code !== 0 || interrupted) result.passed = false;
    } finally {
      clearTimeout(deadline);
      clearTimeout(force);
      signal?.removeEventListener("abort", interrupt);
    }
  } catch {
    result.cleanup.failures.push("worker");
  } finally {
    const evidence = result.cleanup;
    if (browserPid) {
      result.browserPid = browserPid;
      try {
        await settleBrowser(browserPid, env.TMPDIR);
      } catch {
        evidence.failures.push("browser-exit");
      }
    } else if (evidence.completed.includes("browser")) evidence.failures.push("browser-pid");
    const allowCrash = !!crashed && !result.passed;
    if (!evidence.receipt && !(allowCrash && evidence.crashExit)) {
      evidence.failures.push("missing-receipt");
      try {
        const host = await readFixtureHost(env);
        if (host || crashed) await settle(env, evidence, host, crashed);
      } catch {
        evidence.failures.push("fallback-stop");
      }
    }
    if (
      !evidence.failures.includes("browser-exit") &&
      (evidence.locksReleased || !existsSync(join(env.AREAL_HARNESS_SERVICE_HOME, "host.lock")))
    ) {
      try {
        await makeFixtureDirectoriesWritable(root);
        await rm(root, { recursive: true, maxRetries: 3 });
        evidence.removed = !existsSync(root);
      } catch {
        evidence.failures.push("scratch");
      }
    }
    const required = plan
      ? scenarioHandles
      : [...(kind === "partial" ? [] : ["context", "browser"]), "source", "host", "provider"];
    evidence.status = validCleanup(evidence, required, allowCrash) ? "passed" : "failed";
    if (evidence.status === "failed") result.passed = false;
  }
  return { ...result, root };
}

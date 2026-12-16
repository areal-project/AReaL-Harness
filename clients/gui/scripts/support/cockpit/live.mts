import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, constants } from "node:fs";
import { access, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { coreBin, gui, playwright } from "../journey-fixture.mjs";
import { makeFixtureDirectoriesWritable, readFixtureHost } from "../../application-cleanup.mjs";
import { scenarioHandles, settle, validCleanup, type CleanupEvidence } from "./cleanup.mts";

import { validatePlan, type Plan, type Failure, type Observation } from "./plan.mts";

const mac = process.platform === "darwin";
const browser =
  process.env.AREAL_CHROMIUM ||
  process.env.AREAL_GUI_TEST_BROWSER ||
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
  : [
      "/usr/bin/unshare",
      "--user",
      "--map-current-user",
      "--net",
      "python3",
      "-I",
      "-c",
      `
import socket, fcntl, struct, os, sys
with socket.socket() as s:
    fcntl.ioctl(s, 0x8914, struct.pack("16sH22x", b"lo", 1))
os.execv(sys.argv[1],sys.argv[1:])`,
    ];

export async function preflight() {
  assert(process.getuid?.() !== 0, "unprivileged-user-required");
  const directory = dirname(coreBin);
  const files = [
    ["core-binary", coreBin],
    ["browser", browser],
    ["loopback-isolation", isolation[0]],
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
    execFileSync(isolation[0], [...isolation.slice(1), "/usr/bin/true"], {
      env: { PATH: path },
      stdio: "ignore",
      timeout: 5000,
    });
  } catch {
    throw Error("missing-loopback-isolation");
  }
  await access(join(gui, "renderer/dist/index.html")).catch(() => {
    throw Error("missing-gui-build");
  });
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
    mutationReply: boolean;
    invalid: boolean;
  };
  requests?: { attempt: number; ordinal: number; closed: boolean; finished: boolean }[];
  pid?: number;
  port?: number;
};

export async function attempt(
  kind: "boot" | "partial" | "interrupt" | Plan,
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
        env,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      },
    );

    const interrupt = () => {
      interrupted = true;
      child.kill("SIGTERM");
    };
    const deadline = setTimeout(interrupt, 150000);
    const force = setTimeout(() => child.kill("SIGKILL"), 210000);
    signal?.addEventListener("abort", interrupt);
    if (signal?.aborted) interrupt();
    try {
      child.on("message", (message) => {
        if (message === "ready" && kind === "interrupt") interrupt();
        else if (typeof message === "object" && message && "cleanup" in message)
          result = message as Result;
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
    if (!evidence.receipt) {
      evidence.failures.push("missing-receipt");
      try {
        const host = await readFixtureHost(env);
        if (host) await settle(env, evidence, host);
      } catch {
        evidence.failures.push("fallback-stop");
      }
    }
    if (evidence.locksReleased || !existsSync(join(env.AREAL_HARNESS_SERVICE_HOME, "host.lock"))) {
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
    evidence.status = validCleanup(evidence, required) ? "passed" : "failed";
    if (evidence.status === "failed") result.passed = false;
  }
  return { ...result, root };
}

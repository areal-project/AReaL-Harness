import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import {
  assertApplicationStopped,
  readFixtureHost,
  settleFixtureHostAfterQuit,
} from "../../application-cleanup.mjs";
import { coreBin } from "../journey-fixture.mjs";

export type HostGeneration = { pid: number; hostId: string; generation: string };

export type CleanupEvidence = {
  completed: string[];
  failures: string[];
  receipt?: "completed";
  crashExit?: true;
  processesExited?: boolean;
  locksReleased?: number;
  removed?: boolean;
  status: "passed" | "failed";
};

export function validCleanup(evidence: CleanupEvidence, required: string[], allowCrash = false) {
  return (
    evidence.failures?.length === 0 &&
    evidence.completed?.length === required.length &&
    required.every((name, index) => evidence.completed[index] === name) &&
    (evidence.receipt === "completed" || (allowCrash && evidence.crashExit === true)) &&
    evidence.processesExited &&
    (evidence.locksReleased ?? 0) > 0 &&
    evidence.removed === true
  );
}

export const scenarioHandles = [
  "context",
  "router",
  "streams",
  "browser",
  "source",
  "host",
  "provider",
];

export function cleanScenario(evidence: CleanupEvidence, allowCrash = false) {
  return evidence?.status === "passed" && validCleanup(evidence, scenarioHandles, allowCrash);
}

export async function settle(
  env: NodeJS.ProcessEnv,
  evidence: CleanupEvidence,
  original?: HostGeneration,
  crashed?: HostGeneration,
) {
  const host = original ?? (await readFixtureHost(env));
  if (
    crashed &&
    (!host ||
      (host.pid === crashed.pid &&
        host.hostId === crashed.hostId &&
        host.generation === crashed.generation))
  ) {
    // 强杀的本代无法产生正常停止回执。等待生命周期管道关闭后逐个核验项目进程和锁。
    await assertApplicationStopped(coreBin, env, { hostPid: crashed.pid });
    evidence.processesExited = true;
    evidence.locksReleased = releasedLocks(env);
    evidence.crashExit = true;
    return;
  }
  assert(host);
  const receipt = await settleFixtureHostAfterQuit(coreBin, env, env.HOME, {
    host,
    pid: undefined,
  });
  assert(
    receipt?.state === "completed" &&
      receipt.hostId === host.hostId &&
      receipt.generation === host.generation,
  );
  evidence.receipt = receipt.state;
  evidence.processesExited = true;
  evidence.locksReleased = releasedLocks(env);
}
export function releasedLocks(env: NodeJS.ProcessEnv, hostOnly = false) {
  const lock = join(env.AREAL_HARNESS_SERVICE_HOME!, "host.lock");
  // Rust 的独占锁退出后文件仍在。用非阻塞 flock 验证本代所有锁。
  return Number(
    execFileSync(
      "python3",
      [
        "-I",
        "-c",
        `
import fcntl, os, sys
paths = {sys.argv[1]}
for root, dirs, files in os.walk(sys.argv[2]) if len(sys.argv)>2 else []:
    paths.update(os.path.join(root, name) for name in files if name in ("service.lock","owner.lock"))
for path in paths:
    fd = os.open(path, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK)
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    os.close(fd)
print(len(paths))`,
        lock,
        ...(hostOnly ? [] : [join(env.HOME!, "../..")]),
      ],
      { env, timeout: 5000, encoding: "utf8" },
    ),
  );
}

export function contextCloser(context: { close(): Promise<void> }) {
  let closing: Promise<void> | undefined;
  return () => (closing ??= context.close());
}

export function cleanupStack() {
  const evidence: CleanupEvidence = { completed: [], failures: [], status: "failed" };
  const handles: { name: string; close: () => unknown }[] = [];
  return {
    evidence,
    defer(name: string, close: () => unknown) {
      handles.push({ name, close });
    },
    get complete() {
      return (
        evidence.failures.length === 0 &&
        evidence.completed.length === handles.length &&
        handles.every(({ name }, index) => evidence.completed.at(-1 - index) === name)
      );
    },
    async close() {
      for (const handle of handles.toReversed()) {
        try {
          await handle.close();
          evidence.completed.push(handle.name);
        } catch {
          evidence.failures.push(handle.name);
        }
      }
    },
  };
}

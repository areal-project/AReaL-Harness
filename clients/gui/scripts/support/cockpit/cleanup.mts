import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { readFixtureHost, settleFixtureHostAfterQuit } from "../../application-cleanup.mjs";
import { coreBin } from "../journey-fixture.mjs";

export type CleanupEvidence = {
  completed: string[];
  failures: string[];
  receipt?: "completed";
  processesExited?: boolean;
  locksReleased?: number;
  removed?: boolean;
  status: "passed" | "failed";
};

export function validCleanup(evidence: CleanupEvidence, required: string[]) {
  return (
    evidence.failures?.length === 0 &&
    evidence.completed?.length === required.length &&
    required.every((name, index) => evidence.completed[index] === name) &&
    evidence.receipt === "completed" &&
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

export function cleanScenario(evidence: CleanupEvidence) {
  return evidence?.status === "passed" && validCleanup(evidence, scenarioHandles);
}

export async function settle(
  env: NodeJS.ProcessEnv,
  evidence: CleanupEvidence,
  original?: Awaited<ReturnType<typeof readFixtureHost>>,
) {
  const host = original ?? (await readFixtureHost(env));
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
    async close() {
      for (const handle of handles.reverse()) {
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

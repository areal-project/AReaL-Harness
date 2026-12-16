import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { coreBin, gui } from "../journey-fixture.mjs";
import { attempt, environment, linuxIsolation, preflight } from "./live.mts";
import { cleanupStack, contextCloser, validCleanup } from "./cleanup.mts";
import { checkRelease, exclude, inspectPackages } from "./release.mts";

test("production module graph, renderer bytes and available desktop resources", async (t) => {
  t.diagnostic(JSON.stringify(await checkRelease()));
  for (const marker of ["support/cockpit/live.mts", "lost-send-stream", "AREAL_SYNTHETIC_ANSWER"])
    assert.throws(() => exclude(marker));
});

test("desktop gate scans the archive and its sibling resources", async () => {
  const root = await mkdtemp("/tmp/ck-archive-");
  try {
    const archive = join(root, "app.asar");
    await writeFile(archive, "x".repeat(65534) + "cockpit");
    await assert.rejects(inspectPackages(root), /production-cockpit-exposure/);
    const prefix = join(gui, "../..") + "/";
    await writeFile(
      archive,
      "x".repeat(65536 - Buffer.byteLength(prefix) + 3) + prefix + "core/host",
    );
    assert.equal(await inspectPackages(root), 1);
    await writeFile(archive, prefix + "clients/gui/scripts/support/cockpit/router.mts");
    await assert.rejects(inspectPackages(root), /production-cockpit-exposure/);
    await copyFile(coreBin, archive);
    assert.equal(await inspectPackages(root), 1);
    await writeFile(join(root, "fixture.js"), "AREAL_SYNTHETIC_DELTA");
    await assert.rejects(inspectPackages(root), /production-cockpit-exposure/);
  } finally {
    await rm(root, { recursive: true });
  }
});

test("isolated homes and fail-closed cleanup", async () => {
  const env = environment("/tmp/sample");
  for (const key of [
    "SSH_AUTH_SOCK",
    "OPENAI_API_KEY",
    "HTTPS_PROXY",
    "GIT_ASKPASS",
    "NODE_OPTIONS",
  ])
    assert(!Object.hasOwn(env, key));
  for (const [key, value] of Object.entries(env))
    if (/HOME|USER_DATA|XDG_|TMPDIR/.test(key)) assert(value.startsWith("/tmp/sample/"));
  const stack = cleanupStack();
  stack.defer("first", () => {});
  stack.defer("last", () => {
    throw Error();
  });
  await stack.close();
  assert.deepEqual(stack.evidence.completed, ["first"]);
  assert.deepEqual(stack.evidence.failures, ["last"]);
  assert(!validCleanup(stack.evidence, ["first"]));
});

function check(result: Awaited<ReturnType<typeof attempt>>, stage: string) {
  assert.equal(result.stage, stage);
  assert.equal(result.passed, stage === "done");
  assert(!existsSync(result.root));
  assert(result.pid && result.port);
  assert.throws(() => process.kill(result.pid!, 0), { code: "ESRCH" });
  if (stage !== "browser") {
    assert(result.browserPid);
    assert.throws(() => process.kill(result.browserPid!, 0), { code: "ESRCH" });
  }
  assert.equal(result.cleanup.status, "passed");
  assert.deepEqual(result.cleanup.completed, [
    ...(stage === "browser" ? [] : ["context", "browser"]),
    "source",
    "host",
    "provider",
  ]);
  for (const key of ["receipt", "processesExited", "locksReleased", "removed"]) {
    assert(!validCleanup({ ...result.cleanup, [key]: undefined }, result.cleanup.completed));
  }
}

test("two concurrent isolated Hosts and production negative launches", async () => {
  await preflight();
  const [a, b] = await Promise.all([attempt("boot"), attempt("boot")]);
  check(a, "done");
  check(b, "done");
  for (const key of ["pid", "port", "root"] as const) assert.notEqual(a[key], b[key]);
});

test("missing executable after source publication", async () =>
  check(await attempt("partial"), "browser"));
test("SIGTERM during authenticated live session", async () =>
  check(await attempt("interrupt"), "interrupted"));

test("abort and teardown await the same context close", async () => {
  const pending = Promise.withResolvers<void>();
  let calls = 0;
  const close = contextCloser({
    close() {
      calls++;
      return pending.promise;
    },
  });
  const stack = cleanupStack();
  stack.defer("context", close);
  const first = close();
  const done = stack.close();
  assert.equal(close(), first);
  assert.equal(calls, 1);
  assert.deepEqual(stack.evidence.completed, []);
  pending.resolve();
  await done;
  assert.deepEqual(stack.evidence.completed, ["context"]);
});

test("Linux uses the CI AppArmor-approved loopback namespace", () => {
  assert.deepEqual(linuxIsolation, [
    "/usr/bin/bwrap",
    "--dev-bind",
    "/",
    "/",
    "--unshare-user",
    "--unshare-net",
    "--die-with-parent",
    "--",
  ]);
});

test("watchdog reaps the stopped detached Chromium before deleting scratch", async () => {
  const result = await attempt("watchdog");
  assert(!result.passed);
  assert(result.browserPid);
  assert.throws(() => process.kill(result.browserPid!, 0), { code: "ESRCH" });
  assert.equal(result.cleanup.status, "failed");
  assert.equal(result.cleanup.receipt, "completed");
  assert(result.cleanup.processesExited && result.cleanup.locksReleased);
  assert(result.cleanup.removed && !existsSync(result.root));
});

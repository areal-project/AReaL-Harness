import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test } from "node:test";
import { attempt, environment, preflight } from "./live.mts";
import { cleanupStack, validCleanup } from "./cleanup.mts";
import { checkRelease, exclude } from "./release.mts";

test("production module graph, renderer bytes and available desktop resources", async (t) => {
  t.diagnostic(JSON.stringify(await checkRelease()));
  for (const marker of ["support/cockpit/live.mts", "lost-send-stream", "AREAL_SYNTHETIC_ANSWER"])
    assert.throws(() => exclude(marker));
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

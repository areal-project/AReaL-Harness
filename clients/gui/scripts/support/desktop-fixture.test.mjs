import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { readNativeState } from "./host-observation.mts";
import { desktopBridge, until } from "./desktop-fixture.mjs";

test("until returns the first accepted observation and reports the last one on timeout", async () => {
  let reads = 0;
  assert.equal(await until(async () => ++reads >= 3 && reads, "third read", { interval: 1 }), 3);
  await assert.rejects(
    until(async () => ({ state: "pending" }), "never", {
      timeout: 5,
      interval: 1,
      accept: (value) => value.state === "done",
    }),
    /Timeout: never\. Last observation \{"state":"pending"\}/,
  );
  await assert.rejects(
    until(async () => true, "aborted", {
      abort: () => {
        throw new Error("model failed");
      },
    }),
    /model failed/,
  );
});

test("until bounds a stalled read and safely observes a late rejection", async () => {
  let rejectRead;
  const read = new Promise((_resolve, reject) => {
    rejectRead = reject;
  });
  let guard;
  try {
    await assert.rejects(
      Promise.race([
        until(() => read, "stalled read", { timeout: 20 }),
        new Promise((_, reject) => {
          guard = setTimeout(() => reject(new Error("deadline did not fire")), 500);
        }),
      ]),
      /Timeout: stalled read/,
    );
    rejectRead(new Error("late read failure"));
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    clearTimeout(guard);
  }
});

test("until clears its deadline timer when an observation succeeds", async () => {
  const originalSet = globalThis.setTimeout;
  const originalClear = globalThis.clearTimeout;
  const timers = new Set();
  globalThis.setTimeout = (...args) => {
    const timer = originalSet(...args);
    timers.add(timer);
    return timer;
  };
  globalThis.clearTimeout = (timer) => {
    timers.delete(timer);
    return originalClear(timer);
  };
  try {
    assert.equal(await until(async () => "ready", "ready", { timeout: 1000 }), "ready");
    assert.equal(timers.size, 0);
  } finally {
    globalThis.setTimeout = originalSet;
    globalThis.clearTimeout = originalClear;
    for (const timer of timers) originalClear(timer);
  }
});

test("desktop bridge follows the current page and rejects failed commands", async () => {
  function pageFor(observer, shell) {
    return {
      evaluate: async (fn, args) =>
        runInNewContext(`(${fn})(args)`, {
          [Symbol.for("areal.host.read")]: observer,
          window: { arealDesktop: shell },
          args,
        }),
    };
  }
  let page = pageFor({
    snapshot: () => ({ connection: { state: "ready" } }),
    call(name, params) {
      if (name === "providers") return params.operation;
      throw new Error("Host rejected the command");
    },
  });
  const bridge = desktopBridge(() => page);
  assert.equal((await bridge.state()).connection.state, "ready");
  assert.equal(await bridge.call("providers", { operation: "list" }), "list");
  await assert.rejects(bridge.call("manage", {}), /Host rejected the command/);
  page = pageFor({ snapshot: () => ({ connection: { state: "restarted" } }) });
  assert.deepEqual(await bridge.untilState((s) => s.connection.state === "restarted", "new page"), {
    connection: { state: "restarted" },
  });
  page = pageFor(undefined, {
    nativeState: () => ({ connection: { state: "unavailable" } }),
    snapshot: () => ({ connection: { state: "ready" } }),
    command: () => ({ ok: true, value: "unexpected fallback" }),
  });
  assert.equal((await readNativeState(page)).connection.state, "unavailable");
  await assert.rejects(bridge.state(), /snapshot/);
  await assert.rejects(bridge.call("providers", { operation: "list" }), /call/);
});

test("deadline bounds a stalled predicate with deterministic time", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const waiting = until(() => ({ status: "completed" }), "projection predicate", {
    timeout: 100,
    accept: () => new Promise(() => {}),
  });
  const rejected = assert.rejects(waiting, /Timeout: projection predicate/);
  for (let i = 0; i < 8; i++) await Promise.resolve();
  t.mock.timers.tick(100);
  await rejected;
});

test("failure observation retains terminal turns and identity without payloads", async () => {
  const { observationSummary } = await import("./desktop-fixture.mjs");
  const result = observationSummary({
    projects: [
      {
        id: "project",
        core: { serviceGeneration: "generation", token: "secret" },
        pending: [{ method: "thread/read", params: { token: "secret" } }],
        state: {
          connected: true,
          threads: {
            original: {
              executionCore: { serviceGeneration: "execution" },
              turns: [{ id: "turn", status: "completed", text: "secret" }],
            },
          },
          queues: { original: { paused: false, items: [{ status: "pending", text: "secret" }] } },
        },
      },
    ],
  });
  assert.deepEqual(result[0].threads, [
    {
      threadId: "original",
      serviceGeneration: "execution",
      turns: [{ id: "turn", status: "completed" }],
    },
  ]);
  assert.deepEqual(result[0].pending, ["thread/read"]);
  assert.equal(JSON.stringify(result).includes("secret"), false);
});

test("failure capture preserves the original error when observation and screenshot fail", async () => {
  const { captureSmokeFailure } = await import("../smoke-navigation.mjs");
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = await mkdtemp(join(tmpdir(), "failure-evidence-"));
  try {
    const page = {
      evaluate: async () => {
        throw Error("disconnected");
      },
      screenshot: async () => {
        throw Error("closed");
      },
    };
    assert.deepEqual(await captureSmokeFailure(page, directory, Error("original assertion")), [
      "failure-state.json",
    ]);
    const result = JSON.parse(await readFile(join(directory, "failure-state.json"), "utf8"));
    assert.match(result.error, /original assertion/);
    assert.equal(result.observationCaptureError, "disconnected");
    assert.equal(result.screenshotError, "closed");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("failure capture bounds a stalled projection and retains the original failure", async (t) => {
  const { captureSmokeFailure } = await import("../smoke-navigation.mjs");
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const directory = await mkdtemp(join(tmpdir(), "failure-evidence-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const page = {
    evaluate: () => (++calls === 1 ? Promise.resolve({}) : new Promise(() => {})),
    screenshot: () => Promise.reject(Error("closed")),
  };
  const capture = captureSmokeFailure(page, directory, Error("original idle timeout"));
  while (calls < 2) await Promise.resolve();
  t.mock.timers.tick(10000);
  await capture;
  const result = JSON.parse(await readFile(join(directory, "failure-state.json"), "utf8"));
  assert.match(result.error, /original idle timeout/);
  assert.match(
    result.observationCaptureError,
    /failure projection capture timed out after 10000ms/,
  );
});

test("private fixture directories are created under umask 022 and checked on reuse", async (t) => {
  const { mkdtemp, rm, stat, chmod, writeFile, readFile, symlink } =
    await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { preparePrivateFixtureDirectories } = await import("./desktop-fixture.mjs");
  const root = await mkdtemp(join(tmpdir(), "private-fixture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const core = join(root, "nested", "core");
  const mask = process.umask(0o022);
  try {
    await preparePrivateFixtureDirectories(root, [core]);
  } finally {
    process.umask(mask);
  }
  assert.equal((await stat(core)).mode & 0o777, 0o700);
  await writeFile(join(core, "history"), "preserved");
  await preparePrivateFixtureDirectories(root, [core]);
  await chmod(core, 0o755);
  await assert.rejects(preparePrivateFixtureDirectories(root, [core]), /expected 700, got 755/);
  assert.equal(await readFile(join(core, "history"), "utf8"), "preserved");
  assert.equal((await stat(core)).mode & 0o777, 0o755);
  await symlink(core, join(root, "alias"));
  await assert.rejects(
    preparePrivateFixtureDirectories(root, [join(root, "alias", "child")]),
    /real directory/,
  );
  await assert.rejects(
    preparePrivateFixtureDirectories(root, [join(root, "..", "outside")]),
    /outside fixture root/,
  );
});

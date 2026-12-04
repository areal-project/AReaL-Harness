"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { join, resolve } = require("node:path");
const { readFile, writeFile, mkdir, access, rm, symlink, chmod } = require("node:fs/promises");
const { execFileSync } = require("node:child_process");
const { createHash, randomUUID } = require("node:crypto");
const { tmpdir } = require("node:os");
const { setTimeout: delay } = require("node:timers/promises");
const { trackedMkdtemp } = require("./support/host-cleanup.cjs");
const { HostClient } = require("../packages/client/node/host-client.cjs");
const {
  ensureDesktopHost,
  desktopBuildIdentity,
  isSettledRefusal,
  readPrivateJson,
  readActiveBuildRecord,
  readPersistedStopRecord,
  MAX_PRIVATE_JSON_BYTES,
  readCleanGenerationStop,
  inspectOfflineDesktopHandoff,
  clearOfflineDesktopHandoff,
} = require("../packages/client/node/desktop-upgrade.cjs");
const binary = resolve(process.env.AREAL_CORE_BIN || "../../target/debug/areal");

test("packaged build identity uses its sealed manifest without reading source trees", async () => {
  const home = await trackedMkdtemp(join(tmpdir(), "areal-build-identity-"));
  const manifest = join(home, "desktop-build.json");
  const core = join(home, "areal");
  const runtime = join(home, "areal-runtime");
  await writeFile(core, "core executable");
  await writeFile(runtime, "original runtime");
  await writeFile(manifest, JSON.stringify({ version: 1, identity: "a".repeat(64) }));
  const first = await desktopBuildIdentity(core, [join(home, "absent")], manifest);
  assert.match(first, /^[a-f0-9]{64}$/);
  await writeFile(runtime, "replacement runtime");
  assert.notEqual(first, await desktopBuildIdentity(core, [], manifest));
  await writeFile(runtime, "original runtime");
  await writeFile(core, "replacement core executable");
  assert.notEqual(first, await desktopBuildIdentity(core, [], manifest));
  await writeFile(core, "core executable");
  await writeFile(manifest, JSON.stringify({ version: 1, identity: "b".repeat(64) }));
  assert.notEqual(first, await desktopBuildIdentity(core, [], manifest));
  await writeFile(manifest, JSON.stringify({ version: 1, identity: "invalid" }));
  await assert.rejects(desktopBuildIdentity(core, [], manifest), /构建清单/);
});

async function waitFor(read, message) {
  const end = Date.now() + 30000;
  while (Date.now() < end) {
    if (await read()) return;
    await delay(50);
  }
  throw new Error(message);
}
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}
async function fixture(t) {
  const home = await trackedMkdtemp(join(tmpdir(), "agu-"));
  await mkdir(join(home, "user"), { mode: 0o700 });
  const old = new HostClient();
  await old.connectOrStart(home, process.env.AREAL_UPGRADE_OLD_BIN || binary);
  const original = { ...old.identity, generation: old.generation };
  old.close();
  const client = new HostClient();
  t.after(async () => {
    client.close();
    const cleanup = new HostClient();
    try {
      await cleanup.connect(home);
      const pid = cleanup.identity.pid;
      const requestId = randomUUID();
      await cleanup.stop(requestId, cleanup.generation, "ifIdle").catch(() => {});
      cleanup.close();
      await waitFor(() => !alive(pid), "fixture Host did not exit");
    } finally {
      cleanup.close();
    }
  });
  const options = {
    home,
    binary,
    buildIdentity: "fixture-build",
  };
  // 旧版缺少构建指纹；同一版本的工作台变更也必须触发整套切换。
  await writeFile(
    join(home, "host/desktop-build.json"),
    JSON.stringify({
      generation: original.generation,
      identity: "previous-build",
    }),
    { mode: 0o600 },
  );
  return { home, original, client, options };
}

test("a changed desktop build replaces the actual Host and matching reconnect reuses it", async (t) => {
  const f = await fixture(t);
  const complete = await ensureDesktopHost(f.client, f.options);
  assert.notEqual(f.client.generation, f.original.generation);
  assert.equal(alive(f.original.pid), false);
  const record = JSON.parse(await readFile(join(f.home, "host/desktop-upgrade.json")));
  assert.equal(record.phase, "checking");
  assert.equal(record.strategy, "ifIdle");
  const receipt = await f.client.operation(record.requestId);
  assert.equal(receipt.operation.state, "completed");
  assert.equal(receipt.operation.strategy, "ifIdle");
  await complete();
  await assert.rejects(access(join(f.home, "host/desktop-upgrade.json")), { code: "ENOENT" });
  const generation = f.client.generation;
  f.client.close();
  await (
    await ensureDesktopHost(f.client, f.options)
  )();
  assert.equal(f.client.generation, generation);
});

test("a versioned Host without backend.status is replaced using its stop receipt", async (t) => {
  const f = await fixture(t);
  await f.client.connect(f.home);
  delete f.client.hello.executableDigest;
  const request = f.client.request.bind(f.client);
  f.client.request = async (method, params) => {
    if (method === "backend.status" && f.client.generation === f.original.generation)
      throw Object.assign(new Error("unknown Host method"), { code: "methodNotFound" });
    return request(method, params);
  };
  const complete = await ensureDesktopHost(f.client, f.options);
  const record = JSON.parse(await readFile(join(f.home, "host/desktop-upgrade.json")));
  assert.equal((await f.client.operation(record.requestId)).operation.state, "completed");
  assert.notEqual(f.client.generation, f.original.generation);
  await complete();
});

test("a versioned Host without stop operations is not replaced", async (t) => {
  const f = await fixture(t);
  await f.client.connect(f.home);
  delete f.client.hello.executableDigest;
  f.client.capabilities = f.client.capabilities.filter((value) => value !== "stopOperations");
  f.client.stop = async () => assert.fail("Host without stop operations must not dispatch stop");
  await assert.rejects(ensureDesktopHost(f.client, f.options), /用原版本安全停止后台/);
  await assert.rejects(access(join(f.home, "host/desktop-upgrade.json")), { code: "ENOENT" });
  assert.equal((await f.client.status()).state, "running");
});

test("a Host whose version cannot be checked does not receive a stop request", async (t) => {
  const f = await fixture(t);
  await f.client.connect(f.home);
  delete f.client.hello.executableVersion;
  f.client.stop = async () => assert.fail("unknown Host version must not dispatch stop");
  await assert.rejects(ensureDesktopHost(f.client, f.options), /用原版本安全停止后台/);
  await assert.rejects(access(join(f.home, "host/desktop-upgrade.json")), { code: "ENOENT" });
  assert.equal((await f.client.status()).state, "running");
});

test("startup resolves a crashed Host's undispatched stop without replaying it", async (t) => {
  const f = await fixture(t);
  await f.client.connect(f.home);
  const hostId = f.client.hostId;
  const executableDigest = f.client.hello.executableDigest;
  await f.client.stop(randomUUID(), f.original.generation, "ifIdle");
  f.client.close();
  await waitFor(() => !alive(f.original.pid), "original fixture Host did not exit");
  const requestId = randomUUID();
  const receipt = {
    version: 1,
    requestId,
    hostId,
    generation: f.original.generation,
    strategy: "cancel",
    state: "acceptedPending",
    projects: [],
    localRelay: { state: "acceptedPending" },
    preparationPending: true,
  };
  const host = join(f.home, "host");
  const operation = createHash("sha256").update(requestId).digest("hex");
  const path = join(host, "desktop-upgrade.json");
  await writeFile(
    join(host, "operations", `${operation}.json`),
    JSON.stringify({ digest: "fixture", receipt }),
    { mode: 0o600 },
  );
  await writeFile(join(host, "stop.json"), JSON.stringify(receipt), { mode: 0o600 });
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      requestId,
      hostId,
      generation: f.original.generation,
      pid: f.original.pid,
      phase: "stopping",
      targetDigest: executableDigest,
      targetIdentity: f.options.buildIdentity,
    }),
    { mode: 0o600 },
  );
  const stops = [];
  const stop = f.client.stop.bind(f.client);
  f.client.stop = async (...args) => {
    stops.push(args);
    return stop(...args);
  };
  const deadline = Date.now() + 8000;
  await (
    await ensureDesktopHost(f.client, { ...f.options, closed: () => Date.now() >= deadline })
  )();
  const original = (await f.client.operation(requestId)).operation;
  assert.equal(original.state, "blocked");
  assert.equal(original.preparationInterrupted, true);
  assert.deepEqual(stops, []);
  assert.equal(f.client.hostId, hostId);
  assert.notEqual(f.client.generation, f.original.generation);
  assert.equal((await f.client.status()).stopIntent, false);
  await assert.rejects(access(path), { code: "ENOENT" });
});

test("a matching desktop build still retires a Host that reports an owned Node backend", async (t) => {
  const f = await fixture(t);
  await writeFile(
    join(f.home, "host/desktop-build.json"),
    JSON.stringify({ generation: f.original.generation, identity: f.options.buildIdentity }),
    { mode: 0o600 },
  );
  const request = f.client.request.bind(f.client);
  f.client.request = async (method, params) =>
    method === "backend.status" && f.client.generation === f.original.generation
      ? { owned: true, service: { identity: "obsolete-node" } }
      : request(method, params);
  const complete = await ensureDesktopHost(f.client, f.options);
  assert.notEqual(f.client.generation, f.original.generation);
  assert.equal(alive(f.original.pid), false);
  const handoff = JSON.parse(await readFile(join(f.home, "host/desktop-upgrade.json")));
  assert.equal((await f.client.operation(handoff.requestId)).operation.state, "completed");
  await complete();
});

test("closing after stop resumes the original receipt without a second stop", async (t) => {
  const f = await fixture(t);
  let closed = false;
  const stop = f.client.stop.bind(f.client);
  f.client.stop = async (...args) => {
    const receipt = await stop(...args);
    closed = true;
    return receipt;
  };
  await assert.rejects(ensureDesktopHost(f.client, { ...f.options, closed: () => closed }), /交接/);
  const before = JSON.parse(await readFile(join(f.home, "host/desktop-upgrade.json")));
  f.client.close();
  f.client.stop = async () => {
    throw new Error("must not dispatch a second stop");
  };
  await (
    await ensureDesktopHost(f.client, f.options)
  )();
  assert.equal(alive(f.original.pid), false);
  assert.equal((await f.client.operation(before.requestId)).operation.state, "completed");
});

for (const changed of ["build identity", "Core digest"]) {
  test(`reinstalling with a changed ${changed} settles the interrupted handoff`, async (t) => {
    const f = await fixture(t);
    let closed = false;
    const stop = f.client.stop.bind(f.client);
    f.client.stop = async (...args) => {
      const receipt = await stop(...args);
      closed = true;
      return receipt;
    };
    await assert.rejects(
      ensureDesktopHost(f.client, { ...f.options, closed: () => closed }),
      /交接/,
    );
    f.client.close();
    const path = join(f.home, "host/desktop-upgrade.json");
    const original = JSON.parse(await readFile(path));
    const options = { ...f.options };
    if (changed === "build identity") options.buildIdentity = "reinstalled-build";
    else
      await writeFile(path, JSON.stringify({ ...original, targetDigest: "0".repeat(64) }), {
        mode: 0o600,
      });
    f.client.stop = async () => {
      throw new Error("must not dispatch a second stop");
    };
    await (
      await ensureDesktopHost(f.client, options)
    )();
    assert.equal(alive(f.original.pid), false);
    assert.equal((await f.client.operation(original.requestId)).operation.state, "completed");
    assert.equal(
      JSON.parse(await readFile(join(f.home, "host/desktop-build.json"))).identity,
      options.buildIdentity,
    );
    await assert.rejects(access(path), { code: "ENOENT" });
  });
}

test("a changed install preserves an unconfirmed original handoff", async (t) => {
  const f = await fixture(t);
  await ensureDesktopHost(f.client, f.options);
  const successor = { generation: f.client.generation, pid: f.client.identity.pid };
  f.client.close();
  const path = join(f.home, "host/desktop-upgrade.json");
  const record = JSON.parse(await readFile(path));
  record.requestId = randomUUID();
  const before = JSON.stringify(record);
  await writeFile(path, before, { mode: 0o600 });
  f.client.stop = async () => {
    throw new Error("must not replace an unconfirmed handoff");
  };
  await assert.rejects(
    ensureDesktopHost(f.client, { ...f.options, buildIdentity: "reinstalled-build" }),
    /应用交接结果尚未确认/,
  );
  assert.equal(await readFile(path, "utf8"), before);
  assert.equal(alive(successor.pid), true);
  assert.equal(f.client.generation, successor.generation);
});

test("a changed install replaces an already published successor using a new stop request", async (t) => {
  const f = await fixture(t);
  await ensureDesktopHost(f.client, f.options);
  const path = join(f.home, "host/desktop-upgrade.json");
  const original = JSON.parse(await readFile(path));
  const successor = { generation: f.client.generation, pid: f.client.identity.pid };
  await writeFile(
    join(f.home, "host/desktop-build.json"),
    JSON.stringify({ generation: successor.generation, identity: f.options.buildIdentity }),
    { mode: 0o600 },
  );
  f.client.close();
  const stops = [];
  const stop = f.client.stop.bind(f.client);
  f.client.stop = async (...args) => {
    stops.push(args);
    return stop(...args);
  };
  const options = { ...f.options, buildIdentity: "reinstalled-build" };
  await (
    await ensureDesktopHost(f.client, options)
  )();
  assert.equal(stops.length, 1);
  assert.notEqual(stops[0][0], original.requestId);
  assert.equal(stops[0][1], successor.generation);
  assert.equal((await f.client.operation(original.requestId)).operation.state, "completed");
  assert.equal(alive(successor.pid), false);
  assert.notEqual(f.client.generation, successor.generation);
  await assert.rejects(access(path), { code: "ENOENT" });
});

test("an intervening Host build is checked independently of the settled original handoff", async (t) => {
  const f = await fixture(t);
  await ensureDesktopHost(f.client, f.options);
  const path = join(f.home, "host/desktop-upgrade.json");
  const original = JSON.parse(await readFile(path));
  const successor = { generation: f.client.generation, pid: f.client.identity.pid };
  f.client.close();
  const connectOrStart = f.client.connectOrStart.bind(f.client);
  let injected = false;
  f.client.connectOrStart = async (...args) => {
    await connectOrStart(...args);
    if (f.client.generation === successor.generation && !injected) {
      // 在真实后继 Host 的握手边界注入不同构建摘要；后续停止与代际切换仍由真实进程完成。
      f.client.hello.executableDigest = "0".repeat(64);
      injected = true;
    }
  };
  const stops = [];
  const stop = f.client.stop.bind(f.client);
  f.client.stop = async (...args) => {
    stops.push(args);
    return stop(...args);
  };
  await (
    await ensureDesktopHost(f.client, f.options)
  )();
  assert.equal(injected, true);
  assert.equal(stops.length, 1);
  assert.notEqual(stops[0][0], original.requestId);
  assert.equal(stops[0][1], successor.generation);
  assert.equal(alive(successor.pid), false);
  assert.notEqual(f.client.generation, successor.generation);
  assert.equal((await f.client.operation(original.requestId)).operation.state, "completed");
  await assert.rejects(access(path), { code: "ENOENT" });
});

test("a malformed target digest is still rejected without retiring the handoff", async (t) => {
  const f = await fixture(t);
  await ensureDesktopHost(f.client, f.options);
  f.client.close();
  const path = join(f.home, "host/desktop-upgrade.json");
  const record = JSON.parse(await readFile(path));
  const before = JSON.stringify({ ...record, targetDigest: 42 });
  await writeFile(path, before, { mode: 0o600 });
  await assert.rejects(ensureDesktopHost(f.client, f.options), /应用交接记录无效/);
  assert.equal(await readFile(path, "utf8"), before);
});

test("a lost stop response is recovered through the original receipt", async (t) => {
  const f = await fixture(t);
  const stop = f.client.stop.bind(f.client);
  let stops = 0;
  f.client.stop = async (...args) => {
    stops++;
    await stop(...args);
    f.client.close();
    throw new Error("fixture lost response");
  };
  await (
    await ensureDesktopHost(f.client, f.options)
  )();
  assert.equal(stops, 1);
  assert.equal(alive(f.original.pid), false);
});

test("an unfinished health check resumes the replacement instead of replacing it again", async (t) => {
  const f = await fixture(t);
  await ensureDesktopHost(f.client, f.options);
  const generation = f.client.generation;
  f.client.close();
  await (
    await ensureDesktopHost(f.client, f.options)
  )();
  assert.equal(f.client.generation, generation);
});

for (const denied of [false, true]) {
  test(`handoff recovery ignores a reused PID${denied ? " even when probing it would deny permission" : ""}`, async (t) => {
    const f = await fixture(t);
    await ensureDesktopHost(f.client, f.options);
    const generation = f.client.generation;
    f.client.close();
    const path = join(f.home, "host/desktop-upgrade.json");
    const record = JSON.parse(await readFile(path));
    // 原 Host 已退出；历史 PID 现在指向另一个仍存活的进程。
    record.pid = process.pid;
    await writeFile(path, JSON.stringify(record), { mode: 0o600 });
    const kill = process.kill;
    t.after(() => {
      process.kill = kill;
    });
    if (denied)
      process.kill = (pid, signal) => {
        if (pid === record.pid && signal === 0)
          throw Object.assign(new Error("fixture probe denied"), { code: "EPERM" });
        return kill(pid, signal);
      };
    await (
      await ensureDesktopHost(f.client, f.options)
    )();
    assert.equal(f.client.generation, generation);
    await assert.rejects(access(path), { code: "ENOENT" });
  });
}

test("resumed unknown desktop-upgrade.json never resends cancel and supports deferred attach", async (t) => {
  const f = await fixture(t);
  await f.client.connect(f.home);
  const path = join(f.home, "host/desktop-upgrade.json");
  const activePath = join(f.home, "host/desktop-build.json");
  const activeBefore = await readFile(activePath, "utf8");
  const record = {
    version: 1,
    requestId: randomUUID(),
    hostId: f.client.hostId,
    generation: f.original.generation,
    pid: f.original.pid,
    targetDigest: f.client.hello.executableDigest,
    targetIdentity: f.options.buildIdentity,
    phase: "stopping",
  };
  const before = JSON.stringify(record);
  await writeFile(path, before, { mode: 0o600 });
  f.client.close();
  let stops = 0;
  f.client.stop = async () => {
    stops++;
    throw new Error("resumed unknown handoff must never resend cancel");
  };
  await assert.rejects(ensureDesktopHost(f.client, f.options), /应用交接结果尚未确认/);
  assert.equal(stops, 0);
  assert.equal(await readFile(path, "utf8"), before);
  f.client.close();
  const deferred = await ensureDesktopHost(f.client, { ...f.options, allowDeferred: true });
  assert.equal(stops, 0);
  assert.equal(deferred.deferred, true);
  assert.match(deferred.reason || "", /应用交接结果尚未确认/);
  await deferred();
  assert.equal(f.client.generation, f.original.generation);
  assert.equal(await readFile(path, "utf8"), before);
  assert.equal(await readFile(activePath, "utf8"), activeBefore);
});

test("synchronous pre-admission refusal cleans up fresh desktop-upgrade.json and supports deferred attach", async (t) => {
  const f = await fixture(t);
  const path = join(f.home, "host/desktop-upgrade.json");
  const activePath = join(f.home, "host/desktop-build.json");
  const activeBefore = await readFile(activePath, "utf8");
  let stops = 0;
  f.client.stop = async () => {
    stops++;
    throw Object.assign(
      new Error("an earlier project operation must be reconciled before activation (project p1)"),
      { code: "admissionUnknown" },
    );
  };
  const deferred = await ensureDesktopHost(f.client, { ...f.options, allowDeferred: true });
  assert.equal(stops, 1);
  assert.equal(deferred.deferred, true);
  assert.equal(deferred.kind, "unresolved");
  assert.match(deferred.reason || "", /未核对的项目操作阻塞/);
  await deferred();
  assert.equal(f.client.generation, f.original.generation);
  await assert.rejects(access(path), { code: "ENOENT" });
  assert.equal(await readFile(activePath, "utf8"), activeBefore);
});

test("invalid persisted strategy is rejected without deleting desktop-upgrade.json", async (t) => {
  const f = await fixture(t);
  await f.client.connect(f.home);
  const path = join(f.home, "host/desktop-upgrade.json");
  const invalidRecord = JSON.stringify({
    version: 1,
    requestId: randomUUID(),
    hostId: f.client.hostId,
    generation: f.original.generation,
    pid: f.original.pid,
    targetDigest: f.client.hello.executableDigest,
    targetIdentity: f.options.buildIdentity,
    phase: "stopping",
    strategy: "force",
  });
  await writeFile(path, invalidRecord, { mode: 0o600 });
  f.client.close();
  await assert.rejects(ensureDesktopHost(f.client, f.options), /应用交接记录无效/);
  assert.equal(await readFile(path, "utf8"), invalidRecord);
});

test("busy Host pre-check defers smoothly without writing desktop-upgrade.json or stopping projects", async (t) => {
  const f = await fixture(t);
  const path = join(f.home, "host/desktop-upgrade.json");
  const activePath = join(f.home, "host/desktop-build.json");
  const activeBefore = await readFile(activePath, "utf8");
  let stops = 0;
  f.client.activity = async () => ({
    complete: true,
    totalActiveTasks: 1,
    projects: [
      {
        projectId: "p-busy",
        state: "observed",
        activeTasks: 1,
        activeTurns: 1,
        activeGoals: 0,
        pendingQueueItems: 0,
        idleAllowed: false,
      },
    ],
  });
  f.client.stop = async () => {
    stops++;
    throw new Error("busy pre-check must not dispatch host.stop");
  };
  const deferred = await ensureDesktopHost(f.client, { ...f.options, allowDeferred: true });
  assert.equal(stops, 0);
  assert.equal(deferred.deferred, true);
  assert.equal(deferred.kind, "busy");
  assert.equal(deferred.generation, f.original.generation);
  assert.equal(f.client.generation, f.original.generation);
  await deferred();
  await assert.rejects(access(path), { code: "ENOENT" });
  assert.equal(await readFile(activePath, "utf8"), activeBefore);
});

test("unverified activity defers safely instead of assuming idle", async (t) => {
  const f = await fixture(t);
  const path = join(f.home, "host/desktop-upgrade.json");
  let stops = 0;
  f.client.activity = async () => ({
    complete: false,
    totalActiveTasks: 0,
    projects: [{ projectId: "p-unknown", state: "unavailable" }],
  });
  f.client.stop = async () => {
    stops++;
    throw new Error("unverified activity must not dispatch host.stop");
  };
  const deferred = await ensureDesktopHost(f.client, { ...f.options, allowDeferred: true });
  assert.equal(stops, 0);
  assert.equal(deferred.deferred, true);
  assert.equal(deferred.kind, "busy");
  assert.match(deferred.reason || "", /暂时无法确认/);
  await assert.rejects(access(path), { code: "ENOENT" });
});

test("reconcileOnly skips fresh handoff on automatic reconnect and defers cleanly", async (t) => {
  const f = await fixture(t);
  const path = join(f.home, "host/desktop-upgrade.json");
  let stops = 0;
  f.client.stop = async () => {
    stops++;
    throw new Error("reconcileOnly must not start a fresh handoff");
  };
  const deferred = await ensureDesktopHost(f.client, {
    ...f.options,
    allowDeferred: true,
    reconcileOnly: true,
  });
  assert.equal(stops, 0);
  assert.equal(deferred.deferred, true);
  assert.equal(deferred.kind, "busy");
  assert.equal(deferred.generation, f.original.generation);
  await assert.rejects(access(path), { code: "ENOENT" });
});

test("ifIdle race settled refusal cleans up desktop-upgrade.json while mixed partial with unknown child stays unresolved", async (t) => {
  const f = await fixture(t);
  const path = join(f.home, "host/desktop-upgrade.json");
  const child0 = randomUUID();
  const child1 = randomUUID();
  f.client.activity = async () => ({
    complete: true,
    totalActiveTasks: 0,
    projects: [],
  });
  // 1. 已结算的 partial（p0 completed + p1 blocked）：释放记录并诚实提示部分空闲项目已停止。
  f.client.stop = async (requestId, generation, strategy) => {
    assert.equal(strategy, "ifIdle");
    return {
      version: 1,
      requestId,
      hostId: f.client.hostId,
      generation,
      strategy,
      state: "partial",
      projects: [
        {
          projectId: "p0",
          serviceId: "000000000000000000000001",
          serviceGeneration: "g0",
          requestId: child0,
          dispatch: "started",
          receipt: {
            version: 1,
            requestId: child0,
            projectId: "p0",
            serviceId: "000000000000000000000001",
            serviceGeneration: "g0",
            strategy,
            state: "completed",
          },
        },
        {
          projectId: "p1",
          serviceId: "000000000000000000000002",
          serviceGeneration: "g1",
          requestId: child1,
          dispatch: "started",
          receipt: {
            version: 1,
            requestId: child1,
            projectId: "p1",
            serviceId: "000000000000000000000002",
            serviceGeneration: "g1",
            strategy,
            state: "blocked",
          },
        },
      ],
    };
  };
  const settledPartial = await ensureDesktopHost(f.client, { ...f.options, allowDeferred: true });
  assert.equal(settledPartial.deferred, true);
  assert.equal(settledPartial.kind, "busy");
  assert.match(settledPartial.reason || "", /部分空闲项目已停止/);
  await assert.rejects(access(path), { code: "ENOENT" });

  // 2. 混合 partial（p0 completed + p1 admissionUnknown）：绝不能清记录，必须标为 unresolved。
  f.client.stop = async (requestId, generation, strategy) => ({
    version: 1,
    requestId,
    hostId: f.client.hostId,
    generation,
    strategy,
    state: "partial",
    projects: [
      {
        projectId: "p0",
        serviceId: "000000000000000000000001",
        serviceGeneration: "g0",
        requestId: child0,
        dispatch: "started",
        receipt: {
          version: 1,
          requestId: child0,
          projectId: "p0",
          serviceId: "000000000000000000000001",
          serviceGeneration: "g0",
          strategy,
          state: "completed",
        },
      },
      {
        projectId: "p1",
        serviceId: "000000000000000000000002",
        serviceGeneration: "g1",
        requestId: child1,
        dispatch: "started",
        receipt: {
          version: 1,
          requestId: child1,
          projectId: "p1",
          serviceId: "000000000000000000000002",
          serviceGeneration: "g1",
          strategy,
          state: "admissionUnknown",
        },
      },
    ],
  });
  const unresolvedPartial = await ensureDesktopHost(f.client, {
    ...f.options,
    allowDeferred: true,
  });
  assert.equal(unresolvedPartial.deferred, true);
  assert.equal(unresolvedPartial.kind, "unresolved");
  const preserved = JSON.parse(await readFile(path, "utf8"));
  assert.equal(preserved.strategy, "ifIdle");
});

test("explicit cancel rejects mismatched expectedTarget before writing or dispatching stop", async (t) => {
  const f = await fixture(t);
  const path = join(f.home, "host/desktop-upgrade.json");
  let stops = 0;
  f.client.stop = async () => {
    stops++;
    throw new Error("mismatched expectedTarget must not dispatch stop");
  };
  await assert.rejects(
    ensureDesktopHost(f.client, {
      ...f.options,
      strategy: "cancel",
      expectedTarget: { hostId: "00000000-0000-4000-8000-000000000000", generation: randomUUID() },
    }),
    (error) => error?.code === "HOST_IDENTITY_CHANGED",
  );
  assert.equal(stops, 0);
  await assert.rejects(access(path), { code: "ENOENT" });
});

test("stopping handoff with missing receipt auto-heals when same generation completed a clean stop offline", async (t) => {
  const f = await fixture(t);
  await f.client.connect(f.home);
  const hostId = f.client.hostId;
  const executableDigest = f.client.hello.executableDigest;
  // 模拟另一笔权威停止请求干净关闭同代 Host（如退出应用时触发的 cancel stop）。
  const actualStop = await f.client.stop(randomUUID(), f.original.generation, "cancel");
  assert.equal(actualStop.state, "completed");
  f.client.close();
  await waitFor(() => !alive(f.original.pid), "original fixture Host did not exit");

  const path = join(f.home, "host/desktop-upgrade.json");
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      requestId: randomUUID(),
      hostId,
      generation: f.original.generation,
      pid: f.original.pid,
      targetDigest: executableDigest,
      targetIdentity: f.options.buildIdentity,
      phase: "stopping",
      strategy: "ifIdle",
    }),
    { mode: 0o600 },
  );
  // 此时不应被视为需要人工确认的离线阻塞。
  assert.equal(await inspectOfflineDesktopHandoff(f.home, { binary }), null);
  await (
    await ensureDesktopHost(f.client, { ...f.options, allowDeferred: true })
  )();
  assert.equal(f.client.hostId, hostId);
  assert.notEqual(f.client.generation, f.original.generation);
  assert.equal(
    JSON.parse(await readFile(join(f.home, "host/desktop-build.json"), "utf8")).identity,
    f.options.buildIdentity,
  );
  await assert.rejects(access(path), { code: "ENOENT" });
});

test("stopping handoff with missing receipt defers safely when a live successor holds host.lock without unlocked unlink", async (t) => {
  const f = await fixture(t);
  await f.client.connect(f.home);
  const hostId = f.client.hostId;
  const executableDigest = f.client.hello.executableDigest;
  const actualStop = await f.client.stop(randomUUID(), f.original.generation, "cancel");
  assert.equal(actualStop.state, "completed");
  f.client.close();
  await waitFor(() => !alive(f.original.pid), "original fixture Host did not exit");

  // 模拟另一入口（如定时任务或 CLI）已拉起继任 Host 并持有 host.lock。
  await f.client.connectOrStart(f.home, binary, { waitForLock: true });
  const successorGeneration = f.client.generation;
  assert.notEqual(successorGeneration, f.original.generation);
  f.client.close();

  const path = join(f.home, "host/desktop-upgrade.json");
  const activePath = join(f.home, "host/desktop-build.json");
  const requestId = randomUUID();
  const persisted = JSON.stringify({
    version: 1,
    requestId,
    hostId,
    generation: f.original.generation,
    pid: f.original.pid,
    targetDigest: executableDigest,
    targetIdentity: f.options.buildIdentity,
    phase: "stopping",
    strategy: "ifIdle",
  });
  await writeFile(path, persisted, { mode: 0o600 });

  // 损坏或结构无效的 desktop-build.json 不得被当作缺失并覆盖放行。
  for (const [invalidContent, expectedError] of [
    ["{malformed", SyntaxError],
    ["{}", /应用构建状态记录无效/],
    ["null", /应用构建状态记录无效/],
  ]) {
    await writeFile(activePath, invalidContent, { mode: 0o600 });
    await assert.rejects(
      ensureDesktopHost(f.client, {
        ...f.options,
        allowDeferred: true,
        source: { profile: "p", coreHome: f.home, legacyServiceHome: f.home },
      }),
      expectedError,
    );
    assert.equal(await readFile(activePath, "utf8"), invalidContent);
    f.client.close();
  }
  await rm(activePath);

  // 存在存活目标继任 Host 时：既不执行无 host.lock 的删除，也允许待迁移配置正常完成接入并持久化已结算证明。
  f.client.sourceState = async () => ({
    sourceId: "pending-source",
    migration: { state: "pending" },
  });
  const complete = await ensureDesktopHost(f.client, {
    ...f.options,
    allowDeferred: true,
    source: { profile: "p", coreHome: f.home, legacyServiceHome: f.home },
  });
  assert.notEqual(complete.deferred, true);
  await complete();
  assert.equal(f.client.hostId, hostId);
  assert.equal(f.client.generation, successorGeneration);
  assert.equal(await readFile(path, "utf8"), persisted);
  const activeAfterAttach = JSON.parse(await readFile(activePath, "utf8"));
  assert.deepEqual(activeAfterAttach.settledHandoff, {
    requestId,
    hostId,
    generation: f.original.generation,
  });

  // 继任 Host 后续干净退出后（覆盖 stop.json 与 service-run.json），下次离线启动仍能识别已结算交接并在排他锁内清理旧记录。
  const successorPid = f.client.identity.pid;
  const successorStop = await f.client.stop(randomUUID(), successorGeneration, "cancel");
  assert.equal(successorStop.state, "completed");
  f.client.close();
  await waitFor(() => !alive(successorPid), "successor Host did not exit");

  assert.equal(await inspectOfflineDesktopHandoff(f.home, { binary }), null);
  const nextComplete = await ensureDesktopHost(f.client, {
    ...f.options,
    allowDeferred: true,
  });
  assert.notEqual(nextComplete.deferred, true);
  await nextComplete();
  assert.equal(f.client.hostId, hostId);
  assert.notEqual(f.client.generation, f.original.generation);
  assert.notEqual(f.client.generation, successorGeneration);
  await assert.rejects(access(path), { code: "ENOENT" });
  const activeAfterCleanRestart = JSON.parse(await readFile(activePath, "utf8"));
  assert.equal(activeAfterCleanRestart.settledHandoff, undefined);

  // 普通接入路径遇到结构无效的 desktop-build.json 同样必须拒绝并保留原文件。
  f.client.close();
  await writeFile(activePath, "{}", { mode: 0o600 });
  await assert.rejects(
    ensureDesktopHost(f.client, { ...f.options, allowDeferred: true }),
    /应用构建状态记录无效/,
  );
  assert.equal(await readFile(activePath, "utf8"), "{}");
});

test("offline unconfirmed handoff without clean stop or with missing UNKNOWN/generation proof refuses auto-heal and supports locked recovery", async (t) => {
  const f = await fixture(t);
  await f.client.connect(f.home);
  const hostId = f.client.hostId;
  const executableDigest = f.client.hello.executableDigest;
  // 1. 真实 Host 在线时（持有 host.lock），clearOfflineDesktopHandoff 必须拒绝清理。
  const missingRequestId = randomUUID();
  const path = join(f.home, "host/desktop-upgrade.json");
  const handoffRecord = {
    version: 1,
    requestId: missingRequestId,
    hostId,
    generation: f.original.generation,
    pid: f.original.pid,
    targetDigest: executableDigest,
    targetIdentity: f.options.buildIdentity,
    phase: "stopping",
    strategy: "ifIdle",
  };
  await writeFile(path, JSON.stringify(handoffRecord), { mode: 0o600 });
  f.client.close();
  await assert.rejects(
    clearOfflineDesktopHandoff(
      f.home,
      {
        requestId: missingRequestId,
        hostId,
        generation: f.original.generation,
      },
      { binary },
    ),
    (error) => error?.code === "DESKTOP_HANDOFF_HOST_ALIVE",
  );
  assert.equal(await inspectOfflineDesktopHandoff(f.home, { binary }), null);

  // 2. 停掉旧 Host 后，分别验证 3 类不安全证据都不得自动自愈：
  await f.client.connect(f.home);
  const actualStop = await f.client.stop(randomUUID(), f.original.generation, "cancel");
  f.client.close();
  await waitFor(() => !alive(f.original.pid), "original fixture Host did not exit");

  const validServiceRun = JSON.parse(await readFile(join(f.home, "host/service-run.json"), "utf8"));
  const childRequestId = randomUUID();

  // 2a. 子项目回执字段均合法但 uninspectedUnknown=1：必须拒绝自动自愈。
  await writeFile(
    join(f.home, "host/stop.json"),
    JSON.stringify({
      ...actualStop,
      projects: [
        {
          projectId: "p-unknown",
          serviceId: "000000000000000000000001",
          serviceGeneration: "g-unknown",
          requestId: childRequestId,
          dispatch: "started",
          receipt: {
            version: 1,
            requestId: childRequestId,
            projectId: "p-unknown",
            serviceId: "000000000000000000000001",
            serviceGeneration: "g-unknown",
            strategy: "cancel",
            state: "completed",
            lifecycle: {
              executionOutcomes: { uninspectedUnknown: 1 },
              settled: { allowed: true, reasons: [] },
            },
          },
        },
      ],
    }),
    { mode: 0o600 },
  );
  await assert.rejects(
    ensureDesktopHost(f.client, { ...f.options, allowDeferred: true }),
    (error) => error?.code === "DESKTOP_HANDOFF_UNCONFIRMED_OFFLINE",
  );

  // 2b. 子项目回执缺少 lifecycle（无法证明 uninspectedUnknown===0）：必须拒绝自动自愈。
  await writeFile(
    join(f.home, "host/stop.json"),
    JSON.stringify({
      ...actualStop,
      projects: [
        {
          projectId: "p-legacy",
          serviceId: "000000000000000000000001",
          serviceGeneration: "g-legacy",
          requestId: childRequestId,
          dispatch: "started",
          receipt: {
            version: 1,
            requestId: childRequestId,
            projectId: "p-legacy",
            serviceId: "000000000000000000000001",
            serviceGeneration: "g-legacy",
            strategy: "cancel",
            state: "completed",
          },
        },
      ],
    }),
    { mode: 0o600 },
  );
  await assert.rejects(
    ensureDesktopHost(f.client, { ...f.options, allowDeferred: true }),
    (error) => error?.code === "DESKTOP_HANDOFF_UNCONFIRMED_OFFLINE",
  );

  // 2c. stop.json 合法但 service-run.json 的 clean 退出证明属于更早一代：必须拒绝自动自愈。
  await writeFile(join(f.home, "host/stop.json"), JSON.stringify(actualStop), { mode: 0o600 });
  await writeFile(
    join(f.home, "host/service-run.json"),
    JSON.stringify({
      ...validServiceRun,
      active: false,
      lastExitKind: "clean",
      lastCleanExitHostId: hostId,
      lastCleanExitGeneration: randomUUID(),
    }),
    { mode: 0o600 },
  );
  await assert.rejects(
    ensureDesktopHost(f.client, { ...f.options, allowDeferred: true }),
    (error) =>
      /应用交接结果尚未确认/.test(error?.message || "") &&
      error?.code === "DESKTOP_HANDOFF_UNCONFIRMED_OFFLINE" &&
      error?.handoff?.requestId === missingRequestId &&
      error?.handoff?.hostId === hostId &&
      error?.handoff?.generation === f.original.generation,
  );

  // 3. 阻塞记录必须保留，并可通过 inspectOfflineDesktopHandoff 探测。
  assert.deepEqual(await inspectOfflineDesktopHandoff(f.home, { binary }), {
    requestId: missingRequestId,
    hostId,
    generation: f.original.generation,
    phase: "stopping",
  });
  // 身份不匹配时拒绝清理。
  await assert.rejects(
    clearOfflineDesktopHandoff(
      f.home,
      {
        requestId: randomUUID(),
        hostId,
        generation: f.original.generation,
      },
      { binary },
    ),
    (error) => error?.code === "DESKTOP_HANDOFF_CHANGED",
  );
  // 用户确认后在排他 host.lock 内按原身份安全清理并重新拉起新后台。
  assert.deepEqual(
    await clearOfflineDesktopHandoff(
      f.home,
      {
        requestId: missingRequestId,
        hostId,
        generation: f.original.generation,
      },
      { binary },
    ),
    { cleared: true },
  );
  await assert.rejects(access(path), { code: "ENOENT" });
  await (
    await ensureDesktopHost(f.client, { ...f.options, allowDeferred: true })
  )();
  assert.equal(f.client.hostId, hostId);
  assert.notEqual(f.client.generation, f.original.generation);
});

test("blocked original receipt stays consistent between ensureDesktopHost and inspectOfflineDesktopHandoff without looping", async (t) => {
  const f = await fixture(t);
  await f.client.connect(f.home);
  const hostId = f.client.hostId;
  const executableDigest = f.client.hello.executableDigest;
  // B 干净停止了同代 Host，但 A 在 operations/ 中有 blocked 回执。
  const actualStop = await f.client.stop(randomUUID(), f.original.generation, "cancel");
  assert.equal(actualStop.state, "completed");
  f.client.close();
  await waitFor(() => !alive(f.original.pid), "original fixture Host did not exit");

  const blockedRequestId = randomUUID();
  const opDigest = createHash("sha256").update(blockedRequestId).digest("hex");
  await writeFile(
    join(f.home, "host/operations", `${opDigest}.json`),
    JSON.stringify({
      digest: "fixture",
      receipt: {
        version: 1,
        requestId: blockedRequestId,
        hostId,
        generation: f.original.generation,
        strategy: "ifIdle",
        state: "blocked",
        projects: [],
      },
    }),
    { mode: 0o600 },
  );
  await writeFile(
    join(f.home, "host/desktop-upgrade.json"),
    JSON.stringify({
      version: 1,
      requestId: blockedRequestId,
      hostId,
      generation: f.original.generation,
      pid: f.original.pid,
      targetDigest: executableDigest,
      targetIdentity: f.options.buildIdentity,
      phase: "stopping",
      strategy: "ifIdle",
    }),
    { mode: 0o600 },
  );

  // ensureDesktopHost 报离线待恢复，inspectOfflineDesktopHandoff 必须同样返回该阻塞记录而非 null（绝不死循环）。
  await assert.rejects(
    ensureDesktopHost(f.client, { ...f.options, allowDeferred: true }),
    (error) => error?.code === "DESKTOP_HANDOFF_UNCONFIRMED_OFFLINE",
  );
  assert.deepEqual(await inspectOfflineDesktopHandoff(f.home, { binary }), {
    requestId: blockedRequestId,
    hostId,
    generation: f.original.generation,
    phase: "stopping",
  });
  // 随后通过显式恢复清理该记录并成功拉起新后台，打破循环。
  assert.deepEqual(
    await clearOfflineDesktopHandoff(
      f.home,
      {
        requestId: blockedRequestId,
        hostId,
        generation: f.original.generation,
      },
      { binary },
    ),
    { cleared: true },
  );
  await (
    await ensureDesktopHost(f.client, { ...f.options, allowDeferred: true })
  )();
  assert.equal(f.client.hostId, hostId);
  assert.notEqual(f.client.generation, f.original.generation);
});

test("ensureDesktopHost enforces stoppedGeneration across existing records, uses bounded stop.json preflight, and resets destroyed socket before offline re-probe", async (t) => {
  const f = await fixture(t);
  await f.client.connect(f.home);
  const hostId = f.client.hostId;
  const oldGeneration = f.original.generation;
  const oldPid = f.original.pid;
  const path = join(f.home, "host/desktop-upgrade.json");
  const stopPath = join(f.home, "host/stop.json");

  // 1. 传入 stoppedGeneration 时，即使在旧 Host 退出前连上旧代际，也只等待释放锁而不写入新的 desktop-upgrade.json。
  const nextClient = new HostClient();
  t.after(() => nextClient.close());
  await nextClient.connect(f.home);
  const stopTimer = setTimeout(() => {
    void f.client.stop(randomUUID(), oldGeneration, "cancel").catch(() => {});
  }, 120);
  t.after(() => clearTimeout(stopTimer));
  const complete = await ensureDesktopHost(nextClient, {
    ...f.options,
    stoppedGeneration: { hostId, generation: oldGeneration },
  });
  await waitFor(() => !alive(oldPid), "original fixture Host did not exit");
  await complete();
  assert.equal(nextClient.hostId, hostId);
  assert.notEqual(nextClient.generation, oldGeneration);
  await assert.rejects(access(path), { code: "ENOENT" });

  // 2. 即使存在旧 G0 已完成回执的交接记录，只要 G1 匹配 stoppedGeneration，也不得直接附着返回 G1。
  const g1 = nextClient.generation;
  const g1Pid = nextClient.identity.pid;
  const g0StopRecord = JSON.parse(await readFile(stopPath, "utf8"));
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      requestId: g0StopRecord.requestId,
      hostId,
      generation: oldGeneration,
      pid: oldPid,
      targetDigest: nextClient.hello.executableDigest,
      targetIdentity: f.options.buildIdentity,
      phase: "starting",
      strategy: "cancel",
    }),
    { mode: 0o600 },
  );
  const existingRecordClient = new HostClient();
  t.after(() => existingRecordClient.close());
  const g1StopTimer = setTimeout(() => {
    void nextClient.stop(randomUUID(), g1, "cancel").catch(() => {});
  }, 120);
  t.after(() => clearTimeout(g1StopTimer));
  const g2Complete = await ensureDesktopHost(existingRecordClient, {
    ...f.options,
    stoppedGeneration: { hostId, generation: g1 },
  });
  await waitFor(() => !alive(g1Pid), "G1 Host did not exit");
  await g2Complete();
  assert.equal(existingRecordClient.hostId, hostId);
  assert.notEqual(existingRecordClient.generation, g1);
  assert.notEqual(existingRecordClient.generation, oldGeneration);
  await assert.rejects(access(path), { code: "ENOENT" });

  // 3a. 若当前代际 stop.json 处于 settlementIncomplete、缺少 hostBlocked/preparationInterrupted 的空 blocked 或结构无效（{}/null），均不得落盘新的 desktop-upgrade.json。
  const g2 = existingRecordClient.generation;
  const g2Pid = existingRecordClient.identity.pid;
  for (const [rawStop, expectedError] of [
    [
      JSON.stringify({
        version: 1,
        requestId: randomUUID(),
        hostId,
        generation: g2,
        state: "settlementIncomplete",
        strategy: "cancel",
        projects: [],
        localRelay: { state: "settlementIncomplete" },
      }),
      /未结算的停止操作/,
    ],
    [
      JSON.stringify({
        version: 1,
        requestId: randomUUID(),
        hostId,
        generation: g2,
        state: "blocked",
        strategy: "ifIdle",
        projects: [],
      }),
      /未结算的停止操作/,
    ],
    ["{}", /旧后台停止记录无效/],
    ["null", /旧后台停止记录无效/],
  ]) {
    await writeFile(stopPath, rawStop, { mode: 0o600 });
    const unsettledClient = new HostClient();
    t.after(() => unsettledClient.close());
    await assert.rejects(
      ensureDesktopHost(unsettledClient, {
        ...f.options,
        buildIdentity: "changed-identity-unsettled-stop",
        allowDeferred: false,
      }),
      expectedError,
    );
    await assert.rejects(access(path), { code: "ENOENT" });
    unsettledClient.close();
  }

  // 3a-2. 超大（>256 KiB）stop.json 在非阻塞有界读取中直接拒绝，不写 desktop-upgrade.json。
  await writeFile(stopPath, " ".repeat(256 * 1024 + 8), { mode: 0o600 });
  const oversizedClient = new HostClient();
  t.after(() => oversizedClient.close());
  await assert.rejects(
    ensureDesktopHost(oversizedClient, {
      ...f.options,
      buildIdentity: "changed-identity-oversized-stop",
      allowDeferred: false,
    }),
    /超出大小限制/,
  );
  await assert.rejects(access(path), { code: "ENOENT" });
  oversizedClient.close();

  // 3b. 预检只读本地有界 stop.json，不依赖可能超帧的全量 host.status；若当前代际 stop.json 已为 acceptedPending 则等待退出。
  await writeFile(
    stopPath,
    JSON.stringify({
      version: 1,
      requestId: randomUUID(),
      hostId,
      generation: g2,
      state: "acceptedPending",
      strategy: "cancel",
      projects: [],
    }),
    { mode: 0o600 },
  );
  const probeClient = new HostClient();
  t.after(() => probeClient.close());
  probeClient.status = async () => {
    throw new Error("host.status oversized frame must not block preflight");
  };
  const g2StopTimer = setTimeout(() => {
    void existingRecordClient.stop(randomUUID(), g2, "cancel").catch(() => {});
  }, 120);
  t.after(() => clearTimeout(g2StopTimer));
  const g3Complete = await ensureDesktopHost(probeClient, {
    ...f.options,
    buildIdentity: "changed-identity-bounded-preflight",
    allowDeferred: false,
  });
  await waitFor(() => !alive(g2Pid), "G2 Host did not exit");
  await g3Complete();
  assert.equal(probeClient.hostId, hostId);
  assert.notEqual(probeClient.generation, g2);
  await assert.rejects(access(path), { code: "ENOENT" });

  // 4. 发送 stop 途中连接断开且旧 socket 对象仍挂载（destroyed=true）时，复探前先 close() 清理旧连接，准确返回 DESKTOP_HANDOFF_UNCONFIRMED_OFFLINE。
  const g3 = probeClient.generation;
  const g3Pid = probeClient.identity.pid;
  const failClient = new HostClient();
  t.after(() => failClient.close());
  await failClient.connect(f.home);
  const strayRequestId = randomUUID();
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      requestId: strayRequestId,
      hostId,
      generation: g3,
      pid: g3Pid,
      targetDigest: failClient.hello.executableDigest,
      targetIdentity: "changed-identity-bounded-preflight",
      phase: "stopping",
      strategy: "ifIdle",
    }),
    { mode: 0o600 },
  );
  const origOp = failClient.operation.bind(failClient);
  failClient.operation = async (id) => {
    // 模拟查询期间旧 Host 异常退出，socket 被销毁但未置 null（与 HostClient.fail() 一致）。
    process.kill(g3Pid, "SIGKILL");
    await waitFor(() => !alive(g3Pid), "G3 Host did not terminate");
    failClient.socket?.destroy();
    return origOp(id);
  };
  await assert.rejects(
    ensureDesktopHost(failClient, {
      ...f.options,
      buildIdentity: "changed-identity-bounded-preflight",
      allowDeferred: true,
    }),
    (error) =>
      error?.code === "DESKTOP_HANDOFF_UNCONFIRMED_OFFLINE" &&
      error?.handoff?.requestId === strayRequestId,
  );
  // 清理该异常交接并拉起新代际，同时让 fixture(t) 清理钩子正常收尾。
  await clearOfflineDesktopHandoff(
    f.home,
    { requestId: strayRequestId, hostId, generation: g3 },
    { binary },
  );
  const recoveredClient = new HostClient();
  t.after(() => recoveredClient.close());
  await (
    await ensureDesktopHost(recoveredClient, {
      ...f.options,
      buildIdentity: "changed-identity-bounded-preflight",
    })
  )();
  assert.notEqual(recoveredClient.generation, g3);
});

test("desktop-upgrade matches shared Host/Desktop lifecycle contract vectors", async (t) => {
  const vectorsPath = resolve(__dirname, "../../../schemas/host-lifecycle-contract-vectors.json");
  const vectors = JSON.parse(await readFile(vectorsPath, "utf8"));
  const root = await trackedMkdtemp(join(tmpdir(), "areal-lifecycle-vectors-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  // 1. settledRefusal 跨语言一致
  assert.ok(vectors.settledRefusal.length > 0);
  for (const c of vectors.settledRefusal) {
    assert.equal(isSettledRefusal(c.receipt), c.expected, `settledRefusal mismatch for ${c.name}`);
  }

  // 2. persistedStopRecords 结构校验
  for (const c of vectors.persistedStopRecords) {
    const file = join(root, `stop-${c.name}.json`);
    await writeFile(file, c.rawJson, { mode: 0o600 });
    if (c.valid) {
      const parsed = await readPersistedStopRecord(file);
      assert.ok(parsed && typeof parsed.hostId === "string", `expected valid stop for ${c.name}`);
    } else {
      await assert.rejects(readPersistedStopRecord(file), `expected invalid stop for ${c.name}`);
    }
  }

  // 3. activeBuildRecords 结构校验
  for (const c of vectors.activeBuildRecords) {
    const file = join(root, `build-${c.name}.json`);
    await writeFile(file, c.rawJson, { mode: 0o600 });
    if (c.valid) {
      const parsed = await readActiveBuildRecord(file);
      assert.ok(
        parsed && typeof parsed.generation === "string",
        `expected valid build for ${c.name}`,
      );
    } else {
      await assert.rejects(readActiveBuildRecord(file), `expected invalid build for ${c.name}`);
    }
  }

  // 4. cleanGenerationStop 跨代与 UNKNOWN 证明校验
  for (const c of vectors.cleanGenerationStop) {
    const home = join(root, `clean-${c.name}`);
    await mkdir(join(home, "host"), { recursive: true, mode: 0o700 });
    await writeFile(join(home, "host", "stop.json"), JSON.stringify(c.stop), { mode: 0o600 });
    await writeFile(join(home, "host", "service-run.json"), JSON.stringify(c.serviceRun), {
      mode: 0o600,
    });
    const accepted = await readCleanGenerationStop(home, c.record, {
      liveSuccessor: c.liveSuccessor,
    });
    assert.equal(
      Boolean(accepted),
      c.expectedAccepted,
      `cleanGenerationStop mismatch for ${c.name}`,
    );
  }
});

test("readPrivateJson enforces O_NOFOLLOW, O_NONBLOCK FIFO, mode 0600, and 256 KiB cap", async (t) => {
  const root = await trackedMkdtemp(join(tmpdir(), "areal-private-read-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  assert.equal(await readPrivateJson(join(root, "missing.json")), null);

  const valid = join(root, "valid.json");
  await writeFile(valid, JSON.stringify({ ok: true }), { mode: 0o600 });
  assert.deepEqual(await readPrivateJson(valid), { ok: true });

  const linkPath = join(root, "link.json");
  await symlink(valid, linkPath);
  await assert.rejects(readPrivateJson(linkPath));

  const loose = join(root, "loose.json");
  await writeFile(loose, JSON.stringify({ ok: true }), { mode: 0o600 });
  await chmod(loose, 0o644);
  await assert.rejects(readPrivateJson(loose), /权限无效/);

  const oversized = join(root, "oversized.json");
  await writeFile(oversized, " ".repeat(MAX_PRIVATE_JSON_BYTES + 16), { mode: 0o600 });
  await assert.rejects(readPrivateJson(oversized), /超出大小限制/);

  const fifo = join(root, "unwritten.fifo");
  execFileSync("mkfifo", ["-m", "600", fifo]);
  const started = Date.now();
  await assert.rejects(readPrivateJson(fifo), /权限无效/);
  assert.ok(Date.now() - started < 2000, "FIFO read must fail immediately via O_NONBLOCK");
});

"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { createServer } = require("node:net");
const { once } = require("node:events");
const { mkdir, realpath, writeFile, readFile, chmod, stat } = require("node:fs/promises");
const { trackedMkdtemp } = require("./support/host-cleanup.cjs");
const { join } = require("node:path");
const { SharedCoreBackend } = require("../app/src/core/service-client.cjs");
const { readHostReceipt } = require("./support/host-cleanup.cjs");
const { validateResponse } = require("@areal/workbench/desktop-contract/desktop-control");
const { isLifecycleProjection } = require("@areal/workbench/desktop-contract/shared");
const binary = process.env.AREAL_CORE_BIN ?? join(__dirname, "../../../target/debug/areal");
const save = (path, value) => writeFile(path, JSON.stringify(value), { mode: 0o600 });
const read = async (path) => JSON.parse(await readFile(path, "utf8"));
const processInstance = async (pid) => {
  const { stdout } = await require("node:util").promisify(require("node:child_process").execFile)(
    "/bin/ps",
    ["-p", String(pid), "-o", "lstart="],
    { env: { LC_ALL: "C" } },
  );
  return pid + "@" + stdout.trim();
};
async function fixture(
  t,
  extraCapabilities = [],
  helloFields = {},
  physical = false,
  transform = (_method, result) => result,
) {
  const root = await realpath(await trackedMkdtemp("/tmp/ah-host-stop-"));
  const home = join(root, "desktop"),
    hostHome = join(root, "host"),
    profile = join(root, "profile");
  for (const path of [home, profile, join(hostHome, "host")])
    await mkdir(path, { recursive: true, mode: 0o700 });
  t.after(() => require("node:fs/promises").rm(root, { recursive: true, force: true }));
  const hostId = randomUUID();
  let child;
  const socketPath = join(hostHome, "host/control.sock");
  const start = async () => {
    if (!physical) return;
    // Rust 会核对 Unix 对端 PID，真实监听进程退出后只能读取落盘操作回执。
    child = require("node:child_process").spawn(
      process.execPath,
      [
        "-e",
        `
      const server = require("node:net").createServer({pauseOnConnect:true}, socket => process.send("socket", socket));
      server.listen(process.argv[1], () => process.send("ready"));
      process.on("disconnect", () => process.exit());
    `,
        socketPath,
      ],
      { stdio: ["ignore", "ignore", "inherit", "ipc"] },
    );
    await once(child, "message");
    child.on("message", (_, socket) => {
      server.emit("connection", socket);
      socket.resume();
    });
    await chmod(socketPath, 0o600);
    helloFields.pid = child.pid;
  };
  const exit = async () => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, "exit");
    child.kill();
    await exited;
    await require("node:fs/promises").rm(socketPath, { force: true });
  };
  await start();
  t.after(exit);
  await save(join(hostHome, "host/identity.json"), hostId);
  // 此对端模拟未启用清单的旧 Host；非空锁是 V2 清单已发布的持久标记。
  await writeFile(join(hostHome, "host.lock"), "", { mode: 0o600 });
  const prove = async (generation) => {
    await save(join(hostHome, "host/service-run.json"), {
      active: false,
      crashes: [],
      crashLoopStopped: false,
      lastExitKind: "clean",
      lastCleanExitGeneration: generation,
      lastCleanExitHostId: hostId,
    });
  };
  let generation = randomUUID();
  const authFile = join(hostHome, "host/auth.json");
  const descriptor = () =>
    Object.fromEntries(
      Object.entries(helloFields).filter(([key]) =>
        ["pid", "executableVersion", "executableDigest"].includes(key),
      ),
    );
  await writeFile(authFile, JSON.stringify("test-token"), { mode: 0o600 });
  const publish = async () => {
    const lock = await stat(join(hostHome, "host.lock"));
    const bootUUID =
      process.platform === "darwin"
        ? require("node:child_process")
            .execFileSync("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"], { encoding: "utf8" })
            .trim()
        : (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim();
    const exe = await stat(process.execPath);
    await save(join(hostHome, "host/auth-binding.json"), {
      executable: [exe.dev, exe.ino],
      uid: lock.uid,
      bootUUID: bootUUID.toLowerCase(),
      lock: [lock.dev, lock.ino],
      tokenDigest: require("node:crypto").createHash("sha256").update("test-token").digest("hex"),
      identity: {
        version: 1,
        hostId,
        generation,
        socketPath,
        authFile,
        pid: process.pid,
        executableVersion: "0.1.0",
        ...descriptor(),
      },
    });
  };
  await publish();
  const calls = [],
    sockets = new Set(),
    operations = new Map();
  let handler, onSettings;
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let bytes = "";
    socket.on("data", (chunk) => {
      bytes += chunk;
      for (;;) {
        const end = bytes.indexOf("\n");
        if (end < 0) break;
        const request = JSON.parse(bytes.slice(0, end));
        bytes = bytes.slice(end + 1);
        calls.push(request);
        void (async () => {
          let result;
          if (request.method === "hello") {
            assert.equal(request.params.authToken, "test-token");
            result = {
              pid: process.pid,
              executableVersion: "0.1.0",
              ...helloFields,
              version: 1,
              hostId,
              generation,
              ownerNonce: randomUUID(),
              capabilities: [
                "runtimeMetadataV1",
                "credentialVault",
                "submissionJournal",
                "remoteGatewayV1",
                "updates",
                "stopStateV1",
                ...extraCapabilities,
                "activity",
                "idleReleaseV1",
                "stopOperations",
                "nativeDesktopV2",
                "projects",
                "scheduledActivation",
                "scheduledPreparation",
              ],
            };
          } else if (request.method === "host.shellSettings.read") {
            assert.equal(request.params.expectedGeneration, generation);
            result = onSettings
              ? await onSettings(request, socket)
              : {
                  generation,
                  revision: 1,
                  hardwareAcceleration: true,
                  networkSettings: { httpProxy: "", httpProxyNoProxy: "", httpProxyCaCertPath: "" },
                };
          } else if (request.method === "host.sessionEnv.names") result = { names: [] };
          else if (request.method === "host.updateStatus")
            result = { restartPending: false, operation: null };
          else if (request.method === "host.release")
            result = { requestId: request.params.requestId, generation, state: "armed" };
          else if (
            request.method === "host.stopState" &&
            !extraCapabilities.includes("stopStateV1")
          )
            result = { hostId, generation, state: "attachable" };
          else if (request.method === "host.status")
            result = {
              hostId,
              generation,
              state: "running",
              stopIntent: false,
              restartPending: false,
            };
          else if (
            request.method === "host.activity" &&
            calls.some((r) => r.method === "host.status")
          )
            result = { complete: true, projects: [], totalActiveTasks: 0 };
          else if (handler) result = await handler(request, socket);
          else result = { operation: operations.get(request.params.requestId) ?? null };
          result = transform(request.method, result);
          const stop = request.method === "host.stop" ? result : result?.operation;
          if (physical && stop?.state === "completed" && stop.generation === generation) {
            await mkdir(join(hostHome, "host/operations"), { recursive: true, mode: 0o700 });
            const key = require("node:crypto")
              .createHash("sha256")
              .update(stop.requestId)
              .digest("hex");
            await save(join(hostHome, "host/operations", key + ".json"), { receipt: stop });
            await prove(generation);
            // 已接收的连接在父进程中。先等夹具监听进程退出，再交付已完成回执，
            // 使后续查询不会撞上正在退出、已无法处理新连接的旧监听器。
            await exit();
            if (!socket.destroyed)
              socket.end(JSON.stringify({ version: 1, id: request.id, result }) + "\n");
            return;
          }
          if (!socket.destroyed)
            socket.write(
              JSON.stringify(
                result && typeof result === "object" && "__rpcError" in result
                  ? { version: 1, id: request.id, error: result.__rpcError }
                  : { version: 1, id: request.id, result },
              ) + "\n",
            );
        })().catch((error) => {
          socket.destroy(error);
        });
      }
    });
    socket.on("error", () => {});
  });
  if (!physical) {
    server.listen(socketPath);
    await once(server, "listening");
    await chmod(socketPath, 0o600);
  }
  const backend = new SharedCoreBackend({
    app: { getPath: () => profile },
    home,
    hostHome,
    binary,
    guiProfile: profile,
  });
  backend.desktopOwner.target = {
    home: hostHome,
    hostId,
    generation,
    pid: helloFields.pid ?? process.pid,
  };
  backend.desktopOwner.assertOwned = (client) => assert.equal(client.hostId, hostId);
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening) await new Promise((done) => server.close(done));
  });
  const receipt = (requestId, state = "completed", projects = []) => ({
    version: 1,
    requestId,
    hostId,
    generation,
    strategy: "cancel",
    state,
    projects,
  });
  return {
    root,
    home,
    hostHome,
    profile,
    hostId,
    generation,
    calls,
    sockets,
    operations,
    backend,
    receipt,
    prove,
    exit,
    active: () => read(join(hostHome, "host/lifecycle.json")),
    importIntent: async (requestId, fields = {}) => {
      const pid = helloFields.pid ?? process.pid;
      await save(join(profile, "host-intents.json"), {
        version: 1,
        pending: [
          {
            kind: "stopHost",
            home: hostHome,
            requestId,
            hostId,
            generation,
            strategy: "cancel",
            pid,
            processInstance: await processInstance(pid),
            ...fields,
          },
        ],
      });
    },
    setSettings: (value) => {
      onSettings = value;
    },
    attach: async (previous) => {
      const { HostClient } = require("@areal/client/node");
      const client = new HostClient({ nativeDesktop: true });
      await client.connect(hostHome);
      t.after(() => client.close());
      await backend.connectNativeHost(client, profile, previous);
      return client;
    },
    setHandler: (value) => {
      handler = value;
    },
    setGeneration: async (value) => {
      generation = value;
      await exit();
      await start();
      await publish();
    },
  };
}

for (const failure of [
  { code: "CAPABILITY_UNAVAILABLE" },
  { code: "TIMEOUT", recovery: { kind: "retryRead" } },
  { code: "SERVICE_NOT_READY" },
]) {
  test(`automatic ${failure.code} recovery stays loading throughout published states`, async (t) => {
    const f = await fixture(t);
    const states = [];
    f.backend.identity = `${f.hostId}:${f.generation}`;
    f.backend.onChange = () => states.push(f.backend.snapshot().connection.state);
    const error = Object.assign(new Error("synthetic recoverable connection failure"), failure);
    f.backend.initialize = async () => {
      throw error;
    };
    t.after(() => f.backend.clearReconnect());
    await assert.rejects(f.backend.init({ automatic: true }), (cause) => cause === error);
    assert.ok(f.backend.reconnectTimer);
    assert.ok(states.length > 0);
    assert.equal(states.includes("unavailable"), false);
    assert.equal(f.backend.connectionState.state, "connecting");
  });
}

test("repeated disconnect notifications keep one automatic retry and loading state", async (t) => {
  const f = await fixture(t);
  f.backend.identity = `${f.hostId}:${f.generation}`;
  const states = [];
  f.backend.onChange = () => states.push(f.backend.snapshot().connection.state);
  t.after(() => f.backend.clearReconnect());
  f.backend.disconnected();
  const originalTimer = f.backend.reconnectTimer;
  assert.ok(originalTimer);
  f.backend.disconnected();
  assert.equal(f.backend.reconnectTimer, originalTimer);
  assert.deepEqual(states, ["connecting", "connecting"]);
});

for (const failure of [
  { code: "DISCONNECTED", submissionUnknown: true },
  { code: "storageAuthorizationRequired" },
  { code: "TIMEOUT" },
  { code: "PREREQUISITE_REQUIRED", prerequisite: { reason: "python-unavailable" } },
]) {
  test(`automatic ${failure.code} ${failure.submissionUnknown ? "UNKNOWN" : "failure"} stays unavailable without retry`, async (t) => {
    const f = await fixture(t);
    f.backend.identity = `${f.hostId}:${f.generation}`;
    const error = Object.assign(new Error("synthetic confirmed failure"), failure);
    f.backend.initialize = async () => {
      throw error;
    };
    t.after(() => f.backend.clearReconnect());
    await assert.rejects(f.backend.init({ automatic: true }), (cause) => cause === error);
    assert.equal(f.backend.connectionState.state, "unavailable");
    assert.equal(f.backend.connectionState.message, error.message);
    assert.equal(f.backend.connectionState.prerequisite, failure.prerequisite);
    assert.ok(!f.backend.reconnectTimer);
  });
}

test("Desktop startup ignores an old stayStopped profile and interrupted upgrade files", async (t) => {
  const f = await fixture(t);
  const control = join(f.profile, "service-control.json");
  const stop = JSON.stringify({
    version: 4,
    home: f.home,
    stoppedByUser: true,
    references: [],
    afterExit: "stayStopped",
  });
  await writeFile(control, stop, { mode: 0o600 });
  await writeFile(join(f.hostHome, "host/desktop-upgrade.json"), "{", { mode: 0o600 });
  let starts = 0;
  f.backend.initialize = async () => {
    starts++;
    f.backend.status.connected = true;
  };
  await f.backend.init();
  assert.equal(starts, 1);
  assert.equal(f.backend.status.connected, true);
  assert.equal(await readFile(control, "utf8"), stop);
});
test("Host activity is passive and whole-Host stop is bound to one dispatch", async (t) => {
  const f = await fixture(t, [], {}, true);
  const activity = {
    complete: true,
    projects: [
      {
        projectId: "cli-only",
        state: "observed",
        activeTasks: 1,
        activeTurns: 1,
        activeGoals: 0,
        pendingQueueItems: 0,
        idleAllowed: false,
      },
    ],
    totalActiveTasks: 1,
  };
  f.setHandler(async (request) => {
    if (request.method === "host.activity") return activity;
    if (request.method === "host.operation")
      return { operation: f.receipt(request.params.requestId) };
    assert.equal(request.method, "host.stop");
    return f.receipt(request.params.requestId);
  });
  let closed = false;
  f.backend.nativeHost = { close: () => (closed = true) };
  f.backend.status.connected = true;
  f.backend.connectionState = { state: "ready" };
  assert.deepEqual(await f.backend.readHostActivity(), activity);
  const result = await f.backend.requestHostStop({ strategy: "cancel" });
  assert.equal(
    result.stopped,
    true,
    JSON.stringify({ result, calls: f.calls.map((r) => r.method) }),
  );
  assert.equal(result.operation.kind, "stopHost");
  assert.doesNotThrow(() =>
    validateResponse("serviceLifecycle", { operation: "quitInterface" }, result),
  );
  assert.equal(f.calls.filter((request) => request.method === "host.stop").length, 1);
  assert.equal(closed, true);
  assert.equal(f.backend.snapshot().connection.state, "unavailable");
  assert.equal(f.backend.snapshot().connection.recovery, "reconnect");
  assert.equal(f.backend.canReconnect(), false);
  assert.equal(isLifecycleProjection(f.backend.lifecycleProjection()), true);
  f.backend.initialize = async () => {
    f.backend.status.connected = true;
    f.backend.connectionState = { state: "ready" };
  };
  await f.backend.init();
  assert.equal(f.backend.snapshot().connection.state, "ready");
  assert.equal(f.backend.lifecycleViews.size, 0);
});
test("lost stop response is reconciled by original ID during quit", async (t) => {
  const f = await fixture(t, [], {}, true);
  let stopped;
  f.setHandler(async (request, socket) => {
    if (request.method === "host.stop") {
      stopped = request.params.requestId;
      f.operations.set(stopped, f.receipt(stopped, "admissionUnknown"));
      socket.destroy();
      return;
    }
    assert.equal(request.method, "host.operation");
    return { operation: f.operations.get(request.params.requestId) ?? null };
  });
  const first = await f.backend.requestHostStop({ strategy: "cancel" });
  assert.equal(first.stopped, false);
  assert.equal(first.operation.phase, "admissionUnconfirmed");
  assert.equal(f.backend.canReconnect(), false);
  const again = await f.backend.requestHostStop({ strategy: "cancel" });
  assert.equal(again.operation.requestId, stopped);
  assert.equal(again.stopped, false);
  assert.equal(f.calls.filter((request) => request.method === "host.stop").length, 1);
  f.operations.set(stopped, f.receipt(stopped));
  await f.backend.checkLifecycle();
  assert.equal(f.backend.latestLifecycle.stopped, true);
});
test("Host stop receipt requires original identities and completed child proof", () => {
  const reference = {
    kind: "stopHost",
    requestId: randomUUID(),
    home: "/tmp/host",
    hostId: randomUUID(),
    generation: randomUUID(),
    strategy: "cancel",
  };
  const target = {
    projectId: "cli-only",
    serviceId: "core",
    serviceGeneration: randomUUID(),
    requestId: randomUUID(),
    dispatch: "started",
  };
  target.receipt = {
    version: 1,
    requestId: target.requestId,
    projectId: target.projectId,
    serviceId: target.serviceId,
    serviceGeneration: target.serviceGeneration,
    strategy: "cancel",
    state: "completed",
  };
  const receipt = {
    version: 1,
    requestId: reference.requestId,
    hostId: reference.hostId,
    generation: reference.generation,
    strategy: "cancel",
    state: "completed",
    projects: [target],
  };
  assert.equal(readHostReceipt(reference, receipt), receipt);
  for (const delta of [
    { hostId: randomUUID() },
    { generation: randomUUID() },
    { requestId: randomUUID() },
    { strategy: "ifIdle" },
    { projects: [{ ...target, receipt: { ...target.receipt, state: "acceptedPending" } }] },
    { projects: [{ ...target, receipt: { ...target.receipt, serviceGeneration: randomUUID() } }] },
  ])
    assert.throws(() => readHostReceipt(reference, { ...receipt, ...delta }), {
      code: "LIFECYCLE_RECEIPT_INVALID",
    });
});
test("offline original lookup invokes only Rust status with the original home and ID", async (t) => {
  const f = await fixture(t);
  const requestId = randomUUID();
  const calls = [];
  f.backend.lifecycleViews.set(requestId, { requestId, settled: false });
  f.backend.lifecycleCommand = async (command, args) => {
    calls.push([command, ...args]);
    return {
      requestId,
      operation: { requestId, kind: "stopHost", phase: "completed", targets: [] },
      settled: true,
      stopped: true,
    };
  };
  assert.equal((await f.backend.checkLifecycle()).phase, "completed");
  assert.deepEqual(calls, [["status", "--request-id", requestId]]);
  assert.equal(f.calls.length, 0);
});

test("passive activity failure creates no Host directories or starts", async (t) => {
  const f = await fixture(t);
  const missing = join(f.root, "missing");
  f.backend.options.hostHome = missing;
  await assert.rejects(f.backend.readHostActivity());
  await assert.rejects(require("node:fs/promises").stat(missing), { code: "ENOENT" });
  assert.equal(f.calls.length, 0);
});
test("concurrent stop callers share one dispatch and a new intent follows settled refusal", async (t) => {
  const f = await fixture(t, [], {}, true);
  let count = 0;
  f.setHandler(async (request) => {
    assert.equal(request.method, "host.stop");
    count++;
    await new Promise((done) => setTimeout(done, 10));
    return count === 1
      ? { ...f.receipt(request.params.requestId, "blocked"), hostBlocked: true }
      : f.receipt(request.params.requestId);
  });
  const [a, b] = await Promise.all([
    f.backend.requestHostStop({ strategy: "cancel" }),
    f.backend.requestHostStop({ strategy: "cancel" }),
  ]);
  assert.equal(a.operation.requestId, b.operation.requestId);
  assert.equal(a.stopped, false);
  assert.equal(count, 1);
  const c = await f.backend.requestHostStop({ strategy: "cancel" });
  assert.equal(c.stopped, true);
  assert.notEqual(c.operation.requestId, a.operation.requestId);
  assert.equal(count, 2);
});

test("completed original stop cannot clear successor Main attachment", async (t) => {
  const f = await fixture(t, [], {}, true);
  let requestId;
  f.setHandler(async (request) => {
    if (request.method === "host.stop") {
      requestId = request.params.requestId;
      return f.receipt(requestId, "acceptedPending");
    }
    return { operation: f.receipt(request.params.requestId) };
  });
  const first = await f.backend.requestHostStop({ strategy: "cancel" });
  assert.equal(first.stopped, false);
  let closed = false;
  f.backend.nativeHost = { close: () => (closed = true) };
  f.backend.status.connected = true;
  f.backend.connectionState = { state: "ready" };
  const final = await f.backend.checkLifecycle();
  assert.equal(final.phase, "completed");
  assert.equal(closed, false);
  assert.equal(f.backend.snapshot().connection.state, "ready");
});
test("late completion only updates the original generation's stop, preserving the current error", async (t) => {
  const { backend } = await fixture(t);
  const old = randomUUID(),
    current = randomUUID();
  const view = (requestId, stopped = false) => ({
    requestId,
    settled: stopped,
    stopped,
    operation: {
      requestId,
      kind: "stopHost",
      phase: stopped ? "completed" : "acceptedPending",
      targets: [],
    },
  });
  await backend.presentLifecycle(view(old));
  backend.hostStopResources.set(old, backend.nativeHost);
  backend.nativeHost = { close: assert.fail };
  await backend.presentLifecycle(view(current));
  backend.reportLifecycleError(new Error("current generation unavailable"));
  const before = backend.lifecycleProjection();
  await backend.presentLifecycle(view(old, true));
  assert.deepEqual(backend.lifecycleProjection(), {
    ...before,
    operations: [{ ...before.operations[0], phase: "completed" }, before.operations[1]],
  });
  await backend.presentLifecycle(view(current));
  assert.equal(backend.lifecycleProjection().error, undefined);
});

for (const state of ["partial", "settlementIncomplete", "completed"]) {
  test(`${state} original stop is queried without a new stop intent`, async (t) => {
    const f = await fixture(t, [], {}, true);
    let original;
    f.setHandler(async (request) => {
      if (request.method === "host.stop") {
        original = f.receipt(request.params.requestId, state);
        return original;
      }
      assert.equal(request.method, "host.operation");
      assert.equal(request.params.requestId, original.requestId);
      return { operation: original };
    });
    const first = await f.backend.requestHostStop({ strategy: "cancel" });
    const second = await f.backend.requestHostStop({ strategy: "cancel" });
    assert.equal(first.operation.requestId, second.operation.requestId);
    assert.equal(
      second.stopped,
      state === "completed",
      JSON.stringify({ first, second, calls: f.calls.map((r) => r.method) }),
    );
    assert.equal(f.calls.filter((request) => request.method === "host.stop").length, 1);
  });
}
test("automatic initialization checks completed stop without starting Host; explicit reconnect clears it", async (t) => {
  const f = await fixture(t, [], {}, true);
  const requestId = randomUUID();
  f.operations.set(requestId, f.receipt(requestId));
  await f.importIntent(requestId);
  await f.backend.checkLifecycle();
  let starts = 0;
  f.backend.initialize = async () => {
    starts++;
  };
  await f.backend.init({ automatic: true });
  assert.equal(starts, 0);
  assert.equal(f.backend.lifecycleViews.has(requestId), true);
  assert.equal(f.backend.connectionState.recovery, "reconnect");
  assert.equal(f.backend.canReconnect(), false);
  await f.backend.init();
  assert.equal(starts, 1);
  assert.equal(f.backend.lifecycleViews.size, 0);
  assert.equal(
    f.calls.some((request) => request.method === "host.stop"),
    false,
  );
});

test("new explicit stop targets a successor generation after the original completed", async (t) => {
  const f = await fixture(t, [], {}, true);
  f.setHandler(async (request) => {
    if (request.method === "host.stop") {
      const receipt = f.receipt(request.params.requestId);
      assert.equal(request.params.expectedGeneration, receipt.generation);
      f.operations.set(receipt.requestId, receipt);
      return receipt;
    }
    return { operation: f.operations.get(request.params.requestId) };
  });
  const first = await f.backend.requestHostStop({ strategy: "cancel" });
  const successor = randomUUID();
  await f.setGeneration(successor);
  assert.equal(
    (await f.backend.requestHostStop({ strategy: "cancel" })).operation.requestId,
    first.operation.requestId,
  );
  const second = await f.backend.requestHostStop({
    strategy: "cancel",
    expectedTarget: { home: f.hostHome, hostId: f.hostId, generation: successor },
  });
  assert.equal(second.stopped, true);
  assert.equal(f.backend.latestLifecycle.targetGeneration, successor);
  assert.notEqual(first.operation.requestId, second.operation.requestId);
  assert.equal(f.calls.filter((request) => request.method === "host.stop").length, 2);
  assert.equal(
    f.backend.lifecycleViews.get(first.operation.requestId).targetGeneration,
    f.generation,
  );
});
test("blocked automatic startup checks an unproven refusal until the original receipt settles", async (t) => {
  const f = await fixture(t),
    requestId = randomUUID();
  f.operations.set(requestId, f.receipt(requestId, "blocked"));
  await f.importIntent(requestId);
  await f.backend.checkLifecycle();
  let starts = 0;
  f.backend.initialize = async () => {
    starts++;
  };
  await f.backend.init({ automatic: true });
  assert.equal(starts, 0);
  assert.equal(f.backend.connectionState.recovery, "check");
  assert.equal(f.backend.lifecycleViews.has(requestId), true);
  f.operations.set(requestId, { ...f.receipt(requestId, "blocked"), preparationInterrupted: true });
  await f.backend.init();
  assert.equal(starts, 1);
});
test("unverifiable successor discovery does not report the original completion as a fresh stop", async (t) => {
  const f = await fixture(t, [], {}, true);
  f.setHandler(async (request) => {
    if (request.method === "host.stop") {
      const receipt = f.receipt(request.params.requestId);
      f.operations.set(receipt.requestId, receipt);
      return receipt;
    }
    return { operation: f.operations.get(request.params.requestId) };
  });
  await f.backend.requestHostStop({ strategy: "cancel" });
  await writeFile(
    join(f.hostHome, "host/auth-binding.json"),
    JSON.stringify({ version: 1, generation: "invalid" }),
    { mode: 0o600 },
  );
  const unknown = await f.backend.requestHostStop({ strategy: "cancel" });
  assert.equal(unknown.stopped, false);
  assert.equal(unknown.operation.phase, "admissionUnconfirmed");
  assert.equal(f.backend.latestLifecycle.code, "LIFECYCLE_INCOMPLETE");
  assert.equal(f.calls.filter((request) => request.method === "host.stop").length, 1);
});

test("failed explicit reconnect keeps the original Host reference durable", async (t) => {
  const f = await fixture(t, [], {}, true),
    requestId = randomUUID();
  f.operations.set(requestId, f.receipt(requestId));
  await f.importIntent(requestId);
  await f.backend.checkLifecycle();
  f.backend.initialize = async () => {
    throw new Error("explicit reconnect failed");
  };
  await assert.rejects(f.backend.init(), /explicit reconnect failed/);
  assert.equal(f.backend.lifecycleViews.has(requestId), true);
  assert.equal(f.backend.lifecycleViews.get(requestId)?.requestId, requestId);
});
test("missing Core executable preserves the original explicit Host recovery intent", async (t) => {
  const f = await fixture(t, [], {}, true);
  const requestId = randomUUID();
  f.operations.set(requestId, f.receipt(requestId));
  await f.importIntent(requestId);
  await f.backend.checkLifecycle();
  f.backend.options.binary = undefined;
  let reconnects = 0;
  f.backend.connectNativeHost = async () => {
    reconnects++;
  };
  await assert.rejects(f.backend.init(), /Host 后台启动配置不完整/);
  assert.equal(reconnects, 0);
  assert.equal(f.backend.lifecycleViews.has(requestId), true);
  assert.equal(f.backend.lifecycleViews.get(requestId)?.requestId, requestId);
  await assert.rejects(f.backend.initialize(), /Host 后台启动配置不完整/);
  assert.equal(f.backend.lifecycleViews.has(requestId), true);
  assert.equal(f.backend.lifecycleViews.get(requestId)?.requestId, requestId);
  assert.equal(reconnects, 0);
});
test("explicit reconnect rejects a simultaneous new stop before any dispatch", async (t) => {
  const f = await fixture(t, [], {}, true);
  const requestId = randomUUID();
  f.operations.set(requestId, f.receipt(requestId));
  await f.importIntent(requestId);
  await f.backend.checkLifecycle();
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  f.backend.initialize = async () => {
    entered.resolve();
    await release.promise;
  };
  const connecting = f.backend.init();
  await entered.promise;
  await assert.rejects(f.backend.requestHostStop({ strategy: "cancel" }), {
    code: "LIFECYCLE_BLOCKED",
  });
  assert.equal(
    f.calls.some((request) => request.method === "host.stop"),
    false,
  );
  assert.equal(f.backend.lifecycleViews.get(requestId)?.requestId, requestId);
  release.resolve();
  await connecting;
});
test("an in-flight stop rejects reconnect and keeps the new UNKNOWN reference durable", async (t) => {
  const f = await fixture(t),
    entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  let requestId;
  f.setHandler(async (request) => {
    if (request.method === "host.stop") {
      requestId = request.params.requestId;
      const receipt = f.receipt(requestId, "admissionUnknown");
      f.operations.set(requestId, receipt);
      entered.resolve();
      await release.promise;
      return receipt;
    }
    return { operation: f.operations.get(request.params.requestId) };
  });
  let starts = 0;
  f.backend.initialize = async () => {
    starts++;
  };
  const stopping = f.backend.requestHostStop({ strategy: "cancel" });
  await entered.promise;
  await assert.rejects(f.backend.init(), { code: "LIFECYCLE_BLOCKED" });
  assert.equal(starts, 0);
  release.resolve();
  const result = await stopping;
  assert.equal(result.stopped, false);
  assert.equal(f.backend.lifecycleViews.has(requestId), true);
  assert.equal(f.backend.lifecycleViews.get(requestId)?.requestId, requestId);
  await f.backend.init({ automatic: true });
  assert.equal(starts, 0);
  assert.equal(f.backend.lifecycleViews.has(requestId), true);
  assert.equal(f.calls.filter((request) => request.method === "host.stop").length, 1);
});

test("automatic initialization resumes after a definitively refused Host stop", async (t) => {
  const f = await fixture(t);
  const requestId = randomUUID();
  f.operations.set(requestId, { ...f.receipt(requestId, "blocked"), preparationInterrupted: true });
  await f.importIntent(requestId);
  await f.backend.checkLifecycle();
  let starts = 0;
  f.backend.initialize = async () => {
    starts++;
  };
  await f.backend.init({ automatic: true });
  assert.equal(starts, 1);
  assert.equal(f.backend.lifecycleViews.size, 0);
  assert.equal(
    f.calls.some((request) => request.method === "host.stop"),
    false,
  );
});

test("Main keeps one authenticated parent for events, workspace resolution and writes", async (t) => {
  const f = await fixture(t);
  const parent = await f.attach();
  t.after(() => f.backend.closeNativeHost());
  f.backend.status.connected = true;
  assert.equal(f.sockets.size, 1);
  const [events] = f.sockets;
  f.setHandler(async (request, socket) => {
    assert.equal(socket, events);
    assert.equal(request.params.expectedGeneration, parent.generation);
    if (request.method === "workspace.resolve")
      return {
        root: f.root,
        projectId: "project",
        executionProjectId: "project",
        generation: f.generation,
      };
    assert.equal(request.method, "projectless.command");
    return {
      commandId: request.params.commandId,
      receipt: { projectId: "a".repeat(24), cwd: f.root },
    };
  });
  await f.backend.resolveWorkspace("project");
  await f.backend.command("projectless", { operation: "directory", path: f.root });
  assert.deepEqual([...f.sockets], [events]);
  assert.deepEqual(
    f.calls.map((q) => q.method),
    [
      "hello",
      "host.shellSettings.read",
      "host.sessionEnv.names",
      "workspace.resolve",
      "projectless.command",
    ],
  );
  const notice = Promise.withResolvers();
  f.backend.onNotification = notice.resolve;
  events.write(
    JSON.stringify({
      version: 1,
      method: "host.notice",
      params: { generation: f.generation, notice: { id: "one" } },
    }) + "\n",
  );
  assert.deepEqual(await notice.promise, { id: "one" });
});

test(
  "an unexpected callback disconnects the parent and leaves an unconfirmed import unknown",
  { timeout: 5000 },
  async (t) => {
    const f = await fixture(t);
    const requestId = randomUUID();
    f.setHandler(async (request, socket) => {
      assert.equal(request.params.commandId, requestId);
      if (request.method === "native.receipt") return null;
      assert.equal(request.method, "plugins.importArchive");
      const closed = once(socket, "close");
      socket.write(
        JSON.stringify({
          version: 1,
          method: "core.callback",
          params: { requestId: "unexpected" },
        }) + "\n",
      );
      await closed;
      return {};
    });
    await f.attach();
    t.after(() => f.backend.shutdown());
    f.backend.status.connected = true;
    await assert.rejects(
      f.backend.command("manage", {
        operation: "pluginArchiveImport",
        requestId,
        projectId: "project",
        path: join(f.root, "plugin.zip"),
        expectedRevision: 0,
      }),
      { requestId, submissionUnknown: true },
    );
    assert.equal(f.backend.status.connected, false);
    assert.deepEqual(
      f.calls.map((q) => q.method),
      [
        "hello",
        "host.shellSettings.read",
        "host.sessionEnv.names",
        "plugins.importArchive",
        "hello",
        "native.receipt",
      ],
    );
  },
);

test("failed initial native subscription never schedules a reconnect", async (t) => {
  const f = await fixture(t);
  const reconnect = t.mock.method(f.backend, "scheduleReconnect", () => {});
  f.setSettings(async () => ({ __rpcError: { code: "FORBIDDEN", message: "denied" } }));
  f.backend.initialize = () => f.attach();
  await assert.rejects(f.backend.init(), { code: "FORBIDDEN" });
  assert.equal(reconnect.mock.callCount(), 0);
});

test("shutdown aborts a stalled native subscription", { timeout: 3000 }, async (t) => {
  const f = await fixture(t);
  const subscribed = Promise.withResolvers();
  f.setSettings(async (request, socket) => {
    assert.equal(request.method, "host.shellSettings.read");
    const closed = once(socket, "close");
    subscribed.resolve({ closed });
    await closed;
  });
  const connecting = f.attach();
  const { closed } = await subscribed.promise;
  const rejected = assert.rejects(connecting, /disconnected/);
  await f.backend.shutdown();
  await Promise.all([closed, rejected]);
  assert.equal(f.sockets.size, 0);
});

test("closing during discovery cancels hello and permits a fresh connection", async (t) => {
  const { HostClient } = require("@areal/client/node");
  const f = await fixture(t);
  const client = new HostClient();
  t.after(() => client.close());
  const connecting = client.connect(f.hostHome);
  client.close();
  await assert.rejects(connecting, /Host client closed/);
  assert.equal(client.socket, undefined);
  assert.equal(f.sockets.size, 0);
  assert.deepEqual(f.calls, []);
  await client.connect(f.hostHome);
  assert.equal(client.generation, f.generation);
});

test("cancelled native import during discovery is known unsent", async (t) => {
  const f = await fixture(t);
  f.setHandler(async () => ({ attachmentId: "native" }));
  await f.attach();
  f.backend.status.connected = true;
  const requestId = randomUUID();
  f.backend.closeNativeHost();
  const command = f.backend.command("manage", {
    operation: "pluginArchiveImport",
    requestId,
    projectId: "project",
    path: join(f.root, "plugin.zip"),
    expectedRevision: 0,
  });
  await assert.rejects(command, (error) => {
    assert.notEqual(error.code, "HOST_IDENTITY_CHANGED");
    assert.equal(error.requestId, requestId);
    assert.equal(error.submissionUnknown, false);
    assert.deepEqual(error.outcome, { kind: "noMutation" });
    return true;
  });
  assert.deepEqual(
    f.calls.map((q) => q.method),
    ["hello", "host.shellSettings.read", "host.sessionEnv.names"],
  );
});

test("native RPC refuses a new Host generation before sending an operation", async (t) => {
  const f = await fixture(t);
  f.setHandler(async () => ({ attachmentId: "native" }));
  await f.attach();
  t.after(() => f.backend.closeNativeHost());
  f.backend.status.connected = true;
  const disconnected = once(f.backend.nativeHost.client.socket, "close");
  await f.setGeneration(randomUUID());
  for (const socket of f.sockets) socket.destroy();
  await disconnected;
  await assert.rejects(f.backend.resolveWorkspace("project"));
  assert.equal(
    f.calls.some((q) => q.method === "workspace.resolve"),
    false,
  );
  f.backend.clearReconnect();
});

test("initial workspace registers through the native Host without a Node projection", async (t) => {
  const f = await fixture(t);
  f.setHandler(async (request) => {
    assert.equal(request.method, "worktree.project.add");
    assert.equal(request.params.root, f.root);
    assert.equal(request.params.expectedGeneration, f.generation);
    assert.ok(request.params.commandId);
    return { commandId: request.params.commandId, receipt: { projectId: "a".repeat(24) } };
  });
  await f.attach();
  t.after(() => f.backend.closeNativeHost());
  f.backend.status.connected = true;
  f.backend.init = async () => {};
  assert.equal(await f.backend.addProject(f.root), "a".repeat(24));
});

test("cross-generation native reconnect verifies the old Host exited", async (t) => {
  const f = await fixture(t);
  f.setHandler(async (request) => {
    throw new Error(`unexpected ${request.method}`);
  });
  const oldGeneration = f.generation;
  const oldTarget = { ...f.backend.desktopOwner.target, generation: oldGeneration, pid: 999999 };
  f.backend.desktopOwner.target = oldTarget;
  f.backend.nativeHostGeneration = oldGeneration;
  const nextGeneration = randomUUID();
  await f.setGeneration(nextGeneration);
  await f.attach(oldTarget);
  t.after(() => f.backend.closeNativeHost());
  assert.equal(f.backend.nativeHostGeneration, nextGeneration);
});

test("cross-generation native reconnect fails closed when old Host exit is unconfirmed", async (t) => {
  const f = await fixture(t);
  f.setHandler(async (request) => {
    throw new Error(`unexpected ${request.method}`);
  });
  const oldGeneration = f.generation;
  const oldTarget = {
    ...f.backend.desktopOwner.target,
    generation: oldGeneration,
    pid: process.pid,
  };
  f.backend.desktopOwner.target = oldTarget;
  f.backend.nativeHostGeneration = oldGeneration;
  const nextGeneration = randomUUID();
  await f.setGeneration(nextGeneration);
  await assert.rejects(f.attach(oldTarget), { code: "LIFECYCLE_INCOMPLETE" });
  assert.equal(f.backend.nativeHostGeneration, oldGeneration);
  assert.equal(f.backend.desktopOwner.target.generation, oldGeneration);
});

test("projectless picker submits the selected directory through the native source", async (t) => {
  const f = await fixture(t);
  const request = { operation: "directory", path: f.root };
  f.setHandler(async (frame) => {
    assert.equal(frame.method, "projectless.command");
    assert.equal(frame.params.expectedGeneration, f.generation);
    assert.equal(frame.params.path, request.path);
    assert.equal(frame.params.operation, request.operation);
    assert.ok(frame.params.commandId);
    return {
      commandId: frame.params.commandId,
      receipt: { projectId: "a".repeat(24), cwd: f.root },
    };
  });
  await f.attach();
  t.after(() => f.backend.closeNativeHost());
  f.backend.status.connected = true;
  assert.deepEqual(await f.backend.command("projectless", request), {
    projectId: "a".repeat(24),
    cwd: f.root,
  });
});

test("a selected plugin archive imports through a one-shot RPC without Node", async (t) => {
  const f = await fixture(t);
  const { PluginArchives } = require("../app/src/core/plugin-archives.cjs");
  const requestId = randomUUID();
  f.setHandler(async (frame) => {
    if (frame.method === "workspace.resolve") {
      assert.equal(frame.params.projectId, "project");
      return {
        root: f.root,
        projectId: "project",
        executionProjectId: "project",
        generation: f.generation,
      };
    }
    assert.equal(frame.method, "plugins.importArchive");
    assert.deepEqual(frame.params, {
      operation: "pluginArchiveImport",
      projectId: "project",
      path: join(f.root, "plugin.zip"),
      expectedRevision: 7,
      requestId,
      commandId: requestId,
      expectedGeneration: f.generation,
    });
    return { commandId: requestId, receipt: { id: "imported-plugin" } };
  });
  await f.attach();
  t.after(() => f.backend.closeNativeHost());
  f.backend.status.connected = true;

  const archives = new PluginArchives({
    backend: f.backend,
    choose: async () => ({ canceled: false, filePaths: [join(f.root, "plugin.zip")] }),
  });
  const selection = await archives.command(
    { operation: "pluginArchivePick", projectId: "project" },
    () => {},
  );
  assert.deepEqual(
    await archives.command(
      {
        operation: "pluginArchiveImport",
        projectId: "project",
        selectionToken: selection.selectionToken,
        requestId,
        expectedRevision: 7,
      },
      () => {},
    ),
    { id: "imported-plugin" },
  );
  const business = f.calls.filter((frame) => frame.method === "plugins.importArchive");
  assert.equal(business.length, 1);
});

test("Main business commands require the native Host attachment", async (t) => {
  const f = await fixture(t);
  f.backend.status.connected = true;
  await assert.rejects(f.backend.command("manage", { operation: "pluginArchiveImport" }), {
    code: "CAPABILITY_UNAVAILABLE",
    outcome: { kind: "noMutation" },
  });
  assert.equal(f.backend.snapshot().desktopCapabilities.currentCommands, false);
});

test("native command late replies cannot settle a replacement source or replay a mutation", async (t) => {
  const f = await fixture(t);
  let release;
  const reply = new Promise((resolve) => {
    release = resolve;
  });
  let admitted;
  const entered = new Promise((resolve) => {
    admitted = resolve;
  });
  f.setHandler(async (frame) => {
    assert.equal(frame.method, "plugins.importArchive");
    admitted();
    await reply;
    return { commandId: frame.params.commandId, receipt: { id: "imported-plugin" } };
  });
  await f.attach();
  t.after(() => f.backend.closeNativeHost());
  f.backend.status.connected = true;
  const requestId = randomUUID();
  const pending = f.backend.command("manage", {
    operation: "pluginArchiveImport",
    projectId: "project",
    path: join(f.root, "plugin.zip"),
    expectedRevision: 0,
    requestId,
  });
  const rejected = assert.rejects(
    pending,
    (error) =>
      error.code === "RESYNC_REQUIRED" &&
      error.requestId === requestId &&
      error.submissionUnknown === true,
  );
  await entered;
  f.backend.nativeHostEpoch = {};
  release();
  await rejected;
  assert.equal(f.calls.filter((frame) => frame.method === "plugins.importArchive").length, 1);
});

test("a native Core rejection keeps its original ID and no-mutation outcome", async (t) => {
  const f = await fixture(t);
  const requestId = randomUUID();
  f.backend.nativeHostSource = "source";
  f.backend.nativeHostEpoch = {};
  f.backend.nativeHost = {
    closed: false,
    async call() {
      throw Object.assign(new Error("Core rejected task request"), { code: "TASK_REJECTED" });
    },
  };
  f.backend.status.connected = true;
  await assert.rejects(
    f.backend.command("manage", {
      operation: "pluginArchiveImport",
      projectId: "project",
      path: join(f.root, "plugin.zip"),
      expectedRevision: 0,
      requestId,
    }),
    {
      code: "TASK_REJECTED",
      requestId,
      submissionUnknown: false,
      outcome: { kind: "rejected" },
    },
  );
});

test("Main cannot forward Renderer-owned Host commands", async (t) => {
  const f = await fixture(t);
  f.setHandler(async () => ({ attachmentId: "native" }));
  await f.attach();
  t.after(() => f.backend.closeNativeHost());
  f.backend.status.connected = true;
  for (const [command, operation] of [
    ["cloud", "status"],
    ["cloudSession", "create"],
    ["resources", "skills"],
    ["prepareCreator", "prepare"],
    ["projectless", "prepare"],
    ["manage", "processStart"],
  ])
    await assert.rejects(f.backend.command(command, { operation }), { code: "FORBIDDEN" });
  assert.deepEqual(
    f.calls.map((q) => q.method),
    ["hello", "host.shellSettings.read", "host.sessionEnv.names"],
  );
});

test("quit waits for the window cleanup receipt, including an in-flight start", async (t) => {
  const { backend } = await fixture(t);
  let confirm;
  const receipt = new Promise((resolve) => {
    confirm = resolve;
  });
  backend.windowLeases = { settle: () => receipt };
  let complete = false;
  const quit = backend.prepareQuit().then(() => {
    complete = true;
  });
  await Promise.resolve();
  assert.equal(complete, false);
  confirm();
  await quit;
  assert.equal(complete, true);
  backend.windowLeases = {
    settle: async () => {
      throw new Error("unconfirmed");
    },
  };
  await assert.rejects(backend.prepareQuit(), /unconfirmed/);
});

test("native attachment verifies Host and settings without a second shell subscription", async (t) => {
  const f = await fixture(t);
  const settings = {
    httpProxy: "",
    httpProxyNoProxy: "localhost",
    httpProxyCaCertPath: "",
    showInMenuBar: false,
    betaUpdates: true,
    taskNotifications: false,
    permissionNotifications: false,
    questionNotifications: false,
    turnNotifications: "never",
    notificationSound: "silent",
  };
  let events;
  f.setSettings(async (frame, socket) => {
    events = socket;
    assert.equal(frame.method, "host.shellSettings.read");
    return {
      generation: f.generation,
      revision: 1,
      hardwareAcceleration: true,
      networkSettings: settings,
    };
  });
  await f.attach();
  t.after(() => f.backend.closeNativeHost());
  const snapshot = f.backend.snapshot();
  assert.equal(snapshot.networkSettingsVerified, true);
  const { DEFAULT_SNAP_SHOT_SETTINGS } = require("@areal/workbench/desktop-contract/snapshots");
  const defaults = { fileOpenTarget: "system", snapShot: DEFAULT_SNAP_SHOT_SETTINGS };
  assert.deepEqual(snapshot.library.settings, { ...defaults, ...settings });
  const changed = Promise.withResolvers();
  f.backend.onChange = changed.resolve;
  const next = { ...settings, taskNotifications: true, turnNotifications: "always" };
  events.write(
    JSON.stringify({
      version: 1,
      method: "host.shellSettings.changed",
      params: {
        generation: f.generation,
        revision: 2,
        hardwareAcceleration: true,
        networkSettings: next,
      },
    }) + "\n",
  );
  await changed.promise;
  assert.deepEqual(f.backend.snapshot().library.settings, { ...defaults, ...next });
  assert.deepEqual(snapshot.verifiedDesktopHost, { hostId: f.hostId, generation: f.generation });
  assert.equal("projects" in snapshot, false);
  assert.equal(
    f.calls.some((q) =>
      ["web.ticket", "shell.subscribe", "project.ensure", "backend.ensure"].includes(q.method),
    ),
    false,
  );
  f.backend.closeNativeHost();
  assert.equal(f.backend.snapshot().verifiedDesktopHost, undefined);
  assert.equal(f.backend.snapshot().networkSettingsVerified, false);
});

test("workspace resolution refuses a late reply after attachment replacement", async (t) => {
  const f = await fixture(t);
  f.backend.status.connected = true;
  f.backend.nativeHostEpoch = {};
  f.backend.nativeHostCall = async (method, params) => {
    assert.equal(method, "workspace.resolve");
    assert.equal(params.projectId, "original");
    f.backend.nativeHostEpoch = {};
    return { root: f.root, executionProjectId: "original" };
  };
  await assert.rejects(f.backend.resolveWorkspace("original"), /尚未确认/);
});

test("Main checks service status for install over native Host RPC", async (t) => {
  const f = await fixture(t);
  const rows = [
    {
      projectId: "project",
      root: "/synthetic/project",
      started: true,
      observation: "known",
      restartSafe: false,
      resources: [],
      pendingRequests: [{ threadId: "thread", awaitingResponse: false }],
    },
  ];
  const status = {
    canStop: false,
    connected: true,
    busy: true,
    starting: 0,
    providerUpdating: false,
    projects: rows,
  };
  const operations = [];
  f.setHandler(async (q) => {
    assert.equal(q.method, "resources.status");
    assert.deepEqual(q.params, { expectedGeneration: f.generation });
    operations.push("status");
    return status;
  });
  await f.attach();
  t.after(() => f.backend.closeNativeHost());
  f.backend.status.connected = true;
  assert.deepEqual(await f.backend.serviceStatus(), status);
  assert.deepEqual(operations, ["status"]);
});

test("native update readiness observes Host resources and treats missing observations as busy", async (t) => {
  const f = await fixture(t);
  assert.equal(await f.backend.hasUpdateWork(), true);

  f.backend.nativeHostEpoch = {};
  f.backend.status.connected = true;
  let canStop = true;
  f.backend.serviceStatus = async () => ({ canStop });
  assert.equal(await f.backend.hasUpdateWork(), false);
  canStop = false;
  assert.equal(await f.backend.hasUpdateWork(), true);
  f.backend.serviceStatus = async () => {
    throw new Error("original connection lost");
  };
  assert.equal(await f.backend.hasUpdateWork(), true);
});

test("native recovery stops through the original Host receipt without Node lifecycle", async (t) => {
  const f = await fixture(t, [], {}, true);
  const { confirmHostStop } = require("../app/src/core/host-quit.cjs");
  f.backend.nativeHostEpoch = {};
  f.backend.status.connected = true;
  f.setHandler(async (q) => {
    if (q.method === "host.activity") return { complete: true, totalActiveTasks: 0, projects: [] };
    assert.equal(q.method, "host.stop");
    const value = f.receipt(q.params.requestId);
    f.operations.set(q.params.requestId, value);
    return value;
  });
  const result = await confirmHostStop(f.backend, async () => ({ response: 1 }));
  assert.equal(result.stopped, true);
  assert.equal(result.operation.kind, "stopHost");
  assert.ok(f.backend.lifecycleViews.has(result.operation.requestId));
  assert.equal(f.backend.status.connected, false);
  assert.equal(f.backend.nativeHostEpoch, undefined);
});

test("Main startup prepares the source and attaches native Host without Node startup or projection", async (t) => {
  const f = await fixture(t);
  const patch = (owner, name, value) => {
    const original = owner[name];
    owner[name] = value;
    t.after(() => {
      owner[name] = original;
    });
  };
  const steps = [];
  patch(f.backend.desktopOwner, "connect", async (client) => {
    steps.push("owner");
    await client.connect(f.hostHome);
    f.backend.desktopOwner.target = {
      home: f.hostHome,
      hostId: client.hostId,
      generation: client.generation,
      pid: client.identity.pid,
      managed: false,
      version: client.hello.executableVersion,
      runtimeMetadata: true,
    };
  });
  f.backend.options = {
    ...f.backend.options,
    binary: "/synthetic/areal",
    guiProfile: f.profile,
    harnessHome: f.hostHome,
  };
  f.backend.prerequisiteCheck = async () => {};
  const attach = f.backend.connectNativeHost.bind(f.backend);
  f.backend.connectNativeHost = async (client, profile, previous) => {
    assert.ok(client.hello.ownerNonce);
    assert.equal(profile, f.profile);
    await attach(client, profile, previous);
    steps.push("native");
  };
  await f.backend.initializeHostBackend();
  assert.deepEqual(steps, ["owner", "native"]);
  assert.equal(f.backend.connectionState.state, "ready");
  assert.equal(f.backend.status.connected, true);
  steps.length = 0;
  await f.backend.initializeHostBackend({ recover: true });
  assert.deepEqual(steps, ["owner", "native"]);
  f.backend.closeNativeHost();
  let revoked = 0;
  f.backend.closeNativeHost = () => {
    revoked++;
  };
  f.backend.connectNativeHost = async () => {
    throw new Error("synthetic native attachment failure");
  };
  await assert.rejects(f.backend.initializeHostBackend(), /synthetic native attachment failure/);
  assert.equal(revoked, 1);
  assert.equal(f.backend.status.connected, false);
});

test("native update readiness requires the original stopped Host PID to exit", async (t) => {
  const { spawn } = require("node:child_process");
  const f = await fixture(t);
  const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
  await once(child, "spawn");
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  const requestId = randomUUID();
  await f.importIntent(requestId, {
    pid: child.pid,
    processInstance: await processInstance(child.pid),
  });
  f.operations.set(requestId, f.receipt(requestId));
  await f.backend.checkLifecycle();
  assert.equal(f.backend.serviceExited, false, "receipt alone is not process exit");
  child.kill();
  await once(child, "exit");
  await f.backend.checkLifecycle();
  assert.equal(f.backend.serviceExited, false, "PID exit alone is not lease proof");
  await f.prove(f.generation);
  await f.backend.checkLifecycle();
  assert.equal(f.backend.serviceExited, true);
  assert.equal(await f.backend.hasUpdateWork(), false);
  f.backend.status.connected = true;
  assert.equal(f.backend.serviceExited, false);
});

test("native application readiness leaves accepted business work with Host", async (t) => {
  const f = await fixture(t);
  f.backend.nativeHostEpoch = {};
  f.backend.status.connected = true;
  f.backend.requireConnection = () =>
    assert.fail("native quit must not read the retired Node snapshot");
  await f.backend.waitForApplicationReady();
});

test("native shutdown revokes its attachment without requesting Node activity", async (t) => {
  const f = await fixture(t);
  f.backend.nativeHostEpoch = {};
  let closed = 0;
  f.backend.nativeHost = { close: () => closed++ };
  f.backend.status.connected = true;
  f.backend.requireConnection = () =>
    assert.fail("native shutdown cannot require a Node projection");
  await f.backend.shutdown();
  assert.equal(closed, 1);
  assert.equal(f.backend.nativeHostEpoch, undefined);
});

test("Host startup failure never falls back to a Main writer", async (t) => {
  const f = await fixture(t);
  const failure = new Error("fixture Host owner unavailable");
  f.backend.initializeHostBackend = async () => {
    throw failure;
  };
  f.backend.prerequisiteCheck = async () => assert.fail("must not initialize Main backend");
  await assert.rejects(f.backend.initialize(), (error) => error === failure);
});

for (const fails of [false, true]) {
  test(`concurrent initialization shares one ${fails ? "failure" : "connection"}`, async (t) => {
    const f = await fixture(t);
    let release,
      starts = 0;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const failure = new Error("fixture initialization failure");
    f.backend.initialize = async () => {
      starts++;
      await gate;
      if (fails) throw failure;
    };
    const pending = Promise.allSettled(Array.from({ length: 8 }, () => f.backend.init()));
    release();
    const results = await pending;
    assert.equal(starts, 1, "concurrent callers must not replace each other's connection");
    assert.equal(f.backend.connecting, null);
    assert.equal(f.backend.initializing, false);
    assert.ok(
      results.every((result) =>
        fails
          ? result.status === "rejected" && result.reason === failure
          : result.status === "fulfilled",
      ),
    );
    if (fails) {
      f.backend.initialize = async () => {
        starts++;
      };
      await f.backend.init();
      assert.equal(starts, 2, "a later explicit retry is allowed after shared failure");
    }
  });
}

test("default desktop profile identity follows the bundled deployment", (t) => {
  const { serviceOptions } = require("../app/src/core/service-config.cjs");
  assert.throws(() => require.resolve("@areal/workbench/desktop-profile"));
  const previous = process.env.AREAL_CORE_DESKTOP_CONFIG;
  t.after(() => {
    if (previous === undefined) delete process.env.AREAL_CORE_DESKTOP_CONFIG;
    else process.env.AREAL_CORE_DESKTOP_CONFIG = previous;
  });
  delete process.env.AREAL_CORE_DESKTOP_CONFIG;
  const app = { isPackaged: false, getPath: () => "/tmp/areal-profile-test" };
  assert.equal(serviceOptions(app).defaultProfile, undefined);
  process.env.AREAL_CORE_DESKTOP_CONFIG = "/tmp/custom-deployment.json";
  assert.equal(serviceOptions(app).defaultProfile, undefined);
});

test("interrupted preparation is observed without replaying stop or starting a project", async (t) => {
  const f = await fixture(t);
  const id = randomUUID();
  await f.importIntent(id);
  f.operations.set(id, { ...f.receipt(id, "acceptedPending"), preparationPending: true });
  assert.equal((await f.backend.checkLifecycle()).phase, "acceptedPending");
  assert.equal(f.backend.lifecyclePending, true);
  f.operations.set(id, { ...f.receipt(id, "blocked"), preparationInterrupted: true });
  assert.equal((await f.backend.checkLifecycle()).phase, "blocked");
  assert.equal(f.backend.lifecyclePending, false);
  assert.equal(
    f.calls.some((q) => ["host.stop", "project.ensure"].includes(q.method)),
    false,
  );
});

for (const stage of ["preparing", "dispatchStarted"]) {
  test(`stopBlockersV1 preserves the blocking operation through inspection: ${stage}`, async (t) => {
    const f = await fixture(t, ["stopBlockersV1"]);
    const requestId = randomUUID();
    const blocker = {
      projectId: randomUUID(),
      method: "project.ensure",
      blockerRequestId: randomUUID(),
      generation: randomUUID(),
      stage,
    };
    const epoch = {};
    f.backend.nativeHostEpoch = epoch;
    f.backend.nativeHostSource = "desktop";
    const workspace = join(f.root, "book-demo");
    f.backend.verifiedDesktopHost = { hostId: f.hostId, generation: f.generation };
    f.backend.resolveWorkspace = async (id, thread, canonical) => {
      assert.equal(id, blocker.projectId);
      assert.equal(canonical, true);
      return { root: workspace, projectName: "book-demo", hidden: true };
    };
    const refusal = { ...f.receipt(requestId, "blocked"), hostBlocked: true, blocker };
    let original = null;
    f.setHandler(async (request) => {
      if (request.method === "host.stop") return refusal;
      assert.equal(request.method, "host.operation");
      return { operation: request.params.requestId === requestId ? refusal : original };
    });
    const result = await f.backend.requestHostStop({ strategy: "cancel", requestId });
    assert.ok(
      f.calls.some((q) => q.method === "hello" && q.params.capabilities.includes("stopBlockersV1")),
    );
    assert.equal(f.calls[0].params.capabilities.includes("stopDiagnosticsV1"), false);
    assert.equal(Object.hasOwn(result.operation, "stopDiagnostic"), false);
    assert.equal(result.operation.requestId, requestId);
    assert.deepEqual(result.operation.blocker, {
      ...blocker,
      projectName: "book-demo",
      workspace,
      hidden: true,
      reason: stage === "preparing" ? "preparing" : "admissionUnknown",
    });
    f.backend.reportLifecycleError(
      Object.assign(new Error("failed"), { operation: result.operation }),
    );
    const unknown = await f.backend.checkLifecycle();
    assert.equal(unknown.blocker.blockerRequestId, blocker.blockerRequestId);
    assert.ok(
      f.calls.some(
        (call) =>
          call.method === "host.operation" && call.params.requestId === blocker.blockerRequestId,
      ),
    );
    assert.ok(isLifecycleProjection(unknown));
    assert.equal(
      isLifecycleProjection({ ...unknown, blocker: { ...unknown.blocker, stage: 5 } }),
      false,
    );
    original = {
      version: 1,
      hostId: f.hostId,
      projectId: blocker.projectId,
      method: blocker.method,
      requestId: blocker.blockerRequestId,
      generation: "wrong",
      state: "completed",
    };
    assert.deepEqual((await f.backend.checkLifecycle()).blocker, unknown.blocker);
    original.generation = blocker.generation;
    original.state = stage === "preparing" ? "blocked" : "admissionUnknown";
    original.error = { code: stage === "preparing" ? "workspaceMissing" : "internalError" };
    const inspected = await f.backend.checkLifecycle();
    assert.equal(
      inspected.blocker.reason,
      stage === "preparing" ? "workspaceMissing" : "admissionUnknown",
    );
    assert.equal(inspected.blocker.state, original.state);
    assert.equal(inspected.phase, "blocked");
    assert.deepEqual(f.backend.snapshot().lifecycle.blocker, inspected.blocker);
    assert.equal(f.calls.filter((call) => call.method === "host.stop").length, 1);
    assert.ok(!f.calls.some((call) => call.method === "project.ensure"));
    assert.throws(
      () =>
        readHostReceipt(refusal, {
          ...refusal,
          blocker: { ...blocker, blockerRequestId: requestId },
        }),
      { code: "LIFECYCLE_RECEIPT_INVALID" },
    );
  });
}

test("synchronous pre-admission host.stop refusal cleans up only the refused reference", async (t) => {
  const f = await fixture(t);
  const refused = randomUUID();
  f.setHandler(async (request) => {
    if (request.method === "host.stop") {
      return {
        __rpcError: {
          code: "admissionUnknown",
          message: "an earlier project operation must be reconciled before activation",
        },
      };
    }
    if (request.method === "host.operation") {
      return { operation: null };
    }
    return {};
  });
  const result = await f.backend.requestHostStop({ strategy: "cancel", requestId: refused });
  assert.equal(result.operation.phase, "blocked");
  assert.deepEqual(await f.active(), []);
  assert.equal(f.backend.lifecycleProjection().blocker, undefined);
  assert.deepEqual(
    f.calls.filter((c) => c.method === "host.operation").map((c) => c.params.requestId),
    [refused],
  );
});

test("named shell handlers authorize the sender and import only the selected project archive once", async (t) => {
  const {
    registerDesktopIpcHandlers,
  } = require("../app/src/core/generated/desktop-ipc-handlers.cjs");
  const { rm, symlink } = require("node:fs/promises");
  const root = await trackedMkdtemp(join(require("node:os").tmpdir(), "areal-shell-ipc-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const link = join(root, "selected");
  await symlink(root, link);
  const handlers = new Map();
  const owner = {};
  let selected = link;
  const writes = [];
  registerDesktopIpcHandlers({
    handleDesktopIpc: (channel, fn) => handlers.set(channel, fn),
    onDesktopIpc() {},
    nativeTheme: { on() {} },
    diagnostics: { record() {} },
    windowController: {
      trusted(event) {
        assert.equal(event, owner);
      },
    },
    showOpenDialog: async () => ({ canceled: !selected, filePaths: selected ? [selected] : [] }),
    serviceBackend: {
      resolveWorkspace: async (id) => ({ executionProjectId: id }),
      command: async (name, request) => {
        writes.push({ name, request });
        return { id: "imported" };
      },
    },
  });
  for (const channel of [
    "choose-project-directory",
    "bug-report",
    "export-diagnostics",
    "reveal-provider-key",
    "plugin-archive",
  ]) {
    await assert.rejects(handlers.get(`areal-core:${channel}`)({}, {}), assert.AssertionError);
  }
  const directory = handlers.get("areal-core:choose-project-directory");
  assert.equal(await directory(owner), await realpath(root));
  selected = null;
  assert.equal(await directory(owner), null);
  const archive = handlers.get("areal-core:plugin-archive");
  const pick = { projectId: "original", operation: "pluginArchivePick" };
  assert.deepEqual(await archive(owner, pick), { ok: true, value: { canceled: true } });
  selected = join(root, "chosen.zip");
  const selection = await archive(owner, pick);
  const request = {
    operation: "pluginArchiveImport",
    projectId: "original",
    selectionToken: selection.value.selectionToken,
    expectedRevision: 7,
    requestId: "original-request",
  };
  assert.equal((await archive(owner, { ...request, projectId: "other" })).ok, false);
  assert.equal((await archive(owner, { ...request, path: "/injected" })).ok, false);
  assert.equal((await archive(owner, request)).ok, true);
  assert.equal((await archive(owner, request)).ok, false);
  const expiring = await archive(owner, pick);
  const expiredAt = Date.now() + 600001;
  t.mock.method(Date, "now", () => expiredAt);
  assert.equal(
    (await archive(owner, { ...request, selectionToken: expiring.value.selectionToken })).ok,
    false,
  );
  assert.deepEqual(writes, [
    {
      name: "manage",
      request: {
        operation: request.operation,
        projectId: request.projectId,
        expectedRevision: 7,
        requestId: "original-request",
        path: selected,
      },
    },
  ]);
});

function stubElectronStorage(t) {
  const electronId = require.resolve("electron", { paths: [join(__dirname, "../app")] });
  const previousElectron = require.cache[electronId];
  require.cache[electronId] = {
    id: electronId,
    filename: electronId,
    loaded: true,
    exports: { safeStorage: { isEncryptionAvailable: () => false } },
  };
  t.after(() => {
    if (previousElectron) require.cache[electronId] = previousElectron;
    else delete require.cache[electronId];
  });
}

test("stop response lost across Main restart loads the original request before attaching a successor", async (t) => {
  const f = await fixture(t);
  let saved;
  f.setHandler(async (request, socket) => {
    if (request.method === "host.stop") {
      [saved] = await f.active();
      assert.equal(saved.requestId, request.params.requestId);
      assert.equal(saved.targetGeneration, f.generation);
      assert.ok(saved.processInstance.startsWith(process.pid + "@"));
      socket.destroy();
      return;
    }
    return { operation: null };
  });
  await f.backend.requestHostStop({ strategy: "cancel" });
  await f.setGeneration(randomUUID());
  const reopened = new SharedCoreBackend({ ...f.backend.options, app: f.backend.app });
  reopened.initialize = async () =>
    reopened.desktopOwner.connect(
      new (require("@areal/client/node").HostClient)(),
      f.hostHome,
      binary,
    );
  await reopened.init();
  assert.equal(reopened.connectionState.recovery, "check");
  assert.equal(
    (await reopened.requestHostStop({ strategy: "cancel" })).operation.requestId,
    saved.requestId,
  );
  assert.equal(
    (await reopened.requestHostStop({ strategy: "cancel", requestId: randomUUID() })).operation
      .requestId,
    saved.requestId,
  );
  assert.equal((await f.active())[0].targetGeneration, f.generation);
  await assert.rejects(readFile(join(f.profile, "host-intents.json")), { code: "ENOENT" });
  assert.equal(f.calls.filter((q) => q.method === "host.stop").length, 1);
});
test("explicit stop rejects a successor after the activity prompt", async (t) => {
  const f = await fixture(t);
  const { confirmHostStop } = require("../app/src/core/host-quit.cjs");
  f.setHandler(async () => ({ complete: true, totalActiveTasks: 1, projects: [] }));
  await assert.rejects(
    confirmHostStop(f.backend, async () => {
      await f.setGeneration(randomUUID());
      return { response: 1 };
    }),
    { code: "HOST_IDENTITY_CHANGED" },
  );
  assert.equal(f.calls.filter((q) => q.method === "host.stop").length, 0);
});
async function archiveFixture(t, scenario = "") {
  const { rm, symlink, rename } = require("node:fs/promises");
  const {
    registerDesktopIpcHandlers,
  } = require("../app/src/core/generated/desktop-ipc-handlers.cjs");
  stubElectronStorage(t);
  const root = await realpath(await trackedMkdtemp("/tmp/gui-archive-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const guiProfile = join(root, scenario === ".areal" ? ".areal" : "", "profile");
  const home = join(guiProfile, scenario === "custom" ? "custom" : "areal-core");
  const hostHome = join(root, ".areal");
  const backend = new SharedCoreBackend({
    app: { getPath: () => root },
    home,
    guiProfile,
    hostHome,
    harnessHome: hostHome,
    binary: "/unused",
    prerequisiteCheck: async () => {},
  });
  backend.desktopOwner.connect = async () => {
    if (scenario === "missing" && !(await stat(join(guiProfile, "moved")).catch(() => null)))
      await rename(home, join(guiProfile, "moved"));
    throw Object.assign(new Error("source import required"), { code: "migrationPending" });
  };
  await mkdir(hostHome);
  await mkdir(guiProfile, { recursive: true });
  if (scenario === "symlink") {
    const target = join(root, "target");
    await mkdir(target);
    await symlink(target, home, "dir");
  } else {
    await mkdir(home);
  }
  if (scenario === ".git") await mkdir(join(home, ".git"));
  await writeFile(join(home, "projects.json"), "old");
  await writeFile(join(hostHome, "config.toml"), "cli");
  await writeFile(join(guiProfile, "sibling"), "other");
  const handlers = new Map();
  registerDesktopIpcHandlers({
    serviceBackend: backend,
    windowController: { trusted: (event) => assert.equal(event, "trusted") },
    handleDesktopIpc: (name, handler) => handlers.set(name, handler),
    onDesktopIpc() {},
    nativeTheme: { on() {} },
  });
  if (scenario === "credentials")
    await writeFile(join(home, "provider-credentials.json"), "opaque");
  assert.equal(handlers.has("areal-core:archive-gui-data"), false);
  const original = await stat(home);
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(backend.init(), { code: "migrationPending" });
    const connection = backend.snapshot().connection;
    assert.equal(connection.code, "migrationPending");
    assert.equal(connection.recovery, undefined);
    const path = scenario === "missing" ? join(guiProfile, "moved") : home;
    assert.equal((await stat(path)).ino, original.ino);
    assert.equal(await readFile(join(path, "projects.json"), "utf8"), "old");
    assert.equal(await readFile(join(hostHome, "config.toml"), "utf8"), "cli");
    assert.equal(await readFile(join(guiProfile, "sibling"), "utf8"), "other");
    if (scenario === "credentials")
      assert.equal(await readFile(join(path, "provider-credentials.json"), "utf8"), "opaque");
    assert.equal(
      (await require("node:fs/promises").readdir(guiProfile)).some((name) =>
        name.startsWith("areal-core.backup-"),
      ),
      false,
    );
  }
}
for (const scenario of ["", "symlink", ".git", ".areal", "custom", "credentials", "missing"]) {
  test("pending migration never exposes profile archival or modifies old data " + scenario, (t) =>
    archiveFixture(t, scenario),
  );
}

test("a ticket before desktop ownership reports service readiness without suggesting quit", async (t) => {
  const root = await realpath(await trackedMkdtemp("/tmp/ah-ticket-not-ready-"));
  const backend = new SharedCoreBackend({
    app: { getPath: () => root, isPackaged: false },
    home: join(root, "core"),
    hostHome: join(root, "host"),
    guiProfile: join(root, "profile"),
    harnessHome: join(root, "harness"),
  });
  t.after(() => backend.dispose?.());
  await assert.rejects(backend.waitForHostTicketOwner(), (error) => {
    assert.equal(error.code, "SERVICE_NOT_READY");
    assert.doesNotMatch(error.message, /退出|quit/i);
    return true;
  });
});

test("controlled exec preserves PID and requires the original apply, stop, clean exit and authenticated staged successor", async (t) => {
  const digest = "b".repeat(64);
  const f = await fixture(t, ["runtimeMetadataV1"], {
    pid: process.pid,
    executableVersion: "0.2.0",
    executableDigest: "a".repeat(64),
    runtimeVersion: "0.2.0",
    bundleDigest: digest,
    stagedRuntime: true,
  });
  const requestId = randomUUID(),
    stopRequestId = randomUUID(),
    prepareId = randomUUID();
  const original = {
    kind: "stopHost",
    hostId: f.hostId,
    home: f.hostHome,
    generation: f.generation,
    strategy: "cancel",
    pid: process.pid,
    processInstance: await processInstance(process.pid),
    requestId,
    update: { prepareId, action: "apply", version: "0.2.0", digest },
  };
  const apply = {
    version: 1,
    requestId,
    action: "apply",
    method: "host.update",
    generation: f.generation,
    hostId: f.hostId,
    targetVersion: "0.2.0",
    stopRequestId,
    state: "completed",
  };
  const stop = { ...f.receipt(stopRequestId), localRelay: { state: "completed" } };
  f.operations.set(requestId, apply);
  f.operations.set(stopRequestId, stop);
  await f.importIntent(requestId, original);
  const intents = join(f.profile, "host-intents.json");
  const before = await readFile(intents);
  const reopened = f.backend;
  const check = async () => {
    await reopened.checkLifecycle();
    return reopened.latestLifecycle;
  };
  f.operations.set(requestId, { ...apply, state: "blocked" });
  assert.equal(
    (await check()).settled,
    false,
    "completed stop needs clean exit even on apply refusal",
  );
  assert.equal(reopened.latestLifecycle.requestId, requestId);
  assert.deepEqual(await readFile(intents), before);
  await assert.rejects(f.active(), { code: "ENOENT" });
  // 首次普通查询只读。桌面随后按原请求编号核对，才会持久化并移除旧引用。
  assert.equal((await check()).settled, false);
  await assert.rejects(readFile(intents), { code: "ENOENT" });
  assert.equal((await f.active())[0].requestId, requestId);
  f.operations.delete(stopRequestId);
  assert.equal((await check()).operation.phase, "blocked");
  assert.equal(reopened.serviceExited, false);
  f.operations.set(requestId, apply);
  f.operations.set(stopRequestId, stop);
  assert.equal((await check()).settled, false, "same generation");
  await f.setGeneration(randomUUID());
  const path = join(f.hostHome, "host/lifecycle.json");
  const entries = await f.active();
  entries[0].update.digest = "c".repeat(64);
  await save(path, entries);
  assert.equal((await check()).settled, false, "wrong successor build");
  entries[0].update.digest = digest;
  await save(path, entries);
  stop.localRelay.state = "settlementIncomplete";
  assert.equal((await check()).code, "LIFECYCLE_RECEIPT_INVALID");
  stop.localRelay.state = "completed";
  assert.equal((await check()).settled, false, "missing clean exit");
  await f.prove(f.generation);
  assert.equal((await check()).outcome, "restarted");
  assert.equal(reopened.serviceExited, false);
  assert.ok(f.calls.every((q) => !["host.stop", "host.update"].includes(q.method)));
});

test("a lost controlled apply reply reconciles both persisted IDs without a second update", async (t) => {
  const digest = "f".repeat(64),
    version = "0.2.0";
  const f = await fixture(t, ["runtimeMetadataV1"], {
    pid: process.pid,
    executableVersion: version,
    executableDigest: "a".repeat(64),
    runtimeVersion: version,
    bundleDigest: digest,
    stagedRuntime: true,
  });
  const backend = f.backend;
  backend.showMessageBox = async () => ({ response: 1 });
  backend.runtimeUpdate = { version, digest, target: backend.desktopOwner.target };
  const stopId = randomUUID();
  const stop = { ...f.receipt(stopId), localRelay: { state: "completed" } };
  let prepareId,
    applyId,
    reattached = 0;
  backend.initialize = async () => {
    reattached++;
  };
  f.setHandler(async ({ method, params }, socket) => {
    if (method === "host.operation") return { operation: f.operations.get(params.requestId) };
    assert.equal(method, "host.update");
    const [ref] = await f.active();
    const result = {
      version: 1,
      requestId: params.requestId,
      method: "host.update",
      action: params.action,
      generation: f.generation,
      hostId: f.hostId,
      targetVersion: version,
    };
    if (params.action === "prepare") {
      prepareId = params.requestId;
      assert.equal(ref.update.prepareId, prepareId);
      assert.equal(ref.update.action, "prepare");
      return { ...result, state: "prepared" };
    }
    applyId = ref.requestId;
    assert.notEqual(applyId, prepareId);
    assert.equal(ref.update.prepareId, prepareId);
    assert.equal(ref.requestId, applyId);
    assert.equal(params.requestId, applyId);
    assert.equal(params.expectedGeneration, f.generation);
    f.operations.set(applyId, { ...result, state: "completed", stopRequestId: stopId });
    f.operations.set(stopId, stop);
    await f.prove(f.generation);
    await f.setGeneration(randomUUID());
    socket.destroy();
  });
  const stopped = [];
  backend.windowLeases = { stopped: (...target) => stopped.push(target) };
  await backend.restartHost();
  assert.deepEqual(stopped, [[f.hostId, f.generation]]);
  assert.equal(reattached, 1);
  assert.deepEqual(
    f.calls.filter((q) => q.method === "host.update").map((q) => q.params.action),
    ["prepare", "apply"],
  );
  assert.equal(f.calls.filter((q) => q.method === "host.stop").length, 0);
  assert.deepEqual(await f.active(), []);
});

async function expectReopen(f) {
  const { DesktopHostOwner, HostClient } = require("@areal/client/node");
  const client = new HostClient();
  try {
    await new DesktopHostOwner().connect(client, f.hostHome, binary, { profile: f.profile });
    assert.equal(client.hostId, f.hostId);
    const active = await f.active().catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    assert.deepEqual(active, []);
  } finally {
    client.close();
  }
}

test("empty pending file does not require an existing Host directory", async (t) => {
  const f = await fixture(t);
  const home = join(f.root, "new-home");
  const intents = join(f.profile, "host-intents.json");
  const empty = { version: 1, pending: [] };
  await save(intents, empty);
  const { hostLifecycle } = require("@areal/client/node");
  const result = await hostLifecycle(binary, home, "status", [], f.profile);
  assert.equal(result.state, "absent");
  assert.deepEqual(await read(intents), empty);
  await assert.rejects(stat(home), { code: "ENOENT" });
  const id = randomUUID();
  const lookup = await hostLifecycle(binary, home, "status", ["--request-id", id], f.profile);
  assert.equal(lookup.requestId, id);
  assert.equal(lookup.outcome, "UNKNOWN");
  assert.equal(lookup.settled, false);
  await assert.rejects(readFile(intents), { code: "ENOENT" });
  await assert.rejects(stat(home), { code: "ENOENT" });
});

for (const reason of ["ownership", "persistence", "process instance"]) {
  test("stop refuses before dispatch on " + reason + " failure", async (t) => {
    const f = await fixture(t);
    if (reason === "ownership") await f.setGeneration(randomUUID());
    if (reason === "persistence") await mkdir(join(f.hostHome, "host/lifecycle.json"));
    if (reason === "process instance") {
      const path = join(f.hostHome, "host/auth-binding.json");
      const binding = await read(path);
      await save(path, { ...binding, identity: { ...binding.identity, pid: 2147483647 } });
    }
    await assert.rejects(f.backend.requestHostStop({ strategy: "cancel" }));
    assert.equal(
      f.calls.some((q) => q.method === "host.stop"),
      false,
    );
    assert.equal(f.backend.lifecycleViews.size, 0);
  });
}

test("settled refusal and verified completion retire their durable stop references", async (t) => {
  const f = await fixture(t, [], {}, true);
  for (const state of ["blocked", "completed"]) {
    f.setHandler(({ params }) => ({
      ...f.receipt(params.requestId, state),
      hostBlocked: state === "blocked",
    }));
    const result = await f.backend.requestHostStop({ strategy: "cancel", requestId: randomUUID() });
    assert.equal(result.operation.phase, state);
    assert.deepEqual(await f.active(), []);
  }
  await expectReopen(f);
});

for (const failure of ["prepare", "apply", "pre-dispatch owner", "pre-dispatch persistence"]) {
  test("restart allows reopening after " + failure + " refusal", async (t) => {
    const f = await fixture(t);
    const backend = f.backend;
    backend.showMessageBox = async () => ({ response: 1 });
    backend.runtimeUpdate = {
      version: "0.2.0",
      digest: "f".repeat(64),
      target: backend.desktopOwner.target,
    };
    let disconnects = 0;
    backend.disconnected = () => {
      disconnects++;
    };
    if (failure === "pre-dispatch persistence")
      await mkdir(join(f.hostHome, "host/lifecycle.json"));
    if (failure === "pre-dispatch owner") await f.setGeneration(randomUUID());
    f.setHandler(({ method, params }) => {
      if (method === "host.operation")
        return { operation: f.operations.get(params.requestId) ?? null };
      assert.equal(method, "host.update");
      if (failure === "prepare")
        return { __rpcError: { code: "updateUnavailable", message: "offer expired" } };
      const receipt = {
        version: 1,
        method,
        action: params.action,
        requestId: params.requestId,
        generation: f.generation,
        hostId: f.hostId,
        targetVersion: "0.2.0",
        state: params.action === "prepare" ? "prepared" : "blocked",
        stopRequestId: randomUUID(),
      };
      f.operations.set(params.requestId, receipt);
      return receipt;
    });
    await assert.rejects(backend.restartHost());
    if (failure !== "apply") assert.equal(disconnects, 0);
    assert.equal(
      f.calls.filter((q) => q.params.action === "apply").length,
      failure === "apply" ? 1 : 0,
    );
    if (failure === "pre-dispatch persistence")
      await require("node:fs/promises").rmdir(join(f.hostHome, "host/lifecycle.json"));
    if (failure.startsWith("pre-dispatch")) await assert.rejects(f.active(), { code: "ENOENT" });
    await expectReopen(f);
  });
}

test("each successful reconnect refreshes the runtime offer once", async (t) => {
  const f = await fixture(t);
  const backend = f.backend;
  let checked = 0;
  backend.options.onConnected = (current) => {
    assert.equal(current, backend);
    checked++;
  };
  backend.initialize = async () => {
    backend.status.connected = true;
  };
  await backend.init();
  await backend.init();
  assert.equal(checked, 1);
  backend.status.connected = false;
  await backend.init({ automatic: true });
  assert.equal(checked, 2);
});

test("cold start consumes a persisted blocked apply without submitting another stop or update", async (t) => {
  const f = await fixture(t);
  const requestId = randomUUID();
  const reference = {
    kind: "stopHost",
    home: f.hostHome,
    requestId,
    hostId: f.hostId,
    generation: f.generation,
    pid: process.pid,
    processInstance: await processInstance(process.pid),
    strategy: "cancel",
    update: { action: "apply", version: "0.2.0", digest: "a".repeat(64), prepareId: randomUUID() },
  };
  await f.importIntent(requestId, reference);
  f.operations.set(requestId, {
    version: 1,
    method: "host.update",
    action: "apply",
    state: "blocked",
    targetVersion: "0.2.0",
    generation: f.generation,
    hostId: f.hostId,
    requestId,
    stopRequestId: randomUUID(),
  });
  await expectReopen(f);
  assert.ok(
    f.calls.every((q) =>
      ["hello", "host.operation", "host.updateStatus", "host.stopState"].includes(q.method),
    ),
  );
});

test("install distinguishes unreachable Host from live activity and identity failures", async (t) => {
  const f = await fixture(t);
  const backend = f.backend;
  const socket = join(backend.options.hostHome, "host/control.sock");
  assert.equal(await backend.installReadiness(), "blocked", "live but not attached");
  backend.status.connected = true;
  backend.serviceStatus = async () => ({ canStop: false });
  assert.equal(await backend.installReadiness(), "blocked");
  backend.serviceStatus = async () => {
    throw Object.assign(new Error(), { code: "HOST_IDENTITY_CHANGED" });
  };
  assert.equal(await backend.installReadiness(), "blocked");
  backend.serviceStatus = async () => ({ canStop: true });
  assert.equal(await backend.installReadiness(), "ready");
  backend.status.connected = false;
  await require("node:fs/promises").unlink(socket);
  assert.equal(await backend.installReadiness(), "offline");
  assert.equal(await backend.hasUpdateWork(), false);
  assert.equal(backend.serviceExited, false);
  assert.ok(
    f.calls.every((call) =>
      ["hello", "host.activity", "host.updateStatus", "host.stopState"].includes(call.method),
    ),
  );
});

test("install bounds a hung Host read without replaying or canceling it", async (t) => {
  const f = await fixture(t);
  f.backend.status.connected = true;
  const pending = Promise.withResolvers();
  f.backend.serviceStatus = () => pending.promise;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const admission = f.backend.installReadiness();
  t.mock.timers.tick(4000);
  assert.equal(await admission, "offline");
  pending.resolve({ canStop: false });
  assert.deepEqual(f.calls, []);
});

test("a replacement generation or pending stop cannot inherit offline admission", async (t) => {
  const { backend } = await fixture(t);
  backend.status.connected = true;
  backend.serviceStatus = async () => {
    backend.desktopOwner.target = { ...backend.desktopOwner.target, generation: randomUUID() };
    throw Object.assign(new Error(), { code: "ETIMEDOUT" });
  };
  assert.equal(await backend.installReadiness(), "blocked");
  backend.serviceStatus = assert.fail;
  backend.lifecycleViews.set(randomUUID(), { settled: false });
  assert.equal(await backend.installReadiness(), "blocked");
});

test("offline shutdown releases local connections without reconnecting to revoke terminals", async (t) => {
  const { backend } = await fixture(t);
  backend.windowLeases = { settle: assert.fail };
  const closed = [];
  backend.nativeHost = { close: () => closed.push("host") };

  await backend.shutdown({ offlineInstall: true });
  assert.deepEqual(closed, ["host"]);
  assert.equal(backend.desktopOwner.target, undefined);
});

for (const field of ["connecting", "initializing", "restarting"]) {
  test(
    "install blocks " + field + " before and during successful and missing Host probes",
    async (t) => {
      const { backend } = await fixture(t);
      const mark = (active) => {
        backend[field] = field === "initializing" ? active : active ? Promise.resolve() : undefined;
      };
      await require("node:fs/promises").unlink(join(backend.options.hostHome, "host/control.sock"));
      mark(true);
      assert.equal(await backend.installReadiness(), "blocked");
      mark(false);
      backend.status.connected = true;
      for (const failure of [true, false]) {
        backend.serviceStatus = async () => {
          mark(true);
          if (failure) throw Object.assign(new Error(), { code: "ENOENT" });
          return { canStop: true };
        };
        assert.equal(await backend.installReadiness(), "blocked");
        mark(false);
      }
    },
  );
}

for (const [condition, method, change, code] of [
  [
    "missing capability",
    "hello",
    (r) => ({ ...r, capabilities: r.capabilities.filter((c) => c !== "stopStateV1") }),
    "CAPABILITY_UNAVAILABLE",
  ],
  ["different protocol", "hello", (r) => ({ ...r, protocolMajor: 2 }), "HOST_IDENTITY_CHANGED"],
  [
    "authentication",
    "hello",
    () => ({ __rpcError: { code: "unauthorized", message: "denied" } }),
    "unauthorized",
  ],
  ["stopping", "host.stopState", (r) => ({ ...r, state: "stopping" }), "LIFECYCLE_INCOMPLETE"],
  ["unsettled", "host.stopState", (r) => ({ ...r, state: "unsettled" }), "LIFECYCLE_INCOMPLETE"],
  [
    "stale state",
    "host.stopState",
    (r) => ({ ...r, generation: randomUUID() }),
    "HOST_IDENTITY_CHANGED",
  ],
  [
    "unconfirmed update",
    "host.updateStatus",
    () => ({ restartPending: true }),
    "LIFECYCLE_INCOMPLETE",
  ],
]) {
  test("Rust refuses unsafe v1 attachment on " + condition, async (t) => {
    const f = await fixture(t, [], {}, false, (name, result) =>
      name === method ? change(result) : result,
    );
    const { hostLifecycle } = require("@areal/client/node");
    const result = await hostLifecycle(binary, f.hostHome, "ensure-running", [], f.profile);
    assert.equal(result.code, code);
    assert.equal(result.outcome, "UNKNOWN");
    assert.ok(
      f.calls.every((q) => ["hello", "host.updateStatus", "host.stopState"].includes(q.method)),
    );
    await assert.rejects(f.active(), { code: "ENOENT" });
  });
}

test("one transport loss authorizes one automatic reconnect without CLI polling", async (t) => {
  const { backend } = await fixture(t);
  backend.identity = {};
  let count = 0;
  backend.initialize = async () => {
    count++;
    throw Object.assign(new Error("unavailable"), { code: "DISCONNECTED" });
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  backend.scheduleReconnect();
  backend.scheduleReconnect();
  t.mock.timers.tick(500);
  await new Promise(setImmediate);
  t.mock.timers.tick(60000);
  await new Promise(setImmediate);
  assert.equal(count, 1);
  assert.equal(backend.connectionState.state, "unavailable");
  assert.ok(!backend.reconnectTimer);
});

for (const failure of [
  "requestConflict",
  "methodNotFound",
  "internalError",
  "blocked",
  "disconnect",
  "lost follow-up",
]) {
  test("pre-apply refusal retires its anchor after " + failure, async (t) => {
    const f = await fixture(t);
    let lost = false;
    f.setHandler(({ method, params }, socket) => {
      if (method === "host.operation") {
        if (failure === "lost follow-up" && !lost) {
          lost = true;
          socket.destroy();
          return;
        }
        return { operation: f.operations.get(params.requestId) ?? null };
      }
      assert.equal(method, "host.update");
      assert.equal(params.action, "prepare");
      if (failure === "disconnect") return socket.destroy();
      if (failure !== "blocked")
        return {
          __rpcError: {
            code: failure === "lost follow-up" ? "requestConflict" : failure,
            message: "refused",
          },
        };
      const receipt = {
        version: 1,
        method,
        action: "prepare",
        requestId: params.requestId,
        hostId: f.hostId,
        generation: f.generation,
        targetVersion: "0.2.0",
        state: "blocked",
        blocker: { reason: "otherOffer" },
      };
      f.operations.set(params.requestId, receipt);
      return receipt;
    });
    const id = randomUUID();
    const result = await f.backend.lifecycleCommand(
      "settle",
      [
        "--intent",
        "stop-host",
        "--request-id",
        id,
        "--target-version",
        "0.2.0",
        "--target-digest",
        "f".repeat(64),
      ],
      f.backend.desktopOwner.target,
      2000,
    );
    assert.equal(result.outcome, "blocked", JSON.stringify(result));
    assert.equal(result.requestId, id);
    if (failure === "blocked") assert.equal(result.receipt.blocker.reason, "otherOffer");
    if (failure === "lost follow-up") assert.equal(lost, true);
    assert.deepEqual(await f.active(), []);
    assert.equal((await f.backend.lifecycleCommand("status", [])).outcome, "running");
    await expectReopen(f);
    assert.equal(
      (await f.backend.lifecycleCommand("settle", ["--intent", "quit-interface"])).outcome,
      "released",
    );
    assert.deepEqual(
      f.calls.filter((r) => r.method === "host.update").map((r) => r.params.action),
      ["prepare"],
    );
  });
}

test("staged readiness is cache-free and only package handoff requests full verification", async (t) => {
  const f = await fixture(t, [], {
    bundleDigest: "a".repeat(64),
    executableDigest: "b".repeat(64),
    runtimeVersion: "0.1.0",
    stagedRuntime: true,
  });
  f.backend.desktopOwner.target.bundleDigest = "a".repeat(64);
  f.backend.status.connected = true;
  f.setHandler(({ method }) => {
    assert.equal(method, "host.activity");
    return { complete: true, projects: [], totalActiveTasks: 1 };
  });
  const calls = [];
  const command = f.backend.lifecycleCommand.bind(f.backend);
  f.backend.lifecycleCommand = (...args) => {
    calls.push(args[1]);
    return command(...args);
  };
  assert.equal(await f.backend.installReadiness(), "ready");
  assert.equal(await f.backend.hasUpdateWork(), false);
  const admission = await f.backend.lifecycleCommand("settle", ["--intent", "prepare-install"]);
  assert.equal(admission.outcome, "external");
  assert.equal(admission.runtime, undefined, "only verified handoff may expose an executable");
  await assert.rejects(f.backend.packageRuntime());
  assert.deepEqual(
    calls.map((args) => args.includes("--verify-runtime")),
    [false, false, false, true],
  );
  assert.equal(f.calls.filter((q) => q.method === "host.stop").length, 0);
});

for (const activity of [true, false]) {
  test(
    "N-1 install uses only negotiated stop capabilities with activity " + activity,
    async (t) => {
      const f = await fixture(t, [], {}, true, (name, result) =>
        name === "hello"
          ? { ...result, capabilities: ["stopOperations", ...(activity ? ["activity"] : [])] }
          : result,
      );
      f.setHandler(({ method, params }) => {
        assert.equal(method, "host.stop");
        assert.equal(params.strategy, "ifIdle");
        return { ...f.receipt(params.requestId), strategy: "ifIdle" };
      });
      const status = await f.backend.lifecycleCommand("status", []);
      assert.equal(status.live, true);
      assert.equal(status.activity?.complete ?? null, activity ? true : null);
      const probe = await f.backend.lifecycleCommand("settle", [
        "--intent",
        "prepare-install",
        "--check-only",
      ]);
      assert.equal(probe.readiness, "ready", JSON.stringify(probe));
      const result = await f.backend.requestHostStop({ strategy: "ifIdle", install: true });
      assert.equal(result.stopped, true);
      assert.equal(f.calls.filter((q) => q.method === "host.activity").length, activity ? 3 : 0);
      assert.equal(f.calls.filter((q) => q.method === "host.stop").length, 1);
    },
  );
}

for (const [install, strategy, settled] of [
  [false, "cancel", false],
  [false, "cancel", true],
  [true, "cancel", false],
  [true, "ifIdle", false],
]) {
  test(`stop ${strategy} uses a fresh ID after ifIdle, install=${install}, settled=${settled}`, async (t) => {
    const f = await fixture(t, [], {}, true);
    f.setHandler(({ method, params }) => {
      if (method === "host.activity") return { complete: true, projects: [], totalActiveTasks: 0 };
      if (method === "host.operation") return { operation: f.operations.get(params.requestId) };
      assert.equal(method, "host.stop");
      if (f.operations.size) return { ...f.receipt(params.requestId), strategy };
      const receipt = { ...f.receipt(params.requestId, "blocked"), strategy: "ifIdle" };
      f.operations.set(params.requestId, { ...receipt, hostBlocked: true });
      return settled ? f.operations.get(params.requestId) : receipt;
    });
    const first = await f.backend.requestHostStop({ strategy: "ifIdle", install });
    assert.equal(f.backend.latestLifecycle.intent, install ? "prepare-install" : "stop-host");
    assert.equal(f.backend.latestLifecycle.strategy, "ifIdle");
    assert.equal(f.backend.lifecyclePending, !settled);
    const second = await f.backend.requestHostStop({ strategy });
    assert.notEqual(first.operation.requestId, second.operation.requestId);
    assert.equal(second.stopped, true);
    assert.equal(f.backend.lifecyclePending, false);
    assert.deepEqual(
      f.calls.filter((q) => q.method === "host.stop").map((q) => q.params.strategy),
      ["ifIdle", strategy],
    );
    assert.deepEqual(await f.active(), []);
  });
}

for (const offlineInstall of [false, true]) {
  test("shutdown aborts an in-flight lifecycle child, offline " + offlineInstall, async (t) => {
    const f = await fixture(t);
    const started = Promise.withResolvers();
    f.setHandler(async ({ method }, socket) => {
      assert.equal(method, "host.stop");
      started.resolve();
      await once(socket, "close");
    });
    const stop = f.backend.requestHostStop({ strategy: "cancel" });
    const aborted = assert.rejects(stop, { name: "AbortError" });
    await Promise.race([started.promise, stop]);
    await f.backend.shutdown({ offlineInstall });
    await aborted;
    assert.equal(f.calls.filter((q) => q.method === "host.stop").length, 1);
  });
}

test("missing preparation stays unknown while stopping but a successor can retire it", async (t) => {
  const f = await fixture(t, [], {}, false, (method, result) =>
    method === "host.stopState" && result.generation === f.generation
      ? { ...result, state: "stopping" }
      : result,
  );
  const requestId = randomUUID();
  await f.importIntent(requestId, {
    update: {
      prepareId: randomUUID(),
      action: "prepare",
      version: "0.2.0",
      digest: "f".repeat(64),
    },
  });
  const status = () => f.backend.lifecycleCommand("status", ["--request-id", requestId]);
  const pending = await status();
  assert.equal(pending.outcome, "UNKNOWN");
  assert.equal(pending.settled, false);
  assert.equal((await f.active())[0].requestId, requestId);
  await f.setGeneration(randomUUID());
  const rejected = await status();
  assert.equal(rejected.outcome, "blocked");
  assert.equal(rejected.targetGeneration, f.generation);
  assert.equal((await f.active())[0].requestId, requestId);
  await expectReopen(f);
  assert.ok(!f.calls.some((r) => ["host.update", "host.stop"].includes(r.method)));
});

test("staged install still requires negotiated runtime metadata", async (t) => {
  const f = await fixture(
    t,
    [],
    {
      bundleDigest: "a".repeat(64),
      executableDigest: "b".repeat(64),
      runtimeVersion: "0.1.0",
      stagedRuntime: true,
    },
    false,
    (method, result) =>
      method === "hello" ? { ...result, capabilities: ["stopOperations"] } : result,
  );
  const probe = await f.backend.lifecycleCommand("settle", [
    "--intent",
    "prepare-install",
    "--check-only",
  ]);
  assert.equal(probe.outcome, "UNKNOWN");
  assert.equal(probe.code, "CAPABILITY_UNAVAILABLE");
  assert.ok(f.calls.every((q) => q.method === "hello"));
});

async function windowTickets(f) {
  const module = { exports: {} };
  let ticket;
  const ipcMain = {
    handle(name, handler) {
      assert.equal(name, "areal-native:host-ticket");
      ticket = handler;
    },
  };
  require("node:vm").runInNewContext(
    await readFile(join(__dirname, "../app/src/ipc/generated/host-ticket.cjs"), "utf8"),
    {
      module,
      URL,
      console,
      require: (name) => (name === "electron" ? { ipcMain } : require(name)),
    },
  );
  const parent = await f.attach();
  const leases = module.exports.registerHostTicket({
    parent: () => parent,
    waitForOwner: async () => {},
    assertOwned: (client) => assert.equal(client.generation, f.generation),
    trusted: (event) => assert.ok(event.sender),
  });
  const issued = [],
    settled = [];
  let valid = true;
  f.setHandler(async ({ method, params }) => {
    if (method === "workspace.resolve") {
      assert.equal(params.projectId, "project");
      return { executionProjectId: params.projectId };
    }
    assert.equal(params.ownerNonce, parent.hello.ownerNonce);
    if (method === "web.ticket") {
      issued.push(params);
      return {
        version: 1,
        hostId: f.hostId,
        generation: f.generation,
        websocketUrl: "ws://127.0.0.1:12345/host/socket",
        origin: params.origin,
        ticket: "fixture",
        expiresAt: Date.now() + 30000,
      };
    }
    assert.equal(method, "terminals.settle");
    settled.push(params.windowEpoch);
    return { ...params, cleanupConfirmed: valid, terminals: 1 };
  });
  return {
    ticket: (event, ...args) =>
      args.length ? ticket(event, ...args) : ticket(event, "project", "thread"),
    leases,
    issued,
    settled,
    setValid: (value) => {
      valid = value;
    },
  };
}

test("one window keeps distinct live terminal routes across T1, T2 and T1", async (t) => {
  const f = await fixture(t);
  const { ticket, leases, issued, settled } = await windowTickets(f);
  const sender = new (require("node:events").EventEmitter)();
  for (const id of ["T1", "T2", "T1"]) await ticket({ sender }, "project", id);
  assert.deepEqual(
    issued.map((row) => row.projectId),
    ["project", "project", "project"],
  );
  assert.deepEqual(
    issued.map((row) => row.windowEpoch),
    [1, 2, 1],
  );
  assert.equal(issued[0].clientInstanceId, issued[2].clientInstanceId);
  assert.notEqual(issued[0].clientInstanceId, issued[1].clientInstanceId);
  sender.emit("destroyed");
  await leases.settle();
  assert.deepEqual(settled.sort(), [1, 2]);
});

test("Main binds tickets to WebContents across hide and reload, then settles only destroyed epochs", async (t) => {
  const f = await fixture(t);
  const { EventEmitter } = require("node:events");
  const { ticket, leases, issued, settled, setValid } = await windowTickets(f);
  const first = new EventEmitter(),
    second = new EventEmitter();
  await assert.rejects(ticket({ sender: first }, { windowEpoch: 2 }), /Invalid window project/);
  await ticket({ sender: first });
  first.emit("hide");
  await ticket({ sender: first });
  await ticket({ sender: second });
  assert.deepEqual(
    issued.map((row) => row.windowEpoch),
    [1, 1, 2],
  );
  assert.equal(issued[0].clientInstanceId, issued[1].clientInstanceId);
  assert.notEqual(issued[0].clientInstanceId, issued[2].clientInstanceId);
  assert.deepEqual(settled, []);
  first.emit("destroyed");
  await leases.settle();
  assert.deepEqual(settled.sort(), [1, 2]);
  await ticket({ sender: second });
  setValid(false);
  await assert.rejects(leases.settle(), /清理尚未确认/);
  setValid(true);
  await leases.settle();
  assert.deepEqual(settled, [1, 2, 3, 3]);
});

for (const unavailable of ["missing descriptor", "changed generation"]) {
  test("window quit requires original PID exit with " + unavailable, async (t) => {
    const f = await fixture(t, [], {}, true);
    const { ticket, leases, settled } = await windowTickets(f);
    f.backend.windowLeases = leases;
    await ticket({ sender: new (require("node:events").EventEmitter)() });
    if (unavailable === "missing descriptor") {
      await require("node:fs/promises").unlink(join(f.hostHome, "host/auth-binding.json"));
      f.backend.nativeHost.client.close();
      await assert.rejects(f.backend.prepareQuit(), /disconnected/);
      await f.exit();
    } else {
      await f.setGeneration(randomUUID());
    }
    await f.backend.prepareQuit();
    await leases.settle();
    assert.deepEqual(settled, []);
  });
}

test("Main applies verified Host settings while no renderer is subscribed", async () => {
  const source = await readFile(join(__dirname, "../app/src/core/main.cjs"), "utf8");
  const effects = [];
  const settings = {
    showInMenuBar: false,
    betaUpdates: true,
    snapShot: { enabled: true },
    httpProxy: "http://localhost:8123",
  };
  const context = {
    setImmediate,
    console,
    publishPending: false,
    diagnosticTopology: undefined,
    appliedNetworkPolicyKey: undefined,
    backend: {
      snapshot: () => ({
        connection: { state: "ready" },
        networkSettingsVerified: true,
        library: { settings },
      }),
    },
    quitCoordinator: { isQuitting: () => false },
    diagnostics: { record() {} },
    refreshHostMenu() {},
    menuBar: { sync: (v) => effects.push(["menu", v]), snapshot() {} },
    snapShots: { configure: (v) => effects.push(["snap", v]) },
    updates: { setChannel: (v) => effects.push(["channel", v]) },
    syncDesktopNetworkPolicies: async (v) => effects.push(["network", v]),
    networkPolicyCoordinator: { snapshot() {} },
    windowController: { getWindow() {}, publishNativeState() {} },
    recallCoordinator: { getState() {} },
  };
  const functions = source.slice(
    source.indexOf("  function desktopSnapshot()"),
    source.indexOf("  app\n    .whenReady()"),
  );
  require("node:vm").runInNewContext(functions + "\npublish()", context);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(effects.sort(), [
    ["channel", true],
    ["menu", false],
    ["network", settings],
    ["snap", settings.snapShot],
  ]);
});

test("post-cutover startup stays connecting across the initial Host wait and attaches once", async (t) => {
  const f = await fixture(t);
  const wrapper = join(f.root, "delayed-host");
  const calls = join(f.root, "launches");
  // 缩短首轮 CLI 等待，持有真实 Host 锁直到下一次只附着探测才发布绑定。
  await writeFile(
    wrapper,
    `#!/usr/bin/env python3
import fcntl, os, subprocess, sys
args = sys.argv[1:]
with open(${JSON.stringify(calls)}, "a") as log:
    log.write(("attach" if "--attach-only" in args else "launch") + "\\n")
binary = ${JSON.stringify(binary)}
home = ${JSON.stringify(f.hostHome)}
binding = os.path.join(home, "host", "auth-binding.json")
if "--attach-only" in args:
    os.rename(binding + ".waiting", binding)
    os.execv(binary, [binary, *args])
with open(os.path.join(home, "host.lock"), "r+") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    os.rename(binding, binding + ".waiting")
    args[args.index("--timeout-ms") + 1] = "150"
    sys.exit(subprocess.call([binary, *args]))
`,
    { mode: 0o700 },
  );
  const { DesktopHostOwner } = require("@areal/client/node");
  f.backend.desktopOwner = new DesktopHostOwner();
  f.backend.prerequisiteCheck = async () => {};
  f.backend.options.binary = wrapper;
  const states = [];
  f.backend.onChange = () => states.push(f.backend.snapshot().connection.state);
  t.after(() => f.backend.closeNativeHost());
  await f.backend.init();
  assert.equal(await readFile(calls, "utf8"), "launch\nattach\n");
  assert.equal(states.includes("unavailable"), false);
  assert.equal(states.at(-1), "ready");
  assert.equal(f.backend.snapshot().verifiedDesktopHost.generation, f.generation);
});

test("post-cutover startup surfaces immediate launcher exit without retry", async (t) => {
  const f = await fixture(t);
  const wrapper = join(f.root, "crashed-host");
  await writeFile(wrapper, '#!/bin/sh\necho exit >> "$0.calls"\nexit 17\n', { mode: 0o700 });
  f.backend.prerequisiteCheck = async () => {};
  f.backend.options.binary = wrapper;
  await assert.rejects(f.backend.init(), { code: 17 });
  assert.equal(f.backend.snapshot().connection.state, "unavailable");
  assert.equal(await readFile(wrapper + ".calls", "utf8"), "exit\n");
  assert.ok(!f.backend.reconnectTimer);
});

test("post-cutover startup bounds attach-only waits and reports the last reply", async (t) => {
  const f = await fixture(t);
  const wrapper = join(f.root, "waiting-host");
  await writeFile(
    wrapper,
    `#!/bin/sh
case " $* " in
  *" --attach-only "*) echo attach >> "$0.calls" ;;
  *) echo launch >> "$0.calls" ;;
esac
round=$(wc -l < "$0.calls")
[ "$round" -le 5 ] || exit 17
echo '{"outcome":"UNKNOWN","code":"HOST_STARTING","round":'$round'}'
`,
    { mode: 0o700 },
  );
  f.backend.prerequisiteCheck = async () => {};
  f.backend.options.binary = wrapper;
  await assert.rejects(f.backend.init(), {
    code: "HOST_STARTING",
    lifecycle: { outcome: "UNKNOWN", code: "HOST_STARTING", round: 5 },
  });
  assert.equal(f.backend.snapshot().connection.state, "unavailable");
  assert.equal(f.backend.connecting, null);
  assert.ok(!f.backend.reconnectTimer);
  assert.equal(
    await readFile(wrapper + ".calls", "utf8"),
    "launch\nattach\nattach\nattach\nattach\n",
  );

  const { HostClient } = require("@areal/client/node");
  await writeFile(wrapper + ".calls", "");
  await assert.rejects(
    new HostClient().connectOrStart(join(f.root, "empty-host"), wrapper, { maxAttachRetries: 1 }),
    {
      code: "HOST_STARTING",
      lifecycle: { outcome: "UNKNOWN", code: "HOST_STARTING", round: 2 },
    },
  );
  assert.equal(await readFile(wrapper + ".calls", "utf8"), "launch\nattach\n");
});

test("post-cutover startup abort stops the in-flight attach-only child", async (t) => {
  const { HostClient } = require("@areal/client/node");
  const f = await fixture(t);
  const wrapper = join(f.root, "waiting-host");
  const socket = join(f.root, "wait.sock");
  const controller = new AbortController();
  const server = createServer((connection) => {
    controller.abort();
    connection.end();
  });
  server.listen(socket);
  await once(server, "listening");
  t.after(() => server.close());
  await writeFile(
    wrapper,
    `#!${process.execPath}
const attach = process.argv.includes("--attach-only");
require("node:fs").appendFileSync(__filename + ".calls", attach ? "attach\\n" : "launch\\n");
if (attach) {
  require("node:net").connect(${JSON.stringify(socket)}).on("end", () => process.exit(17));
} else {
  console.log(JSON.stringify({ outcome: "UNKNOWN", code: "HOST_STARTING" }));
}
`,
    { mode: 0o700 },
  );
  const client = new HostClient();
  const home = join(f.root, "empty-host");
  await assert.rejects(client.connectOrStart(home, wrapper, { signal: controller.signal }), {
    name: "AbortError",
  });
  assert.ok(controller.signal.aborted);
  assert.equal(await readFile(wrapper + ".calls", "utf8"), "launch\nattach\n");
});

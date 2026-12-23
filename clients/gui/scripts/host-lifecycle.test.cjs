"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { createServer } = require("node:net");
const { once } = require("node:events");
const { mkdir, realpath, writeFile, readFile, chmod } = require("node:fs/promises");
const { trackedMkdtemp } = require("./support/host-cleanup.cjs");
const { join } = require("node:path");
const { SharedCoreBackend } = require("../app/src/core/service-client.cjs");
const { readHostReceipt } = require("../app/src/core/host-lifecycle.cjs");
const { validateResponse } = require("@areal/workbench/desktop-contract/desktop-control");
const { isLifecycleProjection } = require("@areal/workbench/desktop-contract/shared");
async function fixture(t, extraCapabilities = [], helloFields = {}) {
  const root = await realpath(await trackedMkdtemp("/tmp/ah-host-stop-"));
  const home = join(root, "desktop"),
    hostHome = join(root, "host"),
    profile = join(root, "profile");
  for (const path of [home, profile, join(hostHome, "host")])
    await mkdir(path, { recursive: true, mode: 0o700 });
  const hostId = randomUUID();
  let generation = randomUUID();
  const authFile = join(hostHome, "host/auth.json"),
    socketPath = join(hostHome, "host/control.sock");
  await writeFile(authFile, JSON.stringify("test-token"), { mode: 0o600 });
  await writeFile(
    join(hostHome, "host/host.json"),
    JSON.stringify({
      version: 1,
      hostId,
      generation,
      socketPath,
      authFile,
      pid: process.pid,
      executableVersion: "0.1.0",
      ...helloFields,
    }),
    { mode: 0o600 },
  );
  const calls = [],
    sockets = new Set(),
    operations = new Map();
  let handler;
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
              executableVersion: "0.1.0",
              ...helloFields,
              version: 1,
              hostId,
              generation,
              capabilities: [
                "credentialVault",
                "submissionJournal",
                "remoteGatewayV1",
                "updates",
                "stopStateV1",
                ...extraCapabilities,
                "activity",
                "idleReleaseV1",
                "stopOperations",
                "guiImport",
                "projects",
                "scheduledActivation",
                "scheduledPreparation",
              ],
            };
          } else if (request.method === "host.updateStatus")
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
          else if (handler) result = await handler(request, socket);
          else result = { operation: operations.get(request.params.requestId) ?? null };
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
  server.listen(socketPath);
  await once(server, "listening");
  await chmod(socketPath, 0o600);
  const backend = new SharedCoreBackend({ app: { getPath: () => profile }, home, hostHome });
  // 控制 socket 替身与测试进程同 PID。退出证据另用真实进程覆盖。
  backend.verifyExit = async () => {};
  backend.desktopOwner.target = { home: hostHome, hostId, generation, pid: process.pid };
  backend.desktopOwner.assertOwned = (client) => assert.equal(client.hostId, hostId);
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((done) => server.close(done));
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
    operations,
    backend,
    receipt,
    setHandler: (value) => {
      handler = value;
    },
    setGeneration: async (value) => {
      generation = value;
      await writeFile(
        join(hostHome, "host/host.json"),
        JSON.stringify({
          version: 1,
          hostId,
          generation,
          socketPath,
          authFile,
          pid: process.pid,
          executableVersion: "0.1.0",
          ...helloFields,
        }),
        { mode: 0o600 },
      );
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
  const f = await fixture(t);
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
  f.backend.guiTerminals.set("terminal", { projectId: "p", threadId: "t", id: "terminal" });
  const result = await f.backend.requestHostStop({ strategy: "cancel" });
  assert.equal(result.stopped, true);
  assert.equal(result.operation.kind, "stopHost");
  assert.doesNotThrow(() =>
    validateResponse("serviceLifecycle", { operation: "quitInterface" }, result),
  );
  assert.equal(f.calls.filter((request) => request.method === "host.stop").length, 1);
  assert.equal(f.backend.guiTerminals.size, 0);
  assert.equal(f.backend.terminalConnections.closed, true);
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
  assert.equal(f.backend.hostReferences.size, 0);
});
test("lost stop response is reconciled by original ID during quit", async (t) => {
  const f = await fixture(t);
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
  assert.equal(f.backend.hostReceipts.get(stopped).state, "completed");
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
test("offline original lookup invokes only host operation with the original home and ID", async (t) => {
  const f = await fixture(t),
    requestId = randomUUID(),
    reference = {
      kind: "stopHost",
      requestId,
      home: f.hostHome,
      hostId: f.hostId,
      generation: f.generation,
      strategy: "cancel",
    };
  const binary = join(f.root, "offline-fixture");
  await writeFile(
    binary,
    `#!/usr/bin/python3\nimport json,os,sys\nfrom pathlib import Path\np=Path(os.environ['AREAL_HARNESS_HOME'])\n(p/'argv.json').write_text(json.dumps(sys.argv[1:]))\nprint((p/'original.json').read_text())\n`,
    { mode: 0o700 },
  );
  await writeFile(
    join(f.hostHome, "original.json"),
    JSON.stringify({ operation: f.receipt(requestId) }),
  );
  f.backend.options.binary = binary;
  f.backend.hostReferences.set(requestId, reference);
  f.setHandler(async (_request, socket) => {
    socket.destroy();
  });
  const result = await f.backend.readHostStop(reference);
  assert.equal(result.stopped, true);
  assert.deepEqual(JSON.parse(await readFile(join(f.hostHome, "argv.json"), "utf8")), [
    "host",
    "operation",
    requestId,
    "--json",
  ]);
  assert.equal(
    f.calls.some((request) => request.method === "host.stop"),
    false,
  );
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
  const f = await fixture(t);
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

test("completed original stop cannot clear successor Main terminal ownership", async (t) => {
  const f = await fixture(t);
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
  const { NativeTerminalOwners } = require("../app/src/core/generated/native-host-transport.cjs");
  f.backend.terminalConnections = new NativeTerminalOwners({ options: () => ({}) });
  let closed = false;
  f.backend.nativeHost = { close: () => (closed = true) };
  f.backend.status.connected = true;
  f.backend.connectionState = { state: "ready" };
  f.backend.guiTerminals.set("successor", { projectId: "new", threadId: "new", id: "successor" });
  const final = await f.backend.readHostStop(f.backend.hostReferences.get(requestId));
  assert.equal(final.stopped, true);
  assert.equal(f.backend.terminalConnections.closed, false);
  assert.equal(f.backend.guiTerminals.has("successor"), true);
  assert.equal(closed, false);
  assert.equal(f.backend.snapshot().connection.state, "ready");
});
test("late completion only updates the original generation's stop, preserving the current error", async (t) => {
  const f = await fixture(t);
  const { backend } = f;
  const old = randomUUID();
  const current = randomUUID();
  const completed = f.receipt(old);
  f.setHandler(async ({ method, params }) => {
    if (method === "host.stop") return f.receipt(params.requestId, "acceptedPending");
    assert.equal(method, "host.operation");
    return {
      operation: params.requestId === old ? completed : f.receipt(current, "acceptedPending"),
    };
  });
  await backend.requestHostStop({ strategy: "cancel", requestId: old });
  await f.setGeneration(randomUUID());
  const { NativeTerminalOwners } = require("../app/src/core/generated/native-host-transport.cjs");
  backend.terminalConnections = new NativeTerminalOwners({ options: () => ({}) });
  await backend.requestHostStop({ strategy: "cancel", requestId: current });
  backend.reportLifecycleError(new Error("current generation unavailable"));
  const before = backend.lifecycleProjection();
  assert.equal(before.requestId, current);
  assert.ok(before.error);
  assert.notEqual(
    backend.hostReferences.get(old).generation,
    backend.hostReferences.get(current).generation,
  );
  assert.notEqual(backend.hostStopResources.get(old), backend.terminalConnections);
  await backend.readHostStop(backend.hostReferences.get(old));
  assert.deepEqual(backend.lifecycleProjection(), {
    ...before,
    operations: [{ ...before.operations[0], phase: "completed" }, before.operations[1]],
  });
  assert.equal(backend.terminalConnections.closed, false);
  await backend.readHostStop(backend.hostReferences.get(current));
  assert.equal(backend.lifecycleProjection().error, undefined);
});

for (const state of ["partial", "settlementIncomplete", "completed"]) {
  test(`${state} original stop is queried without a new stop intent`, async (t) => {
    const f = await fixture(t);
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
    assert.equal(second.stopped, state === "completed");
    assert.equal(f.calls.filter((request) => request.method === "host.stop").length, 1);
  });
}
test("automatic initialization checks completed stop without starting Host; explicit reconnect clears it", async (t) => {
  const f = await fixture(t);
  const requestId = randomUUID();
  const reference = {
    kind: "stopHost",
    requestId,
    home: f.hostHome,
    hostId: f.hostId,
    generation: f.generation,
    strategy: "cancel",
  };
  f.operations.set(requestId, f.receipt(requestId));
  f.backend.hostReferences.set(requestId, reference);
  let starts = 0;
  f.backend.initialize = async () => {
    starts++;
  };
  await f.backend.init({ automatic: true });
  assert.equal(starts, 0);
  assert.equal(f.backend.hostReferences.has(requestId), true);
  assert.equal(f.backend.connectionState.recovery, "reconnect");
  assert.equal(f.backend.canReconnect(), false);
  await f.backend.init();
  assert.equal(starts, 1);
  assert.equal(f.backend.hostReferences.size, 0);
  assert.equal(
    f.calls.some((request) => request.method === "host.stop"),
    false,
  );
});

test("new explicit stop targets a successor generation after the original completed", async (t) => {
  const f = await fixture(t);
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
  assert.equal(second.receipt.generation, successor);
  assert.notEqual(first.operation.requestId, second.operation.requestId);
  assert.equal(f.calls.filter((request) => request.method === "host.stop").length, 2);
  assert.equal(f.backend.hostReferences.get(first.operation.requestId).generation, f.generation);
});
test("blocked automatic startup checks an unproven refusal until the original receipt settles", async (t) => {
  const f = await fixture(t),
    requestId = randomUUID();
  f.operations.set(requestId, f.receipt(requestId, "blocked"));
  f.backend.hostReferences.set(requestId, {
    kind: "stopHost",
    requestId,
    home: f.hostHome,
    hostId: f.hostId,
    generation: f.generation,
    strategy: "cancel",
  });
  let starts = 0;
  f.backend.initialize = async () => {
    starts++;
  };
  await f.backend.init({ automatic: true });
  assert.equal(starts, 0);
  assert.equal(f.backend.connectionState.recovery, "check");
  assert.equal(f.backend.hostReferences.has(requestId), true);
  f.operations.set(requestId, { ...f.receipt(requestId, "blocked"), preparationInterrupted: true });
  await f.backend.init();
  assert.equal(starts, 1);
});
test("unverifiable successor discovery does not report the original completion as a fresh stop", async (t) => {
  const f = await fixture(t);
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
    join(f.hostHome, "host/host.json"),
    JSON.stringify({ version: 1, generation: "invalid" }),
    { mode: 0o600 },
  );
  await assert.rejects(
    f.backend.requestHostStop({ strategy: "cancel" }),
    /Invalid Host descriptor/,
  );
  assert.equal(f.calls.filter((request) => request.method === "host.stop").length, 1);
});

test("failed explicit reconnect keeps the original Host reference durable", async (t) => {
  const f = await fixture(t),
    requestId = randomUUID();
  f.operations.set(requestId, f.receipt(requestId));
  f.backend.hostReferences.set(requestId, {
    kind: "stopHost",
    requestId,
    home: f.hostHome,
    hostId: f.hostId,
    generation: f.generation,
    strategy: "cancel",
  });
  f.backend.initialize = async () => {
    throw new Error("explicit reconnect failed");
  };
  await assert.rejects(f.backend.init(), /explicit reconnect failed/);
  assert.equal(f.backend.hostReferences.has(requestId), true);
  assert.equal(f.backend.hostReferences.get(requestId)?.requestId, requestId);
});
test("missing Core executable preserves the original explicit Host recovery intent", async (t) => {
  const f = await fixture(t);
  const requestId = randomUUID();
  f.operations.set(requestId, f.receipt(requestId));
  f.backend.hostReferences.set(requestId, {
    kind: "stopHost",
    requestId,
    home: f.hostHome,
    hostId: f.hostId,
    generation: f.generation,
    strategy: "cancel",
  });
  let reconnects = 0;
  f.backend.connectNativeHost = async () => {
    reconnects++;
  };
  await assert.rejects(f.backend.init(), /Host 后台启动配置不完整/);
  assert.equal(reconnects, 0);
  assert.equal(f.backend.hostReferences.has(requestId), true);
  assert.equal(f.backend.hostReferences.get(requestId)?.requestId, requestId);
  await assert.rejects(f.backend.initialize(), /Host 后台启动配置不完整/);
  assert.equal(f.backend.hostReferences.has(requestId), true);
  assert.equal(f.backend.hostReferences.get(requestId)?.requestId, requestId);
  assert.equal(reconnects, 0);
});
test("explicit reconnect rejects a simultaneous new stop before any dispatch", async (t) => {
  const f = await fixture(t);
  const requestId = randomUUID();
  f.operations.set(requestId, f.receipt(requestId));
  f.backend.hostReferences.set(requestId, {
    kind: "stopHost",
    requestId,
    home: f.hostHome,
    hostId: f.hostId,
    generation: f.generation,
    strategy: "cancel",
  });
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
  assert.equal(f.backend.hostReferences.get(requestId)?.requestId, requestId);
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
  assert.equal(f.backend.hostReferences.has(requestId), true);
  assert.equal(f.backend.hostReferences.get(requestId)?.requestId, requestId);
  await f.backend.init();
  assert.equal(starts, 0);
  assert.equal(f.backend.hostReferences.has(requestId), true);
  assert.equal(f.calls.filter((request) => request.method === "host.stop").length, 1);
});

test("automatic initialization resumes after a definitively refused Host stop", async (t) => {
  const f = await fixture(t);
  const requestId = randomUUID();
  const reference = {
    kind: "stopHost",
    requestId,
    home: f.hostHome,
    hostId: f.hostId,
    generation: f.generation,
    strategy: "cancel",
  };
  f.operations.set(requestId, { ...f.receipt(requestId, "blocked"), preparationInterrupted: true });
  f.backend.hostReferences.set(requestId, reference);
  let starts = 0;
  f.backend.initialize = async () => {
    starts++;
  };
  await f.backend.init({ automatic: true });
  assert.equal(starts, 1);
  assert.equal(f.backend.hostReferences.size, 0);
  assert.equal(
    f.calls.some((request) => request.method === "host.stop"),
    false,
  );
});

test("native Main handles Host-created leases on independent callback socket", async (t) => {
  const f = await fixture(t);
  const {
    createNativeHostTransport,
  } = require("../app/src/core/generated/native-host-transport.cjs");
  let eventSocket, callSocket;
  const reply = Promise.withResolvers();
  const frame = {
    event: "core.callback",
    requestId: "host-request",
    coreRequestId: 17,
    projectId: "project",
    lease: "host-created-lease",
    coreInstanceId: "core",
    coreGeneration: "generation",
    sourceId: "source",
    connectionId: "original-connection",
    guiProjectId: "logical",
    workspacePath: f.root,
    method: "item/tool/call",
    params: { tool: "js" },
  };
  f.setHandler(async (request, socket) => {
    if (request.method === "desktop.core.subscribe") {
      eventSocket = socket;
      return { attachmentId: "attachment" };
    }
    if (request.method === "desktop.core.call") {
      callSocket = socket;
      eventSocket.write(
        JSON.stringify({
          version: 1,
          method: "desktop.core.event",
          params: { attachmentId: "attachment", event: frame },
        }) + "\n",
      );
      return await reply.promise;
    }
    assert.equal(request.method, "desktop.core.callback");
    assert.notEqual(socket, callSocket);
    assert.notEqual(socket, eventSocket);
    assert.deepEqual(request.params, {
      attachmentId: "attachment",
      requestId: "host-request",
      result: { handled: true },
    });
    reply.resolve({ result: { alive: true } });
    return { received: true };
  });
  const transport = await createNativeHostTransport({
    home: f.hostHome,
    sourceId: "source",
    launch: {},
    onCallback: async (received, signal) => {
      assert.deepEqual(received, frame);
      assert.equal(signal.aborted, false);
      return { handled: true };
    },
    onEvent: () => {},
    onClosed: () => {},
  });
  t.after(() => transport.close());
  assert.deepEqual(
    await transport.call("core.request", { projectId: "project", lease: frame.lease }),
    { result: { alive: true } },
  );
});

test("native callback cancellation binds the original lease and request", async (t) => {
  const f = await fixture(t);
  const {
    createNativeHostTransport,
  } = require("../app/src/core/generated/native-host-transport.cjs");
  let eventSocket;
  const started = Promise.withResolvers(),
    cancelled = Promise.withResolvers(),
    answered = Promise.withResolvers(),
    observed = Promise.withResolvers();
  f.setHandler(async (request, socket) => {
    if (request.method === "desktop.core.subscribe") {
      eventSocket = socket;
      return { attachmentId: "attachment" };
    }
    assert.equal(request.method, "desktop.core.callback");
    assert.deepEqual(request.params.error, { message: "Desktop tool unavailable" });
    answered.resolve();
    return { received: true };
  });
  const transport = await createNativeHostTransport({
    home: f.hostHome,
    sourceId: "source",
    launch: {},
    onCallback: async (_, signal) => {
      started.resolve(signal);
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      cancelled.resolve();
      return { lateSuccess: true };
    },
    onEvent: () => observed.resolve(),
    onClosed: () => {},
  });
  t.after(() => transport.close());
  const emit = (event) =>
    eventSocket.write(
      JSON.stringify({
        version: 1,
        method: "desktop.core.event",
        params: { attachmentId: "attachment", event },
      }) + "\n",
    );
  emit({
    event: "core.callback",
    requestId: "callback",
    coreRequestId: 17,
    projectId: "project",
    lease: "original",
    coreInstanceId: "core",
    coreGeneration: "generation",
    sourceId: "source",
    connectionId: "connection",
    guiProjectId: "logical",
    workspacePath: f.root,
    method: "item/tool/call",
    params: {},
  });
  const signal = await started.promise;
  emit({
    event: "core.event",
    lease: "other",
    method: "areal/tool/cancelled",
    params: { requestId: 17 },
  });
  await observed.promise;
  assert.equal(signal.aborted, false);
  emit({
    event: "core.event",
    lease: "original",
    method: "areal/tool/cancelled",
    params: { requestId: 17 },
  });
  await cancelled.promise;
  await answered.promise;
  assert.equal(transport.closed, false);
});

test("initial workspace registers through the native Host without a Node projection", async (t) => {
  const f = await fixture(t);
  f.setHandler(async (request) => {
    if (request.method === "desktop.core.subscribe") return { attachmentId: "attachment" };
    assert.equal(request.method, "desktop.core.call");
    assert.equal(request.params.call, "worktree.project.add");
    assert.deepEqual(request.params.params, { root: f.root });
    return { projectId: "a".repeat(24) };
  });
  await f.backend.connectNativeHost({ home: f.hostHome, sourceId: "source" }, {});
  t.after(() => f.backend.closeNativeHost());
  f.backend.status.connected = true;
  f.backend.init = async () => {};
  assert.equal(await f.backend.addProject(f.root), "a".repeat(24));
});

test("cross-generation native reconnect clears GUI terminals only after the old Host exited", async (t) => {
  const f = await fixture(t);
  f.setHandler(async (request) => {
    if (request.method === "desktop.core.subscribe") return { attachmentId: "attachment" };
    throw new Error(`unexpected ${request.method}`);
  });
  const oldGeneration = f.generation;
  const oldTarget = { ...f.backend.desktopOwner.target, generation: oldGeneration, pid: 999999 };
  f.backend.desktopOwner.target = oldTarget;
  f.backend.nativeHostGeneration = oldGeneration;
  f.backend.guiTerminals.set("old-terminal", { id: "old-terminal" });
  const nextGeneration = randomUUID();
  await f.setGeneration(nextGeneration);
  await f.backend.connectNativeHost({ home: f.hostHome, sourceId: "source" }, {}, oldTarget);
  t.after(() => f.backend.closeNativeHost());
  assert.equal(f.backend.nativeHostGeneration, nextGeneration);
  assert.equal(f.backend.guiTerminals.size, 0);
});

test("cross-generation native reconnect fails closed when old Host exit is unconfirmed", async (t) => {
  const f = await fixture(t);
  f.setHandler(async (request) => {
    if (request.method === "desktop.core.subscribe") return { attachmentId: "attachment" };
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
  f.backend.guiTerminals.set("old-terminal", { id: "old-terminal" });
  const nextGeneration = randomUUID();
  await f.setGeneration(nextGeneration);
  await assert.rejects(
    f.backend.connectNativeHost({ home: f.hostHome, sourceId: "source" }, {}, oldTarget),
    { code: "LIFECYCLE_INCOMPLETE" },
  );
  assert.equal(f.backend.guiTerminals.size, 1);
  assert.equal(f.backend.desktopOwner.target.generation, oldGeneration);
});

test("projectless preparations use the native source without a Node connection", async (t) => {
  const f = await fixture(t);
  const request = { operation: "prepare", requestId: randomUUID() };
  f.setHandler(async (frame) => {
    if (frame.method === "desktop.core.subscribe") return { attachmentId: "attachment" };
    assert.equal(frame.method, "desktop.command");
    assert.deepEqual(frame.params, {
      attachmentId: "attachment",
      command: { command: "projectless", request },
    });
    return { projectId: "a".repeat(24), cwd: f.root };
  });
  await f.backend.connectNativeHost({ home: f.hostHome, sourceId: "source" }, {});
  t.after(() => f.backend.closeNativeHost());
  f.backend.status.connected = true;
  assert.deepEqual(await f.backend.command("projectless", request), {
    projectId: "a".repeat(24),
    cwd: f.root,
  });
});

test("a selected plugin archive imports on the persistent native source without Node", async (t) => {
  const f = await fixture(t);
  const { PluginArchives } = require("../app/src/core/plugin-archives.cjs");
  const requestId = randomUUID();
  f.setHandler(async (frame) => {
    if (frame.method === "desktop.core.subscribe") return { attachmentId: "attachment" };
    assert.equal(frame.method, "desktop.command");
    assert.equal(frame.params.attachmentId, "attachment");
    assert.deepEqual(frame.params.command, {
      command: "manage",
      request: {
        operation: "pluginArchiveImport",
        projectId: "project",
        path: join(f.root, "plugin.zip"),
        expectedRevision: 7,
        requestId,
      },
    });
    return { id: "imported-plugin" };
  });
  await f.backend.connectNativeHost({ home: f.hostHome, sourceId: "source" }, {});
  t.after(() => f.backend.closeNativeHost());
  f.backend.status.connected = true;
  f.backend.value.projects = [{ id: "project", root: f.root }];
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
  const business = f.calls.filter((frame) => frame.method === "desktop.command");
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
    if (frame.method === "desktop.core.subscribe") return { attachmentId: "attachment" };
    assert.equal(frame.method, "desktop.command");
    admitted();
    await reply;
    return { id: "imported-plugin" };
  });
  await f.backend.connectNativeHost({ home: f.hostHome, sourceId: "source" }, {});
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
  assert.equal(f.calls.filter((frame) => frame.method === "desktop.command").length, 1);
});

test("a native Core rejection keeps its original ID and no-mutation outcome", async (t) => {
  const f = await fixture(t);
  const requestId = randomUUID();
  f.backend.nativeHostSource = "source";
  f.backend.nativeHostEpoch = {};
  f.backend.nativeHost = {
    closed: false,
    async command() {
      throw Object.assign(new Error("Core rejected task request"), { code: "TASK_REJECTED" });
    },
  };
  f.backend.status.connected = true;
  await assert.rejects(
    f.backend.command("manage", {
      operation: "taskDraftSend",
      projectId: "project",
      threadId: "thread",
      requestId,
      text: "Adjust weekdays",
      timeZone: "Asia/Shanghai",
    }),
    {
      code: "TASK_REJECTED",
      requestId,
      submissionUnknown: false,
      outcome: { kind: "rejected" },
    },
  );
});

test("resource settings use the native source without a Node connection", async (t) => {
  const f = await fixture(t);
  const request = { operation: "skills", scope: "user" };
  const response = { revision: 0, data: [], customDeployment: false };
  f.setHandler(async (frame) => {
    if (frame.method === "desktop.core.subscribe") return { attachmentId: "attachment" };
    assert.equal(frame.method, "desktop.command");
    assert.deepEqual(frame.params, {
      attachmentId: "attachment",
      command: { command: "resources", request },
    });
    return response;
  });
  await f.backend.connectNativeHost({ home: f.hostHome, sourceId: "source" }, {});
  t.after(() => f.backend.closeNativeHost());
  f.backend.status.connected = true;
  assert.deepEqual(await f.backend.command("resources", request), response);
});

test("Skill Creator preparation uses native Host without a Node connection", async (t) => {
  const f = await fixture(t);
  const request = { projectId: "project", profile: { id: "standard", revision: "v2" } };
  const response = {
    projectId: "project",
    profile: request.profile,
    skill: {
      id: "openai-skill-creator",
      revision: "pinned",
      name: "Skill Creator",
      description: "Create skills",
    },
    provenance: {
      upstream: "https://github.com/openai/skills",
      revision: "upstream",
      contentDigest: "digest",
    },
  };
  f.setHandler(async (frame) => {
    if (frame.method === "desktop.core.subscribe") return { attachmentId: "attachment" };
    assert.equal(frame.method, "desktop.command");
    assert.deepEqual(frame.params, {
      attachmentId: "attachment",
      command: { command: "prepareCreator", request },
    });
    return response;
  });
  await f.backend.connectNativeHost({ home: f.hostHome, sourceId: "source" }, {});
  t.after(() => f.backend.closeNativeHost());
  f.backend.status.connected = true;
  assert.deepEqual(await f.backend.command("prepareCreator", request), response);
});

for (const [command, call, request, response] of [
  ["cloud", "cloud.settings", { operation: "status" }, { baseURL: "", tokenConfigured: false }],
  [
    "cloudSession",
    "cloud.session",
    { operation: "create", projectId: "project", requestId: "creation" },
    { threadId: "thread", sessionId: "creation" },
  ],
]) {
  test(`${command} uses the native source without a Node connection`, async (t) => {
    const f = await fixture(t);
    f.setHandler(async (frame) => {
      if (frame.method === "desktop.core.subscribe") return { attachmentId: "attachment" };
      assert.equal(frame.method, "desktop.core.call");
      assert.equal(frame.params.call, call);
      assert.deepEqual(frame.params.params, request);
      return response;
    });
    await f.backend.connectNativeHost({ home: f.hostHome, sourceId: "source" }, {});
    t.after(() => f.backend.closeNativeHost());
    f.backend.status.connected = true;
    assert.deepEqual(await f.backend.command(command, request), response);
  });
}

test("GUI terminals use native Host commands and confirm cleanup without a Node connection", async (t) => {
  const f = await fixture(t);
  const request = {
    operation: "processStart",
    projectId: "project",
    threadId: "thread",
    requestId: randomUUID(),
    guiOwned: true,
    lifetime: "connection",
    terminal: true,
    tty: true,
  };
  const started = {
    id: "native-terminal",
    runtimeEpoch: "epoch",
    shell: "sh",
    fontFamily: "monospace",
    fontFamilySource: "system",
  };
  let cleanupReads = 0;
  const operations = [];
  f.setHandler(async (frame) => {
    if (frame.method === "desktop.core.subscribe") return { attachmentId: "attachment" };
    assert.equal(frame.method, "desktop.core.call");
    assert.equal(frame.params.call, "terminal.command");
    const params = frame.params.params;
    operations.push(params.operation);
    assert.equal(params.projectId, "project");
    assert.equal(params.threadId, "thread");
    assert.equal(params.guiOwned, true);
    if (params.operation === "processStart") {
      assert.equal(params.requestId, request.requestId);
      return started;
    }
    if (params.operation === "processSubmission")
      return { confirmed: true, result: { id: "wrong-terminal" } };
    if (params.operation === "processes")
      return { data: [{ id: "native-terminal", cleanupConfirmed: ++cleanupReads >= 3 }] };
    if (params.operation === "processTerminate") {
      return {};
    }
    assert.fail(`unexpected native terminal operation ${params.operation}`);
  });
  await f.backend.connectNativeHost({ home: f.hostHome, sourceId: "source" }, {});
  t.after(() => f.backend.closeNativeHost());
  f.backend.status.connected = true;
  await assert.rejects(f.backend.terminalProcess({ ...request, operation: "processSubmission" }), {
    code: "GUI_RESOURCE_RESPONSE_INVALID",
    requestId: request.requestId,
  });
  assert.equal(f.backend.guiTerminals.size, 0);
  assert.deepEqual(await f.backend.terminalProcess(request), started);
  assert.equal(f.backend.guiTerminals.has("native-terminal"), true);
  const epoch = f.backend.nativeHostEpoch;
  f.backend.nativeHostEpoch = {};
  await assert.rejects(
    f.backend.terminalProcess({
      operation: "processWrite",
      projectId: "project",
      threadId: "thread",
      id: "native-terminal",
      dataBase64: "YQ==",
    }),
    { code: "RESYNC_REQUIRED" },
  );
  f.backend.nativeHostEpoch = epoch;
  await f.backend.settleGuiTerminals();
  assert.deepEqual(operations, [
    "processSubmission",
    "processStart",
    "processes",
    "processTerminate",
    "processes",
    "processes",
  ]);
  assert.equal(f.backend.guiTerminals.size, 0);
});

test("native shell uses the shared Host read contract and never starts a Node backend", async (t) => {
  const f = await fixture(t);
  const { WebSocketServer } = require("node:module").createRequire(
    require.resolve("../app/package.json"),
  )("ws");
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  t.after(() => {
    for (const socket of server.clients) socket.terminate();
    server.close();
  });
  const methods = [];
  const shell = {
    projects: [
      {
        projectId: "canonical",
        workspace: f.root,
        projectless: false,
        state: "stopped",
        summaries: { state: "unknown", items: [] },
        attention: { state: "unknown" },
      },
    ],
    navigation: [
      {
        sourceId: "source",
        state: "available",
        bindings: [{ projectId: "canonical", alias: "alias", projectless: false }],
        preferences: {},
        settings: { showInMenuBar: false },
        projects: {},
        threads: {},
        projectOrder: ["alias"],
        sections: [],
        sidebarThreadOrder: [],
        sidebarRevision: 0,
      },
    ],
  };
  const identity = {
    connectionId: "read",
    gatewayGeneration: f.generation,
    subscriptionId: "shell",
    sequence: 0,
  };
  let socket;
  server.on("connection", (ws, request) => {
    assert.equal(request.headers.origin, "areal-ui://app");
    socket = ws;
    ws.on("message", (raw) => {
      const q = JSON.parse(String(raw));
      methods.push(q.method);
      const result =
        q.method === "hello"
          ? {
              hostId: f.hostId,
              generation: f.generation,
              negotiatedCapabilities: ["gui-read-v1"],
              connectionId: "read",
              gatewayGeneration: f.generation,
            }
          : q.method === "host.status"
            ? {
                hostId: f.hostId,
                generation: f.generation,
                state: "running",
                restartPending: false,
                stopIntent: false,
                capabilities: [],
                projects: [],
              }
            : { ...identity, snapshot: shell };
      ws.send(JSON.stringify({ version: 1, id: q.id, result }));
    });
  });
  f.setHandler(async (q) => {
    assert.equal(q.method, "web.ticket");
    assert.equal(q.params.profile, f.profile);
    return {
      version: 1,
      hostId: f.hostId,
      generation: f.generation,
      origin: "areal-ui://app",
      websocketUrl: `ws://127.0.0.1:${server.address().port}/`,
      ticket: "synthetic",
      expiresAt: Date.now() + 30000,
    };
  });
  const updates = [];
  let changed;
  const change = new Promise((resolve) => {
    changed = resolve;
  });
  let disconnected;
  const disconnect = new Promise((resolve) => {
    disconnected = resolve;
  });
  const {
    createNativeShellTransport,
  } = require("../app/src/core/generated/native-host-transport.cjs");
  const owner = await createNativeShellTransport({
    home: f.hostHome,
    profile: f.profile,
    hostId: f.hostId,
    generation: f.generation,
    onShell: (value) => {
      updates.push(value);
      if (updates.length === 2) changed();
    },
    onClosed: () => disconnected(),
  });
  t.after(() => owner.close());
  assert.deepEqual(updates[0], shell);
  const navigation = { ...shell.navigation[0], settings: { showInMenuBar: true } };
  socket.send(
    JSON.stringify({
      version: 1,
      method: "shell.updated",
      params: {
        ...identity,
        event: "shell.updated",
        sequence: 1,
        delta: {
          projects: { upsert: [], remove: [] },
          navigation: { upsert: [navigation], remove: [] },
        },
      },
    }),
  );
  await Promise.race([
    change,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("native shell delta missing")), 2000).unref(),
    ),
  ]);
  assert.equal(updates[1].navigation[0].settings.showInMenuBar, true);
  assert.deepEqual(methods, ["hello", "host.status", "shell.subscribe"]);
  assert.equal(
    f.calls.some((q) => q.method === "backend.ensure"),
    false,
  );
  const serverClosed = once(socket, "close");
  socket.close();
  await Promise.race([
    Promise.all([disconnect, serverClosed]),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("native shell disconnect missing")), 2000).unref(),
    ),
  ]);
  assert.equal(server.clients.size, 0);

  shell.projects.push(
    { ...shell.projects[0], projectId: "missing", workspace: join(f.root, "removed") },
    { ...shell.projects[0], projectId: "file", workspace: join(f.hostHome, "host", "host.json") },
    { ...shell.projects[0], projectId: "cloud-session:1", workspace: "cloud-session:1" },
  );
  f.backend.options.guiProfile = f.profile;
  f.backend.nativeHost = { hostId: f.hostId, generation: f.generation, close() {} };
  f.backend.nativeHostEpoch = {};
  f.backend.nativeHostSource = "source";
  t.after(() => f.backend.closeNativeHost());
  await f.backend.connectNativeShell({ home: f.hostHome, sourceId: "source" });
  assert.deepEqual(f.backend.snapshot().unavailableWorkspaceIds, ["missing", "file"]);
  assert.equal(
    f.calls.some((q) => q.method === "project.ensure"),
    false,
  );
});

test("native shell metadata stays bound to the original GUI source and attachment", async (t) => {
  const f = await fixture(t);
  const epoch = {};
  f.backend.nativeHostEpoch = epoch;
  f.backend.nativeHostSource = "source";
  const navigation = {
    sourceId: "source",
    state: "available",
    settings: { showInMenuBar: false },
    projects: { alias: { title: "Native project" } },
    threads: {},
    projectOrder: ["alias"],
    sections: [],
    sidebarThreadOrder: [],
    sidebarRevision: 2,
    bindings: [{ projectId: "canonical", alias: "alias", projectless: false }],
  };
  const shell = {
    navigation: [navigation],
    projects: [
      {
        projectId: "canonical",
        workspace: f.root,
        projectless: false,
        state: "stopped",
        summaries: { state: "fresh", items: [{ id: "thread", desktop: { archived: false } }] },
        attention: { state: "unknown" },
      },
      {
        projectId: "foreign",
        workspace: "/foreign",
        state: "ready",
        summaries: { state: "unknown", items: [] },
        attention: { state: "unknown" },
      },
    ],
  };
  f.backend.acceptNativeShell(shell, "source", epoch);
  const snapshot = f.backend.snapshot();
  assert.equal(snapshot.library.settings.showInMenuBar, false);
  assert.deepEqual(
    snapshot.projects.map((p) => p.id),
    ["alias"],
  );
  assert.equal(snapshot.projects[0].root, f.root);
  assert.equal(snapshot.projects[0].summaries[0].id, "thread");
  f.backend.acceptNativeShell(
    { ...shell, navigation: [{ ...navigation, state: "unknown", settings: {} }] },
    "source",
    epoch,
  );
  assert.equal(f.backend.snapshot().library.settings.showInMenuBar, false);
  assert.equal(f.backend.snapshot().projects[0].summaries[0].id, "thread");
  f.backend.acceptNativeShell(
    { ...shell, navigation: [{ ...navigation, settings: { showInMenuBar: true } }] },
    "source",
    {},
  );
  assert.equal(f.backend.snapshot().library.settings.showInMenuBar, false);
});

test("Main resource and service status reads use native Host without a Node connection", async (t) => {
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
    if (q.method === "desktop.core.subscribe") return { attachmentId: "attachment" };
    assert.equal(q.method, "desktop.core.call");
    assert.equal(q.params.call, "resources.command");
    operations.push(q.params.params.operation);
    return q.params.params.operation === "status" ? status : rows;
  });
  await f.backend.connectNativeHost({ home: f.hostHome, sourceId: "source" }, {});
  t.after(() => f.backend.closeNativeHost());
  f.backend.status.connected = true;
  assert.deepEqual(await f.backend.resources({ operation: "inspect", includeTasks: true }), rows);
  assert.deepEqual(await f.backend.serviceStatus(), status);
  assert.deepEqual(operations, ["inspect", "status"]);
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
  const f = await fixture(t);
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
  assert.ok(f.backend.hostReferences.has(result.operation.requestId));
  assert.equal(f.backend.status.connected, false);
  assert.equal(f.backend.nativeHostEpoch, undefined);
});

test("Main startup prepares the source and attaches native Host without Node startup or projection", async (t) => {
  const f = await fixture(t);
  const { GuiSourceSession } = require("node:module").createRequire(
    require.resolve("../app/package.json"),
  )("@areal/client/gui-source");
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
  patch(GuiSourceSession.prototype, "init", async function () {
    steps.push("source");
    this.sourceId = "source";
  });
  patch(GuiSourceSession.prototype, "prepareNative", async function () {
    steps.push("prepare");
    this.environmentCredentials = {};
    return { options: { prepared: true } };
  });
  f.backend.options = {
    ...f.backend.options,
    binary: "/synthetic/areal",
    guiProfile: f.profile,
    harnessHome: f.hostHome,
  };
  f.backend.prerequisiteCheck = async () => {};
  f.backend.connectNativeHost = async (source, options) => {
    assert.equal(source.sourceId, "source");
    assert.equal(options.prepared, true);
    steps.push("native");
  };
  f.backend.connectNativeShell = async (source) => {
    assert.equal(source.sourceId, "source");
    steps.push("shell");
  };
  await f.backend.initializeHostBackend();
  assert.deepEqual(steps, ["owner", "source", "prepare", "native", "shell"]);
  assert.equal(f.backend.connectionState.state, "ready");
  assert.equal(f.backend.status.connected, true);
  steps.length = 0;
  await f.backend.initializeHostBackend({ recover: true });
  assert.deepEqual(steps, ["owner", "source", "prepare", "native", "shell"]);
  let revoked = 0;
  f.backend.closeNativeHost = () => {
    revoked++;
  };
  f.backend.connectNativeShell = async () => {
    throw new Error("synthetic shell observation failure");
  };
  await assert.rejects(f.backend.initializeHostBackend(), /synthetic shell observation failure/);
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
  const reference = {
    kind: "stopHost",
    requestId,
    home: f.hostHome,
    hostId: f.hostId,
    generation: f.generation,
    strategy: "cancel",
    pid: child.pid,
  };
  f.backend.hostReferences.set(requestId, reference);
  f.backend.hostReceipts.set(requestId, f.receipt(requestId));
  assert.equal(f.backend.serviceExited, false, "receipt alone is not process exit");
  delete f.backend.verifyExit;
  reference.processInstance = await require("@areal/client/node").processInstance(child.pid);
  const proof = join(f.root, "proof");
  f.backend.options.binary = proof;
  await writeFile(proof, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  const readiness = f.backend.acceptHostStop(reference, f.receipt(requestId));
  assert.equal(f.backend.serviceExited, false);
  child.kill();
  await once(child, "exit");
  assert.equal((await readiness).operation.phase, "settlementIncomplete");
  assert.equal(f.backend.serviceExited, false, "PID exit alone is not lease proof");
  await writeFile(
    proof,
    `#!/bin/sh
[ "$4" = "${f.generation}" ] && [ "$6" = "${f.hostId}" ] || exit 1
echo '{"released":true,"generation":"${f.generation}"}'
`,
  );
  assert.equal((await f.backend.acceptHostStop(reference, f.receipt(requestId))).stopped, true);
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
  const profile = require("node:module").createRequire(require.resolve("../app/package.json"))(
    "@areal/workbench/desktop-profile",
  ).profiles[0];
  const previous = process.env.AREAL_CORE_DESKTOP_CONFIG;
  t.after(() => {
    if (previous === undefined) delete process.env.AREAL_CORE_DESKTOP_CONFIG;
    else process.env.AREAL_CORE_DESKTOP_CONFIG = previous;
  });
  delete process.env.AREAL_CORE_DESKTOP_CONFIG;
  const app = { isPackaged: false, getPath: () => "/tmp/areal-profile-test" };
  assert.deepEqual(serviceOptions(app).defaultProfile, {
    id: profile.id,
    revision: profile.revision,
  });
  process.env.AREAL_CORE_DESKTOP_CONFIG = "/tmp/custom-deployment.json";
  assert.equal(serviceOptions(app).defaultProfile, undefined);
});

test("offline interrupted preparation connects only Host and reconciles the original request", async (t) => {
  const f = await fixture(t);
  const requestId = randomUUID();
  const reference = {
    kind: "stopHost",
    requestId,
    home: f.hostHome,
    hostId: f.hostId,
    generation: f.generation,
    strategy: "cancel",
  };
  const binary = join(f.root, "offline-preparation");
  await writeFile(
    binary,
    "#!/usr/bin/env node\nprocess.stdout.write(require('fs').readFileSync(process.env.AREAL_HARNESS_HOME+'/original.json'))\n",
    { mode: 0o700 },
  );
  await writeFile(
    join(f.hostHome, "original.json"),
    JSON.stringify({
      operation: {
        ...f.receipt(requestId, "acceptedPending"),
        preparationPending: true,
      },
    }),
  );
  f.backend.options.binary = binary;
  f.setHandler(async (_request, socket) => {
    socket.destroy();
  });
  let connections = 0;
  t.mock.method(f.backend.desktopOwner, "connect", async function (client, home, executable) {
    assert.equal(home, reference.home);
    assert.equal(executable, binary);
    connections++;
    client.close();
    f.setHandler(async (request) => {
      assert.equal(request.method, "host.operation");
      assert.equal(request.params.requestId, requestId);
      return { operation: { ...f.receipt(requestId, "blocked"), preparationInterrupted: true } };
    });
    return client.connect(home);
  });
  const result = await f.backend.readHostStop(reference);
  assert.equal(connections, 1);
  assert.equal(result.receipt.state, "blocked");
  assert.equal(result.receipt.preparationInterrupted, true);
  assert.equal(
    f.calls.some((call) => ["host.stop", "project.ensure"].includes(call.method)),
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
    f.backend.acceptNativeShell(
      {
        navigation: [
          {
            sourceId: "desktop",
            state: "available",
            projects: { alias: { hidden: true } },
            settings: {},
            bindings: [{ alias: "alias", projectId: blocker.projectId }],
          },
        ],
        projects: [{ projectId: blocker.projectId, workspace, summaries: { items: [] } }],
      },
      "desktop",
      epoch,
    );
    const refusal = { ...f.receipt(requestId, "blocked"), hostBlocked: true, blocker };
    let original = null;
    f.setHandler(async (request) => {
      if (request.method === "host.stop") return refusal;
      assert.equal(request.method, "host.operation");
      return { operation: request.params.requestId === requestId ? refusal : original };
    });
    const result = await f.backend.requestHostStop({ strategy: "cancel", requestId });
    assert.ok(f.calls[0].params.capabilities.includes("stopBlockersV1"));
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
        readHostReceipt(f.backend.hostReferences.get(requestId), {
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
  await assert.rejects(
    f.backend.requestHostStop({ strategy: "cancel", requestId: refused }),
    (error) => error?.code === "admissionUnknown",
  );
  assert.equal(f.backend.hostReferences.has(refused), false);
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
      snapshot: () => ({ projects: [{ id: "original" }, { id: "other" }] }),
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
      saved = JSON.parse(await readFile(join(f.home, "host-intents.json"), "utf8")).pending[0];
      assert.equal(saved.requestId, request.params.requestId);
      assert.equal(saved.generation, f.generation);
      assert.ok(saved.processInstance.startsWith(process.pid + "@"));
      socket.destroy();
      return;
    }
    return { operation: null };
  });
  await f.backend.requestHostStop({ strategy: "cancel" });
  await f.setGeneration(randomUUID());
  const reopened = new SharedCoreBackend({
    home: f.home,
    hostHome: f.hostHome,
    app: f.backend.app,
  });
  reopened.initialize = assert.fail;
  await reopened.init();
  assert.equal(reopened.connectionState.recovery, "check");
  assert.equal(
    (await reopened.requestHostStop({ strategy: "cancel" })).operation.requestId,
    saved.requestId,
  );
  await assert.rejects(reopened.requestHostStop({ strategy: "cancel", requestId: randomUUID() }), {
    code: "LIFECYCLE_INCOMPLETE",
  });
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
  const { GuiSourceSession } = require("node:module").createRequire(
    require.resolve("../app/package.json"),
  )("@areal/client/gui-source");
  backend.desktopOwner.connect = async () => {
    backend.desktopOwner.target = {
      home: hostHome,
      hostId: "fixture-host",
      generation: "fixture-generation",
      pid: 42,
      managed: false,
      version: "0.1.33",
      runtimeMetadata: true,
    };
  };
  if (scenario === "credentials") t.mock.method(GuiSourceSession.prototype, "init", async () => {});
  t.mock.method(
    GuiSourceSession.prototype,
    scenario === "credentials" ? "prepareNative" : "init",
    async () => {
      if (scenario === "missing") await rename(home, join(guiProfile, "moved"));
      throw Object.assign(new Error("source import required"), { code: "migrationPending" });
    },
  );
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
  const invoke = handlers.get("areal-core:archive-gui-data");
  const archive = (...args) => invoke("trusted", ...args);
  await assert.rejects(backend.init(), { code: "migrationPending" });
  return { backend, archive, invoke, home, hostHome, guiProfile };
}

test("desktop archive IPC only moves pending GUI data once and reconnects", async (t) => {
  const { readdir } = require("node:fs/promises");
  const { backend, archive, invoke, home, hostHome, guiProfile } = await archiveFixture(t);
  let attempts = 0;
  backend.initializeHostBackend = async () => {
    attempts++;
    assert.deepEqual(await readdir(home), []);
    backend.status.connected = true;
    backend.connectionState = { state: "ready" };
  };
  assert.equal(backend.snapshot().connection.code, "migrationPending");
  assert.equal(backend.snapshot().connection.recovery, "archiveGuiData");
  await assert.rejects(invoke("untrusted"), { code: "ERR_ASSERTION" });
  await assert.rejects(archive(hostHome));
  const { rename, stat } = require("node:fs/promises");
  const original = await stat(home);
  const moved = join(guiProfile, "moved");
  await rename(home, moved);
  await mkdir(home);
  await assert.rejects(archive(), /Unsafe GUI archive/);
  await rename(home, join(guiProfile, "replacement"));
  await rename(moved, home);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  const collision = "areal-core.backup-20260101-000000";
  await mkdir(join(guiProfile, collision));
  const first = archive();
  const ready = backend.waitForApplicationReady().then(() => backend.snapshot().connection.state);
  await assert.rejects(backend.requestHostStop({ strategy: "ifIdle" }), {
    code: "LIFECYCLE_BLOCKED",
  });
  await assert.rejects(archive());
  await first;
  assert.equal(await ready, "ready");
  assert.equal(backend.snapshot().connection.state, "ready");
  await assert.rejects(archive());
  assert.equal(attempts, 1);
  assert.deepEqual(await readdir(join(guiProfile, collision)), []);
  const backup = join(guiProfile, collision + "-1");
  assert.equal((await stat(backup)).ino, original.ino);
  assert.equal(await readFile(join(backup, "projects.json"), "utf8"), "old");
  assert.equal(await readFile(join(hostHome, "config.toml"), "utf8"), "cli");
  assert.equal(await readFile(join(guiProfile, "sibling"), "utf8"), "other");
});

for (const scenario of ["symlink", ".git", ".areal", "custom", "credentials", "missing"]) {
  test(`desktop archive is unavailable for ${scenario}`, async (t) => {
    const { backend, archive } = await archiveFixture(t, scenario);
    const connection = backend.snapshot().connection;
    assert.equal(connection.code, "migrationPending");
    assert.equal(connection.message, "source import required");
    assert.equal(connection.recovery, undefined);
    await assert.rejects(archive());
  });
}

test("desktop archive preserves the backup if reconnect fails", async (t) => {
  const { readdir } = require("node:fs/promises");
  const { backend, archive, home, guiProfile } = await archiveFixture(t);
  await assert.rejects(archive(), { code: "migrationPending" });
  assert.equal(backend.pendingGuiHome, undefined);
  assert.equal(backend.snapshot().connection.recovery, undefined);
  assert.deepEqual(await readdir(home), []);
  const backups = (await readdir(guiProfile)).filter((name) =>
    name.startsWith("areal-core.backup-"),
  );
  assert.equal(backups.length, 1);
  assert.equal(await readFile(join(guiProfile, backups[0], "projects.json"), "utf8"), "old");
  await assert.rejects(archive(), /archive unavailable/);
  await assert.rejects(backend.init(), { code: "migrationPending" });
  await assert.rejects(archive(), /archive unavailable/);
});

test("desktop archive stops when backup names are exhausted", async (t) => {
  const { archive, home, guiProfile } = await archiveFixture(t);
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1) });
  const base = join(guiProfile, "areal-core.backup-20260101-000000");
  for (let index = 0; index <= 1000; index++) await mkdir(index ? base + "-" + index : base);
  await assert.rejects(archive(), /backup name/);
  assert.equal(await readFile(join(home, "projects.json"), "utf8"), "old");
});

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

test("quit waits for the deferred credential handoff", async (t) => {
  const f = await fixture(t);
  const gate = Promise.withResolvers();
  f.backend.handoffs.add(gate.promise);
  let settled = false;
  const completion = f.backend.completeApplicationQuit().then(() => (settled = true));
  await new Promise(setImmediate);
  assert.equal(settled, false);
  gate.resolve();
  await completion;
  assert.equal(settled, true);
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
    processInstance: await require("@areal/client/node").processInstance(process.pid),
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
  const proof = join(f.root, "wait-released");
  const reopened = new SharedCoreBackend({
    app: f.backend.app,
    home: f.home,
    hostHome: f.hostHome,
    binary: proof,
  });
  await f.backend.intents.save([original]);
  await reopened.restoreIntents();
  const ref = reopened.hostReferences.get(requestId);
  f.operations.set(requestId, { ...apply, state: "blocked" });
  reopened.verifyExit = async () => {
    throw new Error("exit not proven");
  };
  await assert.rejects(reopened.readHostStop(ref), /exit not proven/);
  assert.equal((await reopened.intents.load(f.hostHome)).length, 1);
  reopened.verifyExit = async (original) => {
    assert.equal(original.requestId, stopRequestId);
    assert.equal(original.update, undefined);
  };
  assert.equal((await reopened.readHostStop(ref)).operation.phase, "blocked");
  await expectReopen(f);
  delete reopened.verifyExit;
  await reopened.intents.save([original]);
  f.operations.delete(stopRequestId);
  await assert.rejects(reopened.waitForRestart(ref), { code: "LIFECYCLE_BLOCKED" });
  assert.equal((await reopened.readHostStop(ref)).operation.phase, "blocked");
  await expectReopen(f);
  assert.equal(reopened.serviceExited, false);
  f.operations.set(requestId, apply);
  f.operations.set(stopRequestId, stop);
  await assert.rejects(reopened.readHostStop(ref), /尚未结算/);
  await f.setGeneration(randomUUID());
  await assert.rejects(
    reopened.readHostStop({ ...ref, update: { ...ref.update, digest: "c".repeat(64) } }),
    /尚未结算/,
  );
  stop.localRelay.state = "settlementIncomplete";
  await assert.rejects(reopened.readHostStop(ref), { code: "LIFECYCLE_RECEIPT_INVALID" });
  stop.localRelay.state = "completed";
  assert.equal((await reopened.readHostStop(ref)).operation.phase, "settlementIncomplete");
  await writeFile(
    proof,
    `#!/bin/sh
[ "$4" = "${f.generation}" ] && [ "$6" = "${f.hostId}" ] || exit 1
echo '{"released":true,"generation":"${f.generation}"}'
`,
    { mode: 0o700 },
  );
  assert.equal((await reopened.readHostStop(ref)).operation.phase, "completed");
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
    const [ref] = await backend.intents.load(f.hostHome);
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
      assert.equal(ref, undefined);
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
    await f.setGeneration(randomUUID());
    socket.destroy();
  });
  await backend.restartHost();
  assert.equal(reattached, 1);
  assert.deepEqual(
    f.calls.filter((q) => q.method === "host.update").map((q) => q.params.action),
    ["prepare", "apply"],
  );
  assert.equal(f.calls.filter((q) => q.method === "host.stop").length, 0);
  assert.deepEqual(await backend.intents.load(f.hostHome), []);
});

async function expectReopen(f) {
  const reopened = new SharedCoreBackend({
    app: f.backend.app,
    home: f.home,
    hostHome: f.hostHome,
  });
  let starts = 0;
  reopened.initialize = async () => {
    starts++;
  };
  await reopened.init();
  assert.equal(starts, 1);
  assert.deepEqual(await reopened.intents.load(f.hostHome), []);
}

test("empty pending file does not require an existing Host directory", async (t) => {
  const f = await fixture(t);
  await f.backend.intents.save([]);
  assert.deepEqual(await f.backend.intents.load(join(f.root, "new-home")), []);
});

for (const reason of ["ownership", "persistence", "process instance"]) {
  test("stop rolls back before dispatch on " + reason + " failure and reopens", async (t) => {
    const f = await fixture(t);
    let checks = 0;
    if (reason === "ownership")
      f.backend.desktopOwner.assertOwned = () => {
        if (++checks === 2) throw new Error("stale owner");
      };
    const save = f.backend.intents.save.bind(f.backend.intents);
    f.backend.intents.save = async (pending) => {
      await save(pending);
      if (pending.length && reason === "persistence") throw new Error("sync failed");
      if (pending.length && reason === "process instance")
        [...f.backend.hostReferences.values()][0].processInstance += "changed";
    };
    await assert.rejects(f.backend.requestHostStop({ strategy: "cancel" }));
    assert.equal(
      f.calls.some((q) => q.method === "host.stop"),
      false,
    );
    assert.equal(f.backend.hostReferences.size, 0);
    await expectReopen(f);
  });
}

test("settled refusal and verified completion retire their durable stop references", async (t) => {
  const f = await fixture(t);
  for (const state of ["blocked", "completed"]) {
    f.setHandler(({ params }) => ({
      ...f.receipt(params.requestId, state),
      hostBlocked: state === "blocked",
    }));
    const result = await f.backend.requestHostStop({ strategy: "cancel", requestId: randomUUID() });
    assert.equal(result.operation.phase, state);
    assert.deepEqual(await f.backend.intents.load(f.hostHome), []);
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
    if (failure === "pre-dispatch persistence") {
      const save = backend.intents.save.bind(backend.intents);
      backend.intents.save = async (pending) => {
        await save(pending);
        if (pending.length) throw new Error("sync failed");
      };
    }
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
      if (failure === "pre-dispatch owner")
        backend.desktopOwner.assertOwned = () => {
          throw new Error("stale owner");
        };
      return receipt;
    });
    await assert.rejects(backend.restartHost());
    if (failure !== "apply") assert.equal(disconnects, 0);
    assert.equal(
      f.calls.filter((q) => q.params.action === "apply").length,
      failure === "apply" ? 1 : 0,
    );
    assert.deepEqual(await backend.intents.load(f.hostHome), []);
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
    processInstance: await require("@areal/client/node").processInstance(process.pid),
    strategy: "cancel",
    update: { action: "apply", version: "0.2.0", digest: "a".repeat(64), prepareId: randomUUID() },
  };
  await f.backend.intents.save([reference]);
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
  assert.ok(f.calls.every((q) => q.method === "hello" || q.method === "host.operation"));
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
  assert.ok(f.calls.every((call) => call.method === "hello"));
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
  backend.hostReferences.set(randomUUID(), {});
  assert.equal(await backend.installReadiness(), "blocked");
});

test("offline shutdown releases local connections without reconnecting to revoke terminals", async (t) => {
  const { backend } = await fixture(t);
  const { NativeTerminalOwners } = require("../app/src/core/generated/native-host-transport.cjs");
  backend.terminalConnections = new NativeTerminalOwners({ options: assert.fail });
  backend.settleGuiTerminals = assert.fail;
  const closed = [];
  backend.nativeHost = { close: () => closed.push("host") };
  backend.nativeShell = { close: () => closed.push("shell") };
  await backend.shutdown({ offlineInstall: true });
  assert.deepEqual(closed, ["shell", "host"]);
  assert.equal(backend.terminalConnections.closed, true);
  assert.equal(backend.desktopOwner.target, undefined);
});

for (const field of ["connecting", "initializing", "archiving", "handoffs"]) {
  test(
    "install blocks " + field + " before and during successful and missing Host probes",
    async (t) => {
      const { backend } = await fixture(t);
      const mark = (active) => {
        backend[field] =
          field === "handoffs"
            ? new Set(active ? [Promise.resolve()] : [])
            : field === "initializing"
              ? active
              : active
                ? Promise.resolve()
                : undefined;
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

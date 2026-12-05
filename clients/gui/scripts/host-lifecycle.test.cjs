"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const { createServer } = require("node:net");
const { once } = require("node:events");
const { mkdir, realpath, writeFile, readFile, chmod, rm } = require("node:fs/promises");
const { trackedMkdtemp } = require("./support/host-cleanup.cjs");
const { join } = require("node:path");
const { SharedCoreBackend } = require("../app/src/core/service-client.cjs");
const { readReferences } = require("../app/src/core/service-control.cjs");
const { readHostReceipt } = require("../app/src/core/host-lifecycle.cjs");
const {
  validateResponse,
} = require("../packages/workbench/client/desktop-contract/desktop-control.cjs");
const {
  isLifecycleProjection,
} = require("../packages/workbench/client/desktop-contract/shared.cjs");
const handoffBinary = process.env.AREAL_CORE_BIN || join(__dirname, "../../../target/debug/areal");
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
          } else if (request.method === "host.release")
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

test("ordinary quit arms the original reclamation request without stopping a shared Host", async (t) => {
  const f = await fixture(t);
  await f.backend.completeApplicationQuit({ keepBackground: true });
  const reopened = new SharedCoreBackend({
    app: { getPath: () => f.profile },
    home: f.home,
    hostHome: f.hostHome,
  });
  await reopened.completeApplicationQuit({ keepBackground: true });
  const requests = f.calls.filter((request) => request.method === "host.release");
  assert.equal(requests.length, 2);
  assert.equal(requests[0].params.requestId, requests[1].params.requestId);
  assert.equal(requests[0].params.expectedGeneration, f.generation);
  assert.equal(
    f.calls.some((request) => request.method === "host.stop"),
    false,
  );
});
for (const action of ["prepare", "apply"]) {
  test(`Host update ${action} settles its original wrapped receipt after reconnect`, async (t) => {
    const f = await fixture(t, ["updates"]);
    const requestId = randomUUID();
    let original;
    f.setHandler(async (request, socket) => {
      if (request.method === "host.update") {
        const control = JSON.parse(await readFile(f.backend.controlPath, "utf8"));
        assert.equal(control.hostUpdate.requestId, requestId);
        original = {
          version: 1,
          requestId,
          hostId: f.hostId,
          generation: f.generation,
          action,
          targetVersion: "0.1.9",
          state: action === "prepare" ? "prepared" : "completed",
          evidence: { target: "/private/target" },
        };
        socket.destroy();
        return;
      }
      if (request.method === "host.operation") {
        assert.equal(request.params.requestId, requestId);
        return { operation: original };
      }
      assert.equal(request.method, "host.updateStatus");
      return {
        restartPending: action === "prepare",
        targetVersion: "0.1.9",
        prepareRequestId: requestId,
        operation: original,
      };
    });
    await assert.rejects(
      f.backend.hostUpdate({ operation: action, requestId, targetVersion: "0.1.9" }),
    );
    await f.setGeneration(randomUUID());
    const restarted = new SharedCoreBackend({
      app: { getPath: () => f.profile },
      home: f.home,
      hostHome: f.hostHome,
    });
    const status = await restarted.hostUpdate({ operation: "check" });
    assert.equal(status.operation.requestId, requestId);
    assert.equal(status.operation.generation, f.generation);
    assert.equal(status.operation.state, action === "prepare" ? "prepared" : "completed");
    assert.equal("evidence" in status.operation, false);
    assert.equal(restarted.hostUpdateReference, null);
    assert.equal(f.calls.filter((call) => call.method === "host.update").length, 1);
  });
}
test("Host update null lookup preserves UNKNOWN and blocks a new mutation without replay", async (t) => {
  const f = await fixture(t, ["updates"]);
  const requestId = randomUUID();
  f.setHandler(async (request, socket) => {
    if (request.method === "host.update") {
      socket.destroy();
      return;
    }
    assert.equal(request.method, "host.operation");
    assert.equal(request.params.requestId, requestId);
    return { operation: null };
  });
  await assert.rejects(
    f.backend.hostUpdate({ operation: "prepare", requestId, targetVersion: "0.1.9" }),
  );
  const restarted = new SharedCoreBackend({
    app: { getPath: () => f.profile },
    home: f.home,
    hostHome: f.hostHome,
  });
  const status = await restarted.hostUpdate({ operation: "check" });
  assert.equal(status.operation.state, "admissionUnknown");
  assert.equal(status.operation.requestId, requestId);
  await assert.rejects(
    restarted.hostUpdate({ operation: "prepare", requestId: randomUUID(), targetVersion: "0.1.9" }),
    /原升级请求结果待核查/,
  );
  assert.equal(
    JSON.parse(await readFile(restarted.controlPath, "utf8")).hostUpdate.requestId,
    requestId,
  );
  assert.equal(f.calls.filter((call) => call.method === "host.update").length, 1);
});
test("Host activity is passive and whole-Host stop is durable before one dispatch", async (t) => {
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
    const control = JSON.parse(await readFile(f.backend.controlPath, "utf8"));
    assert.equal(control.version, 3);
    assert.equal(control.references[0].kind, "stopHost");
    assert.equal(control.references[0].requestId, request.params.requestId);
    assert.equal(control.references[0].home, f.hostHome);
    assert.equal(control.references[0].generation, f.generation);
    return f.receipt(request.params.requestId);
  });
  let closed = false;
  f.backend.nativeBrowser = { close: () => (closed = true) };
  f.backend.status.connected = true;
  f.backend.connectionState = { state: "ready" };
  assert.deepEqual(await f.backend.readHostActivity(), activity);
  f.backend.guiTerminals.set("terminal", { projectId: "p", threadId: "t", id: "terminal" });
  const result = await f.backend.requestHostStop({ strategy: "cancel" });
  assert.equal(result.stopped, true);
  assert.equal(result.operation.kind, "stopHost");
  assert.doesNotThrow(() => validateResponse("stopService", {}, result));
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
test("lost stop response and reopened Main only query the durable original ID", async (t) => {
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
  const reopened = new SharedCoreBackend({
    app: { getPath: () => f.profile },
    home: f.home,
    hostHome: f.hostHome,
  });
  reopened.attach = async () => {
    throw new Error("pending Host read must not attach");
  };
  await reopened.checkLifecycle();
  assert.equal(reopened.connectionState.recovery, "check");
  assert.equal(reopened.canReconnect(), false);
  const again = await reopened.requestHostStop({ strategy: "cancel" });
  assert.equal(again.operation.requestId, stopped);
  assert.equal(again.stopped, false);
  assert.equal(f.calls.filter((request) => request.method === "host.stop").length, 1);
  await reopened.completeApplicationQuit({ keepBackground: true });
  assert.equal(
    JSON.parse(await readFile(reopened.controlPath, "utf8")).references[0].requestId,
    stopped,
  );
  f.operations.set(stopped, f.receipt(stopped));
  await reopened.checkLifecycle();
  assert.equal(reopened.hostReceipts.get(stopped).state, "completed");
  assert.equal(reopened.connectionState.recovery, "reconnect");
  let starts = 0;
  reopened.initialize = async () => {
    starts++;
  };
  assert.deepEqual(await reopened.recoverBackend(), {
    recovered: true,
  });
  assert.equal(starts, 1);
});
test("missing original receipt stays UNKNOWN and preserves project references", async (t) => {
  const f = await fixture(t),
    requestId = randomUUID();
  const original = {
    kind: "stopHost",
    requestId,
    home: f.hostHome,
    hostId: f.hostId,
    generation: f.generation,
    strategy: "cancel",
  };
  const desktop = {
    kind: "stopProject",
    requestId: randomUUID(),
    desktopGeneration: randomUUID(),
    mode: "cancel",
    targets: [],
    desktop: { pid: process.pid, identity: "old-desktop" },
  };
  f.backend.lifecycleReferences.set(desktop.requestId, desktop);
  f.backend.hostReferences.set(requestId, original);
  await f.backend.persistReferences();
  const value = readReferences(
    JSON.parse(await readFile(f.backend.controlPath, "utf8")).references,
  );
  assert.equal(value.length, 2);
  const result = await f.backend.requestHostStop({ strategy: "cancel" });
  assert.equal(result.stopped, false);
  assert.equal(result.operation.requestId, requestId);
  await f.backend.completeApplicationQuit({ keepBackground: true });
  assert.equal(
    readReferences(JSON.parse(await readFile(f.backend.controlPath, "utf8")).references).length,
    2,
  );
  assert.equal(
    f.calls.some((request) => request.method === "host.stop"),
    false,
  );
  await assert.rejects(f.backend.requestHostStop({ strategy: "ifIdle", requestId }), {
    code: "LIFECYCLE_REQUEST_CONFLICT",
  });
});
test("an unidentified Desktop stop stays unchanged during startup and recovery", async (t) => {
  const f = await fixture(t);
  const original = JSON.stringify({
    state: "unconfirmed",
    home: f.backend.home,
    legacyRecovery: { phase: "retiring" },
  });
  await writeFile(f.backend.controlPath, original);
  f.backend.initialize = async () => assert.fail("Must not start a replacement backend");
  await f.backend.init();
  const lifecycle = await f.backend.checkLifecycle();
  assert.equal(lifecycle.phase, "admissionUnconfirmed");
  assert.equal(lifecycle.recovery.canRecover, false);
  await assert.rejects(f.backend.recoverBackend(), { code: "LIFECYCLE_INCOMPLETE" });
  await assert.rejects(f.backend.persistReferences(), { code: "LIFECYCLE_INCOMPLETE" });
  assert.equal(await readFile(f.backend.controlPath, "utf8"), original);
  assert.deepEqual(f.calls, []);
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
  f.backend.nativeBrowser = { close: () => (closed = true) };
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
  await f.backend.persistReferences();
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
  const second = await f.backend.requestHostStop({ strategy: "cancel" });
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
  await f.backend.persistReferences();
  let starts = 0;
  f.backend.initialize = async () => {
    starts++;
  };
  await f.backend.init({ automatic: true });
  assert.equal(starts, 0);
  assert.equal(f.backend.connectionState.recovery, "check");
  assert.equal(f.backend.hostReferences.has(requestId), true);
  f.operations.set(requestId, { ...f.receipt(requestId, "blocked"), preparationInterrupted: true });
  assert.deepEqual(await f.backend.recoverBackend(), {
    recovered: true,
  });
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
  await f.backend.persistReferences();
  f.backend.initialize = async () => {
    throw new Error("explicit reconnect failed");
  };
  await assert.rejects(f.backend.init(), /explicit reconnect failed/);
  assert.equal(f.backend.hostReferences.has(requestId), true);
  assert.equal(
    JSON.parse(await readFile(f.backend.controlPath, "utf8")).references[0].requestId,
    requestId,
  );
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
  await f.backend.persistReferences();
  let reconnects = 0;
  f.backend.connectNativeBrowser = async () => {
    reconnects++;
  };
  await assert.rejects(f.backend.init(), /Host 后台启动配置不完整/);
  assert.equal(reconnects, 0);
  assert.equal(f.backend.hostReferences.has(requestId), true);
  assert.equal(
    JSON.parse(await readFile(f.backend.controlPath, "utf8")).references[0].requestId,
    requestId,
  );
  await assert.rejects(f.backend.initialize(), /Host 后台启动配置不完整/);
  assert.equal(f.backend.hostReferences.has(requestId), true);
  assert.equal(
    JSON.parse(await readFile(f.backend.controlPath, "utf8")).references[0].requestId,
    requestId,
  );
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
  await f.backend.persistReferences();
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
  assert.equal(
    JSON.parse(await readFile(f.backend.controlPath, "utf8")).references[0].requestId,
    requestId,
  );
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
  assert.equal(
    JSON.parse(await readFile(f.backend.controlPath, "utf8")).references[0].requestId,
    requestId,
  );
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
  await f.backend.persistReferences();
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
    params: { tool: "browser_v1" },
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

test("production Main installs native callback ownership before a late subscription baseline", async (t) => {
  const f = await fixture(t);
  const received = Promise.withResolvers(),
    revoked = Promise.withResolvers();
  let eventSocket;
  const frame = {
    event: "core.callback",
    sourceId: "source",
    requestId: "callback",
    coreRequestId: 17,
    projectId: "execution",
    guiProjectId: "logical",
    workspacePath: f.root,
    lease: "original-lease",
    coreInstanceId: "core",
    coreGeneration: "generation",
    connectionId: "connection",
    method: "item/tool/call",
    params: { threadId: "thread" },
  };
  const emit = (event) =>
    eventSocket.write(
      JSON.stringify({
        version: 1,
        method: "desktop.core.event",
        params: { attachmentId: "attachment", event },
      }) + "\n",
    );
  f.setHandler(async (request, socket) => {
    if (request.method === "desktop.core.subscribe") {
      eventSocket = socket;
      // 先送事件，覆盖订阅回复与事件处于同一读取批次时的微任务顺序。
      emit(frame);
      return { attachmentId: "attachment" };
    }
    if (request.method === "desktop.core.call") {
      assert.equal(request.params.call, "core.blob");
      assert.equal(request.params.params.lease, frame.lease);
      return { uri: "areal://media/original" };
    }
    assert.equal(request.method, "desktop.core.callback");
    assert.deepEqual(request.params.result, { handled: true });
    received.resolve();
    return { received: true };
  });
  f.backend.onNativeBrowserRequest = async (callback) => {
    assert.equal(f.backend.nativeBrowserCurrent(callback), true);
    assert.equal(f.backend.ownsThread("logical", "thread"), true);
    assert.equal(f.backend.browserCoreIdentity("logical", "thread"), "core");
    assert.equal(
      f.backend.nativeBrowserWorkspace({ projectId: "logical", threadId: "thread" }).root,
      f.root,
    );
    const image = await f.backend.nativeBrowserCall("core.blob", {
      projectId: "execution",
      lease: callback.lease,
    });
    assert.equal(image.uri, "areal://media/original");
    return { handled: true };
  };
  f.backend.onNativeBrowserRevoked = (projectId, threadId) =>
    revoked.resolve({ projectId, threadId });
  await f.backend.connectNativeBrowser({ home: f.hostHome, sourceId: "source" }, {});
  t.after(() => f.backend.closeNativeBrowser());
  await received.promise;
  emit({ event: "core.event", lease: "other-lease", method: "host/connectionClosed" });
  emit({
    event: "core.event",
    lease: frame.lease,
    method: "areal/thread/archived",
    params: { threadId: "thread" },
  });
  assert.deepEqual(await revoked.promise, { projectId: "logical", threadId: "thread" });
  assert.equal(f.backend.ownsThread("logical", "thread"), false);
});

test("preview resolves the original native Thread scope before any browser callback", async (t) => {
  const f = await fixture(t);
  f.backend.status.browserCore = { logical: "retired-core" };
  const claim = { projectId: "logical", threadId: "thread", coreInstanceId: "core" };
  assert.equal(f.backend.browserCoreIdentity("logical", "thread"), null);
  await assert.rejects(f.backend.browserClaim(claim), /后台尚未连接/);
  const scope = {
    sourceId: "source",
    projectId: "execution",
    guiProjectId: "logical",
    threadId: "thread",
    workspacePath: f.root,
    lease: "native-lease",
    coreInstanceId: "core",
    coreGeneration: "core-generation",
    connectionId: "core-connection",
  };
  let release;
  const waiting = Promise.withResolvers();
  f.setHandler(async (request) => {
    if (request.method === "desktop.core.subscribe") return { attachmentId: "attachment" };
    assert.equal(request.method, "desktop.core.call");
    assert.equal(request.params.call, "browser.scope");
    assert.deepEqual(request.params.params, { projectId: "logical", threadId: "thread" });
    if (release) {
      waiting.resolve();
      await release;
    }
    return scope;
  });
  await f.backend.connectNativeBrowser({ home: f.hostHome, sourceId: "source" }, {});
  t.after(() => f.backend.closeNativeBrowser());
  f.backend.status.connected = true;
  f.backend.command = async () => {
    throw new Error("legacy Node path used");
  };
  await f.backend.ensureBrowserThread("logical", "thread");
  assert.deepEqual(await f.backend.browserClaim(claim), { claimed: true });
  await assert.rejects(
    f.backend.browserClaim({ ...claim, coreInstanceId: "retired-core" }),
    /Browser Core changed/,
  );
  assert.equal(f.backend.ownsThread("logical", "thread"), true);
  assert.equal(f.backend.browserCoreIdentity("logical", "thread"), "core");
  assert.equal(
    f.backend.nativeBrowserWorkspace({ projectId: "logical", threadId: "thread" }).root,
    f.root,
  );
  let finish;
  release = new Promise((resolve) => {
    finish = resolve;
  });
  const pending = f.backend.ensureBrowserThread("logical", "thread");
  await waiting.promise;
  f.backend.closeNativeBrowser();
  finish();
  await assert.rejects(pending, /changed|unavailable|disconnected/i);
  assert.equal(f.backend.ownsThread("logical", "thread"), false);
});

test("project picker registers through the native Host without a Node projection", async (t) => {
  const f = await fixture(t);
  f.setHandler(async (request) => {
    if (request.method === "desktop.core.subscribe") return { attachmentId: "attachment" };
    assert.equal(request.method, "desktop.core.call");
    assert.equal(request.params.call, "worktree.project.add");
    assert.deepEqual(request.params.params, { root: f.root });
    return { projectId: "a".repeat(24) };
  });
  await f.backend.connectNativeBrowser({ home: f.hostHome, sourceId: "source" }, {});
  t.after(() => f.backend.closeNativeBrowser());
  f.backend.status.connected = true;
  f.backend.init = async () => {};
  assert.equal(await f.backend.addProject(f.root), "a".repeat(24));
});

test("projectless preparations use the native source without a Node connection", async (t) => {
  const f = await fixture(t);
  const request = { operation: "prepare", requestId: randomUUID() };
  f.setHandler(async (frame) => {
    if (frame.method === "desktop.core.subscribe") return { attachmentId: "attachment" };
    assert.equal(frame.method, "desktop.core.call");
    assert.equal(frame.params.call, "projectless.command");
    assert.deepEqual(frame.params.params, request);
    return { projectId: "a".repeat(24), cwd: f.root };
  });
  await f.backend.connectNativeBrowser({ home: f.hostHome, sourceId: "source" }, {});
  t.after(() => f.backend.closeNativeBrowser());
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
  await f.backend.connectNativeBrowser({ home: f.hostHome, sourceId: "source" }, {});
  t.after(() => f.backend.closeNativeBrowser());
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
  await f.backend.connectNativeBrowser({ home: f.hostHome, sourceId: "source" }, {});
  t.after(() => f.backend.closeNativeBrowser());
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
  f.backend.nativeBrowserEpoch = {};
  release();
  await rejected;
  assert.equal(f.calls.filter((frame) => frame.method === "desktop.command").length, 1);
});

test("a native Core rejection keeps its original ID and no-mutation outcome", async (t) => {
  const f = await fixture(t);
  const requestId = randomUUID();
  f.backend.nativeBrowserSource = "source";
  f.backend.nativeBrowserEpoch = {};
  f.backend.nativeBrowser = {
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

for (const replaced of [false, true])
  test(`native lifecycle recovery reads the original Host receipt (replacement=${replaced})`, async (t) => {
    const f = await fixture(t);
    const requestId = randomUUID(),
      desktopGeneration = randomUUID();
    const reference = {
      requestId,
      desktopGeneration,
      kind: "stopProject",
      mode: "cancel",
      desktop: { pid: process.pid, identity: "original-desktop" },
      targets: [
        { projectId: "project", serviceId: "original-core", generation: "original-generation" },
      ],
    };
    const receipt = {
      version: 1,
      requestId,
      desktopGeneration,
      kind: "stopProject",
      mode: "cancel",
      phase: "completed",
      desktopExit: "notRequested",
      targets: [{ ...reference.targets[0], phase: "completed" }],
    };
    f.setHandler(async (frame) => {
      if (frame.method === "desktop.core.subscribe") return { attachmentId: "attachment" };
      assert.equal(frame.method, "desktop.core.call");
      assert.equal(frame.params.call, "lifecycle.read");
      assert.deepEqual(frame.params.params, {
        sourceId: "source",
        operation: "reconcile",
        requestId,
        desktopGeneration,
      });
      if (replaced) f.backend.nativeBrowserEpoch = {};
      return receipt;
    });
    await f.backend.connectNativeBrowser({ home: f.hostHome, sourceId: "source" }, {});
    t.after(() => f.backend.closeNativeBrowser());
    f.backend.status.connected = true;
    f.backend.lifecycleReferences.set(requestId, reference);
    if (replaced) {
      await assert.rejects(
        f.backend.readLifecycle(reference),
        (error) => error.code === "RESYNC_REQUIRED",
      );
      assert.equal(f.backend.lifecycleReferences.get(requestId), reference);
      assert.equal(f.backend.lifecycleReceipts.size, 0);
    } else {
      assert.deepEqual(await f.backend.readLifecycle(reference), receipt);
      assert.equal(f.backend.lifecycleReferences.size, 0);
    }
  });

test("resource settings use the native source without a Node connection", async (t) => {
  const f = await fixture(t);
  const request = { operation: "skills", scope: "user" };
  const response = { revision: 0, data: [], customDeployment: false };
  f.setHandler(async (frame) => {
    if (frame.method === "desktop.core.subscribe") return { attachmentId: "attachment" };
    assert.equal(frame.method, "desktop.core.call");
    assert.equal(frame.params.call, "resources.command");
    assert.deepEqual(frame.params.params, request);
    return response;
  });
  await f.backend.connectNativeBrowser({ home: f.hostHome, sourceId: "source" }, {});
  t.after(() => f.backend.closeNativeBrowser());
  f.backend.status.connected = true;
  assert.deepEqual(await f.backend.command("resources", request), response);
});

test("cold lifecycle recovery reads the original receipt without opening a workbench connection", async (t) => {
  const f = await fixture(t);
  f.backend.options.guiProfile = f.profile;
  const requestId = randomUUID(),
    desktopGeneration = randomUUID();
  const reference = {
    requestId,
    desktopGeneration,
    kind: "stopProject",
    mode: "cancel",
    desktop: { pid: process.pid, identity: "original-desktop" },
    targets: [{ projectId: "project", serviceId: "core", generation: "original" }],
  };
  f.backend.lifecycleReferences.set(requestId, reference);
  const receipt = {
    version: 1,
    requestId,
    desktopGeneration,
    kind: reference.kind,
    mode: reference.mode,
    phase: "admissionUnconfirmed",
    desktopExit: "notRequested",
    targets: [{ ...reference.targets[0], phase: "admissionUnconfirmed" }],
  };
  f.setHandler(async (frame) => {
    assert.equal(frame.method, "lifecycle.read");
    assert.deepEqual(frame.params, {
      profile: f.profile,
      requestId,
      desktopGeneration,
      operation: "reconcile",
    });
    return receipt;
  });
  assert.deepEqual(await f.backend.readLifecycle(reference), receipt);
  assert.equal(f.backend.lifecycleReferences.get(requestId), reference);
  assert.equal(f.calls.filter((frame) => frame.method === "lifecycle.read").length, 1);
});

test("offline original Desktop receipt preserves its bytes and UNKNOWN state", async (t) => {
  const f = await fixture(t);
  f.backend.options.guiProfile = f.profile;
  f.backend.options.hostHome = join(f.root, "offline-host");
  const requestId = randomUUID(),
    desktopGeneration = randomUUID();
  const reference = {
    requestId,
    desktopGeneration,
    kind: "stopProject",
    mode: "cancel",
    desktop: { pid: process.pid, identity: "original-desktop" },
    targets: [{ projectId: "project", serviceId: "core", generation: "original" }],
  };
  const receipt = {
    version: 1,
    requestId,
    desktopGeneration,
    kind: reference.kind,
    mode: reference.mode,
    phase: "admissionUnconfirmed",
    desktopExit: "notRequested",
    targets: [{ ...reference.targets[0], phase: "admissionUnconfirmed" }],
  };
  const directory = join(f.home, "lifecycle-operations");
  await mkdir(directory, { mode: 0o700 });
  const path = join(directory, requestId + ".json");
  const bytes = JSON.stringify(receipt);
  await writeFile(path, bytes, { mode: 0o600 });
  assert.deepEqual(await f.backend.readLifecycle(reference), receipt);
  await assert.rejects(f.backend.readLifecycle({ ...reference, desktopGeneration: randomUUID() }), {
    code: "LIFECYCLE_RECEIPT_INVALID",
  });
  assert.equal(await readFile(path, "utf8"), bytes);
  assert.deepEqual(f.calls, []);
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
    assert.equal(frame.method, "desktop.core.call");
    assert.equal(frame.params.call, "resources.prepareCreator");
    assert.deepEqual(frame.params.params, request);
    return response;
  });
  await f.backend.connectNativeBrowser({ home: f.hostHome, sourceId: "source" }, {});
  t.after(() => f.backend.closeNativeBrowser());
  f.backend.status.connected = true;
  assert.deepEqual(await f.backend.command("prepareCreator", request), response);
});

test("legacy Cloud import binds original bytes and native source without rewriting ciphertext", async (t) => {
  const f = await fixture(t);
  const raw = JSON.stringify({
    baseURL: "https://cloud.example.invalid",
    secret: Buffer.from("ciphertext").toString("base64"),
  });
  const path = join(f.home, "cloud.json");
  await writeFile(path, raw, { mode: 0o600 });
  f.backend.nativeBrowserEpoch = {};
  f.backend.nativeBrowserSource = "source";
  const imports = [];
  f.backend.nativeBrowserCall = async (call, params) => {
    if (call === "cloud.settings")
      throw Object.assign(new Error("Import pending"), { code: "CLOUD_IMPORT_REQUIRED" });
    assert.equal(call, "cloud.import");
    imports.push(params);
    return { baseURL: "wss://cloud.example.invalid/openapi/v1/app-server", tokenConfigured: true };
  };
  const encryption = {
    isEncryptionAvailable: () => true,
    decryptString: (value) => {
      assert.equal(value.toString(), "ciphertext");
      return "synthetic-import-token";
    },
  };
  await f.backend.importNativeCloud("source", encryption);
  await f.backend.importNativeCloud("source", encryption);
  assert.equal(imports.length, 2);
  assert.deepEqual(imports[0], imports[1]);
  assert.match(imports[0].requestId, /^[0-9a-f-]{36}$/);
  assert.equal(imports[0].token, "synthetic-import-token");
  assert.equal(await readFile(path, "utf8"), raw);
  const original = f.backend.nativeBrowserEpoch;
  f.backend.nativeBrowserCall = async () => {
    f.backend.nativeBrowserEpoch = {};
    throw Object.assign(new Error("Import pending"), { code: "CLOUD_IMPORT_REQUIRED" });
  };
  await assert.rejects(f.backend.importNativeCloud("source", encryption), /source changed/);
  assert.notEqual(f.backend.nativeBrowserEpoch, original);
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
    await f.backend.connectNativeBrowser({ home: f.hostHome, sourceId: "source" }, {});
    t.after(() => f.backend.closeNativeBrowser());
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
  let closed = false;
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
      return { id: "native-terminal" };
    }
    if (params.operation === "processes")
      return { data: [{ id: "native-terminal", cleanupConfirmed: closed }] };
    if (params.operation === "processTerminate") {
      closed = true;
      return {};
    }
    assert.fail(`unexpected native terminal operation ${params.operation}`);
  });
  await f.backend.connectNativeBrowser({ home: f.hostHome, sourceId: "source" }, {});
  t.after(() => f.backend.closeNativeBrowser());
  f.backend.status.connected = true;
  assert.deepEqual(await f.backend.command("manage", request), { id: "native-terminal" });
  assert.equal(f.backend.guiTerminals.has("native-terminal"), true);
  await f.backend.settleGuiTerminals();
  assert.deepEqual(operations, ["processStart", "processes", "processTerminate", "processes"]);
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
});

test("native shell metadata stays bound to the original GUI source and attachment", async (t) => {
  const f = await fixture(t);
  const epoch = {};
  f.backend.nativeBrowserEpoch = epoch;
  f.backend.nativeBrowserSource = "source";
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
  await f.backend.connectNativeBrowser({ home: f.hostHome, sourceId: "source" }, {});
  t.after(() => f.backend.closeNativeBrowser());
  f.backend.status.connected = true;
  assert.deepEqual(await f.backend.resources({ operation: "inspect", includeTasks: true }), rows);
  assert.deepEqual(await f.backend.serviceStatus(), status);
  assert.deepEqual(operations, ["inspect", "status"]);
});

test("native update readiness observes Host resources and treats missing observations as busy", async (t) => {
  const f = await fixture(t);
  assert.equal(await f.backend.hasUpdateWork(), true);

  f.backend.nativeBrowserEpoch = {};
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
  f.backend.nativeBrowserEpoch = {};
  f.backend.status.connected = true;
  f.setHandler(async (q) => {
    assert.equal(q.method, "host.stop");
    const value = f.receipt(q.params.requestId);
    f.operations.set(q.params.requestId, value);
    return value;
  });
  const result = await confirmHostStop(f.backend, async () => ({ response: 1 }));
  assert.equal(result.stopped, true);
  assert.equal(result.operation.kind, "stopHost");
  const saved = readReferences((await f.backend.readControl()).references);
  assert.equal(saved[0].requestId, result.operation.requestId);
  assert.equal(f.backend.status.connected, false);
  assert.equal(f.backend.nativeBrowserEpoch, undefined);
});

test("native update keeps one original stop receipt and restarts only after completion", async (t) => {
  const f = await fixture(t);
  f.backend.nativeBrowserEpoch = {};
  f.backend.status.connected = true;

  let starts = 0;
  f.backend.initialize = async () => {
    starts++;
  };
  let stopId;
  f.setHandler(async (q) => {
    if (q.method === "host.stop") {
      stopId = q.params.requestId;
      const receipt = f.receipt(stopId, "acceptedPending");
      f.operations.set(stopId, receipt);
      return receipt;
    }
    assert.equal(q.method, "host.operation");
    return { operation: f.operations.get(q.params.requestId) };
  });
  await f.backend.requestHostStop({ strategy: "cancel" });
  const notify = async () => ({ response: 1 });
  await assert.rejects(f.backend.applyUpdate({ notify }), { code: "LIFECYCLE_INCOMPLETE" });
  assert.equal(starts, 0);
  assert.ok(stopId);
  assert.equal(f.backend.hostReferences.size, 1);
  f.operations.set(stopId, f.receipt(stopId));
  const result = await f.backend.applyUpdate({ notify });
  assert.equal(result.stopped, true);
  assert.equal(result.operation.requestId, stopId);
  assert.equal(starts, 1);
  assert.equal(f.calls.filter((q) => q.method === "host.stop").length, 1);
  assert.equal(f.backend.hostReferences.has(stopId), false);
  assert.doesNotThrow(() =>
    f.backend.assertLifecycleScope("connect", { projectId: "project", resumeScheduling: true }),
  );
  assert.equal(f.operations.get(stopId).state, "completed");
});

test("Main startup prepares the source and attaches native Host without Node startup or projection", async (t) => {
  const f = await fixture(t);
  const { GuiSourceSession } = require("node:module").createRequire(
    require.resolve("../app/package.json"),
  )("@areal/client/gui-source");
  const requireApp = require("node:module").createRequire(require.resolve("../app/package.json"));
  const upgrade = requireApp("@areal/client/desktop-upgrade");
  const patch = (owner, name, value) => {
    const original = owner[name];
    owner[name] = value;
    t.after(() => {
      owner[name] = original;
    });
  };
  const steps = [];
  patch(upgrade, "ensureDesktopHost", async () => async () => {
    steps.push("upgrade-complete");
  });
  patch(upgrade, "desktopBuildIdentity", async () => "build");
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
  f.backend.connectNativeBrowser = async (source, options) => {
    assert.equal(source.sourceId, "source");
    assert.equal(options.prepared, true);
    steps.push("native");
  };
  f.backend.connectNativeShell = async (source) => {
    assert.equal(source.sourceId, "source");
    steps.push("shell");
  };
  f.backend.importNativeCloud = async () => {};
  await f.backend.initializeHostBackend();
  assert.deepEqual(steps, ["source", "prepare", "native", "shell", "upgrade-complete"]);
  assert.equal(f.backend.connectionState.state, "ready");
  assert.equal(f.backend.status.connected, true);
  steps.length = 0;
  await f.backend.initializeHostBackend({ recover: true });
  assert.deepEqual(steps, ["source", "prepare", "native", "shell", "upgrade-complete"]);
  let revoked = 0;
  f.backend.closeNativeBrowser = () => {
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
  f.backend.status.connected = false;
  assert.equal(f.backend.serviceExited, false, "receipt alone is not process exit");
  const readiness = f.backend.hasUpdateWork();
  child.kill();
  await once(child, "exit");
  assert.equal(f.backend.serviceExited, true);
  assert.equal(await readiness, false);
  assert.equal(await f.backend.hasUpdateWork(), false);
  f.backend.status.connected = true;
  assert.equal(f.backend.serviceExited, false, "an old stop cannot stop a new attachment");
});

test("native application readiness leaves accepted business work with Host", async (t) => {
  const f = await fixture(t);
  f.backend.nativeBrowserEpoch = {};
  f.backend.status.connected = true;
  f.backend.requireConnection = () =>
    assert.fail("native quit must not read the retired Node snapshot");
  await f.backend.waitForApplicationReady();
});

test("native shutdown revokes its attachment without requesting Node activity", async (t) => {
  const f = await fixture(t);
  f.backend.nativeBrowserEpoch = {};
  let closed = 0;
  f.backend.nativeBrowser = { close: () => closed++ };
  f.backend.status.connected = true;
  f.backend.requireConnection = () =>
    assert.fail("native shutdown cannot require a Node projection");
  await f.backend.shutdown();
  assert.equal(closed, 1);
  assert.equal(f.backend.nativeBrowserEpoch, undefined);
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
  test(`concurrent initialization shares control read and ${fails ? "failure" : "connection"}`, async (t) => {
    const f = await fixture(t);
    let release,
      reads = 0,
      starts = 0;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    f.backend.readControl = async () => {
      reads++;
      await gate;
      return null;
    };
    const failure = new Error("fixture initialization failure");
    f.backend.initialize = async () => {
      starts++;

      if (fails) throw failure;
    };
    const pending = Promise.allSettled(Array.from({ length: 8 }, () => f.backend.init()));
    release();
    const results = await pending;
    assert.equal(reads, 1, "the shared attempt must cover asynchronous control-file reads");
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

test("disposal during control read prevents initialization", async (t) => {
  const f = await fixture(t);
  let release,
    starts = 0;
  f.backend.readControl = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  f.backend.initialize = async () => {
    starts++;
  };
  const pending = assert.rejects(f.backend.init(), /GUI 连接已关闭/);
  f.backend.disposed = true;
  release(null);
  await pending;
  assert.equal(starts, 0);
  assert.equal(f.backend.connecting, null);
});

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
  const { HostClient } = require("../packages/client/node/host-client.cjs");
  let connections = 0;
  t.mock.method(HostClient.prototype, "connectOrStart", async function (home, executable) {
    assert.equal(home, reference.home);
    assert.equal(executable, binary);
    connections++;
    this.close();
    f.setHandler(async (request) => {
      assert.equal(request.method, "host.operation");
      assert.equal(request.params.requestId, requestId);
      return { operation: { ...f.receipt(requestId, "blocked"), preparationInterrupted: true } };
    });
    return this.connect(home);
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
  const control = await f.backend.readControl();
  const stored = control ? readReferences(control) : [];
  assert.equal(
    stored.some((item) => item.requestId === refused),
    false,
  );
});

test("busy deferred update waits for confirmed idle and shares the handoff with a manual update", async (t) => {
  const { backend, hostId, generation } = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  backend.verifiedDesktopHost = { hostId, generation };
  backend.status.connected = true;
  const busy = { state: "pending", kind: "busy" };
  backend.backendUpdate = busy;
  backend.readControl = async () => null;
  let activeGoals = 1;
  backend.readHostActivity = async () => ({
    complete: true,
    totalActiveTasks: 0,
    projects: [
      {
        state: "observed",
        idleAllowed: true,
        activeTasks: 0,
        activeTurns: 0,
        activeGoals,
        pendingQueueItems: 0,
      },
    ],
  });
  let attempts = 0;
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  backend.initialize = async ({ upgradeOptions }) => {
    attempts++;
    assert.equal(upgradeOptions.strategy, "ifIdle");
    assert.deepEqual(upgradeOptions.expectedTarget, { hostId, generation });
    if (attempts === 1) {
      assert.equal(await upgradeOptions.confirmActiveTasks(), false);
      throw Object.assign(new Error("busy"), { code: "DESKTOP_HANDOFF_CANCELED" });
    }
    entered.resolve();
    await finish.promise;
  };
  const tick = async () => {
    t.mock.timers.tick(30_000);
    await new Promise((resolve) => setImmediate(resolve));
  };
  backend.scheduleIdleUpdate();
  await tick();
  assert.equal(attempts, 0);
  activeGoals = 0;
  await tick();
  assert.equal(attempts, 1);
  assert.equal(backend.backendUpdate, busy);
  await tick();
  await entered.promise;
  const manual = backend.applyUpdate();
  await assert.rejects(backend.requestHostStop({ strategy: "cancel" }), {
    code: "LIFECYCLE_BLOCKED",
  });
  finish.resolve();
  await manual;
  assert.equal(attempts, 2);
  assert.equal(backend.backendUpdate, undefined);
  assert.equal(backend.idleUpdateTimer, undefined);
});

test("unresolved handoffs stay passive and an uncertain automatic handoff stops retrying", async (t) => {
  const { backend, hostId, generation } = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  backend.status.connected = true;
  backend.verifiedDesktopHost = { hostId, generation };
  backend.readControl = async () => null;
  backend.backendUpdate = { state: "pending", kind: "unresolved" };
  backend.scheduleIdleUpdate();
  assert.equal(backend.idleUpdateTimer, undefined);
  let attempts = 0;
  backend.readHostActivity = async () => ({ complete: true, totalActiveTasks: 0, projects: [] });
  backend.initialize = async () => {
    attempts++;
    throw Object.assign(new Error("check original"), { code: "LIFECYCLE_INCOMPLETE" });
  };
  backend.backendUpdate = { state: "pending", kind: "busy" };
  backend.scheduleIdleUpdate();
  t.mock.timers.tick(30_000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(backend.backendUpdate, { state: "failed", message: "check original" });
  assert.equal(backend.idleUpdateTimer, undefined);
  assert.equal(backend.reconnectBlocked, true);
  t.mock.timers.tick(90_000);
  assert.equal(attempts, 1);
});

test("shutdown during the idle probe prevents a late automatic handoff", async (t) => {
  const { backend, hostId, generation } = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  backend.status.connected = true;
  backend.verifiedDesktopHost = { hostId, generation };
  backend.backendUpdate = { state: "pending", kind: "busy" };
  const probe = Promise.withResolvers();
  backend.readHostActivity = () => probe.promise;
  backend.applyUpdate = t.mock.fn();
  backend.scheduleIdleUpdate();
  t.mock.timers.tick(30_000);
  await backend.shutdown();
  probe.resolve({ complete: true, totalActiveTasks: 0, projects: [] });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(backend.applyUpdate.mock.callCount(), 0);
  assert.equal(backend.idleUpdateTimer, undefined);
});

test("manual update confirmation delegates to handoff and preserves the current attachment on cancellation", async (t) => {
  const f = await fixture(t);
  f.backend.status.connected = true;
  let notified = 0;
  f.backend.initialize = async ({ upgradeOptions }) => {
    assert.equal(upgradeOptions.allowDeferred, false);
    assert.equal(await upgradeOptions.confirmActiveTasks(), false);
    throw Object.assign(new Error("canceled"), { code: "DESKTOP_HANDOFF_CANCELED" });
  };
  const result = await f.backend.applyUpdate({
    notify: async () => {
      notified++;
      return { response: 0 };
    },
  });
  assert.equal(notified, 1);
  assert.deepEqual(result, { canceled: true });
  assert.equal(f.calls.filter((q) => q.method === "host.stop").length, 0);
  assert.equal(f.backend.status.connected, true);
});

test("Rust admission binds a busy published source and reconciles an external stop or update reservation", async (t) => {
  const { HostClient } = require("../packages/client/node/host-client.cjs");
  const { ensureDesktopHost } = require("../packages/client/node/desktop-upgrade.cjs");
  const f = await fixture(t, ["stopStateV1"]);
  const client = new HostClient();
  t.after(() => client.close());
  const external = randomUUID();
  const update = randomUUID();
  const source = { profile: f.profile, coreHome: f.home, legacyServiceHome: f.hostHome };
  const options = {
    home: f.hostHome,
    binary: handoffBinary,
    buildIdentity: "new-build",
    allowDeferred: true,
    source,
  };
  let state = "attachable",
    sourceState = { sourceId: "published", migration: { state: "completed" } };
  f.setHandler((q) => {
    switch (q.method) {
      case "host.stopState":
        return { hostId: f.hostId, generation: f.generation, state };
      case "backend.status":
        return { owned: false };
      case "host.activity":
        return { complete: true, totalActiveTasks: 1, projects: [] };
      case "gui.source":
        return sourceState;
      case "host.stop":
        state = "stopping";
        return f.receipt(q.params.requestId, "acceptedPending");
      default:
        throw new Error(q.method);
    }
  });
  const deferred = await ensureDesktopHost(client, options);
  assert.equal(deferred.deferred, true);
  assert.equal(deferred.kind, "busy");
  await deferred();
  sourceState = { sourceId: "published", migration: { state: "pending" } };
  await assert.rejects(ensureDesktopHost(client, options), { code: "HOST_STOP_BLOCKED" });
  const other = new HostClient();
  t.after(() => other.close());
  await other.connect(f.hostHome);
  await other.stop(external, f.generation, "cancel");
  await assert.rejects(deferred(), { code: "HOST_STOP_IN_PROGRESS" });
  await assert.rejects(
    ensureDesktopHost(client, options),
    (e) => e.recovery?.reason === "stopping",
  );
  state = "unsettled";
  await writeFile(
    join(f.hostHome, "host/update.json"),
    JSON.stringify({ applyRequestId: update, prepareRequestId: randomUUID() }),
    { mode: 0o600 },
  );
  await mkdir(join(f.hostHome, "host/operations"));
  await writeFile(
    join(
      f.hostHome,
      "host/operations",
      createHash("sha256").update(update).digest("hex") + ".json",
    ),
    JSON.stringify({
      receipt: { method: "host.update", requestId: update, stopRequestId: external },
    }),
    { mode: 0o600 },
  );
  await assert.rejects(
    ensureDesktopHost(client, options),
    (e) => e.recovery?.updateRequestId === update && e.recovery.stopRequestId === external,
  );
  assert.deepEqual(
    f.calls.filter((q) => q.method === "host.stop").map((q) => q.params.requestId),
    [external],
  );
});

test("deferred startup uses read-only attachExisting without running source init or Cloud import", async (t) => {
  const f = await fixture(t);
  const requireApp = require("node:module").createRequire(require.resolve("../app/package.json"));
  const { GuiSourceSession } = requireApp("@areal/client/gui-source");
  const upgrade = requireApp("@areal/client/desktop-upgrade");
  const patch = (owner, name, value) => {
    const original = owner[name];
    owner[name] = value;
    t.after(() => {
      owner[name] = original;
    });
  };
  const steps = [];
  patch(upgrade, "desktopBuildIdentity", async () => "build-next");
  patch(upgrade, "ensureDesktopHost", async (_client, opts) => {
    steps.push({ step: "ensure", reconcileOnly: opts.reconcileOnly });
    const deferred = async () => {
      steps.push({ step: "complete" });
    };
    deferred.deferred = true;
    deferred.kind = "busy";
    deferred.reason = "后台任务仍在运行";
    deferred.hostId = f.hostId;
    deferred.generation = f.generation;
    return deferred;
  });
  patch(GuiSourceSession.prototype, "init", async () => {
    throw new Error("deferred startup must not run GuiSourceSession.init");
  });
  patch(GuiSourceSession.prototype, "attachExisting", async function (expected) {
    steps.push({ step: "attachExisting", expected });
    this.sourceId = "source-1";
    this.migrationId = "migration-1";
  });
  patch(GuiSourceSession.prototype, "prepareNative", async () => ({ options: {} }));
  f.backend.options = {
    ...f.backend.options,
    binary: "/synthetic/areal",
    guiProfile: f.profile,
    harnessHome: f.hostHome,
  };
  f.backend.prerequisiteCheck = async () => {};
  f.backend.connectNativeBrowser = async () => {
    steps.push({ step: "browser" });
  };
  f.backend.connectNativeShell = async () => {
    steps.push({ step: "shell" });
    f.backend.verifiedDesktopHost = { hostId: f.hostId, generation: f.generation };
  };
  f.backend.importNativeCloud = async () => {
    throw new Error("deferred startup must not import native Cloud credentials");
  };
  await f.backend.initializeHostBackend({ recover: true });
  assert.deepEqual(steps, [
    { step: "ensure", reconcileOnly: true },
    { step: "attachExisting", expected: { hostId: f.hostId, generation: f.generation } },
    { step: "browser" },
    { step: "shell" },
    { step: "complete" },
  ]);
  assert.ok(f.backend.idleUpdateTimer);
  await f.backend.shutdown();
  assert.equal(f.backend.idleUpdateTimer, undefined);
  assert.deepEqual(f.backend.backendUpdate, {
    state: "pending",
    kind: "busy",
    message: "后台任务仍在运行",
  });
});

test("offline unconfirmed handoff binds confirmation identity, blocks unconfirmed resource recovery, and refuses rebinding A to B", async (t) => {
  const f = await fixture(t);
  const desktopUpgrade = require("../packages/client/node/desktop-upgrade.cjs");
  const requestIdA = randomUUID();
  const requestIdB = randomUUID();
  const handoffPath = join(f.hostHome, "host/desktop-upgrade.json");
  await writeFile(
    handoffPath,
    JSON.stringify({
      version: 1,
      requestId: requestIdA,
      hostId: f.hostId,
      generation: f.generation,
      pid: 999999,
      targetDigest: "a".repeat(64),
      targetIdentity: "test-build",
      phase: "stopping",
      strategy: "ifIdle",
    }),
    { mode: 0o600 },
  );
  // 移除 host.json，使 offline 探测看到真实 ENOENT。
  await rm(join(f.hostHome, "host/host.json"), { force: true });

  const originalEnsure = desktopUpgrade.ensureDesktopHost;
  const originalIdentity = desktopUpgrade.desktopBuildIdentity;
  const originalClear = desktopUpgrade.clearOfflineDesktopHandoff;
  const originalInspect = desktopUpgrade.inspectOfflineDesktopHandoff;
  t.after(() => {
    desktopUpgrade.ensureDesktopHost = originalEnsure;
    desktopUpgrade.desktopBuildIdentity = originalIdentity;
    desktopUpgrade.clearOfflineDesktopHandoff = originalClear;
    desktopUpgrade.inspectOfflineDesktopHandoff = originalInspect;
  });
  desktopUpgrade.desktopBuildIdentity = async () => "test-build";
  desktopUpgrade.ensureDesktopHost = async () => {
    throw Object.assign(new Error("应用交接结果尚未确认，请重新打开应用继续恢复"), {
      code: "DESKTOP_HANDOFF_UNCONFIRMED_OFFLINE",
      handoff: {
        requestId: requestIdA,
        hostId: f.hostId,
        generation: f.generation,
        phase: "stopping",
      },
    });
  };
  const clearedIds = [];
  desktopUpgrade.clearOfflineDesktopHandoff = async (_home, expected) => {
    clearedIds.push(expected.requestId);
    await rm(handoffPath, { force: true });
    return { cleared: true };
  };
  desktopUpgrade.inspectOfflineDesktopHandoff = async (home) =>
    originalInspect(home, { binary: handoffBinary });
  f.backend.options = {
    ...f.backend.options,
    binary: "/synthetic/areal",
    guiProfile: f.profile,
    harnessHome: f.hostHome,
  };
  f.backend.prerequisiteCheck = async () => {};
  await assert.rejects(f.backend.initializeHostBackend(), {
    code: "DESKTOP_HANDOFF_UNCONFIRMED_OFFLINE",
  });
  const projection = f.backend.lifecycleProjection();
  assert.equal(projection.recovery?.canRecover, true);
  assert.equal(projection.recovery?.requestId, requestIdA);
  assert.deepEqual(projection.recovery?.projects, []);

  // 0. 即使 lifecycleReceipts 保留了历史被拒操作的回执，recovery.requestId 仍必须指向当前离线交接 A。
  const historicalId = randomUUID();
  f.backend.lifecycleReceipts.set(historicalId, {
    version: 1,
    requestId: historicalId,
    kind: "stopProject",
    mode: "ifIdle",
    desktopGeneration: randomUUID(),
    phase: "blocked",
    targets: [],
  });
  const withHistorical = f.backend.lifecycleProjection();
  assert.equal(withHistorical.requestId, historicalId);
  assert.equal(withHistorical.recovery?.requestId, requestIdA);
  f.backend.lifecycleReceipts.delete(historicalId);

  let initCount = 0;
  f.backend.init = async () => {
    initCount++;
    f.backend.status = { connected: true };
  };

  // 1. 未经显式确认或缺少 requestId 的恢复请求绝不得清除交接记录。
  const unconfirmed = await f.backend.recoverBackend({ allowOfflineHandoffClear: false });
  assert.equal(unconfirmed.recovered, false);
  const idLess = await f.backend.recoverBackend({ allowOfflineHandoffClear: true });
  assert.equal(idLess.recovered, false);
  assert.equal(clearedIds.length, 0);
  assert.equal(initCount, 0);

  // 2. 磁盘记录从 A 变为 B 后，对 A 的确认必须报错且绝不能删除 B。
  await writeFile(
    handoffPath,
    JSON.stringify({
      version: 1,
      requestId: requestIdB,
      hostId: f.hostId,
      generation: f.generation,
      pid: 999999,
      targetDigest: "a".repeat(64),
      targetIdentity: "test-build",
      phase: "stopping",
      strategy: "ifIdle",
    }),
    { mode: 0o600 },
  );
  await assert.rejects(
    f.backend.recoverBackend({ allowOfflineHandoffClear: true, expectedRequestId: requestIdA }),
    { code: "DESKTOP_HANDOFF_CHANGED" },
  );
  assert.equal(clearedIds.length, 0);
  assert.equal(JSON.parse(await readFile(handoffPath, "utf8")).requestId, requestIdB);

  // 3. 进行中的只读检查（allowOfflineHandoffClear=false）绝不能吞掉随后到达的显式确认 B。
  const [checkOutcome, clearOutcome] = await Promise.all([
    f.backend.recoverBackend({ allowOfflineHandoffClear: false }),
    f.backend.recoverBackend({ allowOfflineHandoffClear: true, expectedRequestId: requestIdB }),
  ]);
  assert.equal(checkOutcome.recovered, false);
  assert.deepEqual(clearOutcome, { recovered: true });
  assert.deepEqual(clearedIds, [requestIdB]);
  assert.equal(initCount, 1);
  assert.equal(f.backend.offlineHandoff, null);
  assert.equal(f.backend.lifecycleProjection().recovery, undefined);
  await assert.rejects(readFile(handoffPath, "utf8"), { code: "ENOENT" });
});

test("unified recovery state clears offline handoff even with settled stopHost while blocking unconfirmed stopHost", async (t) => {
  const f = await fixture(t);
  const desktopUpgrade = require("../packages/client/node/desktop-upgrade.cjs");
  const handoffRequestId = randomUUID();
  const stopHostRequestId = randomUUID();
  const handoffPath = join(f.hostHome, "host/desktop-upgrade.json");
  await writeFile(
    handoffPath,
    JSON.stringify({
      version: 1,
      requestId: handoffRequestId,
      hostId: f.hostId,
      generation: f.generation,
      pid: 999999,
      targetDigest: "a".repeat(64),
      targetIdentity: "test-build",
      phase: "stopping",
      strategy: "ifIdle",
    }),
    { mode: 0o600 },
  );
  await rm(join(f.hostHome, "host/host.json"), { force: true });

  const originalClear = desktopUpgrade.clearOfflineDesktopHandoff;
  const originalInspect = desktopUpgrade.inspectOfflineDesktopHandoff;
  t.after(() => {
    desktopUpgrade.clearOfflineDesktopHandoff = originalClear;
    desktopUpgrade.inspectOfflineDesktopHandoff = originalInspect;
  });
  const clearedIds = [];
  desktopUpgrade.clearOfflineDesktopHandoff = async (_home, expected) => {
    clearedIds.push(expected.requestId);
    await rm(handoffPath, { force: true });
    return { cleared: true };
  };
  desktopUpgrade.inspectOfflineDesktopHandoff = async (home) =>
    originalInspect(home, { binary: handoffBinary });

  f.backend.options = {
    ...f.backend.options,
    binary: "/synthetic/areal",
    guiProfile: f.profile,
    harnessHome: f.hostHome,
  };
  f.backend.status = { connected: false };
  // 初始 offlineHandoff 为 null，验证 checkLifecycle 离线时主动发现磁盘上的 desktop-upgrade.json。
  f.backend.offlineHandoff = null;
  const stopRef = {
    kind: "stopHost",
    requestId: stopHostRequestId,
    home: f.hostHome,
    hostId: f.hostId,
    generation: f.generation,
    strategy: "cancel",
    pid: 999999,
  };
  f.backend.hostReferences.set(stopHostRequestId, stopRef);
  await f.backend.persistReferences();

  let hostStopState = "acceptedPending";
  f.backend.readHostStop = async (reference) => {
    const receipt = {
      version: 1,
      requestId: reference.requestId,
      hostId: reference.hostId,
      generation: reference.generation,
      strategy: reference.strategy,
      state: hostStopState,
      projects: [],
    };
    f.backend.hostReceipts.set(reference.requestId, receipt);
    return { stopped: hostStopState === "completed", receipt };
  };

  await f.backend.checkLifecycle();
  assert.equal(f.backend.offlineHandoff?.requestId, handoffRequestId);
  assert.equal(f.backend.lifecycleProjection().recovery, undefined);
  await assert.rejects(
    f.backend.recoverBackend({
      allowOfflineHandoffClear: true,
      expectedRequestId: handoffRequestId,
    }),
    /原 Host 操作仍待确认/,
  );
  assert.equal(clearedIds.length, 0);
  // 2. 原 stopHost 已 completed 结算时：投影暴露离线恢复，确认后先清理 desktop-upgrade.json 再重连。
  hostStopState = "completed";
  await f.backend.checkLifecycle();
  assert.equal(f.backend.lifecycleProjection().recovery?.canRecover, true);
  assert.equal(f.backend.lifecycleProjection().recovery?.requestId, handoffRequestId);
  let initCalled = 0;
  f.backend.init = async () => {
    initCalled++;
    f.backend.status = { connected: true };
  };
  const recovered = await f.backend.recoverBackend({
    allowOfflineHandoffClear: true,
    expectedRequestId: handoffRequestId,
  });
  assert.deepEqual(recovered, { recovered: true });
  assert.deepEqual(clearedIds, [handoffRequestId]);
  assert.equal(initCalled, 1);
  await assert.rejects(readFile(handoffPath, "utf8"), { code: "ENOENT" });
});

test("classifyRecoveryState and lifecycleProjection maintain strict precedence across the full state matrix", () => {
  const {
    classifyRecoveryState,
    lifecycleProjection,
  } = require("../app/src/core/service-control.cjs");
  const handoff = { requestId: "handoff-req-1", hostId: "host-1", generation: "gen-1" };
  const hostRef = {
    requestId: "host-stop-1",
    kind: "stopHost",
    hostId: "host-1",
    generation: "gen-1",
    strategy: "cancel",
  };
  const lifecycleRef = {
    requestId: "desktop-stop-1",
    kind: "originalRequest",
    mode: "cancel",
    targets: [],
  };

  let cases = 0;
  for (const blocked of [false, true]) {
    for (const hostRefState of ["none", "unconfirmed", "settled"]) {
      for (const hasPendingLifecycle of [false, true]) {
        for (const connected of [false, true]) {
          for (const hasOfflineHandoff of [false, true]) {
            cases++;
            const ctx = {
              controlIssue: blocked
                ? Object.assign(new Error("旧停止记录缺少可核查的操作身份"), {
                    code: "LIFECYCLE_INCOMPLETE",
                  })
                : null,
              status: { connected, lifecycle: { version: 2 } },
              hostReferences:
                hostRefState === "none" ? new Map() : new Map([[hostRef.requestId, hostRef]]),
              hostReceipts:
                hostRefState === "settled"
                  ? new Map([
                      [
                        hostRef.requestId,
                        {
                          requestId: hostRef.requestId,
                          hostId: hostRef.hostId,
                          generation: hostRef.generation,
                          strategy: "cancel",
                          state: "completed",
                          projects: [],
                        },
                      ],
                    ])
                  : new Map(),
              hostRecoveryState: () => ({
                recovery: hostRefState === "unconfirmed" ? "check" : "settled",
              }),
              lifecycleReferences: hasPendingLifecycle
                ? new Map([[lifecycleRef.requestId, lifecycleRef]])
                : new Map(),
              lifecycleReceipts: new Map(),
              offlineHandoff: hasOfflineHandoff ? handoff : null,
              lifecycleError: null,
            };

            const expectedKind = blocked
              ? "blockedControl"
              : hostRefState === "unconfirmed"
                ? "unconfirmedHostStop"
                : hasPendingLifecycle
                  ? "pendingLifecycle"
                  : !connected && hasOfflineHandoff
                    ? "offlineHandoff"
                    : hostRefState === "settled"
                      ? "settledHostStop"
                      : "idle";

            const actual = classifyRecoveryState.call(ctx);
            assert.equal(
              actual.kind,
              expectedKind,
              `matrix mismatch: blocked=${blocked} hostRef=${hostRefState} pending=${hasPendingLifecycle} connected=${connected} handoff=${hasOfflineHandoff}`,
            );

            const projection = lifecycleProjection.call(ctx);
            if (expectedKind === "blockedControl") {
              assert.equal(projection.recovery?.canRecover, false);
            } else if (expectedKind === "offlineHandoff") {
              assert.equal(projection.recovery?.canRecover, true);
              assert.equal(projection.recovery?.requestId, handoff.requestId);
            } else {
              assert.equal(projection.recovery, undefined);
            }
          }
        }
      }
    }
  }
  assert.equal(cases, 48);
});

test("external stayStopped blocks automatic startup and explicit reconnect resumes only that generation", async (t) => {
  const f = await fixture(t);
  const stoppedOp = { requestId: randomUUID(), hostId: f.hostId, generation: f.generation };
  /** @type {Array<Record<string, unknown> | undefined>} */
  const seenUpgradeOptions = [];
  f.backend.initialize = async ({ upgradeOptions } = {}) => {
    seenUpgradeOptions.push(upgradeOptions);
    if (
      upgradeOptions?.stoppedGeneration?.hostId === stoppedOp.hostId &&
      upgradeOptions?.stoppedGeneration?.generation === stoppedOp.generation
    ) {
      f.backend.status = { connected: true };
      f.backend.connectionState = { state: "ready" };
      f.backend.stayStoppedTarget = null;
      return;
    }
    const error = Object.assign(new Error("后台服务已停止，可按需重新连接"), {
      code: "HOST_STOP_UNSETTLED",
      recovery: { status: "reconcile", reason: "stayStopped", operation: stoppedOp },
    });
    f.backend.stayStoppedTarget = { hostId: stoppedOp.hostId, generation: stoppedOp.generation };
    throw error;
  };
  await assert.rejects(f.backend.init({ automatic: true }), /后台服务已停止/);
  assert.deepEqual(seenUpgradeOptions, [undefined]);
  assert.deepEqual(f.backend.stayStoppedTarget, {
    hostId: stoppedOp.hostId,
    generation: stoppedOp.generation,
  });
  // 二次自动启动仍不得自动唤醒已停止的 Host。
  await assert.rejects(f.backend.init({ automatic: true }), /后台服务已停止/);
  assert.deepEqual(seenUpgradeOptions, [undefined, undefined]);
  // 用户显式重新连接时仅放行该已停止代际，并清空 stayStoppedTarget。
  await f.backend.init({ automatic: false });
  assert.deepEqual(seenUpgradeOptions[2], {
    stoppedGeneration: { hostId: stoppedOp.hostId, generation: stoppedOp.generation },
  });
  assert.equal(f.backend.status.connected, true);
  assert.equal(f.backend.stayStoppedTarget, null);
});

// 固定来源样本只替换隔离目录与已退出的测试进程身份。
function controlSample(kind, index = 1) {
  return {
    kind,
    requestId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    desktopGeneration: "00000000-0000-4000-8000-000000000010",
    desktop: { pid: process.pid, identity: "original desktop" },
    mode: "cancel",
    targets: [
      { projectId: `project-${index}`, serviceId: `service-${index}`, generation: "first" },
    ],
    ...(kind === "interruptTurn" ? { threadId: "thread", turnId: "turn" } : {}),
  };
}
async function copyControlSample(f, value) {
  const path = join(f.root, "source.json");
  const bytes = typeof value === "string" ? value : JSON.stringify(value);
  await writeFile(path, bytes);
  await require("node:fs/promises").copyFile(path, f.backend.controlPath);
  return bytes;
}
for (const sample of [
  "stopDesktop",
  "updateDesktop",
  "stopped",
  "unconfirmed",
  "corrupt",
  "foreign",
]) {
  test(`control import preserves startup intent across two reopens: ${sample}`, async (t) => {
    const f = await fixture(t);
    const reference = controlSample(sample);
    let value = { home: f.home, state: sample };
    if (sample.endsWith("Desktop")) {
      const exited = require("node:child_process").spawnSync(process.execPath, ["-e", ""]);
      assert.equal(exited.status, 0);
      reference.desktop.pid = exited.pid;
      const directory = join(f.home, "lifecycle-operations");
      await mkdir(directory);
      await writeFile(
        join(directory, reference.requestId + ".json"),
        JSON.stringify({
          ...reference,
          version: 1,
          phase: "completed",
          desktopExit: "requested",
          targets: reference.targets.map((target) => ({
            ...target,
            phase: "completed",
            scheduleActivationSuppressed: true,
          })),
        }),
      );
      value = { version: 2, home: f.home, references: [reference] };
    }
    if (sample === "corrupt") value = "{";
    if (sample === "foreign") value = { home: join(f.root, "other"), state: "stopped" };
    const original = await copyControlSample(f, value);
    let starts = 0;
    for (let attempt = 0; attempt < 2; attempt++) {
      const backend = new SharedCoreBackend({ ...f.backend.options, app: f.backend.app });
      backend.initialize = async () => {
        starts++;
      };
      await backend.init({ automatic: attempt > 0, resumeStopped: false });
      const saved = await readFile(backend.controlPath, "utf8");
      if (["corrupt", "foreign", "unconfirmed"].includes(sample)) {
        assert.equal(saved, original);
        await assert.rejects(backend.persistReferences());
      } else {
        assert.equal(JSON.parse(saved).version, 4);
        assert.deepEqual(JSON.parse(saved).references, []);
        assert.equal(JSON.parse(saved).stoppedByUser, sample !== "updateDesktop");
      }
    }
    assert.equal(starts, sample === "updateDesktop" ? 2 : 0);
    if (["stopped", "stopDesktop"].includes(sample)) {
      f.backend.initialize = async () => {
        starts++;
      };
      await f.backend.init();
      assert.equal(starts, 1);
      assert.equal(await f.backend.readControl(), null);
    }
    assert.deepEqual(f.calls, []);
  });
}
for (const crash of ["before", "after"]) {
  test(`control import survives process exit ${crash} atomic rename with original scopes and update receipt`, async (t) => {
    const f = await fixture(t, ["updates"]);
    const desktop = controlSample("updateDesktop");
    const projects = ["stopProject", "updateProject", "interruptTurn"].map((kind, i) =>
      controlSample(kind, i + 2),
    );
    const update = {
      requestId: randomUUID(),
      hostId: f.hostId,
      generation: f.generation,
      action: "prepare",
      targetVersion: "0.1.28",
    };
    const stopped = controlSample("stopDesktop", 5);
    const exited = require("node:child_process").spawnSync(process.execPath, ["-e", ""]);
    stopped.desktop.pid = exited.pid;
    const dir = join(f.home, "lifecycle-operations");
    await mkdir(dir);
    const stoppedBytes = JSON.stringify({
      ...stopped,
      version: 1,
      phase: "completed",
      desktopExit: "requested",
      targets: stopped.targets.map((target) => ({
        ...target,
        phase: "completed",
        scheduleActivationSuppressed: true,
      })),
    });
    await writeFile(join(dir, stopped.requestId + ".json"), stoppedBytes);
    const original = await copyControlSample(f, {
      version: 3,
      home: f.home,
      references: [desktop, ...projects, stopped],
      hostUpdate: update,
    });
    const script = `
      const [modulePath,profile,home,hostHome,crash] = process.argv.slice(1);
      const fs = require('node:fs/promises');
      const rename = fs.rename;
      fs.rename = async (from,to) => {
        if (to !== require('node:path').join(profile,'service-control.json')) return rename(from,to);
        if (crash === 'after') await rename(from,to);
        process.exit(73);
      };
      const {SharedCoreBackend} = require(modulePath);
      new SharedCoreBackend({app:{getPath:()=>profile},home,hostHome}).readControl();`;
    const child = require("node:child_process").spawnSync(process.execPath, [
      "-e",
      script,
      require.resolve("../app/src/core/service-client.cjs"),
      f.profile,
      f.home,
      f.hostHome,
      crash,
    ]);
    assert.equal(child.status, 73, child.stderr.toString());
    if (crash === "before") assert.equal(await readFile(f.backend.controlPath, "utf8"), original);
    let committed;
    for (let i = 0; i < 2; i++) {
      const backend = new SharedCoreBackend({ ...f.backend.options, app: f.backend.app });
      backend.initialize = async () => assert.fail("explicit stop must hold");
      await backend.init({ automatic: true });
      const bytes = await readFile(backend.controlPath, "utf8");
      if (committed) assert.equal(bytes, committed);
      committed = bytes;
      const saved = JSON.parse(bytes);
      assert.equal(saved.version, 4);
      assert.equal(saved.stoppedByUser, true);
      assert.deepEqual(saved.references, [
        { ...desktop, kind: "originalRequest", originalKind: desktop.kind, afterExit: "release" },
        ...projects,
      ]);
      assert.deepEqual(saved.hostUpdate, update);
      const view = await backend.checkLifecycle();
      assert.ok(isLifecycleProjection(view));
      assert.equal(
        view.operations.find((op) => op.requestId === desktop.requestId).phase,
        "admissionUnconfirmed",
      );
      for (const ref of [desktop, ...projects])
        assert.throws(
          () =>
            backend.assertLifecycleScope("browserClaim", {
              projectId: ref.targets[0].projectId,
              threadId: "thread",
            }),
          { requestId: ref.requestId },
        );
      backend.assertLifecycleScope("browserClaim", { projectId: "healthy" });
      backend.assertLifecycleScope("browserClaim", { projectId: "project-4", threadId: "other" });
      await assert.rejects(backend.requestHostStop({ strategy: "cancel" }), {
        code: "LIFECYCLE_INCOMPLETE",
      });
      await assert.rejects(backend.applyUpdate(), { code: "LIFECYCLE_INCOMPLETE" });
      const checked = await backend.hostUpdate({ operation: "check" });
      assert.equal(checked.operation.state, "admissionUnknown");
      assert.equal(checked.operation.requestId, update.requestId);
      assert.equal(await readFile(join(dir, stopped.requestId + ".json"), "utf8"), stoppedBytes);
    }
    assert.ok(f.calls.every((call) => ["hello", "host.operation"].includes(call.method)));
    assert.equal(
      f.calls.filter(
        (call) => call.method === "host.operation" && call.params.requestId === update.requestId,
      ).length,
      2,
    );
  });
}

test("an imported original stop waits for matching generation, targets and exit evidence", async (t) => {
  const f = await fixture(t);
  const original = controlSample("stopDesktop");
  original.desktop.pid = require("node:child_process").spawnSync(process.execPath, ["-e", ""]).pid;
  const receipt = {
    ...original,
    version: 1,
    targets: original.targets.map((target) => ({ ...target, phase: "completed" })),
    phase: "acceptedPending",
    desktopExit: "notRequested",
  };
  await copyControlSample(f, { home: f.home, version: 3, references: [original] });
  const dir = join(f.home, "lifecycle-operations");
  await mkdir(dir);
  const path = join(dir, original.requestId + ".json");
  for (const evidence of [
    receipt,
    { ...receipt, desktopExit: "requested", desktopGeneration: randomUUID() },
    { ...receipt, desktopExit: "requested", targets: [] },
  ]) {
    await writeFile(path, JSON.stringify(evidence));
    const view = await f.backend.checkLifecycle();
    assert.equal(view.requestId, original.requestId);
    await assert.rejects(f.backend.requestHostStop({ strategy: "cancel" }), {
      requestId: original.requestId,
    });
    assert.equal((await f.backend.readControl()).references.length, 1);
  }
  await writeFile(path, JSON.stringify({ ...receipt, desktopExit: "requested" }));
  await f.backend.checkLifecycle();
  const saved = await f.backend.readControl();
  assert.equal(saved.stoppedByUser, true);
  assert.deepEqual(saved.references, []);
  assert.deepEqual(f.calls, []);
});

test("Host-managed waiting leaves idle admission with the running generation", async (t) => {
  const { backend, hostId, generation } = await fixture(t);
  backend.verifiedDesktopHost = { hostId, generation };
  backend.backendUpdate = { state: "pending", kind: "busy", hostManaged: true };
  backend.scheduleIdleUpdate();
  assert.equal(backend.idleUpdateTimer, undefined);
});

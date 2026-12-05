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

const handoffBinary = process.env.AREAL_CORE_BIN || join(__dirname, "../../../target/debug/areal");

async function fixture(t, extraCapabilities = [], helloFields = {}) {
  const root = await realpath(await trackedMkdtemp("/tmp/ah-host-handoff-"));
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
  };
}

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

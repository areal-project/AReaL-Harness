"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { join, resolve } = require("node:path");
const { readFile, writeFile, mkdir, readdir, realpath, rm } = require("node:fs/promises");
const { createHash, randomUUID } = require("node:crypto");
const { tmpdir } = require("node:os");
const { setTimeout: delay } = require("node:timers/promises");
const { trackedMkdtemp } = require("./support/host-cleanup.cjs");
const { HostClient } = require("../packages/client/node/host-client.cjs");
const {
  ensureDesktopHost,
  desktopBuildIdentity,
  inspectOfflineDesktopHandoff,
  clearOfflineDesktopHandoff,
} = require("../packages/client/node/desktop-upgrade.cjs");
const binary = resolve(
  process.env.AREAL_CORE_BIN || join(__dirname, "../../../target/debug/areal"),
);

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
  const home = await realpath(await trackedMkdtemp(join(tmpdir(), "agu-")));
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

test("development identity follows the source tree without a packaged manifest", async () => {
  const root = await trackedMkdtemp(join(tmpdir(), "ah-fingerprint-"));
  const src = join(root, "src");
  await mkdir(src);
  const exe = join(root, "areal");
  await writeFile(exe, "areal");
  await writeFile(join(src, "main.cjs"), "first");
  const first = await desktopBuildIdentity(exe, [src]);
  await writeFile(join(src, "main.cjs"), "second");
  assert.notEqual(first, await desktopBuildIdentity(exe, [src]));
  await rm(root, { recursive: true });
});
const ledger = (f) => readFile(join(f.home, "host/desktop-upgrade.json"), "utf8").then(JSON.parse);
async function stops(f) {
  const dir = join(f.home, "host/operations");
  const rows = await Promise.all(
    (await readdir(dir))
      .filter((n) => n.endsWith(".json"))
      .map((n) => readFile(join(dir, n), "utf8").then(JSON.parse)),
  );
  return rows
    .map((r) => r.receipt)
    .filter((r) => r.strategy && r.generation === f.original.generation && !r.projectId);
}
test("old stop is dispatched once and a reopened desktop completes the authenticated successor", async (t) => {
  const f = await fixture(t);
  const first = await ensureDesktopHost(f.client, f.options);
  const prepared = await ledger(f);
  assert.equal(prepared.active.phase, "awaitingDesktopAttach");
  assert.equal(prepared.attached.identity, "previous-build");
  assert.notEqual(first.generation, f.original.generation);
  assert.equal(first.hostId, f.original.hostId);
  const id = prepared.active.stopRequestId;
  const receipt = (await f.client.operation(id)).operation;
  assert.equal(receipt.state, "completed");
  assert.equal(receipt.generation, f.original.generation);
  assert.deepEqual(
    (await stops(f)).map((r) => r.requestId),
    [id],
  );
  f.client.close();
  await assert.rejects(first());
  const resumed = await ensureDesktopHost(f.client, f.options);
  assert.equal(resumed.generation, first.generation);
  assert.equal((await ledger(f)).active.requestId, prepared.active.requestId);
  const { GuiSourceSession } = require("../packages/client/node/gui-source.cjs");
  const { SharedCoreBackend } = require("../app/src/core/service-client.cjs");
  const profile = join(f.home, "profile");
  const core = join(f.home, "core");
  const options = {
    home: core,
    hostHome: f.home,
    harnessHome: f.home,
    configHome: f.home,
    guiProfile: profile,
    userHome: join(f.home, "user"),
    binary,
  };
  const source = new GuiSourceSession({
    home: f.home,
    binary,
    source: { profile, coreHome: core, legacyServiceHome: f.home },
    singletonHeld: true,
    encryption: { isEncryptionAvailable: () => false },
  });
  const backend = new SharedCoreBackend({ ...options, app: { getPath: () => profile } });
  try {
    await source.init();
    const prepared = await source.prepareNative(options, {});
    await backend.connectNativeBrowser(source, prepared.options);
    await backend.connectNativeShell(source);
    assert.deepEqual(backend.verifiedDesktopHost, {
      hostId: resumed.hostId,
      generation: resumed.generation,
    });
    assert.equal((await ledger(f)).active.phase, "awaitingDesktopAttach");
    await resumed();
  } finally {
    backend.disposed = true;
    backend.closeNativeBrowser();
    source.close();
  }
  const done = await ledger(f);
  assert.equal(done.active, null);
  assert.equal(done.attached.generation, f.client.generation);
  assert.equal(done.attached.identity, f.options.buildIdentity);
  assert.equal(done.attached.settledHandoff.requestId, id);
  const reuse = await ensureDesktopHost(f.client, f.options);
  await reuse();
  assert.equal((await ledger(f)).attached.settledHandoff.requestId, id);
  // 新界面导入缺回执的旧引用后，只附着这一代 Host；健康项目仍可登记。
  const beforeImport = await ledger(f);
  const original = {
    kind: "updateDesktop",
    requestId: randomUUID(),
    desktopGeneration: randomUUID(),
    mode: "cancel",
    desktop: { pid: process.pid, identity: "old-ui" },
    targets: [{ projectId: "old-project", serviceId: "old-service", generation: "old-generation" }],
  };
  const reopened = new SharedCoreBackend({ ...options, app: { getPath: () => profile } });
  await writeFile(
    reopened.controlPath,
    JSON.stringify({ version: 3, home: await realpath(core), references: [original] }),
  );
  try {
    await reopened.init({ automatic: true });
    assert.deepEqual(reopened.verifiedDesktopHost, {
      hostId: resumed.hostId,
      generation: resumed.generation,
    });
    assert.equal(reopened.lifecycleProjection().requestId, original.requestId);
    assert.equal(reopened.lifecycleProjection().phase, "admissionUnconfirmed");
    const healthy = join(f.home, "healthy-project");
    await mkdir(healthy);
    assert.match(await reopened.addProject(healthy), /^[a-f0-9]{24}$/);
    await assert.rejects(reopened.requestHostStop({ strategy: "cancel" }), {
      requestId: original.requestId,
    });
    assert.deepEqual(await ledger(f), beforeImport);
  } finally {
    reopened.disposed = true;
    reopened.closeNativeBrowser();
  }
  assert.deepEqual(
    (await stops(f)).map((r) => r.requestId),
    [id],
  );
});
test("missing stop after reservation remains UNKNOWN across reads and cannot be confirmed away", async (t) => {
  const f = await fixture(t);
  const stopId = randomUUID();
  const active = {
    phase: "stopping",
    requestId: randomUUID(),
    stopRequestId: stopId,
    originalHostId: f.original.hostId,
    originalGeneration: f.original.generation,
    strategy: "cancel",
    targetDigest: f.original.executableDigest,
    targetIdentity: "desired",
  };
  const home = f.home;
  const saved = { version: 2, home, intent: "upgrade", active, attached: null };
  const path = join(home, "host/desktop-upgrade.json");
  await writeFile(path, JSON.stringify(saved), { mode: 0o600 });
  for (let i = 0; i < 2; i++)
    await assert.rejects(
      ensureDesktopHost(f.client, { ...f.options, strategy: "cancel" }),
      (e) => e.recovery?.reason === "admissionUnknown" && e.recovery.operation.requestId === stopId,
    );
  assert.deepEqual(await stops(f), []);
  assert.deepEqual(await ledger(f), saved);
  await assert.rejects(
    clearOfflineDesktopHandoff(
      home,
      { requestId: stopId, hostId: f.original.hostId, generation: f.original.generation },
      { binary },
    ),
    { code: "DESKTOP_HANDOFF_HOST_ALIVE" },
  );
});
test("closed confirmation cannot stop a newly discovered generation", async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    ensureDesktopHost(f.client, {
      ...f.options,
      strategy: "cancel",
      expectedTarget: { hostId: f.original.hostId, generation: randomUUID() },
    }),
    { code: "HOST_IDENTITY_CHANGED" },
  );
  assert.deepEqual(await stops(f), []);
});
test("offline release requires the original legacy reference and preserves imported build evidence", async () => {
  const home = await trackedMkdtemp(join(tmpdir(), "ahu-"));
  const host = join(home, "host");
  await mkdir(host, { mode: 0o700 });
  const p = { requestId: randomUUID(), hostId: randomUUID(), generation: randomUUID() };
  const build = { generation: p.generation, identity: "previous" };
  await writeFile(join(host, "desktop-build.json"), JSON.stringify(build), { mode: 0o600 });
  await writeFile(
    join(host, "desktop-upgrade.json"),
    JSON.stringify({
      ...p,
      version: 1,
      pid: 2222,
      targetDigest: "f".repeat(64),
      targetIdentity: "next",
      phase: "stopping",
    }),
    { mode: 0o600 },
  );
  assert.deepEqual(await inspectOfflineDesktopHandoff(home, { binary }), p);
  await assert.rejects(
    clearOfflineDesktopHandoff(home, { ...p, requestId: randomUUID() }, { binary }),
    { code: "DESKTOP_HANDOFF_CHANGED" },
  );
  await clearOfflineDesktopHandoff(home, p, { binary });
  assert.equal((await ledger({ home })).attached.identity, build.identity);
  assert.equal(await inspectOfflineDesktopHandoff(home, { binary }), null);
  await rm(home, { recursive: true });
});
for (const claimedByCli of [false, true]) {
  test(`completed original stop survives Main exit, successor previously started by CLI=${claimedByCli}`, async (t) => {
    const f = await fixture(t);
    const id = randomUUID();
    const digest = createHash("sha256")
      .update(await readFile(binary))
      .digest("hex");
    const path = join(f.home, "host/desktop-upgrade.json");
    const active = {
      requestId: randomUUID(),
      stopRequestId: id,
      originalHostId: f.original.hostId,
      originalGeneration: f.original.generation,
      phase: "stopping",
      strategy: "cancel",
      targetDigest: digest,
      targetIdentity: f.options.buildIdentity,
    };
    await writeFile(
      path,
      JSON.stringify({
        version: 2,
        home: f.home,
        intent: "upgrade",
        active,
        attached: null,
      }),
      { mode: 0o600 },
    );
    await f.client.connect(f.home);
    assert.equal((await f.client.stop(id, f.original.generation, "cancel")).state, "completed");
    f.client.close();
    await waitFor(() => !alive(f.original.pid), "old Host survived stop");
    let claimed;
    if (claimedByCli) {
      await f.client.connectOrStart(f.home, binary);
      claimed = f.client.generation;
      f.client.close();
    }
    const complete = await ensureDesktopHost(f.client, f.options);
    if (claimed) assert.equal(complete.generation, claimed);
    assert.equal((await ledger(f)).active.phase, "awaitingDesktopAttach");
    await complete();
    assert.equal((await ledger(f)).attached.settledHandoff.requestId, id);
    assert.deepEqual(
      (await stops(f)).map((r) => r.requestId),
      [id],
    );
  });
}
test("explicit stop stays stopped on automatic reconnect until explicitly resumed", async (t) => {
  const f = await fixture(t);
  const id = randomUUID();
  const target = { hostId: f.original.hostId, generation: f.original.generation };
  await f.client.connect(f.home);
  assert.equal((await f.client.stop(id, target.generation, "cancel")).state, "completed");
  f.client.close();
  await waitFor(() => !alive(f.original.pid), "explicit stop did not exit");
  await assert.rejects(
    ensureDesktopHost(f.client, { ...f.options, reconcileOnly: true }),
    (e) => e.recovery?.reason === "stayStopped" && e.recovery.operation.requestId === id,
  );
  assert.equal((await ledger(f)).intent, "stayStopped");
  const complete = await ensureDesktopHost(f.client, { ...f.options, stoppedGeneration: target });
  await complete();
  assert.notEqual(f.client.generation, target.generation);
});

test("desktop refusal settlement matches the Host lifecycle vectors", () => {
  const vectors = require("../../../schemas/host-lifecycle-contract-vectors.json");
  const { isSettledHostRefusal } = require("../app/src/core/host-lifecycle.cjs");
  for (const row of vectors.settledRefusal) {
    assert.equal(isSettledHostRefusal(row.receipt), row.expected, row.name);
  }
});

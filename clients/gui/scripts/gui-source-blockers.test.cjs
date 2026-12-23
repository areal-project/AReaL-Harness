"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { mkdtemp, mkdir, realpath, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { GuiSourceAdapter, GuiSourceSession } = require("node:module").createRequire(
  require.resolve("../app/package.json"),
)("@areal/client/gui-source");

test("native source preparation sends only configured environment credentials without starting Node", async () => {
  const owner = new GuiSourceSession({
    binary: "/unused",
    home: "/unused",
    singletonHeld: true,
    source: { profile: "/profile", coreHome: "/core", legacyServiceHome: "/legacy" },
  });
  const calls = [];
  owner.client.request = async (method, params) => {
    calls.push({ method, params });
    if (method === "backend.credentialNames") return { names: ["FIXTURE_KEY"] };
    return { identity: "owner" };
  };
  const options = { guiProfile: "/profile" };
  const prepared = await owner.prepareNative(options, { FIXTURE_KEY: "secret", OTHER: "hidden" });
  assert.deepEqual(prepared.environmentCredentials, { FIXTURE_KEY: "secret" });
  assert.deepEqual(
    calls.map((call) => call.method),
    ["backend.credentialNames"],
  );
  calls.length = 0;
  owner.client.request = async (method, params) => {
    calls.push({ method, params });
    return method === "backend.credentialNames"
      ? { names: [], configurationError: true }
      : { identity: "owner" };
  };
  const invalid = await owner.prepareNative(options, { FIXTURE_KEY: "secret" });
  assert.equal("environmentCredentials" in invalid, false);
  assert.deepEqual(
    calls.map((call) => call.method),
    ["backend.credentialNames"],
  );
});

test("native source preparation uses the attached staged Host executable", async (t) => {
  const { DesktopHostOwner } = require("@areal/client/node");
  const root = await mkdtemp(join(tmpdir(), "areal-staged-binary-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const digest = "a".repeat(64);
  const cache = join(root, "cache");
  const staged = join(cache, digest, "Contents/Resources/areal-core/bin");
  const packaged = join(root, "packaged/bin");
  await mkdir(staged, { recursive: true, mode: 0o700 });
  await mkdir(packaged, { recursive: true, mode: 0o700 });
  const stagedBinary = join(staged, "areal");
  const packagedBinary = join(packaged, "areal");
  await writeFile(stagedBinary, "staged", { mode: 0o700 });
  const canonicalStagedBinary = await realpath(stagedBinary);
  await writeFile(
    packagedBinary,
    `#!/bin/sh\necho '{"bundleDigest":"${digest}","version":"0.1.33"}'\n`,
    { mode: 0o700 },
  );
  const previousCache = process.env.AREAL_STAGED_RUNTIME_CACHE;
  process.env.AREAL_STAGED_RUNTIME_CACHE = cache;
  t.after(() => {
    if (previousCache === undefined) delete process.env.AREAL_STAGED_RUNTIME_CACHE;
    else process.env.AREAL_STAGED_RUNTIME_CACHE = previousCache;
  });

  const owner = new DesktopHostOwner();
  owner.target = {
    home: root,
    hostId: "host",
    generation: "generation",
    pid: 42,
    managed: false,
    version: "0.1.33",
    bundleDigest: digest,
  };
  const authoritative = await owner.authoritativeExecutable(packagedBinary);
  assert.equal(authoritative, canonicalStagedBinary);

  const legacyOwner = new DesktopHostOwner();
  legacyOwner.target = {
    home: root,
    hostId: "old-host",
    generation: "old-generation",
    pid: 43,
    managed: false,
    version: "0.1.32",
  };
  await assert.rejects(legacyOwner.authoritativeExecutable(packagedBinary), {
    code: "HOST_IDENTITY_CHANGED",
  });

  const session = new GuiSourceSession({
    // 模拟已附着 Host 的 dir_A 权威可执行文件，prepareNative 请求仍携带 Electron 的 dir_B 路径。
    binary: canonicalStagedBinary,
    home: join(root, "home"),
    singletonHeld: true,
    source: { profile: "/profile", coreHome: "/core", legacyServiceHome: "/legacy" },
  });
  let request;
  session.client.request = async (method, params) => {
    request = { method, params };
    return { names: [] };
  };
  await session.prepareNative({ binary: packagedBinary, guiProfile: "/profile" }, {});
  assert.equal(request.method, "backend.credentialNames");
  assert.equal(request.params.options.binary, canonicalStagedBinary);
});

test("unmanaged detached Host omits a packaged binary after identity verification", async (t) => {
  const { createHash } = require("node:crypto");
  const { DesktopHostOwner } = require("@areal/client/node");
  const root = await mkdtemp(join(tmpdir(), "areal-detached-binary-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const hostBinary = join(root, "dir-a/bin/areal");
  const packagedBinary = join(root, "dir-b/bin/areal");
  await mkdir(join(root, "dir-a/bin"), { recursive: true, mode: 0o700 });
  await mkdir(join(root, "dir-b/bin"), { recursive: true, mode: 0o700 });
  await writeFile(hostBinary, "same-core", { mode: 0o700 });
  await writeFile(packagedBinary, "same-core", { mode: 0o700 });
  const digest = createHash("sha256").update("same-core").digest("hex");
  const owner = new DesktopHostOwner();
  owner.target = {
    home: root,
    hostId: "detached-host",
    generation: "detached-generation",
    pid: 42,
    managed: false,
    version: "0.1.33",
    runtimeMetadata: true,
    executableDigest: digest,
  };
  assert.equal(await owner.authoritativeExecutable(packagedBinary), undefined);

  const session = new GuiSourceSession({
    home: join(root, "host"),
    singletonHeld: true,
    source: { profile: "/profile", coreHome: "/core", legacyServiceHome: "/legacy" },
  });
  let request;
  session.client.request = async (method, params) => {
    request = { method, params };
    return { names: [] };
  };
  await session.prepareNative({ binary: packagedBinary, guiProfile: "/profile" }, {});
  assert.equal(request.method, "backend.credentialNames");
  assert.equal("binary" in request.params.options, false);
});

test("published source startup does not wait for credential handoff and close leaves the original task alive", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "areal-source-deferred-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const owner = new GuiSourceSession({
    binary: "/unused",
    home: join(root, "host"),
    singletonHeld: true,
    source: {
      profile: join(root, "profile"),
      coreHome: join(root, "core"),
      legacyServiceHome: join(root, "legacy"),
    },
  });
  const migrationId = "00000000-0000-4000-a000-000000000003";
  const state = {
    sourceId: "source",
    migrationId,
    bindings: [],
    credentials: { references: [], migratedConfigPaths: [] },
    migration: { state: "pending", pendingProjects: [] },
  };
  owner.client.connectOrStart = async () => {};
  owner.client.requireCapability = () => {};
  owner.client.sourceState = async () => state;
  owner.client.listProjects = async () => ({ projects: [] });
  owner.client.status = async () => ({ projects: [] });
  let closed = false;
  owner.client.close = () => {
    closed = true;
  };
  let release;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  const imports = [];
  const retirements = [];
  t.mock.method(GuiSourceAdapter.prototype, "import", async (id, options) => {
    imports.push({ id, options });
    await barrier;
    assert.equal(closed, true);
    return { kind: "ready", migrationId };
  });
  t.mock.method(GuiSourceAdapter.prototype, "retire", async (id) => {
    retirements.push(id);
  });
  try {
    await owner.init({ deferCredentials: true });
    assert.equal(imports.length, 1);
    assert.equal(imports[0].id, migrationId);
    assert.equal(retirements.length, 0);
    const running = owner.migrating;
    owner.close();
    release();
    await running;
    assert.deepEqual(retirements, [migrationId]);
  } finally {
    release();
    await owner.migrating;
  }
});

test("source adapter retains a locked credential while confirming its independent sibling", async (t) => {
  const { HostClient } = require("@areal/client/node");
  const migrationId = "00000000-0000-4000-a000-000000000005";
  const locked = {
    slot: { kind: "providerCredential", reference: "locked" },
    sourceDigest: "a".repeat(64),
    requestId: "00000000-0000-4000-a000-000000000006",
  };
  const ready = {
    slot: { kind: "providerCredential", reference: "ready" },
    sourceDigest: "b".repeat(64),
    requestId: "00000000-0000-4000-a000-000000000007",
  };
  const later = {
    ...locked,
    sourceDigest: "c".repeat(64),
    requestId: "00000000-0000-4000-a000-000000000009",
  };
  let calls = 0;
  t.mock.method(HostClient.prototype, "connect", async () => {});
  t.mock.method(HostClient.prototype, "attachSource", async () => {});
  t.mock.method(HostClient.prototype, "close", () => {});
  t.mock.method(HostClient.prototype, "importSource", async (id) => {
    assert.equal(id, migrationId);
    return {
      kind: "blocked",
      sourcePublished: true,
      migrationId,
      pendingSecrets: ++calls === 1 ? [locked, later, ready] : [locked, later],
    };
  });
  const admitted = [];
  t.mock.method(HostClient.prototype, "importSecret", async (id, secret) => {
    admitted.push({ id, requestId: secret.requestId });
    return { state: "completed", sourceDigest: secret.sourceDigest };
  });
  t.mock.method(GuiSourceAdapter.prototype, "extract", async (secret) => {
    if (secret === locked)
      throw Object.assign(new Error("synthetic locked slot"), { code: "storageLocked" });
    return "synthetic-value";
  });
  const adapter = new GuiSourceAdapter({
    source: { profile: "/unused", coreHome: "/unused", legacyServiceHome: "/unused" },
    hostHome: "/unused",
    singletonHeld: true,
  });
  const result = await adapter.import(migrationId);
  assert.deepEqual(result.pendingSecrets, [locked, later]);
  assert.deepEqual(admitted, [{ id: migrationId, requestId: ready.requestId }]);
});

test("source adapter runs independent slots concurrently and preserves same-slot digest order", async (t) => {
  const { HostClient } = require("@areal/client/node");
  const source = { profile: "/unused", coreHome: "/unused", legacyServiceHome: "/unused" };
  const migrationId = "00000000-0000-4000-a000-000000000008";
  const secret = (reference, digest) => ({
    slot: { kind: "providerCredential", reference },
    sourceDigest: digest.repeat(64),
  });
  const first = secret("same", "a"),
    second = secret("same", "b"),
    independent = secret("other", "c");
  let reads = 0;
  t.mock.method(HostClient.prototype, "connect", async () => {});
  t.mock.method(HostClient.prototype, "attachSource", async () => {});
  t.mock.method(HostClient.prototype, "close", () => {});
  t.mock.method(HostClient.prototype, "importSource", async () =>
    ++reads === 1
      ? {
          kind: "blocked",
          sourcePublished: true,
          migrationId,
          pendingSecrets: [first, second, independent],
        }
      : { kind: "ready", migrationId },
  );
  t.mock.method(GuiSourceAdapter.prototype, "extract", async () => "synthetic");
  let release, observed;
  const barrier = new Promise((resolve) => {
    release = resolve;
  });
  const fast = new Promise((resolve) => {
    observed = resolve;
  });
  const order = [];
  t.mock.method(HostClient.prototype, "importSecret", async (id, item) => {
    assert.equal(id, migrationId);
    order.push(item);
    if (item === first) await barrier;
    if (item === independent) observed();
    return { state: "completed", sourceDigest: item.sourceDigest };
  });
  const adapter = new GuiSourceAdapter({ source, hostHome: "/unused", singletonHeld: true });
  const importing = adapter.import(migrationId);
  try {
    await fast;
    assert.deepEqual(order, [first, independent]);
    release();
    await importing;
    assert.deepEqual(order, [first, independent, second]);
  } finally {
    release();
    await importing;
  }
});

test("native GUI source session publishes the original source without project projections", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "areal-native-source-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const owner = new GuiSourceSession({
    binary: "/unused",
    home: join(root, "host"),
    singletonHeld: true,
    source: {
      profile: join(root, "profile"),
      coreHome: join(root, "core"),
      legacyServiceHome: join(root, "legacy"),
    },
  });
  const state = {
    sourceId: "source",
    migrationId: "original-migration",
    migration: { state: "pending" },
  };
  owner.client.connectOrStart = async () => {};
  owner.client.requireCapability = () => {};
  owner.client.sourceState = async () => state;
  owner.client.listProjects = async () =>
    assert.fail("native source cannot build a Node project projection");
  const imported = GuiSourceAdapter.prototype.import,
    retired = GuiSourceAdapter.prototype.retire;
  t.after(() => {
    GuiSourceAdapter.prototype.import = imported;
    GuiSourceAdapter.prototype.retire = retired;
    owner.close();
  });
  const calls = [];
  GuiSourceAdapter.prototype.import = async function (requestId) {
    calls.push(["import", requestId, this.source]);
    return { kind: "ready" };
  };
  GuiSourceAdapter.prototype.retire = async function (requestId) {
    calls.push(["retire", requestId, this.source]);
    return { state: "completed" };
  };
  await owner.init({ deferCredentials: true });
  assert.equal(owner.sourceId, "source");
  assert.equal(owner.migrationId, "original-migration");
  owner.close();
  await owner.migrating;
  assert.equal(calls.at(-1)[0], "retire");
  assert.equal(calls.at(-1)[1], "original-migration");
  assert.deepEqual(calls.at(-1)[2], owner.source);
});

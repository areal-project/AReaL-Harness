"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { mkdtemp, mkdir, realpath, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { GuiSourceSession } = require("node:module").createRequire(
  require.resolve("../app/package.json"),
)("@areal/client/desktop-source");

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
  await writeFile(packagedBinary, "#!/bin/sh\nexit 1\n", { mode: 0o700 });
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
  await assert.rejects(owner.authoritativeExecutable(packagedBinary), {
    code: "HOST_IDENTITY_CHANGED",
  });
  owner.target.executable = canonicalStagedBinary;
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
  t.after(() => owner.close());
  owner.client.request = async (method) => assert.fail(`unexpected write to ${method}`);
  await owner.publish();
  assert.equal(owner.sourceId, "source");
  assert.deepEqual(owner.state, state);
});

"use strict";
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { mkdtemp, mkdir, realpath, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { connectNativeParent } = require("../app/src/core/generated/native-parent.cjs");
const { readShellPreferences } = require("../app/src/core/generated/shell-prefs.cjs");
const { readFile, stat, symlink } = require("node:fs/promises");

test("the native parent seeds only bootstrap preferences and overlays only requested names", async (t) => {
  const profile = await mkdtemp(join(tmpdir(), "shell-prefs-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const file = join(profile, "electron-shell-prefs.json");
  const cold = readShellPreferences(profile);
  assert.equal(cold.hardwareAcceleration, true);
  assert.equal(cold.httpProxy, "");
  const generation = "first",
    events = [],
    requests = [];
  let snapshot = {
    generation,
    revision: 1,
    hardwareAcceleration: false,
    networkSettings: {
      httpProxy: "http://proxy.invalid:3128",
      httpProxyNoProxy: "localhost",
      httpProxyCaCertPath: "/ca.pem",
    },
  };
  const old = join(profile, "areal-core");
  await mkdir(old);
  await writeFile(
    join(old, "library.json"),
    JSON.stringify({
      settings: { hardwareAcceleration: false, ...snapshot.networkSettings, unrelated: "discard" },
    }),
    { mode: 0o600 },
  );
  const seeded = readShellPreferences(profile);
  assert.equal(seeded.hardwareAcceleration, false);
  assert.equal(seeded.httpProxy, snapshot.networkSettings.httpProxy);
  assert.equal(seeded.httpProxyCaCertPath, "/ca.pem");
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {
    hardwareAcceleration: false,
    networkSettings: snapshot.networkSettings,
  });
  const client = {
    generation,
    close() {},
    async request(method, params) {
      requests.push({ method, params });
      if (method === "host.shellSettings.read") return snapshot;
      if (method === "host.sessionEnv.names") return { names: ["FIXTURE_KEY", "FIXTURE_HEADERS"] };
      assert.equal(method, "host.sessionEnv.replace");
      return {};
    },
  };
  const env = {
    FIXTURE_KEY: "synthetic",
    FIXTURE_HEADERS: "fixture-header",
    FIXTURE_OTHER: "ignored",
  };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const parent = await connectNativeParent({
    profile,
    client,
    onClosed() {
      events.push("closed");
    },
    onNotice: (n) => events.push(n),
    onNetworkSettings: (s) => events.push(s.httpProxy),
  });
  assert.deepEqual(
    requests.map((r) => r.method),
    ["host.shellSettings.read", "host.sessionEnv.names", "host.sessionEnv.replace"],
  );
  assert.deepEqual(requests[2].params.credentials, {
    FIXTURE_KEY: "synthetic",
    FIXTURE_HEADERS: "fixture-header",
  });
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(readShellPreferences(profile).hardwareAcceleration, false);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), {
    hardwareAcceleration: false,
    networkSettings: snapshot.networkSettings,
  });
  client.shellEvent({ method: "host.notice", params: { generation, notice: "done" } });
  snapshot = { ...snapshot, revision: 2, hardwareAcceleration: true };
  client.shellEvent({ method: "host.shellSettings.changed", params: snapshot });
  assert.equal(readShellPreferences(profile).hardwareAcceleration, true);
  snapshot = {
    ...snapshot,
    revision: 5,
    networkSettings: { ...snapshot.networkSettings, httpProxy: "http://changed.invalid:3128" },
  };
  client.shellEvent({ method: "host.shellSettings.changed", params: { generation, revision: 4 } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests.at(-1).method, "host.shellSettings.read");
  assert.equal(readShellPreferences(profile).httpProxy, snapshot.networkSettings.httpProxy);
  assert.deepEqual(events, [
    "http://proxy.invalid:3128",
    "done",
    "http://proxy.invalid:3128",
    "http://changed.invalid:3128",
  ]);
  let unblock;
  let reads = 0;
  client.request = async (method) => {
    assert.equal(method, "host.shellSettings.read");
    if (++reads === 1)
      await new Promise((resolve) => {
        unblock = resolve;
      });
    return { ...snapshot, revision: reads === 1 ? 7 : 9, hardwareAcceleration: reads === 1 };
  };
  for (const revision of [7, 9]) {
    client.shellEvent({ method: "host.shellSettings.changed", params: { generation, revision } });
  }
  unblock();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 2);
  assert.equal(readShellPreferences(profile).hardwareAcceleration, false);
  client.shellEvent({
    method: "host.shellSettings.changed",
    params: { ...snapshot, generation: "stale" },
  });
  assert.equal(parent.closed, true);
  assert.equal(events.at(-1), "closed");
  await writeFile(file, "{");
  assert.throws(() => readShellPreferences(profile));
  await rm(file);
  await symlink(join(profile, "missing"), file);
  assert.throws(() => readShellPreferences(profile));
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
});

test("pre-ready bootstrap prefers native, rejects unreadable sources and seeds only once", async (t) => {
  const profile = await mkdtemp(join(tmpdir(), "shell-bootstrap-"));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const home = join(profile, "host");
  const native = join(home, "workbench", "native");
  const old = join(profile, "areal-core");
  await mkdir(native, { recursive: true });
  await mkdir(old);
  const file = join(native, "library.json");
  await writeFile(join(old, "library.json"), "{}", { mode: 0o600 });
  await symlink(join(old, "library.json"), file);
  assert.throws(() => readShellPreferences(profile, home));
  await rm(file);
  await writeFile(file, "{", { mode: 0o600 });
  assert.throws(() => readShellPreferences(profile, home));
  await writeFile(
    file,
    JSON.stringify({
      settings: { hardwareAcceleration: false, httpProxy: "http://native.invalid:8080" },
    }),
  );
  assert.equal(readShellPreferences(profile, home).hardwareAcceleration, false);
  await writeFile(file, "{");
  assert.equal(readShellPreferences(profile, home).httpProxy, "http://native.invalid:8080");
});

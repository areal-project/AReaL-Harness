"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { join, resolve } = require("node:path");
const { writeFile, mkdir, realpath, rm, chmod } = require("node:fs/promises");
const { randomUUID } = require("node:crypto");
const { tmpdir } = require("node:os");
const { setTimeout: delay } = require("node:timers/promises");
const { trackedMkdtemp } = require("./support/host-cleanup.cjs");
const { HostClient } = require("@areal/client/node");
const binary = resolve(
  process.env.AREAL_CORE_BIN || join(__dirname, "../../../target/debug/areal"),
);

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
  await old.connectOrStart(home, binary);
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
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    } finally {
      cleanup.close();
    }
    await rm(home, { recursive: true, force: true });
  });
  return { home, original, client };
}
test("Desktop attaches to a standalone Host without takeover and disconnects independently", async (t) => {
  const { DesktopHostOwner } = require("@areal/client/node");
  const f = await fixture(t),
    owner = new DesktopHostOwner();
  f.client.stop = assert.fail;
  await owner.connect(f.client, f.home, binary);
  owner.assertOwned(f.client);
  assert.equal(f.client.hello.appRunId, undefined);
  assert.equal(f.client.identity.pid, f.original.pid);
  assert.equal(f.client.generation, f.original.generation);
  for (const change of [
    { generation: randomUUID() },
    { hello: { ...f.client.hello, pid: 1 } },
    { hello: { ...f.client.hello, appRunId: randomUUID() } },
  ]) {
    assert.throws(() => owner.assertOwned({ ...f.client, ...change }), {
      code: "HOST_IDENTITY_CHANGED",
    });
  }
  f.client.close();
  await owner.finish();
  await f.client.connect(f.home);
  assert.equal(f.client.generation, f.original.generation);
  assert.equal(alive(f.original.pid), true);
});

test("DesktopHostOwner retries after a transient unavailable launch status", async (t) => {
  const { DesktopHostOwner } = require("@areal/client/node");
  const f = await fixture(t);
  const wrapper = join(f.home, "launch-status-wrapper.sh");
  await writeFile(
    wrapper,
    `#!/bin/sh
if [ "$1" = host ] && [ "$2" = service-status ]; then
  printf '{"installed":false}\n'
  exit 0
fi
if [ "$1" = host ] && [ "$2" = launch-status ]; then
  printf '{"available":false}\n'
  exit 0
fi
exec ${JSON.stringify(binary)} "$@"
`,
    { mode: 0o700 },
  );
  await chmod(wrapper, 0o700);
  const originalConnect = f.client.connect.bind(f.client);
  let attempts = 0;
  f.client.connect = async (home) => {
    attempts++;
    if (attempts === 1)
      throw Object.assign(new Error("Host is temporarily unavailable"), { code: "ENOENT" });
    return originalConnect(home);
  };
  const owner = new DesktopHostOwner();
  await owner.connect(f.client, f.home, wrapper);
  assert.ok(attempts >= 2);
  assert.equal(owner.target.generation, f.original.generation);
});

test("desktop refusal settlement matches the Host lifecycle vectors", () => {
  const vectors = require("../../../schemas/host-lifecycle-contract-vectors.json");
  const { isSettledHostRefusal } = require("../app/src/core/host-lifecycle.cjs");
  const { completedStop } = require("../app/src/core/host-lifecycle.cjs");
  for (const row of vectors.completedStop)
    assert.equal(completedStop(row.receipt), row.expected, row.name);
  for (const row of vectors.settledRefusal) {
    assert.equal(isSettledHostRefusal(row.receipt), row.expected, row.name);
  }
});

test("Main loses stop response, reopens and proves exit without stopping the successor", async (t) => {
  const { SharedCoreBackend } = require("../app/src/core/service-client.cjs");
  const f = await fixture(t);
  const options = {
    app: { getPath: () => f.home },
    home: join(f.home, "profile"),
    hostHome: f.home,
    binary,
  };
  const backend = new SharedCoreBackend(options);
  await backend.desktopOwner.connect(f.client, f.home, binary);
  f.client.close();
  const original = HostClient.prototype.stop;
  let pendingBeforeExit;
  const save = backend.intents.save.bind(backend.intents);
  backend.intents.save = async (pending) => {
    if (pending.length) pendingBeforeExit = structuredClone(pending);
    await save(pending);
  };
  let dispatches = 0;
  t.mock.method(HostClient.prototype, "stop", async function (...args) {
    dispatches++;
    await original.apply(this, args);
    this.close();
    throw new Error("response lost");
  });
  const result = await backend.requestHostStop({ strategy: "cancel" });
  assert.equal(result.stopped, true);
  await f.client.connectOrStart(f.home, binary);
  assert.notEqual(f.client.generation, f.original.generation);
  assert.deepEqual(await backend.intents.load(f.home), []);
  assert.equal((await f.client.stopState()).state, "attachable");
  const successor = f.client.identity.pid;
  const secondStop = await original.call(f.client, randomUUID(), f.client.generation, "cancel");
  assert.equal(secondStop.state, "completed");
  f.client.close();
  await waitFor(() => !alive(successor), "second generation must exit");
  // 模拟 G1 完成停止后、Main 持久化清理之前崩溃，此时 G2 已覆盖 service-run 的最近退出。
  await save(pendingBeforeExit);
  const reopened = new SharedCoreBackend(options);
  await reopened.init({ automatic: true });
  assert.equal(reopened.hostReceipts.get(result.operation.requestId).state, "completed");
  assert.equal(
    reopened.hostReferences.get(result.operation.requestId).generation,
    f.original.generation,
  );
  assert.equal(dispatches, 1);
  assert.deepEqual(await reopened.intents.load(f.home), []);
  reopened.initialize = async () => {
    await reopened.desktopOwner.connect(f.client, f.home, binary);
  };
  await reopened.init();
  assert.equal((await f.client.stopState()).state, "attachable");
});

test("fresh profiles retain separate sources and project bindings across Host restart", async (t) => {
  const f = await fixture(t);
  const { GuiSourceSession, requestIdFor } = require("@areal/client/gui-source");
  const sessions = ["first", "second"].map(
    (name) =>
      new GuiSourceSession({
        binary,
        home: f.home,
        singletonHeld: true,
        source: {
          profile: join(f.home, name, "profile"),
          coreHome: join(f.home, name, "core"),
          legacyServiceHome: f.home,
        },
      }),
  );
  t.after(() => sessions.forEach((session) => session.close()));
  for (const session of sessions) {
    await session.init();
    assert.equal(session.migrationId, "");
    const id = requestIdFor("gui.registerSource:" + JSON.stringify(session.source));
    const registered = await session.client.request("gui.registerSource", {
      requestId: id,
      expectedGeneration: session.client.generation,
      source: session.source,
    });
    assert.equal(registered.sourceId, session.sourceId);
    assert.equal((await session.client.operation(id)).operation.method, "gui.registerSource");
  }
  const [first, second] = sessions;
  const ids = sessions.map((session) => session.sourceId);
  assert.notEqual(ids[0], ids[1]);
  const alias = "a".repeat(24);
  const workspace = join(f.home, "workspace");
  await mkdir(workspace);
  await first.client.registerProject(randomUUID(), {
    projectId: alias,
    workspace,
    dataDir: join(first.source.coreHome, alias, "state"),
    source: { kind: "gui", profile: first.source.profile, legacyProjectId: alias },
    defaultBinding: true,
  });
  assert.equal((await first.client.sourceState(first.source)).bindings[0].projectId, alias);
  assert.deepEqual((await second.client.sourceState(second.source)).bindings, []);
  const stop = await first.client.stop(randomUUID(), first.client.generation, "cancel");
  assert.equal(stop.state, "completed");
  sessions.forEach((session) => session.close());
  await waitFor(() => !alive(f.original.pid), "original Host survived stop");
  for (const [index, session] of sessions.entries()) {
    await session.init();
    assert.equal(session.sourceId, ids[index]);
    assert.deepEqual(
      session.state.bindings.map((binding) => binding.projectId),
      index === 0 ? [alias] : [],
    );
  }
});

test("Host discovery rejects loose, oversized, linked and FIFO descriptors", async (t) => {
  const fs = require("node:fs/promises");
  const home = await realpath(await trackedMkdtemp(join(tmpdir(), "host-private-")));
  const dir = join(home, "host");
  await fs.mkdir(dir, { mode: 0o700 });
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const file = join(dir, "host.json");
  const client = new HostClient();
  await assert.rejects(client.connect(home), { code: "ENOENT" });
  await writeFile(file, "{}", { mode: 0o644 });
  await fs.chmod(file, 0o644);
  await assert.rejects(client.connect(home), /private/);
  await fs.chmod(file, 0o600);
  await fs.truncate(file, 256 * 1024 + 1);
  await assert.rejects(client.connect(home), /private/);
  await fs.rename(file, join(dir, "other"));
  await fs.symlink(join(dir, "other"), file);
  await assert.rejects(client.connect(home), { code: "ELOOP" });
  await fs.unlink(file);
  require("node:child_process").execFileSync("mkfifo", [file]);
  await assert.rejects(client.connect(home), /private/);
});

for (const failure of [
  "missing-capability",
  "stopping",
  "unsettled",
  "update",
  "authentication",
  "wrong-major",
]) {
  test("attach refuses " + failure + " without stopping or starting another Host", async (t) => {
    const { DesktopHostOwner } = require("@areal/client/node");
    const f = await fixture(t);
    const connect = f.client.connect.bind(f.client);
    f.client.connect = async (home) => {
      if (failure === "authentication")
        throw Object.assign(new Error("auth failed"), { code: "EACCES" });
      const hello = await connect(home);
      if (failure === "missing-capability")
        f.client.capabilities = f.client.capabilities.filter((cap) => cap !== "guiImport");
      if (failure === "wrong-major") throw new Error("versionMismatch");
      return hello;
    };
    if (["stopping", "unsettled"].includes(failure))
      f.client.stopState = async () => ({ ...f.original, state: failure });
    if (failure === "update")
      f.client.request = (() => {
        const send = f.client.request.bind(f.client);
        return (name, args) =>
          name === "host.updateStatus" ? { restartPending: true } : send(name, args);
      })();
    f.client.stop = assert.fail;
    const owner = new DesktopHostOwner(undefined, assert.fail);
    await assert.rejects(
      owner.connect(f.client, f.home, binary),
      /guiImport|正在停止|auth failed|versionMismatch/,
    );
    assert.equal(owner.authenticated, false);
    assert.equal(alive(f.original.pid), true);
  });
}
test("old desktop owner retains its fd 3 contract after a new desktop attaches", async (t) => {
  const { spawn } = require("node:child_process");
  const { once } = require("node:events");
  const { DesktopHostOwner } = require("@areal/client/node");
  const home = await realpath(await trackedMkdtemp(join(tmpdir(), "fd3-")));
  const id = randomUUID(),
    generation = randomUUID();
  const child = spawn(
    binary,
    ["host", "run", "--desktop-owner", id, "--desktop-generation", generation],
    { env: { AREAL_HARNESS_HOME: home }, stdio: ["ignore", "ignore", "ignore", "pipe"] },
  );
  const done = once(child, "exit");
  const client = new HostClient();
  t.after(async () => {
    client.close();
    child.stdio[3].destroy();
    await done;
    await rm(home, { recursive: true, force: true });
  });
  await waitFor(() => require("node:fs").existsSync(join(home, "host/host.json")), "owner failed");
  const owner = new DesktopHostOwner();
  await owner.connect(client, home, binary);
  assert.equal(owner.target.appRunId, id);
  assert.equal(owner.target.generation, generation);
  await owner.finish();
  assert.equal(alive(child.pid), true);
  child.stdio[3].destroy();
  assert.equal((await done)[0], 0);
});
test("SIGKILL of Main preserves detached Host until old Electron explicitly calls ifIdle", async (t) => {
  const { spawn } = require("node:child_process");
  const { once } = require("node:events");
  const home = await realpath(await trackedMkdtemp(join(tmpdir(), "eof-")));
  const child = spawn(
    process.execPath,
    [
      "-e",
      `const {DesktopHostOwner,HostClient}=require(process.argv[1]);const client=new HostClient();new DesktopHostOwner().connect(client,process.argv[2],process.argv[3],async()=>false).then(()=>process.send(client.identity));`,
      require.resolve("@areal/client/node"),
      home,
      binary,
    ],
    { stdio: ["ignore", "ignore", "inherit", "ipc"] },
  );
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  const [original] = await once(child, "message");
  const exit = once(child, "exit");
  child.kill("SIGKILL");
  await exit;
  const oldElectron = new HostClient();
  await oldElectron.connect(home);
  assert.equal(oldElectron.generation, original.generation);
  assert.equal(oldElectron.hello.appRunId, undefined);
  const receipt = await oldElectron.stop(randomUUID(), original.generation, "ifIdle");
  assert.equal(receipt.state, "completed");
  oldElectron.close();
  await waitFor(() => !alive(original.pid), "explicit stop did not exit");
  const { executeHost } = require("@areal/client/node");
  const { stdout } = await executeHost(
    binary,
    ["host", "wait-released", "--generation", original.generation],
    { env: { AREAL_HARNESS_HOME: home }, timeout: 16000 },
  );
  assert.deepEqual(JSON.parse(stdout), { released: true, generation: original.generation });
  await rm(home, { recursive: true, force: true });
});

test("owner EOF while waiting for host.lock leaves the standalone generation alive", async (t) => {
  const { spawn } = require("node:child_process");
  const { once } = require("node:events");
  const f = await fixture(t);
  const contender = spawn(
    binary,
    ["host", "run", "--desktop-owner", randomUUID(), "--desktop-generation", randomUUID()],
    { env: { AREAL_HARNESS_HOME: f.home }, stdio: ["ignore", "ignore", "ignore", "pipe"] },
  );
  const exit = once(contender, "exit");
  await once(contender, "spawn");
  await delay(150);
  assert.equal(contender.exitCode, null);
  contender.stdio[3].destroy();
  assert.equal((await exit)[0], 0);
  await f.client.connect(f.home);
  assert.equal(f.client.generation, f.original.generation);
});

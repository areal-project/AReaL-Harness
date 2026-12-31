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

async function waitFor(read, message, timeout = 30000) {
  const end = Date.now() + timeout;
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
    const { makeFixtureDirectoriesWritable } = await import("./application-cleanup.mjs");
    await makeFixtureDirectoriesWritable(home);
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

test("Rust status projects the shared refusal vectors for Desktop", async (t) => {
  const vectors = require("../../../schemas/host-lifecycle-contract-vectors.json");
  const { completedStop } = require("./support/host-cleanup.cjs");
  const { hostLifecycle } = require("@areal/client/node");
  for (const row of vectors.completedStop)
    assert.equal(completedStop(row.receipt), row.expected, row.name);
  const home = await realpath(await trackedMkdtemp(join(tmpdir(), "agu-vectors-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const save = (file, value) => writeFile(join(home, file), JSON.stringify(value), { mode: 0o600 });
  await mkdir(join(home, "host/operations"), { recursive: true, mode: 0o700 });
  const hostId = randomUUID(),
    generation = randomUUID();
  await save("host/identity.json", hostId);
  await writeFile(join(home, "host.lock"), "", { mode: 0o600 });
  for (const row of vectors.settledRefusal) {
    const { requestId, strategy } = row.receipt;
    const receipt = { ...row.receipt, hostId, generation };
    for (const target of receipt.projects ?? []) {
      const { projectId, serviceId, serviceGeneration, requestId } = target;
      target.receipt = {
        version: 1,
        projectId,
        serviceId,
        serviceGeneration,
        requestId,
        strategy,
        ...target.receipt,
      };
    }
    const key = require("node:crypto").createHash("sha256").update(requestId).digest("hex");
    await save("host/operations/" + key + ".json", { receipt });
    await save("host/lifecycle.json", [
      {
        home,
        requestId,
        strategy,
        targetHostId: hostId,
        targetGeneration: generation,
        intent: "stop-host",
        pid: process.pid,
        processInstance: process.pid + "@test",
      },
    ]);
    const result = await hostLifecycle(binary, home, "status");
    assert.equal(result.outcome === "blocked", row.expected, row.name);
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
  const command = backend.lifecycleCommand.bind(backend);
  let dispatches = 0;
  let id;
  backend.lifecycleCommand = async (...args) => {
    const reply = await command(...args);
    assert.equal(reply.stopped, true);
    id = reply.requestId;
    dispatches++;
    throw new Error("response lost");
  };
  await assert.rejects(backend.requestHostStop({ strategy: "cancel" }), /response lost/);
  const read = async (path) =>
    JSON.parse(await require("node:fs/promises").readFile(join(f.home, path), "utf8"));
  const original = await read("host/requests/" + id + ".json");
  assert.equal(original.targetGeneration, f.original.generation);
  assert.equal(original.requestId, id);
  await assert.rejects(read("host/lifecycle.json"), { code: "ENOENT" });
  await f.client.connectOrStart(f.home, binary);
  assert.notEqual(f.client.generation, f.original.generation);
  assert.equal((await f.client.stopState()).state, "attachable");
  const successor = f.client.identity.pid;
  const secondStop = await f.client.stop(randomUUID(), f.client.generation, "cancel");
  assert.equal(secondStop.state, "completed");
  f.client.close();
  await waitFor(() => !alive(successor), "second generation must exit");
  // 后继已覆盖最近一代退出证明。旧账本残留不能替代 V2 原请求的显式查询。
  await writeFile(join(f.home, "host/lifecycle.json"), JSON.stringify([original]), { mode: 0o600 });
  const reopened = new SharedCoreBackend(options);
  reopened.initialize = async ({ recover }) => {
    await reopened.desktopOwner.connect(f.client, f.home, binary, { automatic: recover });
  };
  await reopened.presentLifecycle(await reopened.lifecycleCommand("status", ["--request-id", id]));
  await reopened.init({ automatic: true });
  assert.equal(reopened.latestLifecycle.requestId, id);
  assert.equal(reopened.latestLifecycle.stopped, true);
  assert.equal(reopened.latestLifecycle.targetGeneration, f.original.generation);
  assert.equal(dispatches, 1);
  assert.deepEqual(await read("host/lifecycle.json"), [original]);
  assert.deepEqual(await read("host/requests/" + id + ".json"), original);
  await reopened.init();
  assert.equal((await f.client.stopState()).state, "attachable");
});

test("lost native write response recovers the original command without replay", async (t) => {
  const { connectNativeParent } = require("../app/src/core/generated/native-parent.cjs");
  const { home } = await fixture(t);
  const profile = join(home, "electron");
  const workspace = join(home, "workspace");
  await mkdir(profile, { mode: 0o700 });
  await mkdir(workspace);
  const client = new HostClient({ nativeDesktop: true });
  await client.connect(home);
  const parent = await connectNativeParent({
    client,
    profile,
    onClosed() {},
    onNetworkSettings() {},
  });
  t.after(() => parent.close());
  const commandId = randomUUID();
  let submissions = 0;
  const request = client.request.bind(client);
  client.request = async (method, params) => {
    assert.equal(method, "worktree.project.add");
    assert.equal(params.commandId, commandId);
    submissions++;
    const original = await request(method, params);
    assert.ok(original.receipt.projectId);
    client.close();
    throw new Error("lost response after commit");
  };
  const recovered = await parent.call("worktree.project.add", {
    root: workspace,
    requestId: commandId,
  });
  assert.equal(submissions, 1);
  const observer = new HostClient();
  try {
    await observer.connect(home);
    assert.deepEqual(
      (await observer.listProjects()).projects.map((p) => p.projectId),
      [recovered.projectId],
    );
  } finally {
    observer.close();
  }
});

test("independent desktop parents share canonical projects and durable receipts across restarts", async (t) => {
  const f = await fixture(t);
  const workspace = join(f.home, "workspace");
  await mkdir(workspace);
  const parents = await Promise.all(
    [0, 1].map(async () => {
      const client = new HostClient({ nativeDesktop: true });
      await client.connect(f.home);
      t.after(() => client.close());
      return client;
    }),
  );
  const [first, second] = parents;
  assert.notEqual(first.hello.ownerNonce, second.hello.ownerNonce);
  const snapshot = (client) =>
    client.request("host.shellSettings.read", { expectedGeneration: client.generation });
  const owner = (await snapshot(first)).sourceId;
  assert.equal((await snapshot(second)).sourceId, owner);
  const commandId = randomUUID();
  const added = await first.request("worktree.project.add", {
    commandId,
    root: workspace,
    expectedGeneration: first.generation,
  });
  const { projectId } = added.receipt;
  assert.equal(
    (
      await second.request("workspace.resolve", {
        projectId,
        expectedGeneration: second.generation,
      })
    ).root,
    workspace,
  );
  await assert.rejects(
    second.request("web.ticket", {
      ownerNonce: first.hello.ownerNonce,
      origin: "areal-ui://app",
      expectedGeneration: second.generation,
    }),
    { code: "FORBIDDEN" },
  );
  second.close();
  assert.equal((await first.stop(randomUUID(), first.generation, "cancel")).state, "completed");
  first.close();
  await waitFor(() => !alive(f.original.pid), "original Host survived stop");
  await second.connectOrStart(f.home, binary);
  assert.equal((await snapshot(second)).sourceId, owner);
  assert.deepEqual(
    await second.request("native.receipt", { commandId, expectedGeneration: second.generation }),
    added,
  );
  assert.deepEqual(
    (await second.listProjects()).projects.map((row) => row.projectId),
    [projectId],
  );
});

test("Host discovery rejects loose, oversized, linked and FIFO descriptors", async (t) => {
  const fs = require("node:fs/promises");
  const home = await realpath(await trackedMkdtemp(join(tmpdir(), "host-private-")));
  const dir = join(home, "host");
  await fs.mkdir(dir, { mode: 0o700 });
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const file = join(dir, "auth-binding.json");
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
    const wrapper = join(f.home, "refused");
    const code =
      failure === "missing-capability"
        ? "CAPABILITY_UNAVAILABLE"
        : failure === "wrong-major" || failure === "authentication"
          ? "HOST_IDENTITY_CHANGED"
          : "LIFECYCLE_INCOMPLETE";
    await writeFile(
      wrapper,
      `#!/bin/sh
[ "$1 $2" = "host ensure-running" ] || exit 1
case "$*" in *--attach-only*) ;; *) exit 1 ;; esac
echo '{"outcome":"UNKNOWN","code":"${code}"}'
`,
      { mode: 0o700 },
    );
    f.client.connect = assert.fail;
    f.client.stop = assert.fail;
    const owner = new DesktopHostOwner(undefined, () => false);
    await assert.rejects(owner.connect(f.client, f.home, wrapper), { code });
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
  await waitFor(
    () => require("node:fs").existsSync(join(home, "host/auth-binding.json")),
    "owner failed",
  );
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

async function spawnedHost(t) {
  const { spawn } = require("node:child_process");
  const { once } = require("node:events");
  const home = await realpath(await trackedMkdtemp(join(tmpdir(), "ah-quit-")));
  const web = join(home, "web");
  await mkdir(web);
  await writeFile(join(web, "index.html"), "<main>isolated Host</main>");
  const host = spawn(binary, ["host", "run"], {
    env: { HOME: home, AREAL_HARNESS_HOME: home, AREAL_WEB_UI_ROOT: web },
    stdio: "ignore",
  });
  const client = new HostClient();
  await once(host, "spawn").catch(async (error) => {
    await rm(home, { recursive: true, force: true });
    throw error;
  });
  const done = once(host, "exit");
  t.after(async () => {
    client.close();
    if (host.exitCode === null && host.signalCode === null) host.kill();
    await done;
    await rm(home, { recursive: true, force: true });
  });
  await waitFor(
    () => require("node:fs").existsSync(join(home, "host/auth-binding.json")),
    "Host did not start",
    15000,
  );
  return { home, host, client };
}

test("application quit settles within four seconds after authenticated Host SIGKILL", async (t) => {
  const { hostLossQuit } = require("./support/lifecycle-fault-matrix.mts");
  const { SharedCoreBackend } = require("../app/src/core/service-client.cjs");
  const { quitFixture } = require("./support/quit-fixture.cjs");
  const { home, host, client } = await spawnedHost(t);
  const backend = new SharedCoreBackend({
    app: { getPath: () => home },
    home,
    hostHome: home,
    guiProfile: home,
    binary,
  });
  await backend.desktopOwner.connect(client, home, binary);
  const f = quitFixture({ backend });
  const result = await hostLossQuit(host, client.identity.pid, () => f.context.requestQuit());
  assert.deepEqual(result, { stopped: false, quitting: true });
  assert.ok(backend.disposed && f.context.exitReady);
  assert.deepEqual(f.dialogs, []);
});

test("loopback serves a complete response after keep-alive idle time", async (t) => {
  const { loopbackKeepAlive } = require("./support/lifecycle-fault-matrix.mts");
  const { Agent, get } = require("node:http");
  const { readFile } = require("node:fs/promises");
  const { home, client } = await spawnedHost(t);
  await client.connect(home);
  const endpoint = JSON.parse(await readFile(join(home, "host/endpoint.json"), "utf8"));
  assert.equal(endpoint.generation, client.generation);
  const agent = new Agent({ keepAlive: true, maxSockets: 1 });
  t.after(() => agent.destroy());
  await loopbackKeepAlive(async () => {
    const response = await new Promise((resolve, reject) => {
      get(endpoint.origin, { agent }, resolve).on("error", reject);
    });
    assert.equal(response.statusCode, 200);
    let body = "";
    for await (const chunk of response) body += chunk;
    assert.ok(response.complete);
    assert.equal(body, "<main>isolated Host</main>");
    return body;
  });
});

test("project Core restart revokes the old lease and admits the successor", async (t) => {
  const { projectCoreRestart } = require("./support/lifecycle-fault-matrix.mts");
  const { connectProject } = await import("../../../scripts/core-ws-client.mjs");
  const { home } = await fixture(t);
  const client = new HostClient({ nativeDesktop: true });
  const workspace = join(home, "workspace");
  await mkdir(workspace);
  await client.connect(home);
  const sessions = new Map();
  try {
    const {
      receipt: { projectId },
    } = await client.request("worktree.project.add", {
      root: workspace,
      commandId: randomUUID(),
      expectedGeneration: client.generation,
    });
    let service = (await client.ensureProject(randomUUID(), projectId)).service;
    await projectCoreRestart(
      async () => {
        const session = await connectProject(home, { projectId, service });
        sessions.set(session.socket, session);
        return { projectId, generation: service.generation, lease: session.socket };
      },
      async () => {
        const stopped = await client.stopProject(
          randomUUID(),
          projectId,
          service.generation,
          "cancel",
        );
        assert.equal(stopped.state, "completed");
        service = (await client.ensureProject(randomUUID(), projectId)).service;
      },
      async (lease) => {
        const session = sessions.get(lease);
        if (session.socket.readyState === session.socket.CLOSED) return false;
        await session.call("areal/server/status");
        return true;
      },
    );
  } finally {
    for (const session of sessions.values()) await session.close();
    client.close();
  }
});

"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { join, resolve } = require("node:path");
const { readFile, writeFile, mkdir, realpath, rm } = require("node:fs/promises");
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
test("Desktop replaces an idle standalone Host and loses its generation on owner EOF", async (t) => {
  const { DesktopHostOwner } = require("@areal/client/node");
  const f = await fixture(t);
  const owner = new DesktopHostOwner();
  t.after(() => owner.finish());
  await owner.connect(f.client, f.home, binary, async () => assert.fail("idle takeover prompted"));
  owner.assertOwned(f.client);
  assert.equal(f.client.hello.appRunId, owner.appRunId);
  assert.equal(f.client.identity.pid, f.client.hello.pid);
  assert.notEqual(f.client.generation, f.original.generation);
  assert.equal(alive(f.original.pid), false);
  await assert.rejects(
    f.client.request("host.update", {
      requestId: randomUUID(),
      expectedGeneration: f.client.generation,
      action: "apply",
      strategy: "ifIdle",
      targetVersion: "99.0.0",
    }),
    { code: "invalidUpdateTarget", message: /restart Desktop/ },
  );
  const pid = f.client.identity.pid;
  await owner.finish();
  assert.equal(alive(pid), false);
  await assert.rejects(readFile(join(f.home, "host/host.json")), { code: "ENOENT" });
});
test("desktop refusal settlement matches the Host lifecycle vectors", () => {
  const vectors = require("../../../schemas/host-lifecycle-contract-vectors.json");
  const { isSettledHostRefusal } = require("../app/src/core/host-lifecycle.cjs");
  for (const row of vectors.settledRefusal) {
    assert.equal(isSettledHostRefusal(row.receipt), row.expected, row.name);
  }
});

test("takeover reconciles a lost stop response using the original request", async (t) => {
  const { DesktopHostOwner } = require("@areal/client/node");
  const f = await fixture(t);
  const requests = [];
  class LostResponse extends HostClient {
    async stop(requestId, generation, strategy) {
      requests.push(requestId);
      await super.stop(requestId, generation, strategy);
      this.close();
      throw new Error("response lost");
    }
  }
  const client = new LostResponse();
  const owner = new DesktopHostOwner();
  t.after(async () => {
    client.close();
    await owner.finish();
  });
  await owner.connect(client, f.home, binary, async () => assert.fail("unexpected confirmation"));
  owner.assertOwned(client);
  assert.equal(requests.length, 1);
  const { operation } = await client.operation(requests[0]);
  assert.equal(operation.generation, f.original.generation);
  assert.equal(operation.state, "completed");
  client.close();
  await owner.finish();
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

// 真实 Unix socket 上的忙碌 CLI 替身只实现认证和停止，便于精确控制确认框打开期间的换代。
async function serveBusyCli() {
  const fs = require("node:fs");
  const net = require("node:net");
  const { join } = require("node:path");
  const [home, hostId, generation] = process.argv.slice(1);
  const dir = join(home, "host");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.closeSync(fs.openSync(join(home, "host.lock"), "a", 0o600));
  const socketPath = join(dir, `cli-${process.pid}.sock`);
  const authFile = join(dir, "auth.json");
  const token = require("node:crypto").randomUUID();
  fs.writeFileSync(authFile, JSON.stringify(token), { mode: 0o600 });
  const server = net.createServer((socket) => {
    const lines = require("node:readline").createInterface({ input: socket });
    lines.on("line", (line) => {
      const { method, id, params } = JSON.parse(line);
      let result;
      if (method === "hello" && params.authToken === token)
        result = {
          version: 1,
          hostId,
          generation,
          pid: process.pid,
          capabilities: ["stopOperations"],
          executableVersion: "1",
        };
      else if (method === "host.stop" && params.expectedGeneration === generation) {
        const { strategy, requestId } = params;
        fs.appendFileSync(join(home, "requests"), JSON.stringify({ generation, strategy }) + "\n");
        result = {
          version: 1,
          hostId,
          generation,
          strategy,
          requestId,
          projects: [],
          state: strategy === "cancel" ? "completed" : "blocked",
          hostBlocked: strategy === "ifIdle",
        };
      } else throw new Error("Unexpected CLI fixture request");
      socket.write(JSON.stringify({ id, version: 1, result }) + "\n", () => {
        if (result.state === "completed") {
          fs.writeFileSync(
            join(dir, "service-run.json"),
            JSON.stringify({
              active: false,
              crashes: [],
              crashLoopStopped: false,
              lastCleanExitGeneration: generation,
            }),
            { mode: 0o600 },
          );
          process.exit(0);
        }
      });
    });
  });
  server.listen(socketPath, () => {
    fs.chmodSync(socketPath, 0o600);
    fs.writeFileSync(
      join(dir, "host.json"),
      JSON.stringify({ version: 1, hostId, generation, pid: process.pid, socketPath, authFile }),
      { mode: 0o600 },
    );
    process.send("ready");
  });
}
for (const decision of ["confirm", "replace", "cancel", "identityRace"]) {
  test(`busy CLI takeover binds approval to its generation (${decision})`, async (t) => {
    const replace = decision === "replace";
    const { spawn } = require("node:child_process");
    const { once } = require("node:events");
    const { DesktopHostOwner } = require("@areal/client/node");
    const home = await realpath(await trackedMkdtemp(join(tmpdir(), "arb-")));
    const hostId = randomUUID();
    const first = randomUUID();
    const second = randomUUID();
    const start = async (generation) => {
      const child = spawn(
        process.execPath,
        ["-e", `(${serveBusyCli.toString()})()`, home, hostId, generation],
        { stdio: ["ignore", "ignore", "inherit", "ipc"] },
      );
      t.after(async () => {
        if (child.exitCode === null && child.signalCode === null) {
          const done = once(child, "exit");
          child.kill();
          await done;
        }
      });
      await once(child, "message");
      return child;
    };
    const original = await start(first);
    const owner = new DesktopHostOwner();
    const client = new HostClient();
    t.after(async () => {
      client.close();
      await owner.finish();
      await rm(home, { recursive: true, force: true });
    });
    let prompts = 0;
    if (decision === "identityRace") {
      const connect = client.connect.bind(client);
      let injected = false;
      client.connect = async (home) => {
        if (prompts === 1 && !injected) {
          injected = true;
          throw Object.assign(new Error("changed during authentication"), {
            code: "HOST_IDENTITY_CHANGED",
          });
        }
        return connect(home);
      };
    }
    const connecting = owner.connect(client, home, binary, async () => {
      if (++prompts === 1 && replace) {
        const exit = once(original, "exit");
        original.kill();
        await exit;
        await start(second);
      }
      return decision !== "cancel";
    });
    if (decision === "cancel") {
      await assert.rejects(connecting, { code: "LIFECYCLE_CANCELED" });
      assert.equal(prompts, 1);
      assert.equal(alive(original.pid), true);
      assert.equal(owner.running, false);
      assert.deepEqual(JSON.parse(await readFile(join(home, "requests"), "utf8")), {
        generation: first,
        strategy: "ifIdle",
      });
      return;
    }
    await connecting;
    assert.equal(prompts, replace || decision === "identityRace" ? 2 : 1);
    assert.deepEqual(
      (await readFile(join(home, "requests"), "utf8")).trim().split("\n").map(JSON.parse),
      [
        { generation: first, strategy: "ifIdle" },
        ...(replace ? [{ generation: second, strategy: "ifIdle" }] : []),
        ...(decision === "identityRace" ? [{ generation: first, strategy: "ifIdle" }] : []),
        { generation: replace ? second : first, strategy: "cancel" },
      ],
    );
    owner.assertOwned(client);
    for (const change of [
      { generation: randomUUID() },
      { hello: { ...client.hello, pid: original.pid } },
      { hello: { ...client.hello, appRunId: randomUUID() } },
    ])
      assert.throws(() => owner.assertOwned({ ...client, ...change }), {
        code: "HOST_IDENTITY_CHANGED",
      });
  });
}

test("SIGKILL of the owning Main closes the only writer and releases Host leases", async (t) => {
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
  await waitFor(() => !alive(original.pid), "orphaned Host survived Main");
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

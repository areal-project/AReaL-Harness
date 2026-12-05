"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash, randomUUID } = require("node:crypto");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const run = promisify(execFile);
const fs = require("node:fs/promises");
const { createServer } = require("node:http");
const { join, dirname, resolve } = require("node:path");
const { HostClient } = require("../packages/client/node/host-client.cjs");
const {
  ensureDesktopHost,
  publishDesktopSnapshot,
} = require("../packages/client/node/desktop-upgrade.cjs");
const { GuiSourceSession } = require("../packages/client/node/gui-source.cjs");
const { trackedMkdtemp } = require("./support/host-cleanup.cjs");
const hash = (value) => createHash("sha256").update(value).digest("hex");
const coreBin = "Contents/Resources/areal-core/bin/areal";
async function put(file, bytes) {
  await fs.mkdir(dirname(file), { recursive: true });
  await fs.writeFile(file, bytes);
}
async function copy(src, dest) {
  await fs.mkdir(dirname(dest), { recursive: true });
  await fs.copyFile(src, dest, fs.constants.COPYFILE_FICLONE);
}
function plist(id, exe, type) {
  return `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundleExecutable</key><string>${exe}</string><key>CFBundlePackageType</key><string>${type}</string><key>CFBundleVersion</key><string>1</string></dict></plist>`;
}
// 外层只签自建夹具；每次调用生成新的源包，生产发布路径完全使用真实 CLI。
async function buildFixture(root, build, binary, webBuild = build) {
  const app = join(root, build, "AReaL Harness GUI.app"),
    contents = join(app, "Contents"),
    r = join(contents, "Resources");
  await copy("/usr/bin/true", join(contents, "MacOS/AReaL Harness GUI"));
  await put(
    join(contents, "Info.plist"),
    plist("org.areal.harness.gui", "AReaL Harness GUI", "APPL"),
  );
  const fw = join(contents, "Frameworks/Electron Framework.framework"),
    v = join(fw, "Versions/A");
  await copy("/usr/bin/true", join(v, "Electron Framework"));
  await put(
    join(v, "Resources/Info.plist"),
    plist("org.example.fixture.framework", "Electron Framework", "FMWK"),
  );
  await fs.symlink("A", join(fw, "Versions/Current"));
  for (const item of ["Resources", "Electron Framework"])
    await fs.symlink("Versions/Current/" + item, join(fw, item));
  await run("/usr/bin/codesign", ["--force", "--sign", "-", fw]);
  const files = {};
  for (const [path, src] of Object.entries({
    "bin/areal": binary,
    "libexec/areal/areal-runtime": join(dirname(binary), "areal-runtime"),
    "libexec/areal/areal-runtime-fs": join(dirname(binary), "areal-runtime-fs"),
    "libexec/areal/shells/bash": "/bin/bash",
    "libexec/areal/shells/sh": "/bin/sh",
  })) {
    const dst = join(r, "areal-core", path);
    await copy(src, dst);
    files[path] = hash(await fs.readFile(dst));
  }
  const version = (await run(binary, ["--version"])).stdout.trim();
  await put(
    join(r, "areal-core/manifest.json"),
    JSON.stringify({ productVersion: version, files }),
  );
  const members = [];
  for (const path of ["src/host-runner.mjs", "node_modules/ws/package.json"]) {
    await put(join(r, "areal-relay", path), "{}");
    members.push({ path, sha256: hash("{}") });
  }
  await put(join(r, "areal-relay/bundle.json"), JSON.stringify({ version: "1", files: members }));
  await put(join(r, "areal-gui/remote.html"), webBuild);
  await put(join(r, "areal-gui/remote-sw.js"), "{}");
  await put(
    join(r, "areal-gui/remote-assets.json"),
    JSON.stringify({
      schema: 1,
      entry: "remote.html",
      assets: [{ path: "remote.html", mime: "text/html", sha256: hash(webBuild) }],
      worker: { path: "remote-sw.js", mime: "text/javascript", sha256: hash("{}") },
    }),
  );
  await put(join(r, "app.asar"), build);
  await put(
    join(r, "desktop-build.json"),
    JSON.stringify({ version: 1, identity: hash(build), files: { "app.asar": hash(build) } }),
  );
  await run("/usr/bin/codesign", ["--force", "--sign", "-", app]);
  return app;
}
async function until(read, why) {
  const deadline = Date.now() + 60000;
  for (;;) {
    const value = await read();
    if (value) return value;
    assert.ok(Date.now() < deadline, why);
    await new Promise((r) => setTimeout(r, 100));
  }
}
test(
  "signed snapshots keep the old Host usable and complete a headless handoff",
  { skip: process.platform !== "darwin", timeout: 180000 },
  async (t) => {
    const { connect } = await import("../../../examples/desktop-api/client.mjs");
    const root = await fs.realpath(await trackedMkdtemp("/tmp/ah-signed-")),
      home = join(root, "host"),
      user = join(root, "user");
    const binary = resolve(
      process.env.AREAL_CORE_BIN || join(__dirname, "../../../target/debug/areal"),
    );
    const client = new HostClient();
    const read = async (name) => JSON.parse(await fs.readFile(join(home, "host", name)));
    let held, core, pid;
    const model = createServer(async (req, res) => {
      for await (const chunk of req) {
        void chunk;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      if (held) {
        res.end(
          'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        );
        return;
      }
      held = res;
      res.write(
        'data: {"choices":[{"index":0,"delta":{"content":"held"},"finish_reason":null}]}\n\n',
      );
    });
    await new Promise((r) => model.listen(0, "127.0.0.1", r));
    t.after(async () => {
      held?.end();
      model.closeAllConnections();
      model.close();
      core?.socket.close();
      client.close();
      if (pid) {
        try {
          await client.connect(home);
          await client.stop(randomUUID(), client.generation, "cancel");
        } finally {
          client.close();
        }
        await until(
          async () => !(await fs.stat(join(home, "host/host.json")).catch(() => null)),
          "fixture Host exit",
        );
      }
      await fs.rm(root, { recursive: true, force: true });
    });
    await fs.mkdir(user);
    const config = join(user, "config.toml");
    await fs.writeFile(
      config,
      `schema_version=1\n[model]\ncatalog_version=1\nprovider="fixture"\nname="fixture"\n[model.providers.fixture]\nprotocol="chat-completions"\nendpoint="http://127.0.0.1:${model.address().port}/v1/chat/completions"\nmodels=[{id="fixture",enabled=true}]\n`,
      { mode: 0o600 },
    );
    const a = await buildFixture(root, "A", binary),
      b = await buildFixture(root, "B", binary);
    const A = await publishDesktopSnapshot(home, join(a, coreBin));
    assert.deepEqual(await publishDesktopSnapshot(home, join(a, coreBin)), A);
    const cold = await ensureDesktopHost(client, { home, ...A });
    await cold();
    assert.equal(cold.runningBinary, A.binary);
    pid = client.identity.pid;
    const generation = client.generation;
    const guiOnly = await buildFixture(root, "desktop-only", binary, "A");
    const gui = await publishDesktopSnapshot(home, join(guiOnly, coreBin));
    assert.notEqual(gui.binary, A.binary);
    assert.equal(gui.buildIdentity, A.buildIdentity);
    const attach = await ensureDesktopHost(client, { home, ...gui });
    await attach();
    assert.equal(client.generation, generation);
    assert.equal(attach.runningBinary, A.binary);
    async function project(prefix) {
      const id = prefix + randomUUID().slice(prefix.length),
        workspace = join(root, id),
        data = join(root, "data-" + id),
        scratch = join(root, "scratch-" + id);
      await fs.mkdir(workspace);
      await fs.mkdir(scratch);
      await client.registerProject(randomUUID(), {
        projectId: id,
        workspace,
        dataDir: data,
        source: { kind: "cli" },
        defaultBinding: true,
      });
      const args = {
        workspace,
        cwd: workspace,
        configHome: user,
        homedir: user,
        configPath: config,
        environment: { PATH: process.env.PATH, NO_PROXY: "localhost,127.0.0.1" },
        credentialNames: [],
        options: {
          workspace,
          data_dir: data,
          scratch,
          allow_write: true,
          allow_network: false,
          allow_concurrent_writes: false,
          read_only_path: [],
          task_credential_command: [],
          no_deployment_mcp: false,
          sandbox_profile: "native",
        },
      };
      const start = await client.ensureProject(randomUUID(), id, args);
      return { id, args, workspace, ...start };
    }
    const source = new GuiSourceSession({
      binary: A.binary,
      home,
      source: {
        profile: join(root, "profile"),
        coreHome: join(root, "gui-core"),
        legacyServiceHome: home,
      },
      singletonHeld: true,
    });
    await source.publish({ deferCredentials: true });
    source.close();
    // 把竞态发送的项目放在第一个停止目标，覆盖尚未停止其他项目的安全拒绝分支。
    const first = await project("0000");
    core = await connect(first.service.endpoint, first.service.authFile);
    const { thread } = await core.call("areal/thread/start", {
      requestId: randomUUID(),
      cwd: first.workspace,
    });
    const due = Math.floor(Date.now() / 1000) + 86400;
    const scheduled = await core.call("areal/task/create", {
      requestId: randomUUID(),
      mode: "scheduled",
      objective: "future appointment",
      threadId: thread.id,
      schedule: { at: due },
    });
    await core.call("areal/turn/start", {
      requestId: randomUUID(),
      threadId: thread.id,
      input: [{ type: "text", text: "hold" }],
    });
    await until(() => held, "model must receive the active turn");
    const B = await publishDesktopSnapshot(home, join(b, coreBin));
    const snapshotId = B.binary.split("/bundles/")[1].split("/")[0];
    await client.request("host.handoffWait", { hostId: client.hostId, generation, snapshotId });
    const waiting = (await read("desktop-upgrade.json")).active;
    assert.equal(waiting.phase, "waitingForIdle");
    assert.equal(waiting.stopRequestId, null);
    await fs.rename(a, join(root, "removed.app"));
    const slot = {
      kind: "providerCredential",
      sourceId: source.sourceId,
      reference: "AREAL_CREDENTIAL_FIXTURE",
    };
    const metadata = join(home, "host/vault-slots", hash(JSON.stringify(slot)) + ".json");
    await fs.mkdir(dirname(metadata), { mode: 0o700, recursive: true });
    await fs.writeFile(
      metadata,
      JSON.stringify({ slot, revision: 1, entryId: randomUUID(), receipt: null }),
      { mode: 0o600 },
    );
    await assert.rejects(
      client.request("vault.read", { slot, interactionAllowed: false }),
      (e) => e.code === "storageMissing",
    );
    const second = await project("ffff");
    assert.equal(
      (
        await client.stopProject(
          randomUUID(),
          second.id,
          second.service.generation,
          "ifIdle",
          false,
        )
      ).state,
      "completed",
    );
    assert.notEqual(
      (await client.ensureProject(randomUUID(), second.id, second.args)).service.generation,
      second.service.generation,
    );
    await core.close();
    client.close();
    // 独立发送者在原 stop 派发后尝试一次，断连后只按同一请求查 Core 回执。
    const draft = {
      requestId: randomUUID(),
      threadId: thread.id,
      input: [{ type: "text", text: "concurrent message" }],
    };
    const watchController = new AbortController();
    t.after(() => watchController.abort());
    const stops = fs.watch(join(home, "host"), { signal: watchController.signal });
    const racing = (async () => {
      for await (const event of stops) {
        if (event.filename !== "desktop-upgrade.json") continue;
        const active = (await read("desktop-upgrade.json")).active;
        if (active?.phase !== "stopping" || !active.stopRequestId) continue;
        let sender;
        try {
          sender = await connect(first.service.endpoint, first.service.authFile);
          await sender.call("areal/turn/start", draft);
          return true;
        } catch {
          return false;
        } finally {
          sender?.socket.close();
        }
      }
    })().catch((error) => {
      if (error.name === "AbortError") return false;
      throw error;
    });
    held.end(
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    );
    const settled = await until(async () => {
      const l = await read("desktop-upgrade.json");
      assert.ok(!l.active?.failure, l.active?.failure);
      return !l.active && l.attached?.handoffId === waiting.requestId && l;
    }, "successor must settle with all frontends gone");
    await client.connect(home);
    assert.notEqual(client.generation, generation);
    assert.equal(client.identity.pid, pid);
    assert.equal(client.hello.backendIdentity, B.buildIdentity);
    assert.equal(settled.attached.generation, client.generation);
    assert.equal(settled.attached.settledHandoff.generation, generation);
    const reattach = await ensureDesktopHost(client, { home, ...B });
    await reattach();
    assert.equal((await read("desktop-upgrade.json")).attached.handoffId, waiting.requestId);
    const acceptedReply = await racing;
    const resumed = await client.ensureProject(randomUUID(), first.id, first.args);
    core = await connect(resumed.service.endpoint, resumed.service.authFile);
    const original = await core.call("areal/request/read", {
      requestId: draft.requestId,
      threadId: thread.id,
    });
    const admitted = original.data.filter(
      (r) => r.method === "areal/turn/start" && r.requestId === draft.requestId,
    );
    assert.ok(admitted.length <= 1);
    if (acceptedReply) assert.equal(admitted.length, 1);
    const restored = await core.call("areal/task/read", { taskId: scheduled.id });
    assert.equal(restored.nextRunAt, due);
    await core.close();
    assert.equal(await fs.stat(A.binary).catch(() => null), null);
    const retired = client.generation;
    await client.stop(randomUUID(), retired, "ifIdle");
    client.close();
    await until(
      async () => !(await fs.stat(join(home, "host/host.json")).catch(() => null)),
      "stop before CLI bypass check",
    );
    await client.connectOrStart(home, binary, { waitForLock: true });
    pid = client.identity.pid;
    assert.equal(client.hello.backendIdentity, B.buildIdentity);
    assert.notEqual(client.generation, retired);
  },
);

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { connect } from "../../../examples/desktop-api/client.mjs";
import { respondToSessionName } from "../../../scripts/model-fixture.mjs";
import { publishDesktopSnapshot } from "../packages/client/node/desktop-upgrade.cjs";
import { GuiSourceSession } from "../packages/client/node/gui-source.cjs";
import { HostClient } from "../packages/client/node/host-client.cjs";
import { until } from "./support/desktop-fixture.mjs";
import { trackedMkdtemp } from "./support/host-cleanup.cjs";

const run = promisify(execFile);
const require = createRequire(new URL("../app/package.json", import.meta.url));
const { _electron: electron } = require("playwright-core");
const [
  oldApp = process.env.AREAL_TEST_PREVIOUS_PACKAGE,
  nextApp = process.env.AREAL_TEST_PACKAGE,
  ...extra
] = process.argv.slice(2);
assert(
  process.platform === "darwin" && oldApp && nextApp && !extra.length,
  "Usage on macOS: pnpm run test:signed-package-handoff <old.app> <new.app>",
);
const coreBin = "Contents/Resources/areal-core/bin/areal";
const reference = "AREAL_CREDENTIAL_HANDOFF_TEST";
const probe = randomUUID();
const root = await realpath(await trackedMkdtemp("/tmp/ah-pkg-"));
const home = join(root, "host"),
  user = join(root, "user"),
  config = join(home, "config.toml");
const source = {
  profile: join(root, "profile"),
  coreHome: join(root, "core"),
  legacyServiceHome: home,
};
const installed = join(root, "AReaL Harness GUI.app");
const client = new HostClient();
const ledger = async () =>
  JSON.parse(await readFile(join(home, "host/desktop-upgrade.json"), "utf8"));
const evidence = { reached: [], inputs: [] };
const mark = (step) => {
  evidence.reached.push(step);
  console.log(step);
};
let failure,
  desktop,
  core,
  held,
  slot,
  hostProcess,
  wroteVault = false;
const model = createServer(async (req, res) => {
  try {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (respondToSessionName(JSON.parse(raw), res)) return;
    if (req.headers.authorization !== `Bearer ${probe}`) {
      res.writeHead(401).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write('data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":null}]}\n\n');
    if (!held) held = res;
    else finish(res);
  } catch (error) {
    res.destroy(error);
  }
});
function finish(response) {
  response.end(
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
  );
}
async function stage(app, path) {
  await run("/usr/bin/ditto", [resolve(app), path]);
  const requirement =
    '=anchor apple generic and identifier "org.areal.harness.gui" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists';
  await run("/usr/bin/codesign", ["--verify", "--deep", "--strict", "-R", requirement, path]);
  const { stderr } = await run("/usr/bin/codesign", ["-d", "--verbose=4", path]);
  const cdHash = /^CDHash=(\w+)$/m.exec(stderr)?.[1];
  const team = /^TeamIdentifier=(\w+)$/m.exec(stderr)?.[1];
  assert(cdHash && team, "Developer ID signature identity required");
  const manifest = JSON.parse(
    await readFile(join(path, "Contents/Resources/areal-core/manifest.json"), "utf8"),
  );
  evidence.inputs.push({
    path: resolve(app),
    cdHash,
    team,
    revision: manifest.sourceRevision,
    coreDigest: manifest.files["bin/areal"],
  });
}
async function newProject() {
  const id = randomUUID(),
    workspace = join(root, id),
    data = join(root, `data-${id}`),
    scratch = join(root, `scratch-${id}`);
  await mkdir(workspace);
  await mkdir(scratch);
  await client.registerProject(randomUUID(), {
    projectId: id,
    workspace,
    dataDir: data,
    source: { kind: "cli" },
    defaultBinding: true,
  });
  const { service } = await client.ensureProject(randomUUID(), id, {
    workspace,
    cwd: workspace,
    configHome: home,
    homedir: user,
    configPath: config,
    environment: { PATH: process.env.PATH, NO_PROXY: "127.0.0.1,localhost" },
    credentialNames: [reference],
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
  });
  assert(service?.generation, "new project must start its Core");
  return { id, workspace, service };
}
async function readProbe(interactionAllowed) {
  const result = await client.vaultRead(slot, { interactionAllowed });
  // 避免断言框架将凭据值写入失败日志。
  assert(
    result.revision === 1 && result.value === probe,
    "vault read must return original probe at revision 1",
  );
}
try {
  await stage(oldApp, installed);
  const incoming = join(root, "incoming.app");
  await stage(nextApp, incoming);
  assert.equal(evidence.inputs[0].team, evidence.inputs[1].team);
  assert.notEqual(
    evidence.inputs[0].cdHash,
    evidence.inputs[1].cdHash,
    "two distinct signed builds required",
  );
  await mkdir(home, { mode: 0o700 });
  await mkdir(user);
  await new Promise((done) => model.listen(0, "127.0.0.1", done));
  await writeFile(
    config,
    `schema_version=1\n[model]\ncatalog_version=1\nprovider="fixture"\nname="fixture"\n[model.providers.fixture]\napi_key_env="${reference}"\nprotocol="chat-completions"\nendpoint="http://127.0.0.1:${model.address().port}/v1/chat/completions"\nmodels=[{id="fixture",enabled=true}]\n`,
    { mode: 0o600 },
  );
  const a = await publishDesktopSnapshot(home, join(installed, coreBin));
  hostProcess = spawn(a.binary, ["host", "run"], {
    env: {
      // Security.framework 使用当前登录用户的钥匙串，产品状态仍全部定向到临时目录。
      HOME: process.env.HOME,
      PATH: process.env.PATH,
      TMPDIR: root,
      AREAL_HARNESS_HOME: home,
      AREAL_HARNESS_SERVICE_HOME: home,
    },
    stdio: "ignore",
  });
  let launchError;
  hostProcess.on("error", (error) => {
    launchError = error;
  });
  await until(async () => {
    if (launchError) throw launchError;
    assert(hostProcess.exitCode === null && !hostProcess.signalCode, "A exited before discovery");
    try {
      await client.connect(home);
      return true;
    } catch {
      client.close();
      return false;
    }
  }, "discover A in its isolated home");
  assert.equal(client.identity.pid, hostProcess.pid);
  const oldGeneration = client.generation;
  assert.equal(client.hello.backendIdentity, a.buildIdentity);
  const owner = new GuiSourceSession({ binary: a.binary, home, source, singletonHeld: true });
  try {
    await owner.publish({ deferCredentials: true });
    slot = { kind: "providerCredential", sourceId: owner.sourceId, reference };
  } finally {
    owner.close();
  }
  wroteVault = true;
  await client.vaultReplace(randomUUID(), slot, 0, probe);
  await readProbe(true);
  mark("A read the stored credential before replacement");
  const active = await newProject();
  core = await connect(active.service.endpoint, active.service.authFile);
  const { thread } = await core.call("areal/thread/start", {
    requestId: randomUUID(),
    cwd: active.workspace,
  });
  const { turn } = await core.call("areal/turn/start", {
    requestId: randomUUID(),
    threadId: thread.id,
    input: [{ type: "text", text: "hold" }],
  });
  await until(() => held !== undefined, "authenticated model turn on A");
  await rename(installed, join(root, "retired.app"));
  await rename(incoming, installed);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !/^(AREAL_|OPENAI_|ANTHROPIC_|ELECTRON_|NODE_OPTIONS$)/.test(k),
    ),
  );
  Object.assign(env, {
    AREAL_CORE_CONFIG: config,
    AREAL_CORE_USER_HOME: user,
    AREAL_GUI_USER_DATA: source.profile,
    AREAL_CORE_HOME: source.coreHome,
    AREAL_HARNESS_HOME: home,
    AREAL_HARNESS_SERVICE_HOME: home,
  });
  desktop = await electron.launch({
    executablePath: join(installed, "Contents/MacOS/AReaL Harness GUI"),
    args: ["-ApplePersistenceIgnoreState", "YES"],
    env,
    timeout: 60000,
  });
  const waiting = await until(async () => {
    const { active } = await ledger();
    return active?.phase === "waitingForIdle" && active;
  }, "B GUI must register waitingForIdle");
  assert.equal(waiting.originalGeneration, oldGeneration);
  assert.notEqual(waiting.targetIdentity, a.buildIdentity);
  assert.equal(waiting.targetDigest, evidence.inputs[1].coreDigest);
  // 非交互 provider 读取按代际和 revision 缓存；在旧 Host 上强制走一次实际解密。
  await readProbe(true);
  const second = await newProject();
  const stopped = await client.stopProject(
    randomUUID(),
    second.id,
    second.service.generation,
    "ifIdle",
    false,
  );
  assert.equal(stopped.state, "completed");
  const woken = await client.ensureProject(randomUUID(), second.id);
  assert(woken.service?.generation && woken.service.generation !== second.service.generation);
  mark("A read the credential, created a project and woke its stopped Core after replacement");
  const child = desktop.process();
  await desktop.evaluate(({ app, dialog }) => {
    dialog.showMessageBox = async (...args) => {
      const options = args.at(-1);
      if (options.buttons?.length !== 3 || options.defaultId !== 0 || options.cancelId !== 2)
        throw new Error("unexpected quit prompt");
      return { response: 0 };
    };
    app.quit();
  });
  await until(() => child.exitCode !== null || child.signalCode !== null, "B GUI exit");
  assert.equal(child.exitCode, 0);
  desktop = null;
  const afterQuit = (await ledger()).active;
  assert.equal(afterQuit?.requestId, waiting.requestId);
  assert.equal(afterQuit.phase, "waitingForIdle");
  assert(!held.destroyed, "GUI exit must preserve the running turn");
  await core.close();
  core = null;
  client.close();
  finish(held);
  const attached = await until(
    async () => {
      const state = await ledger();
      assert(!state.active?.failure, state.active?.failure);
      return !state.active && state.attached?.handoffId === waiting.requestId && state.attached;
    },
    "original handoff must settle with GUI closed",
    { timeout: 90000 },
  );
  await client.connect(home);
  assert.equal(attached.generation, client.generation);
  assert.equal(attached.settledHandoff.generation, oldGeneration);
  assert.notEqual(client.generation, oldGeneration);
  assert.equal(client.hello.backendIdentity, waiting.targetIdentity);
  await readProbe(false);
  const resumed = await client.ensureProject(randomUUID(), active.id);
  core = await connect(resumed.service.endpoint, resumed.service.authFile);
  const history = await core.call("thread/read", { threadId: thread.id, includeTurns: true });
  assert.equal(history.thread.turns.find((entry) => entry.id === turn.id)?.status, "completed");
  await core.close();
  core = null;
  Object.assign(evidence, {
    turnId: turn.id,
    handoffId: waiting.requestId,
    oldGeneration,
    newGeneration: client.generation,
    oldBackend: a.buildIdentity,
    newBackend: client.hello.backendIdentity,
  });
  mark(
    "B settled the original handoff without a GUI and read the same credential noninteractively",
  );
} catch (error) {
  failure = error;
} finally {
  held?.end();
  model.closeAllConnections();
  model.close();
  core?.socket.close();
  client.close();
  const errors = [];
  async function clean(action) {
    try {
      await action();
    } catch (error) {
      errors.push(error);
    }
  }
  if (desktop)
    await clean(async () => {
      const child = desktop.process();
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await until(() => child.exitCode !== null || child.signalCode !== null, "test GUI cleanup");
      }
    });
  if (hostProcess?.pid)
    await clean(async () => {
      const exited = () => hostProcess.exitCode !== null || hostProcess.signalCode !== null;
      if (exited()) return;
      try {
        await client.connect(home);
        assert.equal(client.identity.pid, hostProcess.pid, "cleanup must target our Host");
        await client.stop(randomUUID(), client.generation, "cancel");
        await until(exited, "isolated Host exit");
      } finally {
        client.close();
        if (!exited()) {
          hostProcess.kill("SIGTERM");
          await until(exited, "owned Host cleanup");
        }
      }
    });
  if (wroteVault)
    await clean(async () => {
      const service = "org.areal.credential.v1." + createHash("sha256").update(home).digest("hex");
      await run("/usr/bin/security", [
        "delete-generic-password",
        "-s",
        service,
        "-a",
        "master",
      ]).catch((err) => {
        if (err.code !== 44) throw err;
      });
    });
  if (!errors.length) await clean(() => rm(root, { recursive: true, force: true }));
  if (errors.length) evidence.retainedRoot = root;
  evidence.cleanup = errors.length ? errors.map((err) => err.message) : "completed";
  console.log(JSON.stringify(evidence));
  if (!failure && errors.length)
    failure = new AggregateError(errors, "package acceptance cleanup failed");
}
if (failure) throw failure;

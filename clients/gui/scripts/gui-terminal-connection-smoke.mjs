import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { connect } from "../../../examples/desktop-api/client.mjs";
import { stopAndAssertFixtureHost } from "./application-cleanup.mjs";

const { HostClient } = createRequire(new URL("../app/package.json", import.meta.url))(
  "@areal/client/node",
);
const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const binary = join(
  process.env.AREAL_TEST_BIN_DIR ?? join(repository, ".local/shared-host-bin"),
  "areal",
);
const root = await realpath(await mkdtemp("/tmp/ah-terminal-"));
const home = join(root, "host");
const workspace = join(root, "workspace");
const user = join(root, "user");
const scratch = join(root, "scratch");
const projectAlias = "aaaaaaaaaaaaaaaaaaaaaaaa";
const nativeSource = {
  profile: join(root, "profile"),
  coreHome: join(root, "core"),
  legacyServiceHome: join(root, "services"),
};
const dataDir = join(nativeSource.coreHome, projectAlias, "state");
const fixtureEnv = {
  PATH: process.env.PATH,
  HOME: user,
  AREAL_HARNESS_HOME: user,
  AREAL_HARNESS_SERVICE_HOME: home,
  AREAL_CORE_HOME: nativeSource.coreHome,
  AREAL_GUI_USER_DATA: nativeSource.profile,
};
for (const path of [home, workspace, user, scratch]) await mkdir(path, { mode: 0o700 });
const deployment = join(root, "deployment.json");
const config = join(user, "terminal-config.toml");
await writeFile(
  config,
  'schema_version=1\n[model]\nprovider="fixture"\nname="fixture"\n[model.providers.fixture]\nprotocol="chat-completions"\nendpoint="http://127.0.0.1:9/v1/chat/completions"\n',
);
await writeFile(
  deployment,
  JSON.stringify({
    profiles: [
      {
        id: "terminal",
        revision: "v1",
        displayName: "Terminal",
        instructions: "",
        allowThreadProcesses: true,
        allowConnectionProcesses: true,
      },
      {
        id: "legacy",
        revision: "v1",
        displayName: "Legacy",
        instructions: "",
        allowThreadProcesses: true,
      },
    ],
  }),
);
const host = new HostClient();
const owners = [];
const checks = [];
let observer;
let independent;
let service;
let stop;
for (const key of Object.keys(process.env)) {
  if (/^(AREAL_|OPENAI_|ANTHROPIC_)/.test(key) || key === "ELECTRON_RUN_AS_NODE")
    delete process.env[key];
}
Object.assign(process.env, fixtureEnv);

function stopHost() {
  return (stop ??= stopAndAssertFixtureHost(binary, fixtureEnv, root));
}

async function until(check, message) {
  const deadline = Date.now() + 20000;
  for (;;) {
    const result = await check();
    if (result) return result;
    assert.ok(Date.now() < deadline, message);
    await new Promise((done) => setTimeout(done, 30));
  }
}

async function importTerminalSource() {
  for (const path of Object.values(nativeSource))
    await mkdir(path, { recursive: true, mode: 0o700 });
  await writeFile(
    join(nativeSource.coreHome, "projects.json"),
    JSON.stringify([{ id: projectAlias, root: workspace }]),
    { mode: 0o600 },
  );
  const setup = new HostClient();
  try {
    await setup.connect(home);
    await setup.attachSource(nativeSource);
    const result = await setup.importSource(randomUUID(), nativeSource);
    assert.equal(result.kind, "ready");
    assert.equal(result.receipt.bindings[0].projectId, "terminal-project");
    return (await setup.sourceState(nativeSource)).sourceId;
  } finally {
    setup.close();
  }
}

const clientInstanceId = randomUUID();
function terminalOwner(sourceId, windowEpoch) {
  const options = {
    binary,
    home: nativeSource.coreHome,
    guiProfile: nativeSource.profile,
    hostHome: home,
    harnessHome: nativeSource.legacyServiceHome,
    userHome: user,
    configHome: user,
    config,
  };

  const source = `
    const {createNativeHostTransport}=require(process.argv[1]);
    const config=JSON.parse(process.argv[2]);
    const local=require("node:module").createRequire(process.argv[1]);
    const {HostClient}=local("@areal/client/node");
    const {randomUUID}=require("node:crypto");
    const client=new HostClient({desktopCore:true});
    const identity={clientInstanceId:config.clientInstanceId,windowEpoch:config.windowEpoch};
    const ready=createNativeHostTransport({
      home:config.home,
      sourceId:config.sourceId,
      launch:config.options,
      onCallback:()=>Promise.reject(new Error("No browser owner")),
      onEvent:()=>{},
      onClosed:()=>{},
    }).then(async transport=>{
      await client.connect(config.home);
      const origin="areal-ui://app",expectedGeneration=client.generation;
      const {ticket,websocketUrl}=await client.request("web.ticket",{origin,expectedGeneration,profile:config.options.guiProfile,...identity});
      const socket=new (local("ws"))(websocketUrl,{origin});
      await require("node:events").once(socket,"open");
      const pending=new Map();
      socket.on("message",raw=>{const frame=JSON.parse(raw); const callback=pending.get(frame.id); if(callback){pending.delete(frame.id); callback(frame)}});
      const call=(method,params)=>new Promise((resolve,reject)=>{
        const id=randomUUID();pending.set(id,({result,error})=>error?reject(Object.assign(new Error(error.message),error)):resolve(result));
        socket.send(JSON.stringify({version:1,id,method,params,...(method==="manage.command"?{commandId:randomUUID()}:{})}));
      });
      await call("hello",{protocolVersions:[1],capabilities:["gui-read-v1","gui-write-v1"],ticket,expectedGeneration});
      return {transport,call,expectedGeneration};
    }).catch(error=>({error}));
    process.on("message", async ({id, request}) => {
      try {
        const {transport,call,error,expectedGeneration}=await ready;
        if (error) throw error;
        if (request === "close") {
          const receipt=await client.request("desktop.core.terminals.settle",{...identity,expectedGeneration});
          if(!receipt.cleanupConfirmed || receipt.windowEpoch!==identity.windowEpoch || receipt.clientInstanceId!==identity.clientInstanceId)throw new Error("cleanup unconfirmed");
          transport.close();
          process.send({id, result: true}, () => process.exit(0));
          return;
        }
        const read=["processSubmission","processes","process","processOutput","processWait"].includes(request.operation);
        const reply=await call(read?"manage.read":"manage.command",{...request,projectId:config.projectAlias,guiOwned:true});
        if(!read && (!reply.receipt || reply.submissionUnknown)) throw new Error(request.operation+" submission unconfirmed");
        const result=read?reply:reply.receipt;
        process.send({id,result});
      }
      catch (error) { process.send({id, error: {message: error.message, code: error.code}}); }
    });
  `;
  const child = spawn(
    process.execPath,
    [
      "-e",
      source,
      join(repository, "clients/gui/app/src/core/generated/native-host-transport.cjs"),
      JSON.stringify({ sourceId, home, options, projectAlias, clientInstanceId, windowEpoch }),
    ],
    {
      env: { PATH: process.env.PATH, HOME: user },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  let stderr = "";
  child.stderr.on("data", (bytes) => (stderr += bytes));
  const pending = new Map();
  child.on("message", (message) => {
    const request = pending.get(message.id);
    if (!request) return;
    pending.delete(message.id);
    clearTimeout(request.timer);
    if (message.error)
      request.reject(Object.assign(new Error(message.error.message), message.error));
    else request.resolve(message.result);
  });
  const exited = new Promise((done) =>
    child.once("exit", (code, signal) => done({ code, signal })),
  );
  child.on("exit", () => {
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(new Error(`terminal owner exited: ${stderr}`));
    }
    pending.clear();
  });
  const send = (request) =>
    new Promise((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("terminal owner response timeout; query original receipt"));
      }, 20000);
      pending.set(id, { resolve, reject, timer });
      child.send({ id, request }, (error) => {
        if (!error || !pending.delete(id)) return;
        clearTimeout(timer);
        reject(
          new Error(`Terminal owner IPC failed: ${error.message}\n${stderr}`, { cause: error }),
        );
      });
    });
  const owner = {
    child,
    exited,
    request: (operation, params) => send({ operation, ...params }),
    close: () => send("close"),
  };
  owners.push(owner);
  return owner;
}

try {
  await host.connectOrStart(home, binary);
  await host.registerProject(randomUUID(), {
    projectId: "terminal-project",
    workspace,
    dataDir,
    source: { kind: "cli" },
    defaultBinding: true,
  });
  const sourceId = await importTerminalSource();
  ({ service } = await host.ensureProject(randomUUID(), "terminal-project", {
    workspace,
    cwd: workspace,
    configHome: user,
    configPath: config,
    homedir: user,
    deploymentPath: deployment,
    environment: { PATH: process.env.PATH },
    credentialNames: [],
    options: {
      workspace,
      data_dir: dataDir,
      scratch,
      allow_write: true,
      allow_network: false,
      allow_concurrent_writes: true,
      read_only_path: [],
      task_credential_command: [],
      no_deployment_mcp: false,
      sandbox_profile: "native",
    },
  }));
  observer = await connect(service.endpoint, service.authFile);
  independent = await connect(service.endpoint, service.authFile);
  assert.equal((await observer.call("areal/capabilities")).features.connectionProcesses, true);
  const a = terminalOwner(sourceId, 1);
  const thread = (
    await observer.call("areal/thread/start", {
      requestId: randomUUID(),
      cwd: workspace,
      agentProfile: { id: "terminal", revision: "v1" },
    })
  ).thread.id;
  const legacy = (
    await observer.call("areal/thread/start", {
      requestId: randomUUID(),
      cwd: workspace,
      agentProfile: { id: "legacy", revision: "v1" },
    })
  ).thread.id;
  const request = {
    threadId: thread,
    lifetime: "thread",
    argv: ["/bin/sh"],
    cwd: ".",
    tty: true,
    cols: 80,
    rows: 24,
    timeoutMs: 30000,
  };
  await assert.rejects(
    a.request("processStart", { ...request, threadId: legacy, requestId: randomUUID() }),
    /profile.*connection/i,
  );
  assert.deepEqual((await observer.call("areal/process/list", { threadId: legacy })).data, []);
  checks.push("legacy-profile-does-not-gain-connection-process-permission");

  const originalId = randomUUID();
  const first = await a.request("processStart", { ...request, requestId: originalId });
  const second = await independent.call("areal/process/start", {
    ...request,
    lifetime: "connection",
    requestId: randomUUID(),
  });
  const ordinary = await observer.call("areal/process/start", {
    ...request,
    lifetime: "thread",
    requestId: randomUUID(),
  });
  await a.request("processWrite", {
    threadId: thread,
    id: first.id,
    requestId: randomUUID(),
    dataBase64: Buffer.from("printf connection-terminal-; printf 'ready\\n'\n").toString("base64"),
  });
  await a.request("processResize", {
    threadId: thread,
    id: first.id,
    requestId: randomUUID(),
    cols: 100,
    rows: 30,
  });
  let text = "";
  let cursor;
  await until(async () => {
    const output = await a.request("processOutput", {
      threadId: thread,
      id: first.id,
      ...(cursor ? { after: cursor } : {}),
      maxBytes: 4096,
      waitMs: 1000,
    });
    for (const chunk of output.chunks)
      text += Buffer.from(chunk.dataBase64, "base64").toString("utf8");
    cursor = output.nextCursor;
    return text.includes("connection-terminal-ready");
  }, "terminal receives output on its ticket-bound connection");
  const active = (await observer.call("areal/process/list", { threadId: thread })).data;
  const firstRecord = active.find((process) => process.id === first.id);
  const secondRecord = active.find((process) => process.id === second.id);
  assert.ok(firstRecord.connectionId);
  assert.ok(secondRecord.connectionId);
  assert.notEqual(firstRecord.connectionId, secondRecord.connectionId);
  assert.equal(active.find((process) => process.id === ordinary.id).connectionId, undefined);
  checks.push("host-owned-terminal-leases-start-read-write-resize-real-ptys");

  a.child.kill("SIGKILL");
  assert.equal((await a.exited).signal, "SIGKILL");
  const reclaimed = terminalOwner(sourceId, 1);
  const openReceipt = await reclaimed.request("processSubmission", {
    threadId: thread,
    requestId: originalId,
  });
  assert.equal(openReceipt.result.id, first.id);
  assert.equal(openReceipt.result.closed, false);
  checks.push("ws-reconnect-reclaims-running-terminal");
  reclaimed.child.kill("SIGKILL");
  await reclaimed.exited;
  const graceStart = Date.now();
  await until(async () => {
    const active = await observer.call("areal/process/list", { threadId: thread });
    assert.equal(active.data.find((p) => p.id === first.id).cleanupConfirmed, false);
    return Date.now() - graceStart >= 15000;
  }, "terminal stays alive during grace");
  await until(async () => {
    const processes = (await observer.call("areal/process/list", { threadId: thread })).data;
    return processes.find((process) => process.id === first.id).cleanupConfirmed;
  }, "killed terminal owner releases its Runtime scope");
  const afterKill = (await observer.call("areal/process/list", { threadId: thread })).data;
  assert.equal(afterKill.find((process) => process.id === second.id).cleanupConfirmed, false);
  assert.equal(afterKill.find((process) => process.id === ordinary.id).cleanupConfirmed, false);
  assert.equal((await host.status()).projects[0].service.generation, service.generation);
  checks.push("main-owner-sigkill-cleans-only-its-process-without-stopping-core");

  const b = terminalOwner(sourceId, 2);
  const receipt = await until(async () => {
    const value = await b.request("processSubmission", {
      threadId: thread,
      requestId: originalId,
    });
    return value.confirmed && value;
  }, "successor attachment can observe the original process receipt");
  assert.equal(receipt.confirmed, true);
  assert.equal(receipt.result.id, first.id);
  assert.equal(receipt.result.closed, true);
  checks.push("lost-owner-original-request-recovery-keeps-same-process-identity");
  const successor = await b.request("processStart", { ...request, requestId: randomUUID() });
  const sibling = await b.request("processStart", { ...request, requestId: randomUUID() });
  const before = performance.now();
  await b.close();
  assert.ok(
    performance.now() - before < 1000,
    "concurrent window settlement must finish in under one second",
  );
  assert.equal(
    (await observer.call("areal/process/list", { threadId: thread })).data.find(
      (p) => p.id === sibling.id,
    ).cleanupConfirmed,
    true,
  );
  assert.equal((await b.exited).code, 0);
  await until(async () => {
    const processes = (await observer.call("areal/process/list", { threadId: thread })).data;
    return processes.find((process) => process.id === successor.id).cleanupConfirmed;
  }, "graceful terminal owner disconnect releases its Runtime scope");
  assert.equal(
    (await observer.call("areal/process/list", { threadId: thread })).data.find(
      (process) => process.id === second.id,
    ).cleanupConfirmed,
    false,
  );
  await independent.call("areal/process/terminate", {
    threadId: thread,
    id: second.id,
    requestId: randomUUID(),
  });
  assert.equal(
    (await observer.call("areal/process/list", { threadId: thread })).data.find(
      (process) => process.id === ordinary.id,
    ).cleanupConfirmed,
    false,
  );
  await observer.call("areal/process/terminate", {
    threadId: thread,
    id: ordinary.id,
    requestId: randomUUID(),
  });
  checks.push("graceful-disconnect-preserves-ordinary-thread-resource");
  const stopped = await stopHost();
  checks.push("original-host-stop-receipt-and-process-exits-confirmed");
  const result = {
    root,
    binary,
    binarySha256: createHash("sha256")
      .update(await readFile(binary))
      .digest("hex"),
    checks,
    stopRequestId: stopped.requestId,
    owners: owners.map(({ child }) => ({
      pid: child.pid,
      code: child.exitCode,
      signal: child.signalCode,
    })),
    excluded: ["Electron UI and quit", "real provider", "package"],
  };
  await writeFile(join(root, "result.json"), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
} finally {
  for (const owner of owners) {
    if (owner.child.exitCode === null && owner.child.signalCode === null)
      owner.child.kill("SIGKILL");
    await owner.exited;
  }
  observer?.socket.close();
  independent?.socket.close();
  try {
    if (!stop && host.identity?.pid) await stopHost();
  } finally {
    host.close();
  }
}

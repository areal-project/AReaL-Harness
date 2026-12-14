import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { generateKeyPairSync, sign } from "node:crypto";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { respondToSessionName } from "../../../scripts/model-fixture.mjs";

let browser;
const [binary, runner, appBundle, probeBundle, browserBundle] = process.argv
  .slice(2)
  .map((p) => resolve(p));
assert(probeBundle, "expected areal, headless runner, App bundle and LiveProbe bundle");
const root = await realpath(await mkdtemp("/tmp/nsh-ws-"));
const env = {
  PATH: process.env.PATH,
  HOME: root,
  LANG: "C.UTF-8",
  TMPDIR: join(root, "tmp"),
  AREAL_HARNESS_HOME: join(root, "home"),
  AREAL_HARNESS_SERVICE_HOME: join(root, "registry"),
  AREAL_CORE_HOME: join(root, "core"),
  AREAL_CORE_USER_HOME: root,
  AREAL_GUI_USER_DATA: join(root, "gui"),
  AREAL_SPACES_TEST_ROOT: join(root, "spaces"),
  XDG_CONFIG_HOME: join(root, "config"),
  XDG_CACHE_HOME: join(root, "cache"),
  AREAL_NSH_TICKET_FILE: join(root, "ticket"),
  OTEL_SDK_DISABLED: "true",
  NO_PROXY: "127.0.0.1,localhost",
};
const workspace = join(root, "workspace");
const run = (bin, args) => {
  const result = promisify(execFile)(bin, args, { cwd: workspace, env, timeout: 60000 });
  result.child.stdin.end();
  return result;
};
const cli = async (...args) => JSON.parse((await run(binary, args)).stdout);
async function until(check, label) {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(50);
  }
  throw Error(`Timeout: ${label}`);
}
let approvalCalls = 0,
  interruptCalls = 0,
  probeRequests = 0,
  refreshTicket,
  owner,
  exited,
  generation;
const ownedPids = new Set();
async function recordHostChildren(pid) {
  const { stdout } = await promisify(execFile)("ps", ["-axo", "pid=,ppid="], { env });
  const rows = stdout
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number));
  ownedPids.add(pid);
  for (let size = 0; size !== ownedPids.size;) {
    size = ownedPids.size;
    for (const [child, parent] of rows) if (ownedPids.has(parent)) ownedPids.add(child);
  }
}
function exitedPid(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    if (error.code === "ESRCH") return true;
    throw error;
  }
}
let pageLoads = 0,
  continuity = 0;
const model = createServer(async (req, res) => {
  if (req.url === "/preview") {
    pageLoads++;
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><style>body{height:3000px}button{position:fixed;left:350px;top:275px;width:100px;height:50px}</style>
      <button>Test</button><form><output id="choice">A</output></form>
      <script>choice.value="B"; scrollTo(0,320);
      setInterval(()=>{if(scrollY===320&&choice.value==="B")fetch('/continuity')},250)</script>`);
    return;
  }
  if (req.url === "/continuity") {
    continuity++;
    res.writeHead(204).end();
    return;
  }
  if (req.method === "GET") {
    res.writeHead(404).end();
    return;
  }
  try {
    let text = "";
    for await (const data of req) text += data;
    const body = JSON.parse(text);
    if (respondToSessionName(body, res)) return;
    const lastUser = JSON.stringify(body.messages);
    if (lastUser.includes("NSH interrupt")) {
      interruptCalls++;
      return;
    }
    if (lastUser.includes("NSH approval") && !approvalCalls++) {
      const args = {
        argv: ["/bin/sh", "-c", "echo approved >> approved.txt"],
        cwd: ".",
        timeoutMs: 4000,
      };
      const delta = {
        tool_calls: [
          {
            index: 0,
            id: "approval_fixture",
            type: "function",
            function: { name: "run_command", arguments: JSON.stringify(args) },
          },
        ],
      };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: null }] })}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n`,
      );
      return;
    }
    const probe = lastUser.includes("Probe the stream") && !lastUser.includes("NSH approval");
    if (probe) {
      probeRequests++;
      await refreshTicket();
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const content of probe ? ["stream", " one", " two"] : ["Seed history"]) {
      res.write(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`,
      );
      if (probe) await delay(350);
    }
    res.end(
      'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    );
  } catch {
    res.destroy();
  }
});
try {
  for (const directory of [
    workspace,
    env.TMPDIR,
    env.AREAL_HARNESS_HOME,
    env.AREAL_HARNESS_SERVICE_HOME,
  ])
    await mkdir(directory, { mode: 0o700 });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const config = join(root, "fixture.toml");
  await writeFile(
    config,
    `schema_version=1\n[model]\ncatalog_version=1\nprovider="fixture"\nname="fixture"\n[model.providers.fixture]\nprotocol="chat-completions"\nendpoint="http://127.0.0.1:${model.address().port}/v1/chat/completions"\nmodels=[{id="fixture",enabled=true}]\n`,
  );
  async function startHost() {
    generation = undefined;
    owner = spawn(binary, ["host", "run"], { cwd: root, env, stdio: "ignore" });
    exited = once(owner, "exit");
    await until(async () => {
      const bytes = await readFile(
        join(env.AREAL_HARNESS_SERVICE_HOME, "host/host.json"),
        "utf8",
      ).catch(() => null);
      if (!bytes) return false;
      const identity = JSON.parse(bytes);
      assert.equal(identity.pid, owner.pid);
      generation = identity.generation;
      return true;
    }, "isolated Host descriptor");
  }
  await startHost();
  const seedProject = () =>
    cli(
      "exec",
      "Seed the thread",
      "--output-format",
      "json",
      "--no-session-name",
      "--workspace",
      workspace,
      "--config",
      config,
      "--allow-write",
      "--permissions",
      "ASK_PERMISSIONS",
    );
  const seed = await seedProject();
  assert(seed.session_id);
  console.log("Isolated Host and fixture conversation ready");
  const status = await cli("host", "status", "--json");
  const service = status.projects.find((p) => p.registration.workspace === workspace)?.service;
  assert(service?.hostPid && service.corePid);
  ownedPids.add(service.hostPid);
  ownedPids.add(service.corePid);
  let { origin } = await cli("web", "--json");
  async function auth(method, body) {
    const res = await fetch(`${origin}/host/auth/${method}`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert(res.ok, `Host auth ${method} failed`);
    return res.json();
  }
  async function pair(scope) {
    const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const { x, y } = keys.publicKey.export({ format: "jwk" });
    const publicKey = Buffer.concat([
      Buffer.from([4]),
      Buffer.from(x, "base64url"),
      Buffer.from(y, "base64url"),
    ]).toString("base64url");
    const pairing = await auth("challenge", { publicKey });
    assert.equal(pairing.state, "pending");
    const { deviceId } = await cli("host", "web", "approve", pairing.requestId, "--scope", scope);
    return {
      deviceId,
      async issue() {
        const { hostId, nonce } = await auth("challenge", { publicKey });
        const signature = sign("sha256", Buffer.from(`${hostId}\n${nonce}\n${origin}`), {
          key: keys.privateKey,
          dsaEncoding: "ieee-p1363",
        }).toString("base64url");
        const ticket = await auth("ticket", { publicKey, nonce, signature });
        return { ...ticket, principal: publicKey };
      },
    };
  }
  const submit = await pair("observe,submit");
  refreshTicket = async () => {
    const ticket = await submit.issue();
    await writeFile(join(root, "next-ticket"), JSON.stringify(ticket), { mode: 0o600 });
    await rename(join(root, "next-ticket"), env.AREAL_NSH_TICKET_FILE);
  };
  for (const [bundle, text] of [
    [appBundle, "Seed history"],
    [probeBundle, "Stream applied and original receipt accepted"],
  ]) {
    await refreshTicket();
    const { stdout } = await run(runner, [bundle, text]);
    process.stdout.write(stdout);
  }
  const approve = await pair("observe,approve");
  assert(approve.deviceId && approve.deviceId !== submit.deviceId);
  async function connect(ticket) {
    const ws = new WebSocket(ticket.websocketUrl, { headers: { Origin: ticket.origin } });
    const pending = new Map();
    ws.onmessage = ({ data }) => {
      const frame = JSON.parse(data);
      pending.get(frame.id)?.(frame);
    };
    ws.onclose = () => {
      for (const done of pending.values()) done({ error: { code: "closed" } });
    };
    await once(ws, "open", { signal: AbortSignal.timeout(5000) });
    const call = (method, params, context, commandId) =>
      new Promise((resolve, reject) => {
        if (ws.readyState !== WebSocket.OPEN) return reject(Error(method + " closed"));
        const id = crypto.randomUUID();
        const timeout = setTimeout(() => reject(Error(method + " timeout")), 10000);
        pending.set(id, (frame) => {
          clearTimeout(timeout);
          pending.delete(id);
          if (frame.error) reject(Error(method + " " + frame.error.code));
          else resolve(frame.result);
        });
        ws.send(JSON.stringify({ version: 1, id, method, params, context, commandId }));
      });
    const hello = await call("hello", {
      ticket: ticket.ticket,
      expectedGeneration: ticket.generation,
      protocolVersions: [1],
      capabilities: [
        "gui-read-v1",
        "gui-write-v1",
        "sessionOpenAutoV1",
        "conversationTextAppendV1",
      ],
    });
    return { ws, call, hello };
  }
  const expiring = await submit.issue();
  const first = await connect(await submit.issue());
  const second = await connect(await approve.issue());
  assert.deepEqual(first.hello.scopes, ["observe", "submit"]);
  assert.deepEqual(second.hello.scopes, ["observe", "approve"]);
  const shell = await first.call("shell.subscribe", {});
  const projectId = shell.snapshot.projects.find((p) =>
    p.summaries?.items?.some((item) => item.id === seed.session_id),
  ).projectId;
  const threadId = seed.session_id;
  const open = () =>
    first.call("session.open", { threadId, view: "conversation", mode: "auto" }, { projectId });
  const session = await open();
  const context = {
    projectId,
    serviceGeneration: session.serviceGeneration,
    gatewayGeneration: generation,
    grantRevision: 0,
  };
  const send = (device, text) =>
    device.call(
      "session.send",
      {
        threadId,
        text,
        expectedConfigRevision: session.snapshot.thread.desktop.configuration.revision,
      },
      context,
      crypto.randomUUID(),
    );
  await assert.rejects(
    send(second, "NSH approval"),
    /FORBIDDEN|denied|PERMISSION|METHOD|unauthorized/i,
  );
  const sent = await send(first, "NSH approval");
  assert.equal(sent.admissionState, "accepted");
  let pending;
  await until(async () => {
    const desktop = (await open()).snapshot.thread.desktop;
    pending = desktop.interactions?.find(
      (item) => item.kind === "approval" && item.status === "pending",
    );
    return pending;
  }, "pending approval");
  const target = { threadId, turnId: pending.turnId, interactionId: pending.requestId };
  const detail = await second.call("attention.read", target, {
    projectId,
    serviceGeneration: session.serviceGeneration,
  });
  assert(detail.complete && detail.reviewToken && detail.argumentsDigest);
  const response = {
    ...target,
    decision: "allowOnce",
    argumentsDigest: detail.argumentsDigest,
    reviewToken: detail.reviewToken,
  };
  const respond = (device, id) => device.call("interaction.respond", response, context, id);
  await assert.rejects(
    respond(first, crypto.randomUUID()),
    /FORBIDDEN|denied|PERMISSION|METHOD|unauthorized/i,
  );
  const id = crypto.randomUUID();
  assert.equal((await respond(second, id)).admissionState, "accepted");
  assert.equal((await respond(second, id)).admissionState, "accepted");
  await until(
    async () =>
      approvalCalls >= 2 &&
      (await readFile(join(workspace, "approved.txt"), "utf8").catch(() => "")) === "approved\n",
    "exactly one approved execution",
  );
  const revoked = once(second.ws, "close", { signal: AbortSignal.timeout(6000) });
  const unused = await approve.issue();
  await cli("host", "web", "revoke", approve.deviceId);
  await revoked;
  await assert.rejects(respond(second, crypto.randomUUID()), /closed/);
  await assert.rejects(connect(unused), /closed|auth|ticket/i);
  const interrupted = await send(first, "NSH interrupt");
  await until(() => interruptCalls === 1, "interrupt model");
  assert.equal(
    (
      await first.call(
        "turn.stop",
        { threadId, expectedTurnId: interrupted.turnId },
        context,
        crypto.randomUUID(),
      )
    ).admissionState,
    "accepted",
  );
  first.ws.close();
  assert.equal(await readFile(join(workspace, "approved.txt"), "utf8"), "approved\n");
  console.log(
    "PASS separate grants, denied cross-scope writes, duplicate approval receipt, one tool side effect, revoke, interrupt",
  );
  const marker = join(root, "pair");
  const nativeEnv = { ...env, NSH_PAIR_MARKER: marker };
  delete nativeEnv.AREAL_NSH_TICKET_FILE;
  const native = promisify(execFile)(runner, [appBundle, "Seed history"], {
    cwd: workspace,
    env: nativeEnv,
    timeout: 100000,
  });
  native.child.stdin.end();
  let failure;
  native.catch((error) => {
    failure = error;
  });
  async function markerText() {
    if (failure) throw failure;
    return readFile(marker, "utf8").catch(() => "");
  }
  try {
    await until(markerText, "native pairing");
    await cli("host", "web", "approve", await markerText(), "--scope", "observe,submit");
    await until(async () => (await markerText()) === "connected", "native signature");
    await delay(Math.max(0, expiring.expiresAt - Date.now() + 250));
    await assert.rejects(connect(expiring), /closed|auth|ticket/i);
    console.log("PASS expired unused ticket refused");
    const previous = generation;
    await recordHostChildren(owner.pid);
    assert.equal(
      (await cli("host", "stop", "--expected-generation", previous, "--cancel", "--json")).state,
      "completed",
    );
    await exited;
    await startHost();
    assert.notEqual(generation, previous);
    await seedProject();
    await native;
    assert.equal(owner.exitCode, null);
    console.log(
      "PASS default native P-256 pairing, re-discovery after Host rotation, Host remains alive",
    );
  } finally {
    if (native.child.exitCode === null) native.child.kill();
    await native.catch(() => {});
  }
  if (browserBundle) {
    await recordHostChildren(owner.pid);
    assert.equal(
      (await cli("host", "stop", "--expected-generation", generation, "--cancel", "--json")).state,
      "completed",
    );
    await exited;
    const registration = status.projects.find(
      (p) => p.registration.workspace === workspace,
    ).registration;
    browser = await (
      await import("./browser-provider.mjs")
    ).deploy(binary, env.AREAL_HARNESS_SERVICE_HOME, registration);
    await startHost();
    await browser.ensure(generation);
    ({ origin } = await cli("web", "--json"));
  }
  if (browser) {
    const user = await pair("observe,submit,manage");
    await browser.grant(user.deviceId);
    await writeFile(
      env.AREAL_NSH_TICKET_FILE,
      JSON.stringify({
        ...(await user.issue()),
        fixture: "http://127.0.0.1:" + model.address().port + "/preview",
        projectId: status.projects.find((p) => p.registration.workspace === workspace).registration
          .projectId,
        threadId: seed.session_id,
      }),
      { mode: 0o600 },
    );
    const probe = run(runner, [browserBundle, "Browser verified"]);
    void probe.catch(() => {});
    let revokeAt, beforeReturn;
    const { createInterface } = await import("node:readline");
    try {
      for await (const line of createInterface({ input: probe.child.stdout })) {
        if (line === "Revoke pixels") {
          revokeAt = performance.now();
          await browser.grant(user.deviceId, false);
        }
        if (line === "Pixels cleared") {
          assert(revokeAt);
          beforeReturn = continuity;
          console.log("Grant removal to cleared model (ms)", performance.now() - revokeAt);
          await browser.grant(user.deviceId);
          await writeFile(join(root, "renew"), JSON.stringify(await user.issue()), { mode: 0o600 });
          await rename(join(root, "renew"), env.AREAL_NSH_TICKET_FILE);
        }
      }
      process.stdout.write((await probe).stdout);
      assert.equal(pageLoads, 1);
      assert(continuity > beforeReturn, "form and scroll state lost");
    } finally {
      if (probe.child.exitCode === null) probe.child.kill();
      await probe.catch(() => {});
    }
  }
  assert.equal(probeRequests, 1);
  console.log(
    "PASS ordinary grant, negotiated conversationTextAppendV1, shell snapshot and delta, session snapshot, textAppend projection, dropped send reply, original receipt on fresh connection, one model submission",
  );
} finally {
  try {
    if (owner?.pid && owner.exitCode === null && owner.signalCode === null) {
      await recordHostChildren(owner.pid);
      try {
        if (generation)
          assert.equal(
            (await cli("host", "stop", "--expected-generation", generation, "--cancel", "--json"))
              .state,
            "completed",
          );
        else owner.kill("SIGTERM");
      } finally {
        await until(
          () => owner.exitCode !== null || owner.signalCode !== null,
          "owned Host exit",
        ).catch(() => owner.kill("SIGTERM"));
        await exited;
      }
    }
    await until(() => [...ownedPids].every(exitedPid), "owned Host process tree exit");
  } finally {
    if (browser) assert(await browser.stop());
    model.closeAllConnections();
    if (model.listening) await new Promise((done) => model.close(done));
    await rm(root, { recursive: true, force: true });
  }
  console.log(
    "Cleanup complete: isolated Host, Core and recorded descendants exited, temporary home removed",
  );
}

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

const [binary, runner, appBundle, probeBundle] = process.argv.slice(2).map((p) => resolve(p));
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
let probeRequests = 0,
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
const model = createServer(async (req, res) => {
  try {
    let text = "";
    for await (const data of req) text += data;
    const body = JSON.parse(text);
    if (respondToSessionName(body, res)) return;
    const probe = JSON.stringify(body.messages).includes("Probe the stream");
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
  const seed = await cli(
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
    "YOLO",
  );
  assert(seed.session_id);
  console.log("Isolated Host and fixture conversation ready");
  const status = await cli("host", "status", "--json");
  const service = status.projects.find((p) => p.registration.workspace === workspace)?.service;
  assert(service?.hostPid && service.corePid);
  ownedPids.add(service.hostPid);
  ownedPids.add(service.corePid);
  const { origin } = await cli("web", "--json");
  const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const { x, y } = keys.publicKey.export({ format: "jwk" });
  const publicKey = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(x, "base64url"),
    Buffer.from(y, "base64url"),
  ]).toString("base64url");
  async function auth(method, body) {
    const res = await fetch(`${origin}/host/auth/${method}`, {
      method: "POST",
      headers: { origin, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert(res.ok, `Host auth ${method} failed`);
    return res.json();
  }
  const pairing = await auth("challenge", { publicKey });
  assert.equal(pairing.state, "pending");
  await cli("host", "web", "approve", pairing.requestId, "--scope", "observe,submit");
  refreshTicket = async () => {
    const { hostId, nonce } = await auth("challenge", { publicKey });
    const signature = sign("sha256", Buffer.from(`${hostId}\n${nonce}\n${origin}`), {
      key: keys.privateKey,
      dsaEncoding: "ieee-p1363",
    }).toString("base64url");
    const ticket = await auth("ticket", { publicKey, nonce, signature });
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
    model.closeAllConnections();
    if (model.listening) await new Promise((done) => model.close(done));
    await rm(root, { recursive: true, force: true });
  }
  console.log(
    "Cleanup complete: isolated Host, Core and recorded descendants exited, temporary home removed",
  );
}

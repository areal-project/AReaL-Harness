// 三个场景各用独立 Host、真实项目服务、Core 和本地模型。只有 Vault 场景由 Rust 持锁启动。
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
  makeFixtureDirectoriesWritable,
  readFixtureHost,
} from "../clients/gui/scripts/application-cleanup.mjs";
import { trackedMkdtemp } from "../clients/gui/scripts/support/host-cleanup.cjs";
import { connectProject } from "./core-ws-client.mjs";
import { respondToSessionName } from "./model-fixture.mjs";
import { spawnNative } from "./native-child.mjs";

const [, , fault, base, generation] = process.argv;
const vault = fault === "vault";
assert(["vault", "trajectory", "host"].includes(fault));
const root = vault ? base : await realpath(await trackedMkdtemp("/tmp/af-"));
const binary = await realpath(resolve(process.env.AREAL_TEST_BIN_DIR ?? "target/debug", "areal"));
const home = join(root, "home"),
  workspace = join(root, "project"),
  spool = join(root, "spool");
const config = join(home, "config.toml");
const env = {
  PATH: process.env.PATH,
  HOME: root,
  AREAL_HARNESS_HOME: home,
  AREAL_HARNESS_SERVICE_HOME: home,
  AREAL_CORE_HOME: join(root, "core"),
  AREAL_GUI_USER_DATA: join(root, "gui"),
  NO_PROXY: "127.0.0.1,localhost",
  no_proxy: "127.0.0.1,localhost",
};
async function cli(...args) {
  const child = spawnNative(binary, args, {
    env,
    cwd: workspace,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "",
    err = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  child.stderr.on("data", (chunk) => (err += chunk));
  const timer = setTimeout(() => child.kill("SIGKILL"), 45000);
  const [code] = await once(child, "close").finally(() => clearTimeout(timer));
  assert.equal(code, 0, err);
  return JSON.parse(out);
}
async function until(check, message) {
  const deadline = Date.now() + 30000;
  while (!(await check())) {
    assert(Date.now() < deadline, message);
    await delay(40);
  }
}
const gone = (pid) =>
  until(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch (e) {
      if (e.code !== "ESRCH") throw e;
      return true;
    }
  }, "process still present: " + pid);
const binding = () => readFixtureHost(env);
async function workers() {
  const { stdout } = await promisify(execFile)("/bin/ps", ["-axww", "-o", "pid=,command="], {
    maxBuffer: 8 * 1024 * 1024,
  });
  return stdout.split("\n").flatMap((line) => {
    const match = line.match(/^\s*(\d+)\s+(.+)$/);
    return match && match[2] === binary + " trajectory-worker --spool-dir " + spool
      ? [Number(match[1])]
      : [];
  });
}
let uploads = 0,
  held,
  hanging;
const calls = [],
  authorized = [];
const server = createServer(async (req, res) => {
  const parts = [];
  for await (const chunk of req) parts.push(chunk);
  const data = Buffer.concat(parts);
  if (req.url === "/v1/logs") {
    assert.equal(req.headers["content-type"], "application/x-protobuf");
    assert(data.length > 0);
    if (++uploads === 1) res.writeHead(500).end();
    else hanging = res;
    return;
  }
  const body = JSON.parse(data);
  if (respondToSessionName(body, res)) return;
  if (vault) authorized.push(req.headers.authorization === "Bearer synthetic-b");
  const text = body.messages.findLast(
    (m) =>
      m.role === "user" && !m.content.startsWith("AReaL runtime context (not a user request):"),
  ).content;
  calls.push(text);
  const reply = () =>
    res
      .writeHead(200, { "Content-Type": "text/event-stream" })
      .end(
        'data: {"choices":[{"index":0,"delta":{"content":"fixture reply"},"finish_reason":null}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      );
  if (text === "barrier") held = { res, reply };
  else reply();
});
const stopHost = (owner) =>
  cli("host", "stop", "--json", "--cancel", "--expected-generation", owner.generation);
// 清理步骤相互独立，任何一步失败都不能覆盖触发清理的原始错误。
async function attempt(action) {
  try {
    return await action();
  } catch {}
}
async function killOwned(pid) {
  if (Number.isSafeInteger(pid) && pid > 1) {
    process.kill(pid, "SIGKILL");
    await gone(pid);
  }
}
let client, service, killed, verified;
async function open() {
  service = await cli("service", "ensure", "--json", "--workspace", workspace);
  client = await connectProject(home, { service });
  return binding();
}
const input = (text) => [{ type: "text", text }];
const start = (threadId, text, requestId = randomUUID()) =>
  client.call("areal/turn/start", { threadId, requestId, input: input(text) });
async function complete(turn) {
  const event = await client.waitEvent("turn/completed", (p) => p.turn.id === turn.id);
  assert.equal(event.turn.status, "completed");
}
try {
  await mkdir(workspace);
  await mkdir(home, { recursive: true, mode: 0o700 });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port;
  let settings =
    'schema_version=1\n[model]\nprovider="b"\nname="fixture"\nmax_retries=0\n[model.providers.b]\nprotocol="chat-completions"\nendpoint="' +
    url +
    '/v1/chat/completions"\n';
  if (vault) settings += 'api_key_env="AREAL_CREDENTIAL_b"\n';
  if (fault === "trajectory")
    settings +=
      '[trajectory]\nenabled=true\nendpoint="' +
      url +
      '"\nspool_dir=' +
      JSON.stringify(spool) +
      "\nupload_interval_ms=100\nrequest_timeout_seconds=60\n";
  await writeFile(config, settings);
  const first = await open();
  const {
    thread: { id },
  } = await client.call("areal/thread/start", { requestId: randomUUID(), cwd: workspace });
  await complete((await start(id, "main")).turn);
  if (vault) {
    assert.equal(first.generation, generation);
    const side = await client.call("areal/side/start", {
      sourceThreadId: id,
      requestId: randomUUID(),
      workspaceAccess: "none",
      input: input("side"),
    });
    await until(async () => {
      const { thread } = await client.call("thread/read", {
        threadId: side.thread.id,
        includeTurns: true,
      });
      const turn = thread.turns.find((t) => t.id === side.turn.id);
      if (turn?.status === "inProgress") return false;
      assert.equal(turn?.status, "completed");
      return true;
    }, "Side completion");
    assert.deepEqual(calls, ["main", "side"]);
    assert.deepEqual(authorized, [true, true], "both turns must use slot B");
  } else {
    const requestId = randomUUID();
    const { turn } = await start(id, "barrier", requestId);
    await until(() => held, "model barrier");
    if (fault === "trajectory") {
      await until(() => hanging, "OTLP 500 then hang");
      const files = (await readdir(spool)).filter((name) => /^record-.*\.json$/.test(name));
      const rows = await Promise.all(
        files.map(async (name) => JSON.parse(await readFile(join(spool, name), "utf8"))),
      );
      assert(
        rows.some((row) => row.status === "failed" && row.error === "request_rejected"),
        "missing OTLP 500 outcome",
      );
      assert(rows.some((row) => row.status === "uploading"));
      const pids = await workers();
      assert.equal(pids.length, 1);
      assert(!hanging.destroyed && !held.res.destroyed);
      const closed = once(hanging, "close", { signal: AbortSignal.timeout(30000) });
      process.kill(pids[0], "SIGKILL");
      await gone(pids[0]);
      await closed;
      held.reply();
      await complete(turn);
    } else {
      const socket = await stat(first.socketPath);
      assert(
        socket.isSocket() && first.pid > 1 && first.pid === service.hostPid && !held.res.destroyed,
      );
      process.kill(first.pid, "SIGKILL");
      killed = first.generation;
      await gone(first.pid);
      assert.equal(service.corePid, first.pid);
      service = undefined;
      await client.close();
      assert.deepEqual(await binding(), first);
      const next = await open();
      assert.notEqual(next.generation, first.generation);
      assert.equal(next.socketPath, first.socketPath);
      assert.equal((await cli("host", "status", "--json")).generation, next.generation);
      assert.notEqual((await stat(next.socketPath)).ino, socket.ino);
      const receipt = await client.call("areal/request/read", { threadId: id, requestId });
      const history = (await client.call("thread/read", { threadId: id, includeTurns: true }))
        .thread;
      assert.equal(next.hostId, first.hostId);
      assert.equal(receipt.data.length, 1);
      const [row] = receipt.data;
      assert.deepEqual(
        [row.method, row.requestId, row.threadId, row.result.turn.id, row.status],
        ["areal/turn/start", requestId, id, turn.id, "completed"],
      );
      assert.equal(history.turns.length, 2);
      assert.equal(history.turns[1].id, turn.id);
      assert.equal(history.turns[1].status, "interrupted");
      await client.call("thread/resume", { threadId: id });
      await complete((await start(id, "recovered")).turn);
    }
    assert.deepEqual(
      calls,
      fault === "host" ? ["main", "barrier", "recovered"] : ["main", "barrier"],
    );
    const owner = await binding();
    assert(owner && owner.generation !== killed);
    assert.equal((await stopHost(owner)).state, "completed");
    await gone(owner.pid);
    if (fault === "trajectory") {
      // 生产者允许在上传器退出后自动补启。停掉生产者和补传后，同时复核租约和真实进程。
      await cli("trajectory", "suspend", "--config", config);
      await until(async () => (await workers()).length === 0, "orphan trajectory worker");
      assert.equal((await cli("trajectory", "status", "--config", config)).worker_running, false);
    }
  }
  verified = true;
} finally {
  await attempt(() => server.close());
  await attempt(() => server.closeAllConnections());
  await attempt(() => client?.close());
  if (!vault && !verified) {
    const owner = await attempt(binding);
    if (owner && owner.generation !== killed) {
      const stop = await attempt(() => stopHost(owner));
      if (stop?.state === "completed") await attempt(() => gone(owner.pid));
      else if ((await attempt(binding))?.generation === owner.generation)
        await attempt(() => killOwned(owner.pid));
    }
    if (killed) await attempt(() => killOwned(service?.hostPid));
    if (fault === "trajectory") {
      if (await attempt(() => stat(config)))
        await attempt(() => cli("trajectory", "suspend", "--config", config));
      for (const pid of (await attempt(workers)) ?? []) await attempt(() => killOwned(pid));
    }
  }
  await attempt(() => makeFixtureDirectoriesWritable(root));
  if (!vault) await attempt(() => rm(root, { recursive: true, force: true }));
}
console.log("PASS " + fault);

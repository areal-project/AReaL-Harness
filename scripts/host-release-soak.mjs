// 独立 Host 的发行浸泡。每次轮换都须结算旧代，不能靠新代覆盖退出证据。
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import { createServer } from "node:http";
import * as net from "node:net";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { respondToSessionName } from "./model-fixture.mjs";

const run = promisify(execFile);
const uuid = () => crypto.randomUUID();
const json = (path) => JSON.parse(fs.readFileSync(path, "utf8"));

export function lockFree(path) {
  const result = spawnSync("python3", [
    "-c",
    `
import fcntl, sys
with open(sys.argv[1], 'r+') as f:
    try: fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError: sys.exit(3)`,
    path,
  ]);
  assert([0, 3].includes(result.status), "lock probe failed");
  return result.status === 0;
}

export function inventory(rows, root, previous) {
  const owned = new Set([root]);
  for (let size = 0; size !== owned.size;) {
    size = owned.size;
    for (const row of rows) if (owned.has(row.parent)) owned.add(row.pid);
  }
  for (const { pid, role } of previous) {
    assert(owned.has(pid) || !rows.some((r) => r.pid === pid), `orphan ${pid}`);
    if (role === "Runtime") assert(owned.has(pid), "missing Runtime sample");
  }
  const live = rows.filter((r) => owned.has(r.pid));
  for (const row of live) assert(!row.state?.startsWith("Z"), `zombie ${row.pid}`);
  for (const role of ["Host", "Core", "Runtime"])
    assert(
      live.some((r) => r.role === role),
      `missing ${role}`,
    );
  return live;
}

export function checkSeries(rows, baseline, round, { warmup, growth, ceiling }) {
  assert(rows.length, "empty sample");
  for (const { pid, role, rss, fd } of rows) {
    for (const x of [rss, fd])
      assert(Number.isSafeInteger(x) && x > 0, `invalid sample ${role} ${pid}`);
    if (round <= warmup) continue;
    const key = role + pid;
    if (!baseline.has(key)) baseline.set(key, rss);
    assert(fd <= ceiling, `FD ceiling ${key}: ${fd}`);
    assert(rss - baseline.get(key) <= growth, `RSS growth ${key}: ${rss}`);
  }
}

function processes(host, service) {
  const table = execFileSync("ps", ["-axo", "pid=,ppid=,state=,rss=,comm="], {
    encoding: "utf8",
    maxBuffer: 16 << 20,
  });
  return table
    .trim()
    .split("\n")
    .map((line) => {
      const [id, parent, state, rss, ...path] = line.trim().split(/\s+/);
      const pid = Number(id),
        name = path.join(" ").split("/").pop();
      let role = "Helper";
      if (pid === host) role = "Host";
      else if (pid === service?.corePid) role = "Core";
      else if (pid === service?.hostPid) role = "Service";
      else if (name === "areal-runtime") role = "Runtime";
      return { pid, parent: Number(parent), state, rss: Number(rss), role };
    });
}

function sample(rows) {
  const ids = rows.map((r) => r.pid).join(",");
  // Relay 用 Node，轨迹上传用 areal 子命令。只检查本代子树的参数，不写入报告。
  const args = execFileSync("ps", ["-ww", "-p", ids, "-o", "pid=,command="], { encoding: "utf8" });
  for (const line of args.trim().split("\n")) {
    const [pid] = line.trim().split(/\s+/);
    const row = rows.find((r) => r.pid === Number(pid));
    if (/areal trajectory-worker /.test(line) && !line.includes(" -c ")) row.role = "Trajectory";
    if (line.includes("/host-runner.mjs") && !line.includes(" -c ")) row.role = "Relay";
  }
  if (process.platform === "linux") {
    for (const row of rows) row.fd = fs.readdirSync(`/proc/${row.pid}/fd`).length;
    return;
  }
  const files = execFileSync("lsof", ["-nP", "-p", ids, "-Fpf"], { encoding: "utf8" });
  let current;
  for (const line of files.split("\n")) {
    if (line.startsWith("p")) current = rows.find((r) => r.pid === Number(line.slice(1)));
    if (/^f\d+$/.test(line)) current.fd = (current.fd ?? 0) + 1;
  }
}

async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "127.0.0.1:" + server.address().port;
}

// 用真实 CLI 验证失联结果。模型已收到唯一提示词时切断下行，客户端拿不到完成回执。
async function loss(binary, options, { endpoint, authFile }, fixture) {
  const sockets = new Set();
  const proxy = net.createServer((client) => {
    const upstream = net.connect(Number(new URL(endpoint).port), "127.0.0.1");
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on("error", () => socket.destroy());
    }
    client.pipe(upstream).pipe(client);
  });
  const address = await listen(proxy);
  fixture.marker = uuid();
  fixture.cut = () => {
    if (proxy.listening) proxy.close();
    for (const socket of sockets) socket.destroy();
  };
  try {
    const args = [
      "--endpoint",
      "ws://" + address,
      "--auth-file",
      authFile,
      "--prompt",
      fixture.marker,
    ];
    await assert.rejects(
      run(binary, args, options),
      (e) => e.code > 0 && /turn (outcome|result)( is)? unknown/i.test(e.stderr),
    );
    assert.equal(fixture.hits, 1, "missed fault or replayed turn");
  } finally {
    fixture.cut();
  }
}

async function activity(c) {
  const { thread } = await c.call("areal/thread/start", { requestId: uuid() });
  const input = [{ type: "text", text: "soak" }];
  const watch = async (threadId) => {
    const { turn } = await c.call("areal/turn/start", { threadId, requestId: uuid(), input });
    const done = await c.waitEvent("turn/completed", (p) => p.turn.id === turn.id);
    assert.equal(done.turn.status, "completed");
  };
  await watch(thread.id);
  const side = await c.call("areal/side/create", { sourceThreadId: thread.id, requestId: uuid() });
  await c.call("areal/thread/observe", { threadId: side.thread.id });
  await watch(side.thread.id);
  const close = await c.call("areal/side/close", { threadId: side.thread.id, requestId: uuid() });
  assert(close.cleanupConfirmed);
  await c.call("areal/thread/archive", { threadId: thread.id });
  const schedule = await c.call("areal/task/schedule/context", { timeZone: "UTC" });
  assert(schedule.coreNow);
  const status = await c.call("areal/server/status");
  assert.equal(status.runtime.activeProcesses, 0);
}

async function main() {
  const keys = [
    "duration-ms",
    "duration-sec",
    "cycles",
    "report",
    "warmup",
    "rss-growth-mib",
    "fd-ceiling",
    "timeout-ms",
  ];
  const { values } = parseArgs({
    options: Object.fromEntries(keys.map((k) => [k, { type: "string" }])),
  });
  const n = (k, d) => {
    const v = Number(values[k] ?? d);
    assert(Number.isSafeInteger(v) && v > 0, k);
    return v;
  };
  assert(!(values["duration-ms"] && values["duration-sec"]));
  const duration = values["duration-sec"] ? n("duration-sec") * 1000 : n("duration-ms", 1);
  const cycles = n("cycles", 2),
    timeout = n("timeout-ms", 90000);
  const limits = {
    warmup: n("warmup", 1),
    growth: n("rss-growth-mib", 128) * 1024,
    ceiling: n("fd-ceiling", 128),
  };
  let interrupted = false;
  for (const signal of ["SIGTERM", "SIGINT"])
    process.once(signal, () => {
      interrupted = true;
    });
  const { connect } = await import("./core-ws-client.mjs");
  const binary = resolve(process.env.AREAL_TEST_BIN_DIR ?? "target/debug", "areal");
  const root = fs.realpathSync(fs.mkdtempSync("/tmp/ahs-"));
  const home = root + "/h",
    data = root + "/data",
    workspace = root + "/w";
  const binding = home + "/host/auth-binding.json",
    lock = home + "/host.lock";
  const env = {
    HOME: root,
    TMPDIR: root,
    PATH: process.env.PATH,
    NO_PROXY: "*",
    OTEL_SDK_DISABLED: "true",
    AREAL_HARNESS_HOME: home,
    AREAL_HARNESS_SERVICE_HOME: home,
    AREAL_CORE_HOME: root + "/core",
    AREAL_GUI_USER_DATA: root + "/gui",
  };
  const options = { env, cwd: root, timeout };
  const cli = async (...args) =>
    JSON.parse((await run(binary, [...args, "--json"], options)).stdout);
  const fixture = { hits: 0 };
  const model = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (respondToSessionName(JSON.parse(raw), res)) return;
    if (fixture.marker && raw.includes(fixture.marker)) {
      fixture.hits++;
      fixture.cut();
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(
      'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    );
  });
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const generations = [];
  try {
    const endpoint = await listen(model);
    const config = root + "/model.toml";
    fs.writeFileSync(
      config,
      `schema_version = 1
[model]
name = "fixture"
[model.providers.default]
protocol = "chat-completions"
endpoint = "http://${endpoint}/v1/chat/completions"
`,
    );
    fs.mkdirSync(workspace);
    for (let cycle = 1; cycle <= cycles; cycle++) {
      const host = spawn(binary, ["host", "run"], {
        env,
        cwd: root,
        detached: true,
        stdio: "ignore",
      });
      const exited = once(host, "exit").catch(() => [null, "spawn failed"]);
      let id,
        service,
        c,
        rows = [];
      const baseline = new Map(),
        series = [];
      try {
        const deadline = elapsed() + timeout;
        while (!fs.existsSync(binding)) {
          assert(
            host.pid && host.exitCode === null && !host.signalCode && elapsed() < deadline,
            "Host startup failed",
          );
          await delay(30);
        }
        id = json(binding).identity;
        assert.equal(id.pid, host.pid);
        const { generation, hostId } = id;
        assert(generation && !generations.some((g) => g.generation === generation));
        assert.equal((await cli("host", "status")).generation, generation);
        assert(!lockFree(lock), "live Host has no lock");
        const ready = await cli(
          "host",
          "ensure",
          "--project-id",
          "soak",
          "--workspace",
          workspace,
          "--data-dir",
          data,
          "--config",
          config,
        );
        service = ready.service;
        assert.deepEqual(service.owner, { kind: "host", generation, hostId });
        const serviceGeneration = service.generation;
        assert(
          serviceGeneration && !generations.some((g) => g.serviceGeneration === serviceGeneration),
        );
        rows = inventory(processes(host.pid, service), host.pid, rows);
        const until = (cycle * duration) / cycles;
        do {
          assert(!interrupted, "soak interrupted");
          c = await connect(service.endpoint, service.authFile);
          await activity(c);
          await c.close();
          c = undefined;
          const current = await cli("service", "status", "--instance", service.serviceId);
          for (const key of ["generation", "owner", "corePid", "hostPid"])
            assert.deepEqual(current[key], service[key]);
          assert.equal(current.state, "ready");
          const identity = json(binding).identity;
          assert.equal(identity.pid, host.pid);
          assert.equal(identity.generation, generation);
          rows = inventory(processes(host.pid, service), host.pid, rows);
          assert(rows.some((r) => r.role === "Service"));
          sample(rows);
          checkSeries(rows, baseline, series.length + 1, limits);
          series.push({ ms: elapsed(), rows });
          if (elapsed() < until) await delay(Math.min(10000, duration / 60, until - elapsed()));
        } while (series.length < limits.warmup + 2 || elapsed() < until);
        if (cycle === 1) await loss(binary, options, service, fixture);
        rows = inventory(processes(host.pid, service), host.pid, rows);
        generations.push({ generation, serviceGeneration, hostId, series });
      } finally {
        c?.socket.terminate();
        try {
          if (id) {
            const request = uuid();
            const stop = await cli(
              "host",
              "stop",
              "--expected-generation",
              id.generation,
              "--request-id",
              request,
            );
            assert.equal(stop.generation, id.generation);
            assert.equal(stop.hostId, id.hostId);
            assert.equal(stop.requestId, request);
            assert.equal(stop.state, "completed");
            if (service) {
              assert.equal(stop.projects[0].serviceGeneration, service.generation);
              assert.equal(stop.projects[0].receipt.state, "completed");
            }
            const timer = setTimeout(() => host.kill("SIGKILL"), timeout);
            try {
              assert.deepEqual(await exited, [0, null]);
            } finally {
              clearTimeout(timer);
            }
            assert(
              lockFree(lock) && !fs.existsSync(binding) && !fs.existsSync(id.socketPath),
              "Host release failed",
            );
            const left = processes().filter((r) => rows.some((old) => old.pid === r.pid));
            assert.deepEqual(left, [], "unreaped descendants");
            if (service)
              for (const file of ["service.lock", "owner.lock"])
                assert(lockFree(data + "/" + file));
            const record = generations.at(-1);
            if (record?.generation === id.generation)
              record.shutdown = {
                requestId: request,
                state: stop.state,
                lockReleased: true,
                remaining: left.length,
              };
          }
        } finally {
          if (host.pid && host.exitCode === null && !host.signalCode) {
            host.kill("SIGKILL");
            await exited;
          }
        }
      }
    }
    assert(!interrupted, "soak interrupted");
    assert.equal(fixture.hits, 1);
    const report = {
      status: "passed",
      durationMs: elapsed(),
      limits,
      loss: "UNKNOWN",
      lossRequests: fixture.hits,
      orphans: 0,
      zombies: 0,
      lockReleased: true,
    };
    if (values.report)
      fs.writeFileSync(values.report, JSON.stringify({ ...report, generations }) + "\n");
    console.log(JSON.stringify({ ...report, rounds: generations.map((g) => g.series.length) }));
  } finally {
    model.close();
    model.closeAllConnections();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) await main();

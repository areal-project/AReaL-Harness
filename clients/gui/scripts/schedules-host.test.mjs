import { DatabaseSync } from "node:sqlite";
import { scheduleProjectId, scheduleProject } from "../renderer/src/task-center/scheduleProject.ts";
import { createRequire } from "node:module";
const WebSocket = createRequire(new URL("../app/package.json", import.meta.url))("ws");
import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { createConnection } from "node:net";
import { on, once } from "node:events";
import { createInterface } from "node:readline";
import { seedHostPublication } from "./support/host-publication.mjs";
import { randomUUID, createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  mkdirSync,
  rmSync,
  realpathSync,
  existsSync,
  writeFileSync,
} from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import Ajv from "ajv/dist/2020.js";
import { addHostProtocolSchemas } from "./host-protocol-schema-registry.cjs";
const root = fileURLToPath(new URL("../../../", import.meta.url));
const bin = process.env.AREAL_TEST_BIN ?? root + "target/debug/areal";
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const ajv = new Ajv({ strict: false, validateFormats: false, allErrors: true });
const schema = read(root + "schemas/areal-host-protocol-v1.json");
addHostProtocolSchemas(ajv, schema, read(root + "schemas/areal-core-v1.json"));
const check = (ref, value) => {
  const validate = ajv.getSchema(schema.$id + ref);
  assert.ok(validate(value), ref + ajv.errorsText(validate.errors));
};
const tmp = realpathSync(mkdtempSync("/tmp/sch-"));
const home = tmp + "/srv",
  ws = tmp + "/project";
mkdirSync(ws);
const env = {
  HOME: tmp,
  PATH: "/usr/bin:/bin",
  AREAL_HARNESS_HOME: tmp + "/config",
  AREAL_HARNESS_SERVICE_HOME: home,
  AREAL_CORE_HOME: tmp + "/gui/areal-core",
  AREAL_CORE_USER_HOME: tmp + "/user",
  AREAL_GUI_USER_DATA: tmp + "/gui",
  AREAL_HOST_WEBSOCKET: "1",
};
const cli = (...args) =>
  spawnSync(bin, ["schedule", ...args, "--json"], { env, encoding: "utf8", timeout: 15000 });
const ok = (...args) => {
  const r = cli(...args);
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};
const plan = {
  version: 1,
  rule: { kind: "once", at: Math.floor(Date.now() / 1000) + 3600 },
  misfire: { kind: "coalesce" },
  overlap: "skip",
};
let child, socket;
let diagnostics = "";
let modelCalls = 0;
const toolSets = [];
const fixture = createServer(async (req, res) => {
  let body = "";
  req.setEncoding("utf8");
  for await (const chunk of req) body += chunk;
  const request = JSON.parse(body);
  toolSets.push((request.tools ?? []).map((t) => t.function.name).sort());
  modelCalls++;
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(
    'data: {"choices":[{"index":0,"delta":{"role":"assistant","content":"Hello!"},"finish_reason":null}]}\n\n',
  );
  res.end(
    'data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":3,"total_tokens":15}}\n\ndata: [DONE]\n\n',
  );
});
fixture.listen(0, "127.0.0.1");
await once(fixture, "listening");
env.AREAL_CORE_CONFIG = tmp + "/config.toml";
writeFileSync(
  env.AREAL_CORE_CONFIG,
  `schema_version=1
[model]
catalog_version=1
provider="fixture"
name="fixture"
[model.providers.fixture]
name="fixture"
protocol="chat-completions"
endpoint="http://127.0.0.1:${fixture.address().port}/v1/chat/completions"
models=[{id="fixture",enabled=true}]
`,
);
const shutdown = async () => {
  socket?.destroy();
  if (child && child.exitCode === null && child.signalCode === null) {
    const done = once(child, "close");
    const halt = spawnSync(bin, ["host", "stop", "--json", "--cancel"], {
      env,
      encoding: "utf8",
      timeout: 30000,
    });
    if (halt.status !== 0) child.kill("SIGTERM");
    await done;
    assert.equal(halt.status, 0, halt.stderr);
    assert.equal(
      (diagnostics.match(/schedule reconciliation pending/g) ?? []).length,
      0,
      "unexpected schedule reconciliation warning",
    );
    assert.equal(
      (diagnostics.match(/INVALID_PARAMS|COMMAND_FAILED/g) ?? []).length,
      0,
      "unexpected Host command error",
    );
  }
};
try {
  assert.match(cli("list").stderr, /HOST_OFFLINE/);
  assert.ok(!existsSync(home + "/host/schedules.db"));
  let identity, lines, ownerNonce;
  const source = {
    profile: env.AREAL_GUI_USER_DATA,
    coreHome: env.AREAL_GUI_USER_DATA + "/areal-core",
    legacyServiceHome: tmp + "/previous",
  };
  for (const path of Object.values(source)) mkdirSync(path, { recursive: true, mode: 0o700 });
  const gui = { id: randomUUID().replaceAll("-", "").slice(0, 24), hostProjectId: randomUUID() };
  const workspace = tmp + "/gui-project";
  mkdirSync(workspace);
  await seedHostPublication(home, source, [
    { projectId: gui.hostProjectId, aliasId: gui.id, workspace },
  ]);
  mkdirSync(source.coreHome + "/" + gui.id + "/state", { recursive: true, mode: 0o700 });
  writeFileSync(
    source.coreHome + "/projects.json",
    JSON.stringify([{ id: gui.id, root: workspace }]),
    { mode: 0o600 },
  );

  let frames = 0,
    seq = 0;
  const call = async (method, params) => {
    const id = randomUUID(),
      req = { version: 1, method, id, params };
    const contract = schema["x-current"].local.methods[method];
    const validate = method.startsWith("schedules.");
    if (validate) check(contract.request, req);
    socket.write(JSON.stringify(req) + "\n");
    for (;;) {
      const frame = JSON.parse((await lines.next()).value);
      if (frame.method === "schedules.changed") {
        check("#/$defs/LocalSchedulesChanged", frame);
        assert.equal(frame.params.prevStreamSeq, seq);
        assert.equal(frame.params.streamSeq, ++seq);
        continue;
      }
      assert.equal(frame.id, id);
      assert.ok(!frame.error, method + " " + JSON.stringify(frame.error));
      if (validate) {
        check(contract.result, frame.result);
        frames++;
      }
      return frame.result;
    }
  };
  const start = async () => {
    child = spawn(bin, ["host", "run"], { env, stdio: ["ignore", "ignore", "pipe"] });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      diagnostics += chunk;
    });
    for (
      let i = 0;
      i < 300 &&
      (!existsSync(home + "/host/auth-binding.json") ||
        read(home + "/host/auth-binding.json").identity.pid !== child.pid) &&
      child.exitCode === null;
      i++
    )
      await sleep(50);
    identity = read(home + "/host/auth-binding.json").identity;
    assert.equal(identity.pid, child.pid);
    socket = createConnection(identity.socketPath);
    socket.setTimeout(15000, () => socket.destroy());
    await once(socket, "connect");
    lines = createInterface({ input: socket })[Symbol.asyncIterator]();
    ({ ownerNonce } = await call("hello", {
      authToken: read(identity.authFile),
      protocolVersions: [1],
      capabilities: ["schedulesV2", "nativeDesktopV2"],
    }));
  };
  await start();
  await call("projects.register", {
    expectedGeneration: identity.generation,
    requestId: randomUUID(),
    registration: {
      projectId: "demo",
      workspace: ws,
      dataDir: tmp + "/data",
      source: { kind: "cli" },
      defaultBinding: true,
    },
  });
  const registered = (await call("projects.list", {})).projects.find(
    (row) => row.projectId === gui.hostProjectId,
  );
  assert.equal(registered.workspace, workspace);
  assert.equal(
    registered.dataDir,
    home + "/projects/" + createHash("sha256").update(gui.hostProjectId).digest("hex") + "/state",
  );
  assert.notEqual(gui.id, gui.hostProjectId);
  const ticket = await call("web.ticket", {
    origin: "areal-ui://app",
    ownerNonce,
    expectedGeneration: identity.generation,
  });
  const desktop = new WebSocket(ticket.websocketUrl, { origin: ticket.origin });
  const messages = on(desktop, "message", { signal: AbortSignal.timeout(20000) });
  try {
    await once(desktop, "open");
    let subscription;
    let desktopSeq = 0;
    const send = async (method, params) => {
      const req = { id: randomUUID(), method, params };
      const contract = schema["x-current"].remote.methods[method];
      if (method !== "hello") check(contract.request, req);
      desktop.send(JSON.stringify({ version: 1, ...req }));
      for (;;) {
        const msg = JSON.parse((await messages.next()).value[0].toString());
        if (
          msg.method === "schedules.changed" ||
          msg.event === "schedules.changed" ||
          msg.params?.event === "schedules.changed"
        ) {
          const event = msg.params ?? msg;
          assert.ok(subscription, "subscription reply must precede schedule notifications");
          assert.equal(event.subscriptionId, subscription.subscriptionId);
          assert.equal(event.prevStreamSeq, desktopSeq);
          assert.equal(event.streamSeq, ++desktopSeq);
          continue;
        }
        if (msg.id !== req.id) continue;
        assert.ok(!msg.error, method + " " + JSON.stringify(msg.error));
        if (method !== "hello") {
          check(contract.result, msg.result);
          frames++;
        }
        return msg.result;
      }
    };
    const hello = await send("hello", {
      protocolVersions: [1],
      capabilities: ["gui-read-v1", "gui-write-v1"],
      ticket: ticket.ticket,
      expectedGeneration: identity.generation,
    });
    assert.ok(hello.writeMethods.includes("schedules.create"));
    const sub = await send("schedules.subscribe", {});
    subscription = sub;
    const scoped = {
      scopeKind: "project",
      projectId: scheduleProjectId(gui),
      title: "Alias",
      objective: "Review",
      schedule: plan,
      expectedRevision: 0,
      requestId: randomUUID(),
    };
    const alias = await send("schedules.create", scoped);
    const row = (await send("schedules.read", { taskId: alias.taskId })).task;
    assert.equal(row.projectId, gui.hostProjectId);
    assert.equal(scheduleProject([gui], row.projectId)?.id, gui.id);
    assert.ok(
      (await send("schedules.list", {})).tasks.some(
        (t) => t.taskId === row.taskId && t.projectId === gui.hostProjectId,
      ),
    );
    await send("schedules.delete", {
      taskId: alias.taskId,
      expectedRevision: 1,
      requestId: randomUUID(),
    });
    const invalid = { ...scoped, title: " ", requestId: randomUUID() };
    const rejected = await send("schedules.create", invalid);
    assert.equal(rejected.status, "rejected");
    assert.deepEqual(
      await send("schedules.receipt", { method: "create", requestId: invalid.requestId }),
      rejected,
    );
    console.log("aliased GUI project and rejected receipt passed");
    const result = await send("schedules.create", {
      title: "Desktop",
      objective: "test",
      schedule: plan,
      scopeKind: "global_internal",
      requestId: randomUUID(),
      expectedRevision: 0,
    });
    const { taskId } = result;
    assert.equal((await send("schedules.read", { taskId })).task.title, "Desktop");
    assert.equal(
      (await send("schedules.delete", { taskId, requestId: randomUUID(), expectedRevision: 1 }))
        .status,
      "completed",
    );
    assert.equal(
      (await send("schedules.unsubscribe", { subscriptionId: sub.subscriptionId })).closed,
      true,
    );
    assert.ok(desktopSeq > 0, "missing desktop subscription events");
    console.log("desktop websocket write/reread passed", desktopSeq);
  } finally {
    desktop.terminate();
  }
  // 保存真实的项目启动配置后停机。冷读不能启动 Core，手动执行才需要唤醒它。
  const ensureDemo = () => {
    const opened = spawnSync(
      bin,
      [
        "host",
        "ensure",
        "--json",
        "--project-id",
        "demo",
        "--workspace",
        ws,
        "--data-dir",
        tmp + "/data",
        "--config",
        env.AREAL_CORE_CONFIG,
      ],
      { env, cwd: ws, encoding: "utf8", timeout: 90000 },
    );
    assert.equal(opened.status, 0, opened.stderr);
    return JSON.parse(opened.stdout).service;
  };
  const original = ensureDemo();
  const stopped = await call("project.stop", {
    requestId: randomUUID(),
    expectedGeneration: identity.generation,
    projectId: "demo",
    serviceGeneration: original.generation,
    strategy: "ifIdle",
    suppressScheduling: false,
  });
  assert.equal(stopped.state, "completed");
  const sub = await call("schedules.subscribe", {});
  for (const scopeKind of ["project", "global_internal"]) {
    const beforeCalls = modelCalls;
    const create = {
      requestId: randomUUID(),
      expectedRevision: 0,
      title: "Greeting",
      objective: "hello",
      schedule: plan,
      scopeKind,
      ...(scopeKind === "project" ? { projectId: "demo" } : {}),
    };
    const first = await call("schedules.create", create);
    assert.deepEqual(await call("schedules.create", create), first);
    assert.deepEqual(
      await call("schedules.receipt", { method: "create", requestId: create.requestId }),
      first,
    );
    const taskId = first.taskId;
    assert.ok((await call("schedules.list", {})).tasks.some((t) => t.taskId === taskId));
    const get = async () => (await call("schedules.read", { taskId })).task;
    let task = await get();
    assert.equal(task.scopeKind, scopeKind);
    if (scopeKind === "project") {
      const status = await call("host.status", {});
      assert.ok(!status.projects.find((row) => row.registration.projectId === "demo").service);
    }
    for (const op of ["edit", "pause", "resume", "runNow", "delete"]) {
      if (scopeKind === "global_internal" && op === "delete") {
        for (let i = 0; i < 120 && !task.runs[0].completedAt; i++) {
          await sleep(100);
          task = await get();
        }
        assert.ok(task.runs[0].completedAt);
        const query = { taskId, runId: task.runs[0].runId };
        const snapshot = await call("schedules.runHistory", query);
        assert.equal(
          (await call("schedules.unsubscribe", { subscriptionId: sub.subscriptionId })).closed,
          true,
        );
        const previous = identity.generation;
        await shutdown();
        await start();
        assert.notEqual(identity.generation, previous);
        assert.deepEqual(await call("schedules.runHistory", query), snapshot);
        assert.equal((await get()).revision, task.revision);
        assert.equal(
          (await call("host.status", {})).projects.some((p) => p.service),
          false,
        );
        console.log("global_internal history after Host restart passed");
      }
      const answer = await call("schedules." + op, {
        requestId: randomUUID(),
        expectedRevision: task.revision,
        taskId,
        ...(op === "edit" ? { title: "Updated", objective: "hey" } : {}),
      });
      assert.equal(answer.status, "completed");
      if (op !== "delete") {
        task = await get();
        assert.equal(task.revision, answer.revision);
        assert.equal(task.title, "Updated");
        assert.equal(task.nextRunAt, plan.rule.at);
        assert.equal(task.paused, op === "pause");
        if (op === "runNow") {
          assert.equal(task.runs[0].runId, answer.runId);
          {
            for (let i = 0; i < 100 && modelCalls === beforeCalls; i++) await sleep(100);
            console.log("model calls", modelCalls, (await get()).runs[0].status);
            assert.ok(modelCalls > beforeCalls, JSON.stringify((await get()).runs));
            for (let i = 0; i < 100 && !task.runs[0].threadId; i++) {
              await sleep(100);
              task = await get();
            }
            assert.ok(task.runs[0].threadId);
            if (scopeKind === "global_internal") {
              const status = await call("host.status", {});
              assert.deepEqual(
                status.projects.map((p) => p.registration.projectId).sort(),
                ["demo", gui.hostProjectId].sort(),
              );
              assert.ok(toolSets.slice(beforeCalls).some((tools) => tools.includes("goal_read")));
              for (const tools of toolSets.slice(beforeCalls)) {
                assert.ok(
                  tools.every((name) => ["goal_read", "goal_update"].includes(name)),
                  JSON.stringify(tools),
                );
              }
            }
            const history = await call("schedules.runHistory", { taskId, runId: answer.runId });
            assert.equal(history.taskId, taskId);
            assert.equal(history.runId, answer.runId);
            assert.ok(Array.isArray(history.messages));
            if (["running", "dispatching", "pending"].includes(task.runs[0].status)) {
              const stopped = await call("schedules.stop", {
                taskId,
                requestId: randomUUID(),
                expectedRevision: task.revision,
                expectedRunId: answer.runId,
              });
              task = await get();
              assert.equal(stopped.revision, task.revision);
              assert.ok(task.runs[0].cancelRequested || task.runs[0].completedAt);
            }
          }
        }
      }
    }
    for (let i = 0; i < 120; i++) {
      const rows = (await call("schedules.list", {})).tasks;
      if (!rows.some((t) => t.taskId === taskId)) break;
      assert.ok(i < 119, "deletion did not settle");
      await sleep(100);
    }
    console.log(scopeKind, "write/reread passed");
  }
  assert.ok(seq > 0);
  writeFileSync(tmp + "/plan", JSON.stringify(plan));
  for (const scope of [["--global"], ["--project", ws]]) {
    const id = ok(
      "create",
      ...scope,
      "--schedule-file",
      tmp + "/plan",
      "--title",
      "Test",
      "--objective",
      "hi",
    ).taskId;
    assert.ok(ok("list").tasks.some((t) => t.taskId === id));
    assert.equal(ok("show", id).task.title, "Test");
    ok("edit", id, "--expected-revision", "1", "--title", "Edited", "--objective", "hello");
    ok("pause", id, "--expected-revision", "2");
    ok("resume", id, "--expected-revision", "3");
    const run = ok("run", id, "--expected-revision", "4");
    assert.equal(run.status, "completed");
    assert.equal(ok("show", id).task.runs[0].runId, run.runId);
    const stop = ok("stop", id, "--expected-revision", "5", "--expected-run-id", run.runId);
    assert.equal(stop.status, "completed");
    ok("delete", id, "--expected-revision", "6");
    for (let i = 0; i < 120; i++) {
      if (!ok("list").tasks.some((row) => row.taskId === id)) break;
      assert.ok(i < 119, "CLI deletion did not settle");
      await sleep(100);
    }
  }
  // 只改已停机的隔离夹具，重现旧版本停机留下的 service.json 和未结算派发。
  const service = ensureDemo();
  assert.ok(service);
  const probe = await call("schedules.create", {
    title: "Restart",
    objective: "Review",
    schedule: plan,
    scopeKind: "project",
    projectId: "demo",
    requestId: randomUUID(),
    expectedRevision: 0,
  });
  assert.equal(
    (
      await call("project.stop", {
        requestId: randomUUID(),
        expectedGeneration: identity.generation,
        projectId: "demo",
        serviceGeneration: service.generation,
        strategy: "cancel",
        suppressScheduling: true,
      })
    ).state,
    "completed",
  );
  await shutdown();
  const persisted = read(home + "/services/" + original.serviceId + "/service.json");
  assert.equal(persisted.state, "stopped");
  assert.equal(persisted.generation, service.generation);
  const db = new DatabaseSync(home + "/host/schedules.db");
  try {
    assert.equal(
      db
        .prepare("DELETE FROM migration_sources WHERE canonical_data_dir=? AND imported_tasks=0")
        .run(tmp + "/data").changes,
      1,
    );
    db.prepare(
      "INSERT INTO scheduled_task_runs(run_id,task_id,trigger_kind,scheduled_for_s,status,frozen_task_revision,frozen_dispatch_digest,frozen_params_json,host_generation,attempt_token,dispatch_request_id,created_at_ms,core_service_id,core_generation) VALUES(?,?,'manual',?,'dispatching',1,'fixture','{}',?,?,?,?,?,?)",
    ).run(
      randomUUID(),
      probe.taskId,
      Math.floor(Date.now() / 1000),
      identity.generation,
      randomUUID(),
      randomUUID(),
      Date.now(),
      persisted.serviceId,
      persisted.generation,
    );
  } finally {
    db.close();
  }
  await start();
  assert.ok(!(await call("schedules.list", {})).warnings.some((w) => w.projectId === "demo"));
  for (let i = 0; i < 120; i++) {
    const task = (await call("schedules.read", { taskId: probe.taskId })).task;
    if (task.runs[0]?.status === "unknown_historical") break;
    assert.ok(i < 119, "blocked run never released its lease");
    await sleep(100);
  }
  assert.ok(!(await call("host.status", {})).projects.some((p) => p.service));
  await shutdown();
  console.log("real stopped service cutover and blocked recovery passed");
  console.log({ frames, seq, INVALID_PARAMS: 0, COMMAND_FAILED: 0, reconciliationWarnings: 0 });
} finally {
  fixture.close();
  fixture.closeAllConnections();
  try {
    await shutdown();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// 桌面定时任务通过本机 Host 控制连接读写。只有外部模型使用本地夹具。
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { trackedMkdtemp } from "../../clients/gui/scripts/support/host-cleanup.cjs";
import { spawnNative } from "../../scripts/native-child.mjs";
import { fixture } from "./fixture.mjs";

function plan(at, intervalSeconds) {
  return {
    version: 1,
    rule: intervalSeconds
      ? { kind: "interval", anchorAt: at, intervalSeconds }
      : { kind: "once", at },
    misfire: { kind: "coalesce" },
    overlap: "skip",
  };
}

export async function withScheduleHost(model, run) {
  const root = await realpath(await trackedMkdtemp("/tmp/areal-sch-"));
  const binary = resolve(process.env.AREAL_CORE_BIN || "target/debug/areal");
  const home = join(root, "service");
  const env = {
    HOME: root,
    PATH: process.env.PATH,
    NO_PROXY: "127.0.0.1,localhost",
    AREAL_HARNESS_HOME: join(root, "config"),
    AREAL_HARNESS_SERVICE_HOME: home,
    AREAL_CORE_CONFIG: join(root, "config.toml"),
    AREAL_CORE_HOME: join(root, "core"),
    AREAL_CORE_USER_HOME: root,
    AREAL_GUI_USER_DATA: join(root, "gui"),
  };
  let child, socket, lines, generation, exited;
  let log = "";
  const events = [];
  async function request(method, params) {
    const id = crypto.randomUUID();
    socket.write(JSON.stringify({ version: 1, id, method, params }) + "\n");
    for (;;) {
      const line = await lines.next();
      assert(!line.done, "Host closed before " + method + " replied");
      const frame = JSON.parse(line.value);
      if (frame.method === "schedules.changed") {
        events.push(frame.params);
        continue;
      }
      assert.equal(frame.id, id);
      assert(!frame.error, method + " " + JSON.stringify(frame.error));
      return frame.result;
    }
  }
  async function start() {
    child = spawnNative(binary, ["host", "run"], {
      cwd: root,
      env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    exited = once(child, "close");
    child.stderr.on("data", (bytes) => {
      log = (log + bytes).slice(-8192);
    });
    const deadline = Date.now() + 20000;
    for (;;) {
      assert(
        child.exitCode === null && child.signalCode === null && Date.now() < deadline,
        "Host failed to start: " + log,
      );
      try {
        const identity = JSON.parse(await readFile(join(home, "host/host.json"), "utf8"));
        if (identity.generation !== generation) {
          generation = identity.generation;
          socket = createConnection(identity.socketPath);
          socket.setTimeout(20000, () => socket.destroy());
          await once(socket, "connect");
          lines = createInterface({ input: socket })[Symbol.asyncIterator]();
          await request("hello", {
            authToken: JSON.parse(await readFile(identity.authFile, "utf8")),
            protocolVersions: [1],
            capabilities: ["schedulesV2"],
          });
          return;
        }
      } catch (error) {
        if (error.code !== "ENOENT" || socket) throw error;
      }
      await sleep(50);
    }
  }
  async function stop() {
    if (!child) return;
    const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
    try {
      if (socket && !socket.destroyed) {
        const result = await request("host.stop", {
          requestId: crypto.randomUUID(),
          expectedGeneration: generation,
          strategy: "cancel",
        });
        assert.equal(result.state, "completed");
      }
    } finally {
      socket?.destroy();
      socket = undefined;
      if (child.exitCode === null && child.signalCode === null && !lines) child.kill("SIGTERM");
      const [code] = await exited;
      clearTimeout(timer);
      child = undefined;
      lines = undefined;
      assert.equal(code, 0, log);
    }
  }
  const call = (method, params = {}) => request("schedules." + method, params);
  const read = async (taskId) => (await call("read", { taskId })).task;
  const register = async (workspace, dataDir) => {
    await request("projects.register", {
      requestId: crypto.randomUUID(),
      expectedGeneration: generation,
      registration: {
        projectId: "demo",
        workspace,
        dataDir,
        source: { kind: "cli" },
        defaultBinding: true,
      },
    });
    assert.deepEqual((await call("list")).warnings, []);
  };
  const write = async (method, task, fields = {}) => {
    const requestId = crypto.randomUUID();
    const result = await call(method, {
      requestId,
      expectedRevision: task?.revision ?? 0,
      ...(task ? { taskId: task.taskId } : {}),
      ...fields,
    });
    assert.equal(result.status, "completed", JSON.stringify(result));
    assert.deepEqual(await call("receipt", { method, requestId }), result);
    return result;
  };
  const create = async (schedule, objective = "task-controls-fixture") => {
    const receipt = await write("create", null, {
      title: objective,
      objective,
      schedule,
      scopeKind: "global_internal",
    });
    return read(receipt.taskId);
  };
  async function waitFor(taskId, predicate) {
    const deadline = Date.now() + 20000;
    for (;;) {
      const task = await read(taskId);
      if (predicate(task)) return task;
      assert(Date.now() < deadline, JSON.stringify({ task, failures: model?.failures, log }));
      await sleep(50);
    }
  }
  try {
    await writeFile(
      env.AREAL_CORE_CONFIG,
      model
        ? `schema_version=1
[model]
catalog_version=1
provider="fixture"
name="fixture"
[model.providers.fixture]
name="fixture"
protocol="chat-completions"
endpoint="${model.endpoint}"
models=[{id="fixture",enabled=true}]
`
        : "schema_version=1\n",
    );
    await start();
    return await run({ call, read, write, create, waitFor, register, events, stop, start });
  } finally {
    await stop();
    await rm(root, { recursive: true, force: true });
  }
}

export async function verifyScheduleMatrix(model) {
  await withScheduleHost(model, async ({ create, read, write, waitFor, call, events }) => {
    const sub = await call("subscribe");
    const at = Math.floor(Date.now() / 1000) + 2;
    const task = await create(plan(at), "schedule-two-turns");
    assert.equal(task.nextRunAt, at);
    assert.deepEqual(task.runs, []);
    const done = await waitFor(task.taskId, (t) => t.runs[0]?.status === "completed");
    assert.equal(done.nextRunAt, null);
    assert.equal(done.runs.length, 1);
    const [run] = done.runs;
    assert.equal(run.scheduledAt, at);
    assert.equal(run.trigger, "scheduled");
    assert.ok(run.threadId);
    assert.equal(done.threadId, null);
    assert.ok(done.tokensUsed > 0);
    assert.deepEqual(
      model.scheduledTurns.map(({ turn }) => turn),
      [1, 2],
    );
    assert.equal(new Set(model.scheduledTurns.map(({ goalId }) => goalId)).size, 1);
    const history = await call("runHistory", { taskId: task.taskId, runId: run.runId });
    assert.equal(history.runId, run.runId);
    assert.ok(history.messages.length > 0);
    const periodic = await create(plan(at + 60, 60));
    for (const action of ["pause", "resume", "delete"]) {
      const current = await read(periodic.taskId);
      assert.deepEqual(current.runs, []);
      await write(action, current);
      if (action !== "delete")
        assert.equal((await read(periodic.taskId)).paused, action === "pause");
    }
    assert.deepEqual(
      (await call("list")).tasks.map((t) => t.taskId),
      [task.taskId],
    );
    assert.ok(events.length > 0);
    for (const [index, event] of events.entries()) {
      assert.equal(event.subscriptionId, sub.subscriptionId);
      assert.equal(event.prevStreamSeq, index);
      assert.equal(event.streamSeq, index + 1);
    }
    assert.equal((await call("unsubscribe", { subscriptionId: sub.subscriptionId })).closed, true);
  });
}

// 用真实在途模型请求验证暂停、编辑、停止和代际切换，不模拟已移除的 Core 准备回调。
async function verifyRecovery(model) {
  await withScheduleHost(model, async ({ call, read, write, create, waitFor, stop, start }) => {
    const future = plan(Math.floor(Date.now() / 1000) + 3600, 60);
    const held = await create(future, "schedule-hold");
    const before = model.requests.length;
    const admitted = await write("runNow", held);
    const running = await waitFor(
      held.taskId,
      (t) => t.runs[0]?.status === "running" && model.requests.length > before,
    );
    const [active] = running.runs;
    assert.equal(active.runId, admitted.runId);
    assert.ok(active.threadId);
    await write("edit", running, { title: "Edited", objective: "task-controls-fixture" });
    const edited = await read(held.taskId);
    assert.equal(edited.objective, "task-controls-fixture");
    assert.equal(edited.runs[0].runId, active.runId);
    await write("pause", edited);
    const paused = await read(held.taskId);
    assert.equal(paused.paused, true);
    assert.equal(paused.runs[0].status, "running");
    const stopRequest = {
      taskId: held.taskId,
      requestId: crypto.randomUUID(),
      expectedRevision: paused.revision,
      expectedRunId: active.runId,
    };
    const accepted = await call("stop", stopRequest);
    assert.equal(accepted.status, "completed");
    const stopped = await waitFor(held.taskId, (t) => t.runs[0].status === "cancelled");
    assert.equal(stopped.paused, true);
    assert.equal(stopped.nextRunAt, future.rule.anchorAt);
    const requests = model.requests.length;
    await stop();
    await start();
    assert.deepEqual(
      await call("receipt", { method: "stop", requestId: stopRequest.requestId }),
      accepted,
    );
    assert.deepEqual(await read(held.taskId), stopped);
    assert.equal(model.requests.length, requests);
    const next = await write("runNow", stopped);
    const settled = await waitFor(held.taskId, (t) => t.runs[0].status === "completed");
    assert.equal(settled.runs.length, 2);
    assert.equal(settled.runs[0].runId, next.runId);
    assert.notEqual(next.runId, active.runId);
    assert.notEqual(settled.runs[0].threadId, active.threadId);
    assert.deepEqual(settled.runs[1], stopped.runs[0]);
    assert.equal(settled.remainingBudget, settled.tokenBudget);
    assert.equal(settled.paused, true);
    await write("delete", settled);
    const at = Math.floor(Date.now() / 1000) + 2;
    const offline = await create(plan(at, 60));
    await stop();
    await sleep(Math.max(0, at * 1000 - Date.now()));
    await start();
    const caught = await waitFor(offline.taskId, (t) => t.runs[0]?.status === "completed");
    assert.equal(caught.runs.length, 1);
    assert.equal(caught.runs[0].scheduledAt, at);
    assert.equal(caught.nextRunAt, at + 60);
    await write("pause", caught);
    const history = await read(caught.taskId);
    await stop();
    await start();
    assert.deepEqual(await read(caught.taskId), history);
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const model = await fixture();
  try {
    await verifyScheduleMatrix(model);
    await verifyRecovery(model);
    assert.deepEqual(model.failures, []);
    console.log("PASS Host schedule clock, receipts, execution history and subscriptions");
  } finally {
    await model.close();
  }
}

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { basename, resolve, join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { rotateIdleRuntime } from "../host-project-stream.mjs";
import { connectProject } from "../core-ws-client.mjs";
import { respondToSessionName } from "../model-fixture.mjs";
const bin = resolve(process.argv[2] ?? "target/debug/areal");
const root = await realpath(await mkdtemp("/tmp/swm-"));
const home = join(root, "host"),
  workspace = join(root, "workspace");
const env = {
  HOME: root,
  PATH: process.env.PATH,
  AREAL_SWARM_V1: "1",
  AREAL_CORE_HOME: join(root, "core"),
  AREAL_HARNESS_HOME: home,
  AREAL_HARNESS_SERVICE_HOME: home,
  AREAL_GUI_USER_DATA: join(root, "gui"),
  NO_PROXY: "127.0.0.1,localhost",
};
const options = { env, cwd: root, timeout: 45000 };
const cli = async (...args) => JSON.parse((await promisify(execFile)(bin, args, options)).stdout);
const swarm = (action, params) => cli("swarm", action, "--params", JSON.stringify(params));
const processSamples = [];
async function assertEmbedded(service, active = false) {
  assert.equal(service.corePid, service.hostPid);
  const { stdout } = await promisify(execFile)(
    "/bin/ps",
    ["-A", "-o", "pid=,ppid=,comm="],
    options,
  );
  const rows = stdout
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/));
  const children = rows.filter(([, parent]) => Number(parent) === service.hostPid);
  assert.ok(rows.some(([pid]) => Number(pid) === service.hostPid));
  if (active) {
    // Power protection is a Host-wide OS utility while the worker is running.
    for (const [, , binary] of children)
      assert.ok(["/usr/bin/caffeinate", "/usr/bin/systemd-inhibit"].includes(binary), binary);
  } else assert.deepEqual(children, [], "idle Host must have no child processes");
  processSamples.push({
    host: service.hostPid,
    children: children.length,
    utilities: children.map(([, , binary]) => basename(binary)),
  });
}
let calls = 0,
  modelFailure;
const releaseWorker = Promise.withResolvers();
const activeAnchor = Promise.withResolvers();
let anchor,
  managerCalls = 0,
  forkSeen = false;
const fork = (name, forkAnchorTurnId) => [
  "swarm_manage",
  {
    action: "spawn",
    name,
    role: "review",
    brief: "Read only fork",
    readOnly: true,
    workspaceMode: "inherit",
    contextMode: "fork",
    forkAnchorTurnId,
  },
];
async function manager(body) {
  const last = JSON.stringify(body.messages.at(-1));
  switch (++managerCalls) {
    case 1:
      return;
    case 2:
      return fork("uncommitted", await activeAnchor.promise);
    case 3:
      assert.match(last, /FORK_ANCHOR_UNAVAILABLE/);
      return fork("forked", anchor);
    case 4:
      return ["swarm_manage", { action: "update_plan", plan: "Check timer" }];
    case 5:
      return ["swarm_wait", { condition: "all_done", targets: ["isolated"] }];
    case 6:
      assert.match(last, /Swarm all_done/);
      return ["swarm_wait", { condition: "window_ms", timeoutMs: 3000 }];
    case 7:
      assert.match(last, /Swarm timeout/);
      return ["swarm_manage", { action: "close" }];
    case 8:
      // 关闭在后台排空，父轮可能先收到工具的 closing 回执。
      assert.match(last, /closing/);
      return;
    default:
      assert.fail("Unexpected coordinator request");
  }
}
const model = createServer(async (req, res) => {
  try {
    let input = "";
    for await (const chunk of req) input += chunk;
    const body = JSON.parse(input);
    if (respondToSessionName(body, res)) return;
    const names = body.tools.map((t) => t.function.name);
    for (const name of ["board_post", "board_read", "swarm_wait"])
      assert(names.includes(name), name);
    const isManager = names.includes("swarm_manage");
    const last = JSON.stringify(body.messages.at(-1));
    if (last.includes("You are isolated")) {
      assert(!isManager);
      await releaseWorker.promise;
    }
    if (last.includes("You are forked")) {
      assert(!isManager);
      assert.match(JSON.stringify(body.messages), /Committed anchor/);
      assert.doesNotMatch(JSON.stringify(body.messages), /Current uncommitted turn/);
      forkSeen = true;
    }
    if (calls < 5) assert(!isManager);
    const tool = isManager
      ? await manager(body)
      : [
          [
            "board_post",
            {
              text: "Review complete",
              ask: {
                kind: "clarification",
                summary: "Approve this finding?",
                targetMemberId: "reviewer",
              },
            },
          ],
          ["swarm_wait", { condition: "mentions" }],
          ["board_read", { sinceSeq: 0 }],
        ][calls];
    calls++;
    const delta = tool
      ? {
          tool_calls: [
            {
              index: 0,
              id: randomUUID(),
              type: "function",
              function: { name: tool[0], arguments: JSON.stringify(tool[1]) },
            },
          ],
        }
      : { content: "Done" };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const frame of [
      { choices: [{ index: 0, delta, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }] },
      { choices: [], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } },
    ])
      res.write("data: " + JSON.stringify(frame) + "\n\n");
    res.end("data: [DONE]\n\n");
  } catch (e) {
    modelFailure ??= e;
    console.error(e.message);
    res.destroy();
  }
});
let core,
  watch,
  stopped = false;
try {
  await mkdir(workspace);
  await mkdir(home, { mode: 0o700 });
  const git = (...args) => promisify(execFile)("git", ["-C", workspace, ...args], options);
  await git("init", "-q");
  await writeFile(join(workspace, "note.txt"), "start");
  await writeFile(join(workspace, ".env"), "fixture");
  await git("add", "note.txt", ".env");
  await git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "commit",
    "-qm",
    "fixture",
  );
  await mkdir(join(root, "core"));
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const config = join(root, "config.toml");
  await writeFile(
    config,
    'schema_version=1\n[model]\nprovider="fixture"\nname="fixture"\n[model.providers.fixture]\nprotocol="chat-completions"\nendpoint="http://127.0.0.1:' +
      model.address().port +
      '/v1/chat/completions"\n[permissions]\nmode="ASK_PERMISSIONS"\n',
  );
  const opened = await cli(
    "host",
    "ensure",
    "--workspace",
    workspace,
    "--config",
    config,
    "--json",
  );
  const logicalProjectId = opened.project.registration.projectId;
  core = await connectProject(home, opened);
  await assertEmbedded(opened.service);
  const proof = await core.call("areal/server/modelConfiguration/read", {
    expectedGeneration: opened.service.generation,
  });
  assert.equal(proof.serviceId, opened.service.serviceId);
  assert.equal(proof.generation, opened.service.generation);
  const before = await core.call("areal/server/status");
  assert.equal(before.runtime.state, "dormant");
  await core.close();
  const epoch = await rotateIdleRuntime(home, opened.service, {
    requestId: randomUUID(),
    projectId: logicalProjectId,
    expectedHostGeneration: opened.service.owner.generation,
    expectedServiceGeneration: opened.service.generation,
    expectedRuntimeEpoch: before.runtime.runtimeEpoch,
    strategy: "ifIdle",
    timeoutMs: 18000,
  });
  core = await connectProject(home, opened);
  const after = await core.call("areal/server/status");
  assert.equal(after.runtime.runtimeEpoch, epoch);
  assert.equal(after.runtime.state, "dormant");
  await assertEmbedded(opened.service);
  const parent = await core.call("areal/thread/start", { requestId: randomUUID(), cwd: workspace });
  const openedSwarm = await swarm("open", { logicalProjectId, parentThreadId: parent.thread.id });
  const swarmId = openedSwarm.swarmId;
  assert.equal(openedSwarm.members[0].target.bound, true);
  const subscribe = async () => {
    watch = spawn(bin, ["swarm", "subscribe", "--params", JSON.stringify({ swarmId })], options);
    watch.stderr.pipe(process.stderr);
    lines = createInterface({ input: watch.stdout })[Symbol.asyncIterator]();
    return next();
  };
  let lines;
  const next = async () => {
    const { value } = await lines.next();
    if (modelFailure) throw modelFailure;
    assert(value, "subscription ended");
    return JSON.parse(value);
  };
  let baseline = await subscribe();
  let seq = baseline.baselineEventSeq;
  async function until(predicate) {
    for (;;) {
      const e = await next();
      assert.equal(e.swarmId, swarmId);
      assert.equal(e.hostGeneration, baseline.hostGeneration);
      assert.equal(e.subscriptionId, baseline.subscriptionId);
      assert.equal(e.eventSeq, ++seq);
      if (predicate(e)) return e;
    }
  }
  const updated = await swarm("update", { swarmId, expectedMetaRevision: 1, plan: "Review files" });
  assert.equal(updated.metaRevision, 2);
  const member = await swarm("spawn", {
    swarmId,
    name: "reviewer",
    role: "review",
    brief: "Review",
    readOnly: true,
    workspaceMode: "inherit",
    contextMode: "fresh",
  });
  assert.equal(member.target.readOnly, true);
  const post = await until((e) => e.event === "swarm.board.posted");
  assert.equal(post.message.senderId, "reviewer");
  const ask = post.openAsksDelta.added[0];
  assert.equal(ask.source, "board_ask");
  const waiting = (e) => e.memberId === "reviewer" && e.state === "waiting";
  await until(waiting);
  assert.equal(calls, 2);
  const history = await core.call("areal/thread/observe", {
    threadId: member.target.threadId,
    mode: "bounded",
  });
  assert.match(JSON.stringify(history.thread.turns), /armed/);
  core.socket.terminate();
  const oldGeneration = baseline.hostGeneration;
  const shutdown = await cli(
    "host",
    "settle",
    "--intent",
    "stop-host",
    "--strategy",
    "cancel",
    "--json",
  );
  assert.equal(shutdown.stopped, true);
  if (watch.exitCode === null) await once(watch, "exit");
  const restarted = await cli(
    "host",
    "ensure",
    "--workspace",
    workspace,
    "--config",
    config,
    "--json",
  );
  core = await connectProject(home, restarted);
  // Recovery can still be executing the bind when ensure returns.
  await assertEmbedded(restarted.service, true);
  const expectProjectBlocked = async () => {
    const identity = restarted.service;
    const receipt = await cli(
      "service",
      "stop",
      "--maintenance",
      "--instance",
      identity.serviceId,
      "--expected-generation",
      identity.generation,
      "--request-id",
      randomUUID(),
      "--json",
    );
    assert.equal(receipt.state, "blocked");
    assert.match(receipt.message, /Swarm/);
  };
  baseline = await subscribe();
  seq = baseline.baselineEventSeq;
  assert.notEqual(baseline.hostGeneration, oldGeneration);
  assert.equal(baseline.snapshot.openAsks[0].askId, ask.askId);
  if (!baseline.snapshot.members.find((m) => m.memberId === "reviewer").target.bound) {
    await until((e) => waiting(e) && e.target.bound);
  }
  assert.equal(calls, 2);
  // Sample idle only after the reviewer has rebound and Host has polled power.
  await new Promise((resolve) => setTimeout(resolve, 2200));
  await assertEmbedded(restarted.service);
  await swarm("post", { swarmId, text: "Follow up", mentions: ["reviewer"] });
  await until((e) => e.memberId === "reviewer" && e.state === "working");
  await until(waiting);
  assert.equal(calls, 4);
  assert.equal((await swarm("read", { swarmId })).openAsks.length, 1);
  await swarm("post", { swarmId, resolveAskId: ask.askId });
  assert.equal((await swarm("read", { swarmId })).openAsks.length, 0);
  assert.equal((await swarm("list", { swarmId })).messages.length, 2);
  await writeFile(join(workspace, ".env"), "must stay hidden");
  const overview = await swarm("diff", { swarmId, memberId: "reviewer" });
  assert.equal(overview.diff, "");
  await writeFile(join(workspace, "note.txt"), "safe line\n".repeat(130000));
  let diff = await swarm("diff", { swarmId, memberId: "reviewer", path: "note.txt" });
  const token = diff.token;
  assert(diff.truncated);
  let size = diff.diff.length;
  while (diff.cursor) {
    diff = await swarm("diff", {
      swarmId,
      memberId: "reviewer",
      path: "note.txt",
      cursor: diff.cursor,
    });
    assert.equal(diff.token, token);
    size += diff.diff.length;
  }
  assert(size > 1024 * 1024);
  await rm(join(workspace, "note.txt"));
  const deleted = await swarm("diff", { swarmId, memberId: "reviewer", path: "note.txt" });
  assert.match(deleted.diff, /\+\+\+ \/dev\/null/);
  assert.match(deleted.diff, /-start/);
  await swarm("send", { swarmId, memberId: "reviewer", text: "Check the summary" });
  await until((e) => e.memberId === "reviewer" && e.state === "working");
  await until(waiting);
  const retired = await swarm("control", { swarmId, memberId: "reviewer", action: "retire" });
  assert.equal(retired.state, "retired");
  const worker = await swarm("spawn", {
    swarmId,
    name: "isolated",
    role: "review",
    brief: "Isolated review",
    readOnly: true,
    workspaceMode: "worktree",
    contextMode: "fresh",
  });
  assert(
    worker.target.bound &&
      worker.target.worktreeRef &&
      worker.target.executionProjectId !== logicalProjectId,
  );
  await until((e) => e.memberId === "isolated" && e.state === "working");
  const coordinate = (text) => swarm("send", { swarmId, memberId: "coordinator", text });
  const parked = (e) => e.memberId === "coordinator" && e.state === "waiting";
  anchor = (await coordinate("Committed anchor")).turnId;
  assert(anchor);
  await until(parked);
  const current = (await coordinate("Current uncommitted turn")).turnId;
  assert(current && current !== anchor);
  activeAnchor.resolve(current);
  await until((e) => e.plan === "Check timer");
  await until(parked);
  assert.equal(managerCalls, 5);
  await assertEmbedded(restarted.service, true);
  const snapshot = await swarm("read", { swarmId });
  assert.equal(snapshot.members.find((m) => m.memberId === "isolated").state, "working");
  const child = snapshot.members.find((m) => m.memberId === "forked");
  assert(child.target.readOnly && child.target.bound);
  if (child.state !== "waiting")
    await until((e) => e.memberId === "forked" && e.state === "waiting");
  assert(forkSeen);
  const observed = await core.call("areal/thread/observe", {
    threadId: parent.thread.id,
    mode: "bounded",
  });
  const tools = observed.thread.turns.flatMap((t) => t.items).filter((i) => i.tool);
  const rejection = tools.find(
    (i) => i.tool === "swarm_manage" && i.arguments.name === "uncommitted",
  );
  assert(rejection);
  assert.equal(rejection.success, false);
  assert.equal(rejection.execution.outcome, "failed");
  assert.equal(JSON.parse(rejection.contentItems[0].text).error.code, "FORK_ANCHOR_UNAVAILABLE");
  assert(!tools.some((i) => i.execution.outcome === "unknown"));
  const status = await core.call("areal/server/status", {});
  assert.equal(status.lifecycle.executionOutcomes.uninspectedUnknown, 0);
  assert.equal(status.activeTurns.length, 0);
  await expectProjectBlocked();
  releaseWorker.resolve();
  await until((e) => e.memberId === "isolated" && e.state === "waiting");
  await until(parked);
  assert.equal(managerCalls, 6);
  await expectProjectBlocked();
  const receipt = await cli("host", "stop", "--request-id", randomUUID(), "--json");
  assert.equal(receipt.state, "blocked");
  assert.match(receipt.message, /Swarm/);
  await until((e) => e.status === "closing");
  assert([7, 8].includes(managerCalls));
  await until((e) => e.status === "closed");
  const projects = (await cli("host", "status", "--json")).projects;
  assert.equal(
    projects.find((p) => p.registration.projectId === worker.target.executionProjectId)?.state,
    "stopped",
  );
  const side = await core.call("areal/side/create", {
    sourceThreadId: parent.thread.id,
    requestId: randomUUID(),
  });
  assert.ok(side.thread.id);
  const closed = await core.call("areal/side/close", {
    threadId: side.thread.id,
    requestId: randomUUID(),
  });
  assert.equal(closed.cleanupConfirmed, true);
  // Let Host observe the idle transition on its two-second power poll.
  await new Promise((resolve) => setTimeout(resolve, 2200));
  await assertEmbedded(restarted.service);
  const final = await swarm("read", { swarmId, includeRetired: true });
  assert(final.members.every((m) => m.state === "retired" && !m.target.bound));
  console.log(
    JSON.stringify({
      processSamples,
      sideClosed: closed.cleanupConfirmed,
      recoveredWait: true,
      forkSeen,
      managerCalls,
      rejected: rejection.execution.outcome,
      uninspectedUnknown: status.lifecycle.executionOutcomes.uninspectedUnknown,
      worktreeStopped: true,
      parkedAfterCalls: 2,
      calls,
      events: seq - baseline.baselineEventSeq,
      status: final.status,
      members: final.members.length,
    }),
  );
} finally {
  releaseWorker.resolve();
  activeAnchor.resolve("cleanup");
  if (watch?.exitCode === null) {
    watch.kill();
    await once(watch, "exit");
  }
  core?.socket.terminate();
  model.close();
  try {
    const receipt = await cli(
      "host",
      "settle",
      "--intent",
      "stop-host",
      "--strategy",
      "cancel",
      "--json",
    );
    stopped = receipt.stopped === true;
  } finally {
    if (stopped) await rm(root, { recursive: true, force: true });
    else console.error("Inspect isolated home", root);
  }
  assert(stopped, "Host still running");
}

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve, join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { connect } from "../core-ws-client.mjs";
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
let calls = 0,
  modelFailure;
const model = createServer(async (req, res) => {
  try {
    let input = "";
    for await (const chunk of req) input += chunk;
    const body = JSON.parse(input);
    if (respondToSessionName(body, res)) return;
    const names = body.tools.map((t) => t.function.name);
    for (const name of ["board_post", "board_read", "swarm_wait"])
      assert(names.includes(name), name);
    assert(!names.includes("swarm_manage"));
    const tool = [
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
    ][calls++];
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
    modelFailure = e;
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
  core = await connect(opened.service.endpoint, opened.service.authFile);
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
  await cli("host", "ensure", "--workspace", workspace, "--config", config, "--json");
  baseline = await subscribe();
  seq = baseline.baselineEventSeq;
  assert.notEqual(baseline.hostGeneration, oldGeneration);
  assert.equal(baseline.snapshot.openAsks[0].askId, ask.askId);
  if (!baseline.snapshot.members.find((m) => m.memberId === "reviewer").target.bound) {
    await until((e) => waiting(e) && e.target.bound);
  }
  assert.equal(calls, 2);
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
  await until((e) => e.memberId === "isolated" && e.state === "waiting");
  await swarm("close", { swarmId });
  await until((e) => e.status === "closed");
  const projects = (await cli("host", "status", "--json")).projects;
  assert.equal(
    projects.find((p) => p.registration.projectId === worker.target.executionProjectId)?.state,
    "stopped",
  );
  const final = await swarm("read", { swarmId, includeRetired: true });
  assert(final.members.every((m) => m.state === "retired" && !m.target.bound));
  console.log(
    JSON.stringify({
      recoveredWait: true,
      worktreeStopped: true,
      parkedAfterCalls: 2,
      calls,
      events: seq - baseline.baselineEventSeq,
      status: final.status,
      members: final.members.length,
    }),
  );
} finally {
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

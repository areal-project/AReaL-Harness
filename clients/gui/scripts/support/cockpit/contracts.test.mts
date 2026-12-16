import assert from "node:assert/strict";
import test from "node:test";
import { planFor, validatePlan } from "./plan.mts";
import { startProvider, firstDelta, answer } from "./provider.mts";
import { router } from "./router.mts";
import { scenarioHandles } from "./cleanup.mts";
import { verdict } from "./report.mts";
import { duplicateDetected, minimizePlan } from "./minimize.mts";
import type { Result } from "./live.mts";

test("bounded data-only plans reject drift, projection, injections and missing dependencies", () => {
  const plan = planFor(17);
  assert.deepEqual(validatePlan(plan), plan);
  const cases = [
    { version: 2 },
    { seed: Infinity },
    { seed: -1 },
    { seed: 2 ** 32 },
    { seed: 1.2 },
    { fixture: { id: "../../", digest: plan.fixture.digest } },
    { fixture: { ...plan.fixture, digest: "0".repeat(64) } },
    { mode: "projection" },
    { capabilities: [] },
    { oracles: [] },
    { script: "run()" },
    { url: "https://invalid.test" },
    { steps: plan.steps.toReversed() },
    { steps: plan.steps.slice(1) },
    { steps: Array(100).fill(plan.steps[0]) },
    { steps: plan.steps.with(1, plan.steps[0]) },
    { steps: plan.steps.map((step, i) => (i === 5 ? { ...step, timeout: Infinity } : step)) },
  ];
  for (const change of cases) assert.throws(() => validatePlan({ ...plan, ...change }));
  assert.throws(() => planFor(1, "control", "projection"));
});

type Bytes = string | Buffer;
function peer() {
  const sent: Bytes[] = [];
  let receive: (data: Bytes) => void = () => {};
  let closed: () => void = () => {};
  return {
    sent,
    send(data: Bytes) {
      sent.push(data);
    },
    async close() {
      closed();
    },
    onMessage(callback: (data: Bytes) => void) {
      receive = callback;
    },
    onClose(callback: (code?: number, reason?: string) => void) {
      closed = callback;
    },
    emit(data: Bytes) {
      receive(data);
    },
  };
}
const target = { projectId: "P", threadId: "T", serviceGeneration: "G" };
const send = JSON.stringify({
  method: "session.send",
  params: { threadId: "T" },
  context: { ...target, gatewayGeneration: "H" },
  id: "7",
  commandId: "S",
});
const accepted = JSON.stringify({
  id: "7",
  result: { admissionState: "accepted", commandId: "S" },
});
function connection(wire: ReturnType<typeof router>, connectionId: string) {
  const socket = peer();
  const server = peer();
  wire.attach(socket, server);
  const result = { hostId: "owner", generation: "H", gatewayGeneration: "H", connectionId };
  socket.emit(JSON.stringify({ method: "hello", id: "1" }));
  server.emit(JSON.stringify({ id: "1", result }));
  socket.emit(JSON.stringify({ method: "shell.subscribe", id: "2" }));
  server.emit(JSON.stringify({ id: "2", result: { ...result, snapshot: {} } }));
  return { socket, server };
}

test("frame correlation is local to a connection and passes opaque bytes in both directions", () => {
  const wire = router();
  const other = connection(wire, "other");
  const { socket, server } = connection(wire, "selected");
  wire.arm(target, "drop");
  const unrelated = JSON.stringify({
    ...JSON.parse(send),
    id: "3",
    commandId: "Z",
    params: { threadId: "other" },
  });
  socket.emit(unrelated);
  assert.equal(server.sent.at(-1), unrelated);
  const reply = JSON.stringify({ id: "3", result: { admissionState: "accepted" } });
  server.emit(reply);
  assert.equal(socket.sent.at(-1), reply);
  assert.equal(wire.stats.dispatches, 0);
  socket.emit(send);
  assert.equal(server.sent.at(-1), send);
  const frames = [Buffer.from([0, 255, 1, 0]), Buffer.from(accepted), "  non-json ", '{"id":"9"}'];
  for (const bytes of frames) {
    socket.emit(bytes);
    server.emit(bytes);
    assert.equal(server.sent.at(-1), bytes);
    assert.equal(socket.sent.at(-1), bytes);
  }
  other.server.emit(accepted);
  assert.equal(other.socket.sent.at(-1), accepted);
  assert.equal(wire.stats.hits, 0);
  const before = socket.sent.length;
  server.emit(accepted);
  assert.equal(socket.sent.length, before);
  assert.equal(wire.stats.hits, 1);
  server.emit(accepted);
  assert(wire.stats.invalid);
  assert.throws(() => wire.close());
});

test("holds deliver once on explicit release, closed sockets discard late traffic", () => {
  for (const disconnect of [true, false]) {
    const wire = router();
    const { socket, server } = connection(wire, "one");
    wire.arm(target, "hold");
    socket.emit(send);
    const before = socket.sent.length;
    server.emit(accepted);
    assert.equal(socket.sent.length, before);
    if (disconnect) wire.disconnect();
    wire.release();
    assert.throws(() => wire.release());
    assert.equal(socket.sent.length, before + Number(!disconnect));
    wire.close();
    server.emit("late");
    socket.emit("late");
    assert.notEqual(server.sent.at(-1), "late");
    assert.notEqual(socket.sent.at(-1), "late");
  }
});

test("mismatched reply identity fails closed", () => {
  const wire = router();
  const { socket, server } = connection(wire, "one");
  wire.arm(target, "drop");
  socket.emit(send);
  server.emit(accepted.replace('"S"', '"wrong"'));
  assert(wire.stats.invalid);
  assert.equal(wire.stats.hits, 0);
});

test("ordinal SSE ignores prompts, finishes or cancels held responses and accounts for close", async () => {
  const provider = await startProvider(3, ["hold", "hold", "finish"]);
  const post = () =>
    fetch("http://127.0.0.1:" + provider.port + "/v1/chat/completions", {
      method: "POST",
      body: "identical",
      signal: AbortSignal.timeout(5000),
    });
  try {
    const first = await post();
    const reader = first.body!.getReader();
    assert(new TextDecoder().decode((await reader.read()).value).includes(firstDelta));
    provider.release(1, "finish");
    assert(
      new TextDecoder()
        .decode((await reader.read()).value)
        .includes(answer.slice(firstDelta.length)),
    );
    assert((await reader.read()).done);
    const second = await post();
    provider.release(2, "cancel");
    await assert.rejects(second.text());
    await (await post()).text();
  } finally {
    await provider.close();
  }
  assert.deepEqual(
    provider.records.map((r) => [r.attempt, r.ordinal, r.closed, r.finished]),
    [
      [3, 1, true, true],
      [3, 2, true, false],
      [3, 3, true, true],
    ],
  );
});

test("minimization rejects a changed assertion, action, missing hit and failed cleanup", async () => {
  const original: Result = {
    stage: "terminal",
    passed: false,
    failure: { kind: "business", assertionId: "singleDispatch", action: "V" },
    cleanup: {
      status: "passed",
      completed: [...scenarioHandles],
      failures: [],
      removed: true,
      processesExited: true,
      receipt: "completed",
      locksReleased: 1,
    },
    stats: { hits: 1, reads: 1, dispatches: 2, withheld: 0, invalid: false, mutationReply: true },
  };
  assert(duplicateDetected(original));
  for (const key of ["hit", "cleanup", "missing", "action", "assertion"]) {
    const result = structuredClone(original);
    if (key === "hit") result.stats!.hits = 0;
    if (key === "cleanup") result.cleanup.status = "failed";
    if (key === "missing") result.cleanup.completed.pop();
    if (key === "action") result.failure!.action = "S";
    if (key === "assertion") result.failure!.assertionId = "other";
    if (["hit", "cleanup", "missing"].includes(key))
      assert.equal(verdict(result)?.kind, "infrastructure");
    await assert.rejects(minimizePlan(planFor(1, "mutation"), original, async () => result));
  }
});

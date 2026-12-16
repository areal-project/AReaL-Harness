import assert from "node:assert/strict";
import test from "node:test";
import { planFor, validatePlan, OracleFailure, faults, isFault } from "./plan.mts";
import { cancelHeld, startProvider, firstDelta, answer, retryScript } from "./provider.mts";
import { router } from "./router.mts";
import { scenarioHandles } from "./cleanup.mts";
import { originalReceipt, resendOnRecovery, timedOut } from "./scenario.mts";
import { detected, identity, verdict } from "./report.mts";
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

test("live faults accept only the named script and matching mutation evidence", () => {
  for (const name of Object.keys(faults)) {
    assert(isFault(name));
    const plan = planFor(17, "mutation", "live", name);
    assert.deepEqual(validatePlan(plan), plan);
    assert.throws(() => validatePlan({ ...plan, steps: plan.steps.toReversed() }));
    assert.throws(() =>
      validatePlan({ ...plan, fixture: { ...plan.fixture, digest: "0".repeat(64) } }),
    );
    assert.throws(() => validatePlan({ ...plan, variant: "withheld" }));
    assert.throws(() =>
      validatePlan({
        ...plan,
        steps: [plan.steps[0], { ...plan.steps[1], url: "http://localhost" }],
      }),
    );
    const stats = {
      ...original.stats!,
      hits: name === "host-restart-retirement" ? 2 : name === "empty-stream-retry" ? 3 : 1,
    };
    const result: Result = {
      ...original,
      stats,
      failure: { ...original.failure!, assertionId: faults[name].oracle },
      events: [{ source: "driver", step: "V", event: faults[name].mutation }],
    };
    if (name === "error-propagation" || name === "empty-stream-retry") {
      assert(!detected(name, result));
      result.events!.push(
        name === "error-propagation"
          ? { source: "renderer", step: "V", event: "wrongReadPresentation" }
          : { source: "provider", step: "V", event: "fourthAttempt" },
      );
    }
    assert(detected(name, result));
    assert(!detected(name, { ...result, events: [] }));
    assert(!detected(name, { ...result, failure: { ...result.failure!, assertionId: "other" } }));
    assert(!detected(name, { ...result, stats: { ...stats, hits: 0 } }));
    assert(!detected(name, { ...result, cleanup: { ...result.cleanup, receipt: undefined } }));
    assert(
      !detected(name, {
        ...result,
        cleanup: { ...result.cleanup, completed: scenarioHandles.toReversed() },
      }),
    );
  }
  assert(!isFault("__proto__"));
});

test("three empty HTTP 200 streams precede a healthy completion", async () => {
  const provider = await startProvider(3, retryScript);
  try {
    for (const action of retryScript) {
      const response = await fetch("http://127.0.0.1:" + provider.port + "/v1/chat/completions", {
        method: "POST",
        body: "{}",
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "text/event-stream");
      const body = await response.text();
      if (action === "empty") assert.equal(body, "");
      else assert(body.includes("[DONE]"));
    }
    assert.deepEqual(
      provider.records.map((r) => r.action),
      retryScript,
    );
  } finally {
    await provider.close();
  }
});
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
function connection(
  wire: ReturnType<typeof router>,
  connectionId: string,
  generation = "H",
  hostId = "owner",
) {
  const socket = peer();
  const server = peer();
  wire.attach(socket, server);
  const result = { hostId, generation, gatewayGeneration: generation, connectionId };
  socket.emit(JSON.stringify({ method: "hello", id: "1" }));
  server.emit(JSON.stringify({ id: "1", result }));
  socket.emit(JSON.stringify({ method: "shell.subscribe", id: "2" }));
  server.emit(JSON.stringify({ id: "2", result: { ...result, snapshot: {} } }));
  return { socket, server };
}

test("stale cursor and classification mutation bind to one connection, request and thread", () => {
  const wire = router();
  const other = connection(wire, "other");
  const { socket, server } = connection(wire, "one");
  wire.armHistory(target, true);
  const frame = {
    id: "H",
    method: "session.open",
    context: target,
    params: { threadId: "T", view: "conversation" },
  };
  other.socket.emit(JSON.stringify(frame));
  assert.equal(other.server.sent.at(-1), JSON.stringify(frame));
  const unrelated = JSON.stringify({ ...frame, params: { ...frame.params, threadId: "other" } });
  socket.emit(unrelated);
  assert.equal(server.sent.at(-1), unrelated);
  socket.emit(JSON.stringify(frame));
  const opened = { ...target, subscriptionId: "sub", gatewayGeneration: "H", connectionId: "one" };
  server.emit(JSON.stringify({ id: "H", result: opened }));
  const read = JSON.parse(String(server.sent.at(-1)));
  assert.equal(read.method, "session.history");
  assert.equal(read.params.subscriptionId, "sub");
  assert.equal(read.params.cursor, "stale");
  assert.notEqual(read.id, "H");
  const reply = JSON.stringify({
    id: read.id,
    error: {
      code: "HISTORY_CURSOR_STALE",
      retryable: false,
      coreError: { code: -32012, data: { reason: "HISTORY_CURSOR_STALE", retryable: false } },
    },
  });
  other.server.emit(reply);
  assert.equal(other.socket.sent.at(-1), reply);
  assert.equal(wire.stats.hits, 0);
  server.emit(reply);
  assert.equal(wire.stats.hits, 1);
  assert.equal(wire.historyError?.code, "CORE_UNAVAILABLE");
  assert.equal(wire.nativeRead?.code, -32012);
  const received = JSON.parse(String(socket.sent.at(-1)));
  assert.equal(received.id, "H");
  assert.equal(received.error.retryable, true);
  assert.equal(received.error.code, "CORE_UNAVAILABLE");
  assert(!JSON.stringify(received).includes("HISTORY_CURSOR_STALE"));
  server.emit(reply);
  assert(wire.stats.invalid);
  wire.close();
});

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
  assert.doesNotThrow(() => wire.close());
  assert.equal(verdict({ ...original, stats: wire.stats })?.assertionId, "fault");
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
    assert.equal(wire.release(), !disconnect);
    assert.throws(() => wire.release());
    assert.equal(socket.sent.length, before + Number(!disconnect));
    wire.close();
    server.emit("late");
    socket.emit("late");
    assert.notEqual(server.sent.at(-1), "late");
    assert.notEqual(socket.sent.at(-1), "late");
  }
});

function readOn(next: ReturnType<typeof connection>, generation: string) {
  next.socket.emit(
    JSON.stringify({
      method: "command.read",
      id: "read",
      params: { commandId: "S" },
      context: {
        projectId: "P",
        serviceGeneration: generation + "-service",
        gatewayGeneration: generation,
      },
    }),
  );
  next.server.emit(
    JSON.stringify({
      id: "read",
      result: {
        commandId: "S",
        method: "session.send",
        admissionState: "accepted",
        submissionUnknown: false,
        threadId: "T",
        turnId: "U",
      },
    }),
  );
}

test("retirement requires a closed origin and the same Host in a new generation", () => {
  for (const [generation, owner, close] of [
    ["H", "owner", true],
    ["J", "other", true],
    ["J", "owner", false],
  ] as const) {
    const wire = router();
    const first = connection(wire, "one");
    wire.arm(target, "hold", false, true);
    first.socket.emit(send);
    first.server.emit(accepted);
    if (close) wire.disconnect();
    readOn(connection(wire, "two", generation, owner), generation);
    assert(wire.stats.invalid);
    assert.equal(wire.receipt, undefined);
    wire.close();
  }
});

test("retirement rearms only after reconciliation and counts sends across generations", () => {
  const wire = router();
  const first = connection(wire, "one");
  const arm = () => wire.arm(target, "hold", false, true);
  arm();
  first.socket.emit(send);
  first.server.emit(accepted);
  assert.throws(arm);
  wire.disconnect();
  const next = connection(wire, "two", "J");
  assert.throws(arm);
  readOn(next, "J");
  assert.equal(wire.receipt?.serviceGeneration, "J-service");
  assert.throws(arm);
  assert.equal(wire.release(), false);
  arm();
  assert.equal(wire.receipt, undefined);
  next.socket.emit(send.replace('"H"', '"J"'));
  next.server.emit(accepted);
  assert.equal(wire.stats.hits, 2);
  void next.server.close();
  const last = connection(wire, "three", "K");
  readOn(last, "K");
  assert.equal(wire.release(), false);
  assert.throws(arm);
  last.socket.emit(send.replace('"T"', '"other"'));
  assert.equal(wire.stats.dispatches, 3);
  assert.equal(wire.stats.hits, 2);
  assert(!wire.stats.invalid);
  wire.close();
});

test("an unaccepted send is a missed injection, not a broken transport", () => {
  const wire = router();
  const { socket, server } = connection(wire, "one");
  wire.arm(target, "drop");
  socket.emit(send);
  const frame = JSON.stringify({ id: "7", error: { code: "unavailable" } });
  server.emit(frame);
  assert.equal(socket.sent.at(-1), frame);
  assert.equal(wire.stats.invalid, false);
  wire.close();
  assert.equal(verdict({ ...original, stats: wire.stats })?.assertionId, "fault");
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
  stats: { hits: 1, reads: 1, dispatches: 2, withheld: 0, invalid: false, redispatches: 1 },
};
test("early business failures survive partial hits, missing injections and success remain guarded", () => {
  for (const [name, hits, assertionId] of [
    ["host-restart-retirement", 1, "originalReceipt"],
    ["empty-stream-retry", 1, "failedTurn"],
    ["empty-stream-retry", 2, "retryCeiling"],
  ] as const) {
    const stats = { ...original.stats!, hits };
    const failure = { ...original.failure!, assertionId };
    const early = { ...original, stats, failure };
    assert.deepEqual(verdict(early, name), failure);
    assert.equal(verdict({ ...early, stats: { ...stats, hits: 0 } }, name)?.assertionId, "fault");
    assert.equal(
      verdict({ ...early, stats: { ...stats, invalid: true } }, name)?.assertionId,
      "fault",
    );
    assert.equal(
      verdict({ ...early, stage: "done", passed: true, failure: undefined }, name)?.assertionId,
      "fault",
    );
  }
});

test("only a failed crash phase can finish cleanup with verified exit in place of a receipt", () => {
  const result: Result = {
    ...original,
    stage: "crash",
    stats: { ...original.stats!, hits: 2 },
    cleanup: { ...original.cleanup, receipt: undefined, crashExit: true },
    failure: { ...original.failure!, assertionId: "retirement" },
  };
  const name = "host-restart-retirement";
  assert.equal(verdict(result, name)?.assertionId, "retirement");
  assert.equal(verdict(result)?.assertionId, "cleanup");
  assert.equal(
    verdict({ ...result, passed: true, stage: "done", failure: undefined }, name)?.assertionId,
    "cleanup",
  );
  for (const key of ["processesExited", "locksReleased", "removed", "crashExit"]) {
    assert.equal(
      verdict({ ...result, cleanup: { ...result.cleanup, [key]: undefined } }, name)?.assertionId,
      "cleanup",
    );
  }
});

test("live timeouts identify the business assertion", () => {
  for (const [stage, assertionId] of [
    ["retry-terminal", "failedTurn"],
    ["healthy-turn", "healthyTurn"],
    ["fresh-receipt", "originalReceipt"],
    ["crash-exit", "retirement"],
  ])
    assert.throws(
      () => timedOut(stage, false),
      (e) => e instanceof OracleFailure && e.message === assertionId,
    );
});

test("Host command.read product failures stay visible and leave the transport healthy", () => {
  const good = {
    commandId: "S",
    method: "session.send",
    submissionUnknown: false,
    admissionState: "accepted",
    threadId: "T",
    turnId: "U",
  };
  for (const payload of [
    { error: { code: "notFound" } },
    {},
    { result: { admissionState: "notFound" } },
    { result: { ...good, admissionState: "unknown" } },
    { result: { ...good, threadId: "other" } },
    { result: { ...good, turnId: null } },
  ]) {
    const wire = router();
    const first = connection(wire, "one");
    wire.arm(target, "drop", true);
    first.socket.emit(send);
    first.server.emit(accepted);
    wire.disconnect();
    const next = connection(wire, "two");
    next.socket.emit(
      JSON.stringify({
        id: "read",
        method: "command.read",
        params: { commandId: "S" },
        context: { ...target, gatewayGeneration: "H" },
      }),
    );
    const raw = JSON.stringify({ id: "read", ...payload });
    next.server.emit(raw);
    assert.equal(next.socket.sent.at(-1), raw);
    assert.equal(wire.stats.withheld, 0);
    assert.equal(wire.stats.invalid, false);
    assert(wire.receipt);
    assert.throws(
      () => originalReceipt(wire.receipt!, "U"),
      (error) => {
        assert(error instanceof OracleFailure);
        wire.close();
        const failure = verdict({
          ...original,
          stats: wire.stats,
          failure: { kind: "business", action: "V", assertionId: error.message },
        });
        assert.deepEqual(failure, {
          kind: "business",
          action: "V",
          assertionId: "originalReceipt",
        });
        return true;
      },
    );
  }
});

test("plans accept independent edits, distinct references and either arming order", () => {
  const plan = planFor(17);
  plan.steps.splice(2, 0, { op: "edit", ref: "Extra", textKey: "short" });
  [plan.steps[3], plan.steps[4]] = [plan.steps[4], plan.steps[3]];
  assert.deepEqual(validatePlan(plan), plan);
});

test("minimization retains a step needed for the original failure", async () => {
  const input = planFor(17, "mutation");
  const changed = structuredClone(original);
  changed.failure!.assertionId = "visibleAnswer";
  assert.deepEqual(await minimizePlan(input, original, async () => changed), input);
});

test("verification identity preserves PR parents and rejects unsafe nested fields", () => {
  const previous = process.env.AREAL_VERIFICATION_IDENTITY;
  const pr = {
    planHash: "local",
    sourceRevision: "fa226a440a4034f2002c102a44d628acc68ae2c2",
    baseRevision: "f0fc54a88b90e0e55973980b5a45ad7345a45895",
    prComparison: {
      parents: [
        "f0fc54a88b90e0e55973980b5a45ad7345a45895",
        "96a53c0605efbede506d48741881810ffa2cacec",
      ],
      fallbackReason: null,
    },
    ciRunId: null,
    ciAttempt: null,
  };
  try {
    process.env.AREAL_VERIFICATION_IDENTITY = JSON.stringify(pr);
    assert.deepEqual(identity(), pr);
    for (const bad of [["/secret"], [{ token: "bad" }], [["https://invalid.test"]]]) {
      process.env.AREAL_VERIFICATION_IDENTITY = JSON.stringify({ prComparison: { parents: bad } });
      assert.throws(() => identity());
    }
  } finally {
    if (previous === undefined) delete process.env.AREAL_VERIFICATION_IDENTITY;
    else process.env.AREAL_VERIFICATION_IDENTITY = previous;
  }
});

test("a withheld recheck timeout is a product failure", () => {
  assert.throws(
    () => timedOut("withheld-recheck", true),
    (error) => error instanceof OracleFailure && error.message === "unknown",
  );
  assert.throws(
    () => timedOut("command-read", true),
    (error) => !(error instanceof OracleFailure),
  );
});

test("cleanup tolerates an already destroyed held response", () => {
  let calls = 0;
  const held = new Map([
    [
      1,
      {
        destroyed: true,
        destroy() {
          assert.fail();
        },
      },
    ],
    [
      2,
      {
        destroyed: false,
        destroy() {
          calls++;
        },
      },
    ],
  ]);
  cancelHeld(held);
  cancelHeld(held);
  assert.equal(calls, 1);
  assert.equal(held.size, 0);
});

test("minimization rejects missing hit, transport faults, infrastructure or incomplete cleanup", async () => {
  assert(duplicateDetected(original));
  for (const key of ["hit", "transport", "cleanup", "missing", "infrastructure"]) {
    const result = structuredClone(original);
    if (key === "hit") result.stats!.hits = 0;
    if (key === "transport") result.stats!.invalid = true;
    if (key === "cleanup") result.cleanup.status = "failed";
    if (key === "missing") result.cleanup.completed.pop();
    if (key === "infrastructure") result.failure!.kind = "infrastructure";
    assert.equal(verdict(result)?.kind, "infrastructure");
    await assert.rejects(minimizePlan(planFor(1, "mutation"), original, async () => result));
  }
});

test("non-mutation minimization removes multiple edits and retains necessary steps", async () => {
  const input = planFor(8);
  input.steps.splice(
    2,
    0,
    { op: "edit", ref: "Keep", textKey: "short" },
    { op: "edit", ref: "Extra", textKey: "short" },
  );
  input.steps.at(-1)!.ref = "Check";
  const failed: Result = {
    ...original,
    stats: { ...original.stats!, dispatches: 1, redispatches: 0 },
    failure: { kind: "business", action: "Check", assertionId: "visibleAnswer" },
  };
  for (const other of [
    { ...failed, stage: "done", passed: true, failure: undefined },
    { ...failed, failure: { ...failed.failure!, action: "H" } },
    { ...failed, failure: { ...failed.failure!, assertionId: "singleTurn" } },
  ]) {
    const smallest = await minimizePlan(input, failed, async (candidate) =>
      candidate.steps.some((step) => step.ref === "Keep") ? failed : other,
    );
    assert.deepEqual(
      smallest.steps.filter((step) => step.op === "edit").map((step) => step.ref),
      ["Keep"],
    );
    assert.equal(smallest.steps.at(-1)?.ref, "Check");
    assert.equal(smallest.steps.length, 10);
  }
});

test("plan references are ordered, typed and bound to the declared action", () => {
  const plan = planFor(7);
  plan.steps[0].ref = "Start";
  for (const action of plan.steps)
    if ("target" in action && action.target === "T") action.target = "Start";
  assert.deepEqual(validatePlan(plan), plan);
  for (const change of [
    { target: "S" },
    { target: "D" },
    { target: "https://invalid.test" },
    { ref: "../bad" },
    { op: "eval" },
    { textKey: "run()" },
  ]) {
    const steps = plan.steps.with(4, {
      ...plan.steps[4],
      ...change,
    } as (typeof plan.steps)[number]);
    assert.throws(() => validatePlan({ ...plan, steps }));
  }
});

test("the client sends exactly one duplicate through reconnect ingress", () => {
  const events: string[] = [];
  const wire = router((event) => events.push(event));
  const first = connection(wire, "one");
  class Client {
    url = "ws://localhost/host/socket";
    ingress: (data: Bytes) => void;
    constructor(ingress: (data: Bytes) => void) {
      this.ingress = ingress;
    }
    send(data: Parameters<WebSocket["send"]>[0]) {
      assert(typeof data === "string");
      this.ingress(data);
    }
  }
  const saved = Client.prototype.send;
  resendOnRecovery("T", Client.prototype);
  wire.arm(target, "drop");
  new Client(first.socket.emit).send(send);
  first.server.emit(accepted);
  wire.disconnect();
  const next = connection(wire, "two");
  const client = new Client(next.socket.emit);
  const read = {
    method: "command.read",
    params: { commandId: "S" },
    context: { ...target, gatewayGeneration: "H" },
  };
  client.send(JSON.stringify({ ...read, id: "other", params: { commandId: "Z" } }));
  assert.equal(wire.stats.dispatches, 1);
  client.send(JSON.stringify({ ...read, id: "read" }));
  const duplicate = JSON.parse(String(next.server.sent.at(-1)));
  assert.notEqual(duplicate.id, "7");
  assert.deepEqual({ ...duplicate, id: "7" }, JSON.parse(send));
  client.send(JSON.stringify({ ...read, id: "read2" }));
  assert.equal(Client.prototype.send, saved);
  assert.equal(wire.stats.dispatches, 2);
  assert.equal(wire.stats.redispatches, 1);
  assert.equal(events.filter((e) => e === "dispatch").length, 2);
  assert.equal(events.filter((e) => e === "redispatch").length, 1);
  wire.close();
});

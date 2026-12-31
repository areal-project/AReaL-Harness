import { awaitingCreation, type SideSlot } from "../side-chat-session/side-chat-session.ts";
import {
  DeterministicScheduler,
  SeededRandom,
  SimulationInvariantError,
  assertDuplicateIdempotent,
  assertStateInvariants,
  runDeterministicSimulation,
  simulationSeedFromEnvironment,
} from "./deterministicSim.ts";

function test(name: string, run: () => void) {
  try {
    run();
  } catch (cause) {
    throw new Error(name, { cause });
  }
}

function expectThrows(run: () => void, expectedFragment: string) {
  try {
    run();
  } catch (cause) {
    if (cause instanceof Error && cause.message.includes(expectedFragment)) return;
    throw cause;
  }
  throw new Error(`expected error containing "${expectedFragment}"`);
}

function makeSlot(overrides: Partial<SideSlot> = {}): SideSlot {
  return {
    projectId: "p",
    parentThreadId: "t",
    slotId: "pending:r1",
    requestId: "r1",
    createdAt: 1,
    prompt: "hello",
    ordinal: 1,
    status: "watching",
    childId: "child-1",
    ...overrides,
  };
}

test("seeded random and scheduler replay exactly and enforce bounds", () => {
  const one = new SeededRandom(17);
  const two = new SeededRandom(17);
  const other = new SeededRandom(18);
  const zero = new SeededRandom(0);
  const fallback = new SeededRandom(0x6d2b79f5);
  const first: number[] = [];
  const second: number[] = [];
  for (let index = 0; index < 8; index++) {
    first.push(one.integer(1000));
    second.push(two.integer(1000));
  }
  if (JSON.stringify(first) !== JSON.stringify(second)) throw Error("PRNG was not reproducible");
  if (other.integer(100000) === new SeededRandom(17).integer(100000))
    throw Error("distinct seeds produced identical PRNG streams");
  if (zero.integer(100000) !== fallback.integer(100000))
    throw Error("zero seed did not normalize to default state");
  expectThrows(() => one.integer(0), "positive integer");
  expectThrows(() => one.integer(-1), "positive integer");
  expectThrows(() => one.integer(1.5), "positive integer");
  expectThrows(() => one.pick([]), "empty list");
  if (!["a", "b"].includes(one.pick(["a", "b"]))) throw Error("pick returned invalid item");

  const scheduler = new DeterministicScheduler(17, 2);
  const events: string[] = [];
  scheduler.schedule(3, "late", () => events.push("late"));
  scheduler.schedule(0, "tie-a", () => events.push("tie-a"));
  scheduler.schedule(0, "tie-b", () => events.push("tie-b"));
  if (scheduler.pending !== 3) throw Error("pending count mismatch");
  expectThrows(() => scheduler.schedule(-1, "neg", () => {}), "non-negative");
  expectThrows(() => scheduler.schedule(Number.NaN, "nan", () => {}), "non-negative");
  scheduler.run();
  if (events[2] !== "late" || scheduler.trace.length !== 2)
    throw Error("clock ordering or trace cap failed");

  const tieFirsts = new Set<string>();
  for (let s = 0; s < 16; s++) {
    const tieScheduler = new DeterministicScheduler(s);
    const order: string[] = [];
    tieScheduler.schedule(0, "a", () => order.push("a"));
    tieScheduler.schedule(0, "b", () => order.push("b"));
    tieScheduler.run();
    tieFirsts.add(order[0]!);
  }
  if (!tieFirsts.has("a") || !tieFirsts.has("b"))
    throw Error("tie-breaking did not randomize across seeds");

  const bounded = new DeterministicScheduler(3);
  bounded.schedule(0, "a", () => {});
  bounded.schedule(1, "b", () => {});
  expectThrows(() => bounded.run(1), "step limit");
});

test("environment seed is explicit and validated", () => {
  if (simulationSeedFromEnvironment({ AREAL_SIM_SEED: "4294967297" }) !== 1)
    throw Error("seed was not normalized to uint32");
  if (simulationSeedFromEnvironment({ AREAL_SIM_SEED: "" }, 7) !== 7)
    throw Error("empty seed did not use fallback");
  if (simulationSeedFromEnvironment(undefined, 7) !== 7)
    throw Error("fallback seed was not used when env is omitted");
  expectThrows(() => simulationSeedFromEnvironment({ AREAL_SIM_SEED: "bad" }), "AREAL_SIM_SEED");
});

test("state invariants reject duplicate slots, multi-pending, bad ordinals, lost errors and non-idempotence", () => {
  const base = {
    seed: 1,
    trace: [],
    slotOrdinals: new Map<string, number>(),
    expectedFailed: new Map<string, string>(),
  };
  const s1 = makeSlot();
  const s2 = makeSlot({ slotId: "pending:r2", requestId: "r2", ordinal: 2 });
  assertStateInvariants({ ...base, state: [s1, s2], slotOrdinals: new Map(), terminal: true });

  expectThrows(
    () => assertStateInvariants({ ...base, state: [s1, makeSlot()], slotOrdinals: new Map() }),
    "duplicate slot",
  );
  expectThrows(
    () =>
      assertStateInvariants({
        ...base,
        state: [makeSlot({ status: "creating", childId: undefined })],
        slotOrdinals: new Map(),
        terminal: true,
      }),
    "orphaned pending slot",
  );
  expectThrows(
    () =>
      assertStateInvariants({
        ...base,
        state: [
          makeSlot({
            slotId: "pending:a",
            requestId: "a",
            ordinal: 1,
            status: "creating",
            childId: undefined,
          }),
          makeSlot({
            slotId: "pending:b",
            requestId: "b",
            ordinal: 2,
            status: "unknown",
            childId: undefined,
          }),
        ],
        slotOrdinals: new Map(),
      }),
    "multiple awaitingCreation",
  );
  expectThrows(
    () =>
      assertStateInvariants({
        ...base,
        state: [makeSlot({ ordinal: 0 })],
        slotOrdinals: new Map(),
      }),
    "invalid ordinal",
  );
  expectThrows(
    () =>
      assertStateInvariants({
        ...base,
        state: [makeSlot({ slotId: "a", ordinal: 1 }), makeSlot({ slotId: "b", ordinal: 1 })],
        slotOrdinals: new Map(),
      }),
    "duplicate ordinal",
  );
  expectThrows(
    () =>
      assertStateInvariants({
        ...base,
        state: [makeSlot({ slotId: "pending:r1", ordinal: 2 })],
        slotOrdinals: new Map([["pending:r1", 1]]),
      }),
    "ordinal for pending:r1 changed",
  );
  expectThrows(
    () =>
      assertStateInvariants({
        ...base,
        state: [makeSlot({ status: "failed", error: "" })],
        slotOrdinals: new Map(),
      }),
    "lost its error",
  );
  expectThrows(
    () =>
      assertStateInvariants({
        ...base,
        state: [makeSlot({ status: "failed", requestId: "r1", error: "wrong" })],
        slotOrdinals: new Map(),
        expectedFailed: new Map([["r1", "expected"]]),
      }),
    "lost error metadata",
  );
  expectThrows(
    () =>
      assertStateInvariants({
        ...base,
        state: [],
        slotOrdinals: new Map(),
        expectedFailed: new Map([["r1", "expected"]]),
      }),
    "lost error metadata",
  );
  assertDuplicateIdempotent(1, [], [s1], { state: [s1], effects: [] }, "r1");
  expectThrows(
    () =>
      assertDuplicateIdempotent(
        1,
        [],
        [s1],
        { state: [s1], effects: [{ type: "closeChild" }] },
        "r1",
      ),
    "not idempotent",
  );
  expectThrows(
    () => assertDuplicateIdempotent(1, [], [s1], { state: [], effects: [] }, "r1"),
    "not idempotent",
  );
});

test("side-chat simulation covers 128 seeds with monotonic timeline, live settles, retries and zero pending orphans", () => {
  const replayA = runDeterministicSimulation(42, { steps: 72 });
  const replayB = runDeterministicSimulation(42, { steps: 72 });
  if (JSON.stringify(replayA) !== JSON.stringify(replayB))
    throw Error("simulation was not deterministic");

  let reconnects = 0;
  let steps = 0;
  let totalLive = 0;
  let totalRetries = 0;
  let totalSettles = 0;
  let maxActionAt = 0;
  for (let seed = 0; seed < 128; seed++) {
    const result = runDeterministicSimulation(seed, { steps: 72 });
    reconnects += result.reconnects;
    steps += result.executedSteps;
    if (!result.trace.length) throw Error(`seed ${seed} had no trace`);
    for (const slot of result.state) {
      if (awaitingCreation(slot))
        throw Error(`seed ${seed} ended with orphaned pending slot ${slot.slotId}`);
      if (slot.status === "live") totalLive++;
    }
    let prevStepAt = -1;
    for (const entry of result.trace) {
      if (entry.label.startsWith("user:") || entry.label.startsWith("transport:")) {
        if (!entry.label.includes(":rpc:") && !entry.label.includes(":duplicate:")) {
          if (entry.at <= prevStepAt)
            throw Error(`seed ${seed} action timestamps were not strictly monotonic`);
          prevStepAt = entry.at;
          if (entry.at > maxActionAt) maxActionAt = entry.at;
        }
      }
      if (entry.label.startsWith("retry:rpc:")) totalRetries++;
      if (entry.label.startsWith("settle:live:")) totalSettles++;
    }
  }
  if (reconnects === 0 || steps < 128) throw Error("fault schedule did not execute");
  if (maxActionAt < 72) throw Error(`schedule remained compressed: maxActionAt=${maxActionAt}`);
  if (totalLive === 0 || totalSettles === 0)
    throw Error("simulation never reached settled live state");
  if (totalRetries < 10) throw Error(`expected retries across 128 seeds, got ${totalRetries}`);
});

test("invariant failures carry an exact reproduction command and trace", () => {
  const error = new SimulationInvariantError(
    9,
    [{ step: 3, at: 4, label: "rpc:duplicate" }],
    "broken",
  );
  if (!error.message.includes("AREAL_SIM_SEED=9 node scripts/run-client-sim.mjs"))
    throw Error("missing reproduction command");
  if (!error.message.includes("3@4:rpc:duplicate")) throw Error("missing minimized trace");
  const empty = new SimulationInvariantError(2, [], "empty");
  if (!empty.message.includes("<empty>")) throw Error("missing empty trace sentinel");
});

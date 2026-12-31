import {
  awaitingCreation,
  beginSideSubmit,
  closeSlot,
  onCreateResolved,
  settleSideSlot,
  type SideOwner,
  type SideState,
} from "../side-chat-session/side-chat-session.ts";

/** A small, dependency-free PRNG whose output is stable across Node versions. */
export class SeededRandom {
  readonly seed: number;
  private value: number;

  constructor(seed: number) {
    this.seed = seed >>> 0;
    this.value = this.seed || 0x6d2b79f5;
  }

  next(): number {
    this.value = (this.value + 0x6d2b79f5) >>> 0;
    let t = this.value;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  }

  integer(maxExclusive: number): number {
    if (!Number.isInteger(maxExclusive) || maxExclusive <= 0)
      throw new RangeError("maxExclusive must be a positive integer");
    return Math.floor(this.next() * maxExclusive);
  }

  pick<T>(values: readonly T[]): T {
    if (!values.length) throw new RangeError("cannot pick from an empty list");
    return values[this.integer(values.length)]!;
  }
}

export type SimulationTraceEntry = {
  step: number;
  at: number;
  label: string;
};

type ScheduledTask = {
  at: number;
  order: number;
  label: string;
  run: () => void;
};

/** Virtual monotonic time and deterministic FIFO/randomized tie scheduling. */
export class DeterministicScheduler {
  readonly trace: SimulationTraceEntry[] = [];
  private readonly random: SeededRandom;
  private readonly queue: ScheduledTask[] = [];
  private readonly maxTrace: number;
  private nextOrder = 0;
  private step = 0;
  now = 0;

  constructor(seed: number, maxTrace = 240) {
    this.random = new SeededRandom(seed ^ 0x9e3779b9);
    this.maxTrace = maxTrace;
  }

  schedule(delay: number, label: string, run: () => void): void {
    if (!Number.isFinite(delay) || delay < 0) throw new RangeError("delay must be non-negative");
    this.queue.push({ at: this.now + Math.floor(delay), order: this.nextOrder++, label, run });
  }

  get pending(): number {
    return this.queue.length;
  }

  run(maxSteps = 10_000): void {
    while (this.queue.length) {
      if (this.step >= maxSteps) throw new Error("deterministic scheduler exceeded its step limit");
      const at = Math.min(...this.queue.map((task) => task.at));
      const ready = this.queue.filter((task) => task.at === at);
      const selected = ready.length === 1 ? ready[0]! : ready[this.random.integer(ready.length)]!;
      const index = this.queue.indexOf(selected);
      this.queue.splice(index, 1);
      this.now = selected.at;
      this.trace.push({ step: this.step++, at: this.now, label: selected.label });
      if (this.trace.length > this.maxTrace) this.trace.shift();
      selected.run();
    }
  }
}

export type SimulationOptions = {
  steps?: number;
  owner?: SideOwner;
};

export type SimulationResult = {
  seed: number;
  state: SideState;
  trace: readonly SimulationTraceEntry[];
  executedSteps: number;
  reconnects: number;
};

export class SimulationInvariantError extends Error {
  readonly seed: number;
  readonly trace: readonly SimulationTraceEntry[];

  constructor(seed: number, trace: readonly SimulationTraceEntry[], reason: string) {
    const compactTrace = trace.map((item) => `${item.step}@${item.at}:${item.label}`).join(" -> ");
    super(
      `AREAL_SIM_SEED=${seed} node scripts/run-client-sim.mjs\n` +
        `simulation invariant failed: ${reason}\n` +
        `schedule trace: ${compactTrace || "<empty>"}`,
    );
    this.name = "SimulationInvariantError";
    this.seed = seed;
    this.trace = trace;
  }
}

export type InvariantContext = {
  seed: number;
  trace: readonly SimulationTraceEntry[];
  state: SideState;
  slotOrdinals: Map<string, number>;
  expectedFailed: ReadonlyMap<string, string>;
  terminal?: boolean;
};

export function assertStateInvariants(ctx: InvariantContext): void {
  const { seed, trace, state, slotOrdinals, expectedFailed, terminal } = ctx;
  const slotIds = new Set<string>();
  const pendingByOwner = new Map<string, number>();
  const ordinalsByOwner = new Map<string, Set<number>>();
  for (const slot of state) {
    if (slotIds.has(slot.slotId))
      throw new SimulationInvariantError(seed, trace, `duplicate slot ${slot.slotId}`);
    slotIds.add(slot.slotId);
    const ownerKey = `${slot.projectId}:${slot.parentThreadId}`;
    if (awaitingCreation(slot)) {
      if (terminal)
        throw new SimulationInvariantError(
          seed,
          trace,
          `orphaned pending slot ${slot.slotId} (${slot.status}) after terminal drain`,
        );
      const pendingCount = (pendingByOwner.get(ownerKey) ?? 0) + 1;
      if (pendingCount > 1)
        throw new SimulationInvariantError(
          seed,
          trace,
          `multiple awaitingCreation slots for owner ${ownerKey}`,
        );
      pendingByOwner.set(ownerKey, pendingCount);
    }
    if (!Number.isInteger(slot.ordinal) || slot.ordinal < 1)
      throw new SimulationInvariantError(
        seed,
        trace,
        `invalid ordinal ${slot.ordinal} for ${slot.slotId}`,
      );
    let ownerOrdinals = ordinalsByOwner.get(ownerKey);
    if (!ownerOrdinals) {
      ownerOrdinals = new Set<number>();
      ordinalsByOwner.set(ownerKey, ownerOrdinals);
    }
    if (ownerOrdinals.has(slot.ordinal))
      throw new SimulationInvariantError(
        seed,
        trace,
        `duplicate ordinal ${slot.ordinal} for owner ${ownerKey}`,
      );
    ownerOrdinals.add(slot.ordinal);
    const knownOrdinal = slotOrdinals.get(slot.slotId);
    if (knownOrdinal !== undefined && knownOrdinal !== slot.ordinal)
      throw new SimulationInvariantError(
        seed,
        trace,
        `ordinal for ${slot.slotId} changed from ${knownOrdinal} to ${slot.ordinal}`,
      );
    slotOrdinals.set(slot.slotId, slot.ordinal);
    if (slot.status === "failed" && !slot.error)
      throw new SimulationInvariantError(seed, trace, `failed slot ${slot.slotId} lost its error`);
  }
  for (const [requestId, expectedError] of expectedFailed) {
    const slot = state.find((item) => item.requestId === requestId);
    if (!slot || slot.status !== "failed" || slot.error !== expectedError)
      throw new SimulationInvariantError(
        seed,
        trace,
        `failed rpc ${requestId} lost error metadata`,
      );
  }
}

export function assertDuplicateIdempotent(
  seed: number,
  trace: readonly SimulationTraceEntry[],
  before: SideState,
  after: { state: SideState; effects: readonly unknown[] },
  requestId: string,
): void {
  if (after.effects.length !== 0 || JSON.stringify(after.state) !== JSON.stringify(before))
    throw new SimulationInvariantError(
      seed,
      trace,
      `duplicate onCreateResolved for ${requestId} was not idempotent`,
    );
}

type RequestResult =
  | { kind: "success"; childId: string }
  | { kind: "failed"; error: string }
  | { kind: "unknown"; originalRequestId?: string; error?: string };

type RequestRecord = {
  requestId: string;
  slotId: string;
  prompt: string;
  epoch: number;
  settled: boolean;
  result: RequestResult;
};

const defaultOwner: SideOwner = { projectId: "sim-project", parentThreadId: "sim-parent" };

/**
 * Replays side-chat submits, cancels, settles and transport/RPC faults without a wall clock.
 * Every operation is applied through the production side-chat state machine.
 */
export function runDeterministicSimulation(
  seed: number,
  options: SimulationOptions = {},
): SimulationResult {
  const random = new SeededRandom(seed);
  const scheduler = new DeterministicScheduler(seed);
  const owner = options.owner ?? defaultOwner;
  const records: RequestRecord[] = [];
  const slotOrdinals = new Map<string, number>();
  const expectedFailed = new Map<string, string>();
  let state: SideState = [];
  let requestNumber = 0;
  let transportEpoch = 0;
  let reconnects = 0;
  const count = options.steps ?? 72;

  const check = (terminal = false) =>
    assertStateInvariants({
      seed,
      trace: scheduler.trace,
      state,
      slotOrdinals,
      expectedFailed,
      terminal,
    });

  const applyResolution = (record: RequestRecord, result: RequestResult) => {
    const wasClosing = state.some(
      (slot) => slot.slotId === record.slotId && slot.status === "closing",
    );
    const resolved = onCreateResolved(state, owner, record.requestId, result);
    state = resolved.state;
    if (result.kind === "success") {
      record.settled = true;
      expectedFailed.delete(record.requestId);
      const watching = state.find(
        (slot) =>
          slot.slotId === record.slotId &&
          slot.status === "watching" &&
          slot.childId === result.childId,
      );
      if (watching) {
        scheduler.schedule(random.integer(3) + 1, `settle:live:${record.requestId}`, () => {
          state = settleSideSlot(state, record.slotId, result.childId);
          check();
        });
      }
    } else if (result.kind === "failed") {
      record.settled = true;
      if (!wasClosing) expectedFailed.set(record.requestId, result.error);
    }
    check();
  };

  const submit = (label: string, retrySlot?: SideState[number]) => {
    const requestId = `sim-${++requestNumber}`;
    const prompt = retrySlot ? retrySlot.prompt : `prompt-${requestId}`;
    const requestEpoch = transportEpoch;
    const roll = random.next();
    const result: RequestResult = retrySlot
      ? { kind: "success", childId: `child-${requestId}` }
      : roll < 0.18
        ? { kind: "unknown", error: "transport unavailable" }
        : roll < 0.45
          ? { kind: "failed", error: `simulated rejection ${requestId}` }
          : { kind: "success", childId: `child-${requestId}` };
    const answer = beginSideSubmit(
      state,
      { owner, prompt, requestId, now: scheduler.now, connectionId: `connection-${requestEpoch}` },
      retrySlot?.slotId,
    );
    if (!answer.accepted) return;
    if (retrySlot) expectedFailed.delete(retrySlot.requestId);
    state = answer.state;
    const record: RequestRecord = {
      requestId,
      slotId: answer.slotId,
      prompt,
      epoch: requestEpoch,
      settled: false,
      result,
    };
    records.push(record);
    check();
    const delay = random.integer(6) + 1;
    scheduler.schedule(delay, `${label}:rpc:${requestId}:e${requestEpoch}`, () => {
      if (record.epoch < transportEpoch || record.settled) return;
      applyResolution(record, record.result);
    });
    if (random.next() < 0.45) {
      scheduler.schedule(delay + random.integer(4) + 1, `${label}:duplicate:${requestId}`, () => {
        if (record.epoch < transportEpoch) return;
        const before = state;
        const duplicate = onCreateResolved(state, owner, requestId, record.result);
        if (record.settled) {
          assertDuplicateIdempotent(seed, scheduler.trace, before, duplicate, requestId);
        }
        state = duplicate.state;
        check();
      });
    }
  };

  const reconcileUnsettled = (labelPrefix: string, forceImmediate = false) => {
    for (const record of records) {
      if (record.settled) continue;
      const terminalResult: RequestResult =
        record.result.kind === "unknown"
          ? forceImmediate || random.next() < 0.5
            ? { kind: "failed", error: record.result.error ?? "reconcile failed" }
            : { kind: "success", childId: `child-${record.requestId}` }
          : record.result;
      const reconcileEpoch = transportEpoch;
      const delay = forceImmediate ? 1 : random.integer(3) + 1;
      scheduler.schedule(delay, `${labelPrefix}:${record.requestId}`, () => {
        if (reconcileEpoch < transportEpoch || record.settled) return;
        applyResolution(record, terminalResult);
      });
    }
  };

  let cursor = 0;
  for (let step = 0; step < count; step++) {
    cursor += random.integer(4) + 1;
    const action = random.integer(7);
    if (action <= 2) {
      scheduler.schedule(cursor, `user:submit:${step}`, () => submit(`user:${step}`));
    } else if (action === 3) {
      scheduler.schedule(cursor, `user:cancel:${step}`, () => {
        if (!state.length) return;
        const candidate = random.pick(state);
        if (candidate.status === "failed") expectedFailed.delete(candidate.requestId);
        state = closeSlot(state, candidate.slotId).state;
        check();
      });
    } else if (action === 4) {
      scheduler.schedule(cursor, `transport:reconnect:${step}`, () => {
        transportEpoch++;
        reconnects++;
        reconcileUnsettled("reconnect:reconcile");
        check();
      });
    } else if (action === 5) {
      scheduler.schedule(cursor, `user:retry:${step}`, () => {
        const failed = state.find((slot) => slot.status === "failed");
        if (failed) submit("retry", failed);
      });
    } else {
      scheduler.schedule(cursor, `transport:drop:${step}`, () => {
        transportEpoch++;
        for (const record of records) {
          if (record.settled) continue;
          state = onCreateResolved(state, owner, record.requestId, {
            kind: "unknown",
            error: "transport dropped",
          }).state;
        }
        check();
      });
    }
  }
  scheduler.run();
  reconcileUnsettled("drain:reconcile", true);
  if (scheduler.pending > 0) scheduler.run();
  check(true);
  return { seed, state, trace: scheduler.trace, executedSteps: scheduler.trace.length, reconnects };
}

export function simulationSeedFromEnvironment(
  env?: Readonly<Record<string, string | undefined>>,
  fallback = 1,
): number {
  const value = env?.AREAL_SIM_SEED;
  if (value === undefined || value === "") return fallback >>> 0;
  if (!/^\d+$/.test(value))
    throw new Error(`AREAL_SIM_SEED must be an unsigned integer, got ${value}`);
  return Number(value) >>> 0;
}

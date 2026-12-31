import {
  beginSideSubmit,
  closeSlot,
  onCreateResolved,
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
      `AREAL_SIM_SEED=${seed} node --test clients/client-ts/src/testing/deterministicSim.test.ts\n` +
        `simulation invariant failed: ${reason}\n` +
        `schedule trace: ${compactTrace || "<empty>"}`,
    );
    this.name = "SimulationInvariantError";
    this.seed = seed;
    this.trace = trace;
  }
}

type RequestRecord = {
  requestId: string;
  slotId?: string;
  prompt: string;
  epoch: number;
  result: { kind: "success"; childId: string } | { kind: "failed"; error: string } | { kind: "unknown"; originalRequestId?: string; error?: string };
};

const defaultOwner: SideOwner = { projectId: "sim-project", parentThreadId: "sim-parent" };

function assertInvariants(
  seed: number,
  trace: readonly SimulationTraceEntry[],
  state: SideState,
  records: readonly RequestRecord[],
  acceptedEpoch: number,
  latestEpoch: number,
): void {
  const slotIds = new Set<string>();
  for (const slot of state) {
    if (slotIds.has(slot.slotId)) throw new SimulationInvariantError(seed, trace, `duplicate slot ${slot.slotId}`);
    slotIds.add(slot.slotId);
    if (slot.status === "failed" && !slot.error)
      throw new SimulationInvariantError(seed, trace, `failed slot ${slot.slotId} lost its error`);
  }
  if (acceptedEpoch > latestEpoch)
    throw new SimulationInvariantError(seed, trace, `accepted epoch ${acceptedEpoch} regressed past ${latestEpoch}`);
  for (const record of records) {
    if (record.result.kind === "failed") {
      const slot = state.find((item) => item.requestId === record.requestId);
      if (slot && slot.status === "failed" && !slot.error)
        throw new SimulationInvariantError(seed, trace, `error response ${record.requestId} was silently lost`);
    }
  }
}

/**
 * Replays side-chat submits, cancels and transport/RPC faults without a wall clock.
 * Every operation is applied through the production side-chat state machine.
 */
export function runDeterministicSimulation(seed: number, options: SimulationOptions = {}): SimulationResult {
  const random = new SeededRandom(seed);
  const scheduler = new DeterministicScheduler(seed);
  const owner = options.owner ?? defaultOwner;
  const records: RequestRecord[] = [];
  let state: SideState = [];
  let requestNumber = 0;
  let generation = 0;
  let transportEpoch = 0;
  let acceptedEpoch = 0;
  let reconnects = 0;
  const count = options.steps ?? 72;

  const check = () => assertInvariants(seed, scheduler.trace, state, records, acceptedEpoch, transportEpoch);
  const submit = (label: string) => {
    const requestId = `sim-${++requestNumber}`;
    const prompt = `prompt-${requestId}`;
    const requestEpoch = transportEpoch;
    const result = random.next() < 0.17
      ? { kind: "unknown", error: "transport unavailable" } as const
      : random.next() < 0.29
        ? { kind: "failed", error: "simulated rejection" } as const
        : { kind: "success", childId: `child-${requestId}` } as const;
    const answer = beginSideSubmit(state, { owner, prompt, requestId, now: scheduler.now, connectionId: `connection-${requestEpoch}` });
    if (!answer.accepted) return;
    state = answer.state;
    const record: RequestRecord = { requestId, slotId: answer.slotId, prompt, epoch: requestEpoch, result };
    records.push(record);
    const delay = random.integer(11);
    scheduler.schedule(delay, `${label}:rpc:${requestId}:e${requestEpoch}`, () => {
      const eventEpoch = record.epoch;
      if (eventEpoch < acceptedEpoch) return;
      acceptedEpoch = Math.max(acceptedEpoch, eventEpoch);
      const resolved = onCreateResolved(state, owner, requestId, result);
      state = resolved.state;
      check();
    });
    if (random.next() < 0.42) {
      scheduler.schedule(delay + random.integer(4), `${label}:duplicate:${requestId}`, () => {
        state = onCreateResolved(state, owner, requestId, result).state;
        check();
      });
    }
  };

  for (let step = 0; step < count; step++) {
    const delay = random.integer(5);
    const action = random.integer(7);
    if (action <= 2) {
      scheduler.schedule(delay, `user:submit:${step}`, () => submit(`user:${step}`));
    } else if (action === 3) {
      scheduler.schedule(delay, `user:cancel:${step}`, () => {
        const candidate = random.pick(state.length ? state : [{ slotId: "missing" } as SideState[number]]);
        state = closeSlot(state, candidate.slotId).state;
        check();
      });
    } else if (action === 4) {
      scheduler.schedule(delay, `transport:reconnect:${step}`, () => {
        transportEpoch++;
        reconnects++;
        generation++;
        acceptedEpoch = Math.max(acceptedEpoch, transportEpoch);
        check();
      });
    } else if (action === 5) {
      scheduler.schedule(delay, `user:retry:${step}`, () => {
        const failed = state.find((slot) => slot.status === "failed");
        if (!failed) return;
        const requestId = `sim-${++requestNumber}`;
        const answer = beginSideSubmit(state, { owner, prompt: failed.prompt, requestId, now: scheduler.now, connectionId: `connection-${transportEpoch}` }, failed.slotId);
        if (!answer.accepted) return;
        generation++;
        state = answer.state;
        const record: RequestRecord = { requestId, slotId: answer.slotId, prompt: failed.prompt, epoch: transportEpoch, result: { kind: "success", childId: `child-${requestId}` } };
        records.push(record);
        scheduler.schedule(random.integer(8), `retry:rpc:${requestId}`, () => {
          state = onCreateResolved(state, owner, requestId, record.result).state;
          check();
        });
      });
    } else {
      scheduler.schedule(delay, `transport:drop:${step}`, () => check());
    }
  }
  scheduler.run();
  check();
  return { seed, state, trace: scheduler.trace, executedSteps: scheduler.trace.length, reconnects };
}

export function simulationSeedFromEnvironment(
  env?: Readonly<Record<string, string | undefined>>,
  fallback = 1,
): number {
  const value = env?.AREAL_SIM_SEED;
  if (value === undefined || value === "") return fallback >>> 0;
  if (!/^\d+$/.test(value)) throw new Error(`AREAL_SIM_SEED must be an unsigned integer, got ${value}`);
  return Number(value) >>> 0;
}

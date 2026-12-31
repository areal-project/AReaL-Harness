import {
  DeterministicScheduler,
  SeededRandom,
  SimulationInvariantError,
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

test("seeded random and scheduler replay exactly", () => {
  const one = new SeededRandom(17);
  const two = new SeededRandom(17);
  const first: number[] = [];
  const second: number[] = [];
  for (let index = 0; index < 8; index++) {
    first.push(one.integer(1000));
    second.push(two.integer(1000));
  }
  if (JSON.stringify(first) !== JSON.stringify(second)) throw Error("PRNG was not reproducible");
  const scheduler = new DeterministicScheduler(17);
  const events: string[] = [];
  scheduler.schedule(3, "late", () => events.push("late"));
  scheduler.schedule(1, "early", () => events.push("early"));
  scheduler.run();
  if (JSON.stringify(events) !== JSON.stringify(["early", "late"])) throw Error("clock ordering changed");
});

test("environment seed is explicit and validated", () => {
  const previous = process.env.AREAL_SIM_SEED;
  process.env.AREAL_SIM_SEED = "4294967297";
  if (simulationSeedFromEnvironment() !== 1) throw Error("seed was not normalized to uint32");
  process.env.AREAL_SIM_SEED = "bad";
  try {
    simulationSeedFromEnvironment();
    throw Error("invalid seed was accepted");
  } catch (cause) {
    if (!(cause instanceof Error) || !cause.message.includes("AREAL_SIM_SEED")) throw cause;
  } finally {
    if (previous === undefined) delete process.env.AREAL_SIM_SEED;
    else process.env.AREAL_SIM_SEED = previous;
  }
});

test("side-chat simulation covers 128 fixed seeds with faults and retries", () => {
  let reconnects = 0;
  let steps = 0;
  for (let seed = 0; seed < 128; seed++) {
    const result = runDeterministicSimulation(seed, { steps: 72 });
    reconnects += result.reconnects;
    steps += result.executedSteps;
    if (!result.trace.length) throw Error(`seed ${seed} had no trace`);
  }
  if (reconnects === 0 || steps < 128) throw Error("fault schedule did not execute");
});

test("invariant failures carry an exact reproduction command and trace", () => {
  const error = new SimulationInvariantError(9, [{ step: 3, at: 4, label: "rpc:duplicate" }], "broken");
  if (!error.message.includes("AREAL_SIM_SEED=9 node --test clients/client-ts/src/testing/deterministicSim.test.ts"))
    throw Error("missing reproduction command");
  if (!error.message.includes("3@4:rpc:duplicate")) throw Error("missing minimized trace");
});

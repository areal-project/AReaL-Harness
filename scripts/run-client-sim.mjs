#!/usr/bin/env node

import {
  runDeterministicSimulation,
  simulationSeedFromEnvironment,
} from "../clients/client-ts/src/testing/deterministicSim.ts";

const seed = simulationSeedFromEnvironment(process.env);
const result = runDeterministicSimulation(seed, { steps: 72 });
console.log(
  JSON.stringify({
    seed: result.seed,
    executedSteps: result.executedSteps,
    reconnects: result.reconnects,
    slots: result.state.length,
  }),
);

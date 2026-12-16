import assert from "node:assert/strict";
import { parseArgs } from "node:util";
import { readFileSync, fstatSync } from "node:fs";
import { planFor, validatePlan } from "./plan.mts";
import { execute } from "./report.mts";

const controller = new AbortController();
for (const name of ["SIGINT", "SIGTERM"] as const) process.on(name, () => controller.abort());

try {
  const { values, tokens } = parseArgs({
    tokens: true,
    options: {
      mode: { type: "string" },
      case: { type: "string" },
      seed: { type: "string" },
      mutation: { type: "boolean" },
      replay: { type: "boolean" },
    },
  });
  assert(tokens.length === Object.keys(values).length);
  if (values.mode === "projection") {
    console.log(
      JSON.stringify({
        mode: "projection",
        status: "blocked",
        reason: "live-capabilities-required",
        facts: [],
      }),
    );
    process.exitCode = 2;
  } else {
    assert(values.mode === "live");
    if (values.replay) {
      assert(tokens.length === 2 && fstatSync(0).isFile() && fstatSync(0).size <= 16384);
      const plan = validatePlan(JSON.parse(readFileSync(0, "utf8")));
      process.exitCode = await execute([plan], controller.signal);
    } else {
      assert(
        values.case === "lost-send-stream" &&
          values.seed &&
          /^(0|[1-9][0-9]{0,9})$/.test(values.seed),
      );
      const seed = Number(values.seed);
      const plans = [planFor(seed), planFor(seed, values.mutation ? "mutation" : "withheld")];
      process.exitCode = await execute(plans, controller.signal, values.mutation);
    }
  }
} catch {
  console.error(
    "Cockpit input or evidence error. Use --mode live --case lost-send-stream --seed <uint32> [--mutation] or --mode live --replay < plan.json in a fresh report directory.",
  );
  process.exitCode = 2;
}

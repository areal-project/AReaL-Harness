import assert from "node:assert/strict";
import { validatePlan, type Plan } from "./plan.mts";
import { cleanScenario } from "./cleanup.mts";
import type { Result } from "./live.mts";

export function duplicateDetected(run: Result) {
  return (
    !run.passed &&
    run.failure?.kind === "business" &&
    run.failure.action === "V" &&
    run.failure.assertionId === "singleDispatch" &&
    cleanScenario(run.cleanup) &&
    run.stats?.hits === 1 &&
    run.stats.dispatches === 2 &&
    run.stats.reads > 0 &&
    run.stats.mutationReply &&
    !run.stats.invalid
  );
}

export async function minimizePlan(
  input: Plan,
  original: Result,
  replay: (plan: Plan) => Promise<Result>,
) {
  let plan = validatePlan(input);
  assert(plan.variant === "mutation" && duplicateDetected(original));
  let attempts = 0;
  for (let index = 0; index < plan.steps.length;) {
    let candidate;
    try {
      candidate = validatePlan({ ...plan, steps: plan.steps.filter((_, i) => i !== index) });
    } catch {
      index++;
      continue;
    }
    assert(++attempts <= 8);
    const result = await replay(candidate);
    assert(cleanScenario(result.cleanup) && result.stats?.hits === 1 && !result.stats.invalid);
    if (duplicateDetected(result)) {
      plan = candidate;
      index = 0;
    } else {
      assert(result.passed);
      index++;
    }
  }
  return plan;
}

import assert from "node:assert/strict";
import { validatePlan, type Plan, type Failure } from "./plan.mts";
import { cleanScenario } from "./cleanup.mts";
import type { Result } from "./live.mts";

function measured(run: Result) {
  return cleanScenario(run.cleanup) && run.stats?.hits === 1 && !run.stats.invalid;
}

export function reproduces(run: Result, failure: Failure) {
  return (
    measured(run) &&
    !run.passed &&
    failure.kind === "business" &&
    run.failure?.kind === "business" &&
    run.failure.action === failure.action &&
    run.failure.assertionId === failure.assertionId
  );
}

export function duplicateDetected(run: Result) {
  return (
    reproduces(run, { kind: "business", action: "V", assertionId: "singleDispatch" }) &&
    run.stats?.dispatches === 2 &&
    run.stats.reads > 0 &&
    run.stats.redispatches === 1
  );
}

export async function minimizePlan(
  input: Plan,
  original: Result,
  replay: (plan: Plan) => Promise<Result>,
) {
  let plan = validatePlan(input);
  const failure = original.failure;
  assert(
    failure &&
      reproduces(original, failure) &&
      plan.steps.some((step) => step.ref === failure.action),
  );
  // 每次成功只会减少步骤。保留导致其他业务失败或恢复通过的动作。
  for (let index = 0; index < plan.steps.length;) {
    if (plan.steps[index].ref === failure.action) {
      index++;
      continue;
    }
    let candidate;
    try {
      candidate = validatePlan({ ...plan, steps: plan.steps.filter((_, i) => i !== index) });
    } catch {
      index++;
      continue;
    }
    const result = await replay(candidate);
    assert(measured(result));
    assert(
      result.passed
        ? !result.failure && result.stage === "done"
        : result.failure?.kind === "business",
    );
    if (reproduces(result, failure)) {
      plan = candidate;
      index = 0;
    } else index++;
  }
  return plan;
}

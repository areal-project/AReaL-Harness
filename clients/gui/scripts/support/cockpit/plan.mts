import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { script, setupAnswer, firstDelta, answer } from "./provider.mts";

export const hash = (data: string) => createHash("sha256").update(data).digest("hex");
const fixture = {
  id: "existing-thread",
  digest: hash(
    JSON.stringify({
      script,
      firstDelta,
      answer,
      setupAnswer,
      automaticSessionName: false,
      nextPromptSuggestions: false,
      version: 1,
    }),
  ),
};
export type Mode = "projection" | "live";
export type Variant = "control" | "withheld" | "mutation";
const steps = [
  { op: "prepare", ref: "T" },
  { op: "edit", ref: "D", textKey: "short" },
  { op: "arm", ref: "A", target: "T", edge: "sendReply", effect: "drop" },
  { op: "arm", ref: "B", edge: "firstChunk", effect: "hold" },
  { op: "send", ref: "S", target: "T", textKey: "stream" },
  { op: "await", ref: "H", target: "S", fact: "hitAndActive" },
  { op: "disconnect", ref: "C", target: "socket" },
  { op: "await", ref: "R", target: "C", fact: "reconnected" },
  { op: "release", ref: "F", target: "B" },
  { op: "await", ref: "V", target: "S", fact: "settled" },
] as const;

export function planFor(seed: number, variant: Variant = "control", mode: Mode = "live") {
  assert(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff);
  assert(["control", "withheld", "mutation"].includes(variant));
  assert(mode === "live", "live-capabilities-required");
  return {
    version: 1,
    mode,
    case: "lost-send-stream",
    variant,
    seed,
    fixture: { ...fixture },
    capabilities: ["hostSocket", "coreObservation", "localSSE"],
    oracles: [
      "singleDispatch",
      "singleTurn",
      "terminalAnswer",
      "visibleAnswer",
      "providerCount",
      "originalReceipt",
      ...(variant === "withheld" ? ["unknown"] : []),
    ],
    steps: structuredClone([...steps]),
  };
}
export type Plan = ReturnType<typeof planFor>;

// 只接受本案例的依赖链，唯一可删动作是准备阶段的独立草稿编辑。
export function validatePlan(input: unknown): Plan {
  assert(input && typeof input === "object");
  const value = input as Plan;
  assert(Array.isArray(value.steps) && value.steps.length <= steps.length);
  const expected = planFor(value.seed, value.variant, value.mode);
  if (!value.steps.some((step) => step?.op === "edit"))
    expected.steps = expected.steps.filter((step) => step.op !== "edit");
  assert.deepEqual(value, expected);
  return expected;
}

export type Observation = {
  source: "wire" | "core" | "renderer" | "provider" | "driver";
  event: string;
  step: string;
};
export type Failure = { kind: "business" | "infrastructure"; action: string; assertionId: string };
export class OracleFailure extends Error {}
export function oracle(ok: unknown, id: string): asserts ok {
  if (!ok) throw new OracleFailure(id);
}

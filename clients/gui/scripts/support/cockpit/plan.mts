import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  script,
  setupAnswer,
  firstDelta,
  answer,
  retryScript,
  retryMutation,
  restartScript,
} from "./provider.mts";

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
export const faults = {
  "host-restart-retirement": {
    script: restartScript,
    mutation: "redispatch",
    oracle: "singleDispatch",
    checks: ["retirement", "originalReceipt", "unknown"],
  },
  "error-propagation": {
    script: ["finish"],
    mutation: "collapsedRead",
    oracle: "typedRead",
    checks: ["nativeRead", "visibleReadFailure"],
  },
  "empty-stream-retry": {
    script: retryScript,
    mutationScript: retryMutation,
    mutation: "emptyStop",
    oracle: "retryCeiling",
    checks: ["failedTurn", "visibleFailure", "healthyTurn"],
  },
  "loopback-dead-page": {
    script: ["finish"],
    mutation: "staleRedirect",
    oracle: "healthyPage",
    checks: ["deadPage"],
  },
} as const;
export type Fault = keyof typeof faults;
export function isFault(name: unknown): name is Fault {
  return typeof name === "string" && Object.hasOwn(faults, name);
}
type Step =
  | { op: Fault; ref: string }
  | { op: "prepare"; ref: string }
  | { op: "edit"; ref: string; textKey: "short" }
  | { op: "arm"; ref: string; target: string; edge: "sendReply"; effect: "drop" }
  | { op: "arm"; ref: string; edge: "firstChunk"; effect: "hold" }
  | { op: "send"; ref: string; target: string; textKey: "stream" }
  | { op: "await"; ref: string; target: string; fact: "hitAndActive" | "reconnected" | "settled" }
  | { op: "disconnect"; ref: string; target: "socket" }
  | { op: "release"; ref: string; target: string };

const steps: Step[] = [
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
];

export function planFor(
  seed: number,
  variant: Variant = "control",
  mode: Mode = "live",
  name: Fault | "lost-send-stream" = "lost-send-stream",
) {
  assert(Number.isInteger(seed) && seed >= 0 && seed <= 0xffffffff);
  assert(["control", "withheld", "mutation"].includes(variant));
  assert(mode === "live", "live-capabilities-required");
  assert(name === "lost-send-stream" || isFault(name));
  if (isFault(name)) {
    assert(variant !== "withheld");
    const fault = faults[name];
    const actions: Step[] = [
      { op: "prepare", ref: "T" },
      { op: name, ref: "V" },
    ];
    return {
      version: 1,
      mode,
      case: name,
      variant,
      seed,
      fixture: { id: name, digest: hash(JSON.stringify([fixture.digest, name, fault, 1])) },
      capabilities: [
        "hostSocket",
        "coreObservation",
        "localSSE",
        ...(name === "loopback-dead-page" ? ["browserPages"] : []),
      ],
      oracles: [fault.oracle, ...fault.checks],
      steps: actions,
    };
  }
  return {
    version: 1,
    mode,
    case: name,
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

// 动作只引用已绑定的步骤。两条注入边独立，发送和释放分别等待各自的前置事实。
export function validatePlan(input: unknown): Plan {
  assert(input && typeof input === "object");
  const { steps: actions, ...metadata } = input as Plan;
  if (isFault(metadata.case)) {
    const expected = planFor(metadata.seed, metadata.variant, metadata.mode, metadata.case);
    assert.deepEqual(input, expected);
    return expected;
  }
  assert(Array.isArray(actions) && actions.length >= 9 && actions.length <= 12);
  const expected = planFor(metadata.seed, metadata.variant, metadata.mode);
  assert.deepEqual({ ...metadata, steps: [] }, { ...expected, steps: [] });
  const refs = new Set<string>();
  const bound = new Map<string, string>();
  function requireRef(key: string) {
    const ref = bound.get(key);
    assert(ref);
    return ref;
  }
  for (const step of actions) {
    assert(step && typeof step === "object");
    const { op, ref } = step;
    assert(typeof ref === "string" && /^[A-Z][A-Za-z0-9]{0,15}$/.test(ref) && !refs.has(ref));
    assert(!bound.has("settled"));
    refs.add(ref);
    const bind = (key: string, fields: object = {}) => {
      assert(!bound.has(key));
      assert.deepEqual(step, { op, ref, ...fields });
      bound.set(key, ref);
    };
    if (op !== "prepare") requireRef("prepare");
    switch (op) {
      case "prepare":
        bind(op);
        break;
      case "edit":
        assert(!bound.has("send"));
        assert.deepEqual(step, { op, ref, textKey: "short" });
        break;
      case "arm":
        if (step.edge === "sendReply")
          bind("sendReply", { edge: "sendReply", effect: "drop", target: requireRef("prepare") });
        else bind("firstChunk", { edge: "firstChunk", effect: "hold" });
        break;
      case "send":
        requireRef("sendReply");
        requireRef("firstChunk");
        bind(op, { target: requireRef("prepare"), textKey: "stream" });
        break;
      case "await":
        if (step.fact === "hitAndActive")
          bind("hitAndActive", { target: requireRef("send"), fact: "hitAndActive" });
        else if (step.fact === "reconnected")
          bind("reconnected", { target: requireRef("disconnect"), fact: "reconnected" });
        else {
          requireRef("release");
          bind("settled", { target: requireRef("send"), fact: "settled" });
        }
        break;
      case "disconnect":
        requireRef("hitAndActive");
        bind(op, { target: "socket" });
        break;
      case "release":
        requireRef("reconnected");
        bind(op, { target: requireRef("firstChunk") });
        break;
      default:
        assert.fail("invalid-action");
    }
  }
  requireRef("settled");
  return { ...expected, steps: structuredClone(actions) };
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

import { modelRecord } from "@areal/workbench/core-model-contract";
import type {
  ContextUsage,
  SessionUsage,
  ContextBasis,
  ContextBudget,
  ContextPart,
  ModelUsage,
  GenerationStats,
  ContextUsageResponse,
} from "../../../runtime-client/core.js";
export type {
  ContextUsage,
  SessionUsage,
  ContextBasis,
  ContextBudget,
  ContextPart,
  ModelUsage,
  GenerationStats,
};

const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
function part(value: unknown): value is ContextPart {
  return (
    modelRecord(value) &&
    typeof value.name === "string" &&
    count(value.estimatedTokens) &&
    typeof value.kind === "string" &&
    [
      "systemPrompt",
      "rules",
      "skills",
      "toolDefinitions",
      "conversation",
      "summary",
      "attachments",
      "toolResults",
      "other",
    ].includes(value.kind) &&
    (value.children === undefined || (Array.isArray(value.children) && value.children.every(part)))
  );
}
function budget(value: unknown): value is ContextBudget {
  return (
    modelRecord(value) &&
    count(value.windowTokens) &&
    count(value.outputReserveTokens) &&
    count(value.inputLimitTokens) &&
    typeof value.windowSource === "string" &&
    ["account", "provider", "user", "modelDefault", "fallback", "model"].includes(
      value.windowSource,
    ) &&
    (value.reportedWindowTokens === undefined || count(value.reportedWindowTokens)) &&
    (value.reportedWindowSource === undefined ||
      value.reportedWindowSource === "account" ||
      value.reportedWindowSource === "provider") &&
    (value.userBudgetTokens === undefined || count(value.userBudgetTokens))
  );
}
function basis(value: unknown): value is ContextBasis {
  return (
    modelRecord(value) &&
    typeof value.provider === "string" &&
    typeof value.model === "string" &&
    count(value.configurationRevision) &&
    (value.defaultModelRevision === null || typeof value.defaultModelRevision === "string") &&
    (value.turnId === null || typeof value.turnId === "string")
  );
}
function isModelUsage(value: unknown): value is ModelUsage {
  return (
    modelRecord(value) &&
    count(value.inputTokens) &&
    count(value.outputTokens) &&
    count(value.cachedInputTokens)
  );
}
export function modelUsage(value: unknown): ModelUsage | null {
  if (value == null) return null;
  if (!isModelUsage(value)) throw new Error("上下文计量无效");
  return value;
}
function isGenerationStats(value: unknown): value is GenerationStats {
  return (
    modelRecord(value) &&
    [
      "outputTokens",
      "durationMs",
      "measuredRequests",
      "unmeasuredRequests",
      "usageRequests",
      "missingUsageRequests",
    ].every((key) => count(value[key]))
  );
}
export function generationStats(value: unknown): GenerationStats | null {
  if (value == null) return null;
  if (!isGenerationStats(value)) throw new Error("上下文计量无效");
  return value;
}
export function isContextUsage(value: unknown): value is ContextUsage {
  if (!modelRecord(value) || !basis(value.basis)) return false;
  if (value.kind === "unavailable")
    return (
      (value.budget === null || budget(value.budget)) &&
      typeof value.reason === "string" &&
      ["awaitingRequest", "modelUnavailable", "instructionBasisChanged"].includes(value.reason)
    );
  if (
    value.kind !== "ready" ||
    !budget(value.budget) ||
    !modelRecord(value.estimate) ||
    !modelRecord(value.scope)
  )
    return false;
  const estimate = value.estimate;
  return (
    count(estimate.tokens) &&
    Array.isArray(estimate.parts) &&
    estimate.parts.every(part) &&
    estimate.parts.reduce((sum, part) => sum + part.estimatedTokens, 0) === estimate.tokens &&
    (value.scope.kind === "recordedHistory" ||
      (value.scope.kind === "assembledRequest" && count(value.scope.sequence)))
  );
}
export function isSessionUsage(value: unknown): value is SessionUsage {
  return (
    modelRecord(value) &&
    value.scope === "ownTurns" &&
    (value.usage === null || isModelUsage(value.usage)) &&
    isGenerationStats(value.generation) &&
    count(value.knownTurns) &&
    count(value.unknownTurns) &&
    count(value.partialTurns)
  );
}
export function readContextUsageResponse(value: unknown): ContextUsageResponse {
  if (
    !modelRecord(value) ||
    typeof value.threadId !== "string" ||
    !isContextUsage(value.contextUsage) ||
    !isSessionUsage(value.sessionUsage)
  )
    throw new Error("上下文数据格式无效");
  return {
    threadId: value.threadId,
    contextUsage: value.contextUsage,
    sessionUsage: value.sessionUsage,
  };
}

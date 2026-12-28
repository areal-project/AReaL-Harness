import { deferredReceipt } from "./deferred.js";
import { record as object } from "./bootstrap.js";
import type { JsonObject } from "./read-state.js";

export function taskDraftTimeZone(configuration: unknown) {
  if (!object(configuration) || !object(configuration.options)) return;
  const instructions = configuration.options.appendInstructions;
  if (typeof instructions !== "string") return;
  const [kind, zone] = instructions.split("\n", 2);
  if (kind === "AREAL_TASK_DRAFT_V1" && zone?.startsWith("Time zone: "))
    return zone.slice("Time zone: ".length);
}

export function commandDecision(result: JsonObject, mode: "settle" | "admit") {
  const state = result.admissionState;
  if (state === "accepted" || (mode === "settle" && state === "pending"))
    return { kind: "continue" } as const;
  const detail = object(result.error) ? result.error : undefined;
  const reason = typeof detail?.reason === "string" ? { reason: detail.reason } : {};
  const requestId = result.commandId;
  if (state !== "rejected") return { kind: "unknown", requestId, ...reason } as const;
  return {
    kind: "rejected",
    requestId,
    ...reason,
    ...(typeof detail?.message === "string" && detail.message ? { message: detail.message } : {}),
    ...(typeof detail?.code === "string" && detail.code ? { code: detail.code } : {}),
  } as const;
}
export function commandOutcome(
  result: unknown,
  requestId: string,
): { errorCode: "invalidResult" | "identityChanged" | "invalidState" } | { outcome: JsonObject } {
  if (!object(result)) return { errorCode: "invalidResult" };
  if (result.commandId !== requestId) return { errorCode: "identityChanged" };
  if ("preparationPhase" in result) {
    const row = deferredReceipt(result, requestId);
    if (!row) return { errorCode: "invalidResult" };
    const { preparationPhase: phase, threadId, executionProjectId } = row;
    const error =
      phase === "rejected"
        ? row.error
        : phase === "cancelled"
          ? { code: "CANCELLED", message: "Cancelled" }
          : undefined;
    return {
      outcome: {
        threadId,
        executionProjectId,
        operation: { method: "turn/start", requestId, target: { kind: "thread", threadId } },
        admissionState: error
          ? "rejected"
          : phase === "accepted" || phase === "unknown"
            ? phase
            : "pending",
        ...(error ? { accepted: false, status: "failed", error, message: error.message } : {}),
        ...(phase === "accepted"
          ? {
              accepted: true,
              status: "completed",
              ...("turnId" in row ? { turnId: row.turnId } : { queueItemId: row.queueItemId }),
            }
          : {}),
      },
    };
  }
  if (
    typeof result.admissionState !== "string" ||
    !["accepted", "rejected", "pending", "unknown", "notFound"].includes(result.admissionState)
  )
    return { errorCode: "invalidState" };
  const accepted = result.admissionState === "accepted";
  const rejected = result.admissionState === "rejected";
  const rejectedDetail = rejected && object(result.error) ? result.error : undefined;
  const rejectedMessage =
    typeof rejectedDetail?.message === "string" && rejectedDetail.message
      ? rejectedDetail.message
      : undefined;
  const threadId =
    typeof result.threadId === "string"
      ? result.threadId
      : object(result.target) && typeof result.target.threadId === "string"
        ? result.target.threadId
        : undefined;
  const method =
    result.method === "session.create"
      ? "areal/thread/start"
      : result.method === "session.send"
        ? "turn/start"
        : result.method === "turn.stop"
          ? "turn/interrupt"
          : result.method === "session.control" &&
              object(result.target) &&
              result.target.operation === "steer"
            ? "turn/steer"
            : undefined;
  const operationTarget = threadId
    ? { kind: "thread", threadId }
    : method === "areal/thread/start" || method === "turn/start"
      ? { kind: "project" }
      : undefined;
  return {
    outcome: {
      admissionState: result.admissionState,
      ...(accepted || rejected ? { accepted, status: accepted ? "completed" : "failed" } : {}),
      ...(rejectedMessage ? { message: rejectedMessage } : {}),
      ...(threadId ? { threadId } : {}),
      ...(typeof result.turnId === "string" ? { turnId: result.turnId } : {}),
      ...(method && operationTarget
        ? {
            operation: {
              method,
              requestId,
              target: operationTarget,
            },
          }
        : {}),
    },
  };
}

export function closedSideOutcome(threadId: string) {
  return { method: "areal/side/close", threadId, accepted: true, cleanupConfirmed: true };
}
export const pendingOwnerKey = (hostId: string, requestId: string) =>
  JSON.stringify([hostId, requestId]);
export const chooseReceiptOwner = (gatewayOwner: string | undefined, fallbackOwner: string) =>
  gatewayOwner ?? fallbackOwner;
export const shouldReadDraft = (state: unknown, threads: readonly string[], authorized: boolean) =>
  state === "notFound" && threads.length > 0 && authorized;
export const shouldReadNative = (
  state: unknown,
  gatewayOwner: string | undefined,
  authorized: boolean,
) => state === "notFound" && gatewayOwner === undefined && authorized;
export function draftReceiptMatches(
  draft: unknown,
  confirmed: boolean,
  requestId: string,
  threads: readonly string[],
): draft is { receipt: { threadId: string; turnId: string } } {
  return (
    object(draft) &&
    draft.requestId === requestId &&
    confirmed &&
    object(draft.receipt) &&
    typeof draft.receipt.threadId === "string" &&
    threads.includes(draft.receipt.threadId) &&
    typeof draft.receipt.turnId === "string"
  );
}
export function nativeReceiptMatches(native: unknown, requestId: string) {
  const original =
    object(native) && object(native.outcomes) ? native.outcomes[requestId] : undefined;
  return object(original) &&
    object(original.operation) &&
    original.operation.requestId === requestId
    ? original
    : undefined;
}

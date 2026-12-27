import { hasUnknownSubmission } from "@areal/client";
import { useSyncExternalStore } from "react";
import { markPendingDraftStopOnAcceptance } from "./composer/outbox.js";
import { dataItems } from "./data-shapes.js";
import {
  getPendingMessage,
  pendingMessageProjected,
  requestPendingMessageStop,
  subscribePendingMessages,
} from "./pendingMessage.js";
import { sameRecoveryOperation } from "./recoveryPresentation.js";
import type { Action, Data } from "./services.js";

type ActiveStop = {
  requestId: string;
  promise: Promise<void>;
  turnId: string;
  awaitingProjection: boolean;
};
const stops = new Map<string, ActiveStop>();
const recoveredAcceptedTurns = new Map<string, string>();
const listeners = new Set<() => void>();
function subscribeStops(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function subscribeStopping(listener: () => void) {
  const stopUnsub = subscribeStops(listener);
  const pendingUnsub = subscribePendingMessages(listener);
  return () => {
    stopUnsub();
    pendingUnsub();
  };
}
const publishStops = () => listeners.forEach((listener) => listener());
const ownerKey = (projectId: string, threadId: string) => `${projectId}:${threadId}:`;
const draftKeyFor = (projectId: string, threadId: string) =>
  `areal-gui:draft:${projectId}:${threadId}`;

/** 恢复对账先于实时投影确认已受理轮次时登记目标，直至投影追平或轮次终止。 */
export function rememberAcceptedTurn(projectId: string, threadId: string, turnId: string) {
  if (!projectId || !threadId || !turnId) return;
  const prefix = ownerKey(projectId, threadId);
  if (recoveredAcceptedTurns.get(prefix) === turnId) return;
  recoveredAcceptedTurns.set(prefix, turnId);
  publishStops();
}

/** 统一投影实时运行轮次与回执/恢复先于投影到达的已受理轮次，确保停止锁、Esc 与清理共用同一目标。 */
export function effectiveRunningTurn(projectId: string, thread?: Data): Data | undefined {
  if (!thread || thread.persistedHistory || thread.staleHistory) return undefined;
  const turns = dataItems(thread.turns);
  const projected = turns.find((item: Data) => item.status === "inProgress");
  if (projected) return projected;
  if (!projectId || !thread.id) return undefined;
  const pending = getPendingMessage(draftKeyFor(projectId, thread.id));
  if (
    pending?.accepted === true &&
    !pending.steer &&
    typeof pending.turnId === "string" &&
    pending.turnId &&
    !pendingMessageProjected(thread.turns, pending) &&
    !turns.some((item: Data) => item.id === pending.turnId)
  ) {
    return { id: pending.turnId, status: "inProgress" };
  }
  const recovered = recoveredAcceptedTurns.get(ownerKey(projectId, thread.id));
  if (recovered && !turns.some((item: Data) => item.id === recovered)) {
    return { id: recovered, status: "inProgress" };
  }
  return undefined;
}

export function hasStoppablePendingSend(projectId: string, threadId: string): boolean {
  if (!projectId || !threadId) return false;
  const pending = getPendingMessage(draftKeyFor(projectId, threadId));
  return Boolean(pending && !pending.accepted && !pending.steer);
}

export function releaseSettledStops(projectId: string, thread: Data, outcomes?: Data) {
  // 断线缓存没有实时轮次，不能据此释放尚未核对的原请求。
  if (
    (!stops.size && !recoveredAcceptedTurns.size) ||
    thread.persistedHistory ||
    thread.staleHistory
  )
    return;
  const prefix = ownerKey(projectId, thread.id);
  const turns = dataItems(thread.turns);
  let changed = false;
  const recovered = recoveredAcceptedTurns.get(prefix);
  if (
    recovered &&
    turns.some((turn: Data) => turn.id === recovered || turn.status === "inProgress")
  ) {
    recoveredAcceptedTurns.delete(prefix);
    changed = true;
  }
  const acceptedTarget = effectiveRunningTurn(projectId, thread);
  for (const [key, stop] of stops) {
    if (!key.startsWith(prefix)) continue;
    const projected = turns.find((turn: Data) => turn.id === stop.turnId);
    if (projected) {
      stop.awaitingProjection = false;
      if (
        projected.status !== "inProgress" ||
        !currentStop(projectId, thread.id, stop.turnId, outcomes)
      ) {
        stops.delete(key);
        changed = true;
      }
      continue;
    }
    // 恢复或回执先于实时投影到达的停止命令，在目标轮次出现或收到匹配拒绝前必须保留锁。
    const keepPending = stop.awaitingProjection || acceptedTarget?.id === stop.turnId;
    if (!keepPending || !currentStop(projectId, thread.id, stop.turnId, outcomes)) {
      stops.delete(key);
      changed = true;
    }
  }
  if (changed) publishStops();
}
// 原请求可能先丢回复，再由 command.read 确认拒绝。界面与 Esc 必须同时停止复用它。
function currentStop(projectId: string, threadId: string, turnId: string, outcomes?: Data) {
  const stop = stops.get(ownerKey(projectId, threadId) + turnId);
  if (!stop) return;
  const { requestId } = stop;
  const result = outcomes?.[requestId];
  if (
    result &&
    !hasUnknownSubmission(result) &&
    result.accepted !== true &&
    (result.accepted === false || result.kind === "noMutation" || result.kind === "rejected") &&
    (!result.admissionState || result.admissionState === "rejected") &&
    (!result.threadId || result.threadId === threadId) &&
    (!result.turnId || result.turnId === turnId) &&
    (!result.operation ||
      (result.operation.target &&
        sameRecoveryOperation(result.operation, {
          requestId,
          method: "turn/interrupt",
          target: { kind: "thread", threadId },
        })))
  )
    return;
  return stop;
}
function hasPendingStopRequest(project: Data, threadId: string, turnId: string) {
  return dataItems(project.pending).some(
    (entry: Data) =>
      entry.params?.threadId === threadId &&
      entry.params?.turnId === turnId &&
      /interrupt|stop/i.test(entry.method ?? entry.operation?.method ?? ""),
  );
}
export function turnStoppingSnapshot(project: Data, threadId: string, turn?: Data): boolean {
  const pending = getPendingMessage(draftKeyFor(project.id, threadId));
  if (pending && !pending.accepted && !pending.steer && pending.stopRequested) {
    return true;
  }
  // 队列的 stopped 会保留到下一轮。只有指向当前轮（或回执/恢复已受理待投影轮）的请求才能禁用停止按钮。
  const target =
    turn?.status === "inProgress"
      ? turn
      : effectiveRunningTurn(
          project.id,
          project.state?.threads?.[threadId] ?? { id: threadId, turns: [] },
        );
  if (target?.status === "inProgress") {
    return (
      !!currentStop(project.id, threadId, target.id, project.outcomes) ||
      hasPendingStopRequest(project, threadId, target.id)
    );
  }
  const prefix = ownerKey(project.id, threadId);
  for (const [key, stop] of stops) {
    if (
      key.startsWith(prefix) &&
      stop.awaitingProjection &&
      currentStop(project.id, threadId, stop.turnId, project.outcomes)
    ) {
      return true;
    }
  }
  return false;
}
export function useTurnStopping(project: Data, threadId: string, turn?: Data) {
  return useSyncExternalStore(
    subscribeStopping,
    () => turnStoppingSnapshot(project, threadId, turn),
    () => false,
  );
}
/** 仅中断精确指定的 targetTurnId：若该轮已终态则跳过，绝不借道通用运行轮选择误停后续轮次 B。 */
export function stopSpecificTurn(
  action: Action,
  project: Data,
  thread: Data,
  targetTurnId: string,
): Promise<void> {
  if (!targetTurnId || !project.id || !thread.id) return Promise.resolve();
  const turns = dataItems(thread.turns);
  const projected = turns.find((item: Data) => item.id === targetTurnId);
  if (projected && projected.status !== "inProgress") return Promise.resolve();
  const prefix = ownerKey(project.id, thread.id);
  const key = prefix + targetTurnId;
  const existing = currentStop(project.id, thread.id, targetTurnId, project.outcomes);
  if (existing) return existing.promise;
  if (hasPendingStopRequest(project, thread.id, targetTurnId)) return Promise.resolve();
  if (!projected && !turns.some((item: Data) => item.status === "inProgress")) {
    recoveredAcceptedTurns.set(prefix, targetTurnId);
  }
  const requestId = crypto.randomUUID();
  const promise = action("stop", {
    projectId: project.id,
    threadId: thread.id,
    turnId: targetTurnId,
    requestId,
  })
    .then(() => {})
    .catch((cause) => {
      if (
        (cause?.outcome?.kind === "rejected" || cause?.outcome?.kind === "noMutation") &&
        stops.get(key)?.requestId === requestId
      ) {
        stops.delete(key);
        publishStops();
      }
      throw cause;
    });
  stops.set(key, { requestId, promise, turnId: targetTurnId, awaitingProjection: !projected });
  publishStops();
  return promise;
}
export function stopConversationTurn(action: Action, project: Data, thread: Data): Promise<void> {
  const turn = effectiveRunningTurn(project.id, thread);
  if (!turn) {
    const key = draftKeyFor(project.id, thread.id);
    const pending = getPendingMessage(key);
    if (pending && !pending.accepted && !pending.steer) {
      if (pending.cancel) {
        pending.cancel();
        return Promise.resolve();
      }
      const marked = requestPendingMessageStop(key);
      markPendingDraftStopOnAcceptance(key, pending.commandId);
      if (marked) publishStops();
    }
    return Promise.resolve();
  }
  return stopSpecificTurn(action, project, thread, turn.id);
}

import { hasUnknownSubmission } from "@areal/client";
import { useSyncExternalStore } from "react";
import { dataItems } from "./data-shapes.js";
import {
  getPendingMessage,
  pendingMessageProjected,
  requestPendingMessageStop,
  subscribePendingMessages,
} from "./pendingMessage.js";
import { sameRecoveryOperation } from "./recoveryPresentation.js";
import type { Action, Data } from "./services.js";

const stops = new Map<string, { requestId: string; promise: Promise<void> }>();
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

/** 统一投影实时运行轮次与回执先于投影到达的已受理轮次，确保停止锁、Esc 与清理共用同一目标。 */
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
  return undefined;
}

export function hasStoppablePendingSend(projectId: string, threadId: string): boolean {
  if (!projectId || !threadId) return false;
  const pending = getPendingMessage(draftKeyFor(projectId, threadId));
  return Boolean(pending && !pending.accepted && !pending.steer);
}

export function releaseSettledStops(projectId: string, thread: Data, outcomes?: Data) {
  // 断线缓存没有实时轮次，不能据此释放尚未核对的原请求。
  if (!stops.size || thread.persistedHistory || thread.staleHistory) return;
  const prefix = ownerKey(projectId, thread.id);
  const candidateTurns = [...dataItems(thread.turns)];
  const acceptedTarget = effectiveRunningTurn(projectId, thread);
  if (acceptedTarget && !candidateTurns.some((turn) => turn.id === acceptedTarget.id)) {
    candidateTurns.push(acceptedTarget);
  }
  const active = new Set(
    candidateTurns
      .filter(
        (turn) =>
          turn.status === "inProgress" && currentStop(projectId, thread.id, turn.id, outcomes),
      )
      .map((turn) => `${prefix}${turn.id}`),
  );
  const before = stops.size;
  for (const key of stops.keys()) if (key.startsWith(prefix) && !active.has(key)) stops.delete(key);
  if (before !== stops.size) publishStops();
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
export function turnStoppingSnapshot(project: Data, threadId: string, turn?: Data): boolean {
  const pending = getPendingMessage(draftKeyFor(project.id, threadId));
  if (pending && !pending.accepted && !pending.steer && pending.stopRequested) {
    return true;
  }
  // 队列的 stopped 会保留到下一轮。只有指向当前轮（或回执已受理待投影轮）的请求才能禁用停止按钮。
  const target =
    turn?.status === "inProgress"
      ? turn
      : effectiveRunningTurn(
          project.id,
          project.state?.threads?.[threadId] ?? { id: threadId, turns: [] },
        );
  if (target?.status !== "inProgress") return false;
  return (
    !!currentStop(project.id, threadId, target.id, project.outcomes) ||
    dataItems(project.pending).some(
      (entry: Data) =>
        entry.params?.threadId === threadId &&
        entry.params?.turnId === target.id &&
        /interrupt|stop/i.test(entry.method ?? entry.operation?.method ?? ""),
    )
  );
}
export function useTurnStopping(project: Data, threadId: string, turn?: Data) {
  return useSyncExternalStore(
    subscribeStopping,
    () => turnStoppingSnapshot(project, threadId, turn),
    () => false,
  );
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
      if (requestPendingMessageStop(key)) {
        publishStops();
      }
    }
    return Promise.resolve();
  }
  const key = ownerKey(project.id, thread.id) + turn.id;
  const existing = currentStop(project.id, thread.id, turn.id, project.outcomes);
  if (existing) return existing.promise;
  if (turnStoppingSnapshot(project, thread.id, turn)) return Promise.resolve();
  const requestId = crypto.randomUUID();
  const promise = action("stop", {
    projectId: project.id,
    threadId: thread.id,
    turnId: turn.id,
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
  stops.set(key, { requestId, promise });
  publishStops();
  return promise;
}

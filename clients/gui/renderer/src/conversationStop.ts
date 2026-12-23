import { hasUnknownSubmission } from "@areal/client";
import { useSyncExternalStore } from "react";
import { dataItems } from "./data-shapes.js";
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
const publishStops = () => listeners.forEach((listener) => listener());
const ownerKey = (projectId: string, threadId: string) => `${projectId}:${threadId}:`;
export function releaseSettledStops(projectId: string, thread: Data, outcomes?: Data) {
  // 断线缓存没有实时轮次，不能据此释放尚未核对的原请求。
  if (!stops.size || thread.persistedHistory || thread.staleHistory) return;
  const prefix = ownerKey(projectId, thread.id);
  const active = new Set(
    dataItems(thread.turns)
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
  // 队列的 stopped 会保留到下一轮。只有指向当前轮的请求才能禁用停止按钮。
  if (turn?.status !== "inProgress") return false;
  return (
    !!currentStop(project.id, threadId, turn.id, project.outcomes) ||
    dataItems(project.pending).some(
      (entry: Data) =>
        entry.params?.threadId === threadId &&
        entry.params?.turnId === turn.id &&
        /interrupt|stop/i.test(entry.method ?? entry.operation?.method ?? ""),
    )
  );
}
export function useTurnStopping(project: Data, threadId: string, turn?: Data) {
  return useSyncExternalStore(
    subscribeStops,
    () => turnStoppingSnapshot(project, threadId, turn),
    () => false,
  );
}
export function stopConversationTurn(action: Action, project: Data, thread: Data): Promise<void> {
  const turn = dataItems(thread.turns).find((item: Data) => item.status === "inProgress");
  if (!turn) return Promise.resolve();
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

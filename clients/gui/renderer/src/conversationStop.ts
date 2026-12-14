import { useSyncExternalStore } from "react";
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
export function releaseSettledStops(projectId: string, thread: Data) {
  const prefix = ownerKey(projectId, thread.id);
  const active = new Set(
    (thread.turns ?? [])
      .filter((turn: Data) => turn.status === "inProgress")
      .map((turn: Data) => `${prefix}${turn.id}`),
  );
  const before = stops.size;
  for (const key of stops.keys()) if (key.startsWith(prefix) && !active.has(key)) stops.delete(key);
  if (before !== stops.size) publishStops();
}
function hasPendingStop(project: Data, threadId: string, turnId: string): boolean {
  return (
    stops.has(ownerKey(project.id, threadId) + turnId) ||
    !!project.pending?.some(
      (entry: Data) =>
        entry.params?.threadId === threadId &&
        entry.params?.turnId === turnId &&
        /interrupt|stop/i.test(entry.method ?? entry.operation?.method ?? ""),
    )
  );
}
export function useTurnStopping(project: Data, threadId: string, turn?: Data) {
  // 队列的 stopped 会保留到下一轮。只有指向当前轮的请求才能禁用停止按钮。
  return useSyncExternalStore(
    subscribeStops,
    () => turn?.status === "inProgress" && hasPendingStop(project, threadId, turn.id),
    () => false,
  );
}
export function stopConversationTurn(action: Action, project: Data, thread: Data): Promise<void> {
  const turn = thread.turns?.find((item: Data) => item.status === "inProgress");
  if (!turn) return Promise.resolve();
  const key = `${ownerKey(project.id, thread.id)}${turn.id}`;
  const existing = stops.get(key);
  if (existing) return existing.promise;
  if (hasPendingStop(project, thread.id, turn.id)) return Promise.resolve();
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
        (cause.outcome?.kind === "rejected" || cause.outcome?.kind === "noMutation") &&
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

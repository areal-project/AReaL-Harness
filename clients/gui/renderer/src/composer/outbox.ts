import { useSyncExternalStore } from "react";
import type { ComposerDraftAttachment } from "../ComposerAttachments.js";
import type { captureMessageContext } from "../ComposerSubmission.js";

export type OutgoingDraft = {
  id: string;
  text: string;
  files: ComposerDraftAttachment[];
  steer: boolean;
  context: ReturnType<typeof captureMessageContext>;
  status: "waiting" | "active" | "failed" | "unknown";
  requestId?: string;
};

// 仅存放本窗口尚未交给服务的输入。每个会话只有队首能登记持久请求身份。
const rows = new Map<string, readonly OutgoingDraft[]>();
const empty: readonly OutgoingDraft[] = [];
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function read(key: string) {
  return rows.get(key) ?? empty;
}
function write(key: string, value: readonly OutgoingDraft[]) {
  if (value.length) rows.set(key, value);
  else rows.delete(key);
  listeners.forEach((listener) => listener());
}
export function useOutbox(key: string) {
  return useSyncExternalStore(
    subscribe,
    () => read(key),
    () => read(key),
  );
}
export function enqueueDraft(key: string, item: OutgoingDraft) {
  write(key, [...read(key), item]);
}
export function takeDraft(key: string) {
  const items = read(key);
  if (items.some((item) => item.status === "active" || item.status === "unknown")) return;
  const next = items.find((item) => item.status === "waiting");
  if (!next) return;
  updateDraft(key, next.id, { status: "active" });
  return next;
}
export function updateDraft(
  key: string,
  id: string,
  patch?: Pick<OutgoingDraft, "status" | "requestId">,
) {
  const items = read(key);
  write(
    key,
    patch
      ? items.map((item) => (item.id === id ? { ...item, ...patch } : item))
      : items.filter((item) => item.id !== id),
  );
}
export function retryDraft(key: string, id: string) {
  const item = read(key).find((row) => row.id === id && row.status === "failed");
  if (item)
    write(key, [
      ...read(key).filter((row) => row !== item),
      { ...item, status: "waiting", requestId: undefined },
    ]);
}

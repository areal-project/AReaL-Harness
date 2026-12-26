import { useSyncExternalStore } from "react";
import type { ComposerDraftAttachment } from "../ComposerAttachments.js";
import { attachmentDrafts } from "../composerDraftAttachments.js";
import { composerDraftStorage } from "../composerDraftStorage.js";
import { UiMessageError } from "../i18n/uiMessage.js";
import type { captureMessageContext } from "../ComposerSubmission.js";

export type OutgoingDraft = {
  id: string;
  text: string;
  files: ComposerDraftAttachment[];
  steer: boolean;
  context: ReturnType<typeof captureMessageContext>;
  status: "waiting" | "active" | "failed" | "unknown";
  requestId?: string;
  creationCommandId?: string;
  reason?: string;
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
export function transferOutbox(fromKey: string, toKey: string) {
  if (fromKey === toKey) return;
  const items = read(fromKey);
  if (!items.length) return;
  const existing = read(toKey);
  rows.delete(fromKey);
  write(toKey, [...existing, ...items]);
}
export function popLastWaitingDraft(key: string): OutgoingDraft | undefined {
  const items = read(key);
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (items[i].status === "waiting") {
      const target = items[i];
      write(
        key,
        items.filter((row) => row.id !== target.id),
      );
      return target;
    }
  }
  return undefined;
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
  patch?: Pick<OutgoingDraft, "status" | "requestId" | "reason">,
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
      { ...item, status: "waiting", requestId: undefined, reason: undefined },
    ]);
}

// 配置失败时先冻结这一批，释放提交锁也不能让它们在旧权限下运行。
export function failWaitingDrafts(key: string, reason: string) {
  const items = read(key);
  if (items.some((item) => item.status === "waiting"))
    write(
      key,
      items.map((item) =>
        item.status === "waiting" ? { ...item, status: "failed", reason } : item,
      ),
    );
}

// 已移交的工作由本窗口持有。回到该会话时改用新视图的实时准入条件。
const mounted = new Map<string, () => Promise<void>>();
export function bindOutbox(key: string, drain: () => Promise<void>) {
  mounted.set(key, drain);
  return () => {
    if (mounted.get(key) === drain) mounted.delete(key);
  };
}
export async function drainOutbox(key: string, deliver: (job: OutgoingDraft) => Promise<void>) {
  const job = takeDraft(key);
  if (!job) return;
  await deliver(job);
  if (!read(key).some((item) => item.status === "waiting")) return;
  const current = mounted.get(key);
  if (current) await current();
  else await drainOutbox(key, deliver);
}

// 提交身份与待核对的内容分开保存，新输入永不复用这个键。文件沿用草稿的重新附加规则。
export function savePendingDraft(key: string, requestId: string, job: OutgoingDraft) {
  const storageKey = key + ":pending-outbox";
  const { files, id, text, steer, context } = job;
  if (
    !composerDraftStorage.setItem(
      storageKey,
      JSON.stringify({ requestId, id, text, steer, context }),
    )
  )
    throw new UiMessageError({ id: "chat.composer.sendIdentityUnavailable" });
  attachmentDrafts.set(storageKey, files);
}
export function forgetPendingDraft(key: string) {
  const storageKey = key + ":pending-outbox";
  composerDraftStorage.removeItem(storageKey);
  attachmentDrafts.delete(storageKey);
}
export function recoverPendingDraft(key: string, requestId: string) {
  const existing = read(key).find((item) => item.requestId === requestId);
  if (existing) return existing;
  const storageKey = key + ":pending-outbox";
  const raw = composerDraftStorage.getItem(storageKey);
  if (!raw) return;
  try {
    const saved = JSON.parse(raw);
    if (
      saved?.requestId !== requestId ||
      typeof saved.id !== "string" ||
      typeof saved.text !== "string" ||
      typeof saved.steer !== "boolean" ||
      !["skills", "plugins", "references", "comments"].every((field) =>
        Array.isArray(saved.context?.[field]),
      )
    )
      return;
    const item: OutgoingDraft = {
      ...saved,
      files: attachmentDrafts.get(storageKey) ?? [],
      status: "unknown",
    };
    enqueueDraft(key, item);
    return item;
  } catch {
    // 内容损坏时仍由原提交身份阻挡重发，核对不能依赖反序列化成功。
    return;
  }
}

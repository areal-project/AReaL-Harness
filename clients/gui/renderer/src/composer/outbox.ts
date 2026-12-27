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
  /** 捕获 steer 意图时锁定的目标轮次；等待期间轮次切换时不得误引导后续新轮次。 */
  expectedTurnId?: string;
  /** 同一次连续输入中紧跟本地待起轮草稿的 steer 意图，仅允许绑定该首条草稿产出的轮次，绝不作为通配 steer。 */
  steerTargetDraftId?: string;
  context: ReturnType<typeof captureMessageContext>;
  status: "waiting" | "active" | "queued" | "failed" | "unknown";
  requestId?: string;
  stopOnAcceptance?: boolean;
  queueItemId?: string;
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
export function readOutbox(key: string) {
  return read(key);
}
export function enqueueDraft(key: string, item: OutgoingDraft) {
  write(key, [...read(key), item]);
}
export function upsertDraft(key: string, item: OutgoingDraft) {
  const items = read(key);
  const index = items.findIndex((row) => row.id === item.id);
  if (index >= 0) {
    const next = [...items];
    next[index] = item;
    write(key, next);
  } else {
    write(key, [...items, item]);
  }
}
export function transferOutbox(fromKey: string, toKey: string, creationCommandId?: string) {
  if (fromKey === toKey) return;
  const items = read(fromKey);
  if (!items.length) return;
  const moved = creationCommandId
    ? items.filter((item) => item.creationCommandId === creationCommandId)
    : items;
  if (!moved.length) return;
  const remaining = creationCommandId
    ? items.filter((item) => item.creationCommandId !== creationCommandId)
    : empty;
  const existing = read(toKey);
  if (remaining.length) rows.set(fromKey, remaining);
  else rows.delete(fromKey);
  write(toKey, [...existing, ...moved]);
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
export function popWaitingDraftById(key: string, id: string): OutgoingDraft | undefined {
  const items = read(key);
  const target = items.find((row) => row.id === id && row.status === "waiting");
  if (!target) return undefined;
  write(
    key,
    items.filter((row) => row.id !== id),
  );
  return target;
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
  patch?: Pick<
    OutgoingDraft,
    "status" | "requestId" | "reason" | "queueItemId" | "stopOnAcceptance"
  >,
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
  const items = read(key);
  const item = items.find((row) => row.id === id && row.status === "failed");
  if (item)
    write(key, [
      ...items.filter((row) => row.id !== id),
      {
        ...item,
        status: "waiting",
        requestId: undefined,
        stopOnAcceptance: undefined,
        queueItemId: undefined,
        reason: undefined,
      },
    ]);
}

// 建会失败/取消时，仅结算归属该次 creationCommandId 的依赖行，防止残留 waiting 串入下一次新建会话。
export function failDraftsForCreation(
  key: string,
  creationCommandId: string,
  reason: string,
  options?: { waitingOnly?: boolean },
) {
  const items = read(key);
  const matchesStatus = (status: OutgoingDraft["status"]) =>
    options?.waitingOnly ? status === "waiting" : status === "waiting" || status === "active";
  const changed = items.some(
    (item) => item.creationCommandId === creationCommandId && matchesStatus(item.status),
  );
  if (!changed) return;
  write(
    key,
    items.map((item) =>
      item.creationCommandId === creationCommandId && matchesStatus(item.status)
        ? { ...item, status: "failed", reason }
        : item,
    ),
  );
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

type PersistedDraftRecord = {
  requestId: string;
  id: string;
  text: string;
  steer: boolean;
  expectedTurnId?: string;
  steerTargetDraftId?: string;
  creationCommandId?: string;
  stopOnAcceptance?: boolean;
  context: ReturnType<typeof captureMessageContext>;
};

function isPersistedDraftRecord(saved: unknown): saved is PersistedDraftRecord {
  if (!saved || typeof saved !== "object") return false;
  const record = saved as Record<string, unknown>;
  const context = record.context as Record<string, unknown> | undefined;
  return (
    typeof record.requestId === "string" &&
    typeof record.id === "string" &&
    typeof record.text === "string" &&
    typeof record.steer === "boolean" &&
    (record.stopOnAcceptance === undefined || typeof record.stopOnAcceptance === "boolean") &&
    Boolean(context) &&
    ["skills", "plugins", "references", "comments"].every((field) =>
      Array.isArray(context?.[field]),
    )
  );
}

function pipelinedStorageKey(key: string) {
  return key + ":pending-pipelined";
}

function pipelinedAttachmentKey(key: string, requestId: string) {
  return key + ":pending-pipelined:" + requestId;
}

function retainedPipelinedStorageKey(key: string, requestId: string) {
  return key + ":retained-pipelined:" + requestId;
}

export function listPipelinedPendingDrafts(key: string): PersistedDraftRecord[] {
  const raw = composerDraftStorage.getItem(pipelinedStorageKey(key));
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isPersistedDraftRecord);
  } catch {
    return [];
  }
}

/** 保留未决建会及其已派发管线追发的独立恢复记录（原 commandId 与正文），禁止清空或换号重放。 */
export function retainPipelinedPendingDrafts(
  key: string,
  creationCommandId: string,
): { ok: boolean; retained: PersistedDraftRecord[] } {
  const retained = listPipelinedPendingDrafts(key).filter(
    (item) => item.creationCommandId === creationCommandId,
  );
  for (const record of retained) {
    if (
      !composerDraftStorage.setItem(
        retainedPipelinedStorageKey(key, record.requestId),
        JSON.stringify(record),
      )
    ) {
      return { ok: false, retained };
    }
  }
  return { ok: true, retained };
}

export function readRetainedPipelinedDraft(
  key: string,
  requestId: string,
): PersistedDraftRecord | null {
  const raw = composerDraftStorage.getItem(retainedPipelinedStorageKey(key, requestId));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return isPersistedDraftRecord(parsed) && parsed.requestId === requestId ? parsed : null;
  } catch {
    return null;
  }
}

// 停止时只修改首发的恢复记录，保留同批追发的核对顺序。
export function markPipelinedStop(key: string, creationCommandId: string, requestId: string) {
  const records = listPipelinedPendingDrafts(key);
  const first = records.find(
    (row) =>
      row.creationCommandId === creationCommandId &&
      row.id === creationCommandId &&
      row.requestId === requestId,
  );
  if (!first) return false;
  first.stopOnAcceptance = true;
  return composerDraftStorage.setItem(pipelinedStorageKey(key), JSON.stringify(records));
}

function persistedDraft(requestId: string, job: OutgoingDraft): PersistedDraftRecord {
  return {
    requestId,
    id: job.id,
    text: job.text,
    steer: job.steer,
    ...(job.stopOnAcceptance ? { stopOnAcceptance: true } : {}),
    ...(job.expectedTurnId ? { expectedTurnId: job.expectedTurnId } : {}),
    ...(job.steerTargetDraftId ? { steerTargetDraftId: job.steerTargetDraftId } : {}),
    ...(job.creationCommandId ? { creationCommandId: job.creationCommandId } : {}),
    context: job.context,
  };
}

export function savePipelinedPendingDraft(key: string, requestId: string, job: OutgoingDraft) {
  const existing = listPipelinedPendingDrafts(key).filter(
    (item) => item.requestId !== requestId && item.id !== job.id,
  );
  const record = persistedDraft(requestId, job);
  if (
    !composerDraftStorage.setItem(pipelinedStorageKey(key), JSON.stringify([...existing, record]))
  )
    return false;
  if (job.files.length) attachmentDrafts.set(pipelinedAttachmentKey(key, requestId), job.files);
  return true;
}

export function forgetPipelinedPendingDraft(key: string, requestId: string) {
  const remaining = listPipelinedPendingDrafts(key).filter((item) => item.requestId !== requestId);
  if (remaining.length)
    composerDraftStorage.setItem(pipelinedStorageKey(key), JSON.stringify(remaining));
  else composerDraftStorage.removeItem(pipelinedStorageKey(key));
  attachmentDrafts.delete(pipelinedAttachmentKey(key, requestId));
}

export function transferPipelinedPendingDrafts(
  fromKey: string,
  toKey: string,
  creationCommandId: string,
) {
  if (fromKey === toKey) return;
  const source = listPipelinedPendingDrafts(fromKey);
  const moved = source.filter((item) => item.creationCommandId === creationCommandId);
  if (!moved.length) return;
  const remaining = source.filter((item) => item.creationCommandId !== creationCommandId);
  if (remaining.length)
    composerDraftStorage.setItem(pipelinedStorageKey(fromKey), JSON.stringify(remaining));
  else composerDraftStorage.removeItem(pipelinedStorageKey(fromKey));
  const target = listPipelinedPendingDrafts(toKey).filter(
    (item) => !moved.some((entry) => entry.requestId === item.requestId),
  );
  composerDraftStorage.setItem(pipelinedStorageKey(toKey), JSON.stringify([...target, ...moved]));
  for (const item of moved) {
    const files = attachmentDrafts.get(pipelinedAttachmentKey(fromKey, item.requestId));
    if (files?.length) attachmentDrafts.set(pipelinedAttachmentKey(toKey, item.requestId), files);
    attachmentDrafts.delete(pipelinedAttachmentKey(fromKey, item.requestId));
  }
}

export function nextUnknownDraftRequestId(key: string): string | null {
  const items = read(key);
  const inMemory = items.find((item) => item.status === "unknown" && item.requestId);
  if (inMemory?.requestId) return inMemory.requestId;
  // 仍在当前进程在途（status === "active"）的管线请求尚未成为 UNKNOWN；仅在刷新重载后无内存 active 记录时进入恢复。
  const activeRequestIds = new Set(
    items
      .filter((item) => item.status === "active" && item.requestId)
      .map((item) => item.requestId!),
  );
  const persisted = listPipelinedPendingDrafts(key).find(
    (item) => !activeRequestIds.has(item.requestId),
  );
  return persisted?.requestId ?? null;
}

// 提交身份与待核对的内容分开保存，新输入永不复用这个键。文件沿用草稿的重新附加规则。
export function savePendingDraft(key: string, requestId: string, job: OutgoingDraft) {
  const storageKey = key + ":pending-outbox";
  if (!composerDraftStorage.setItem(storageKey, JSON.stringify(persistedDraft(requestId, job))))
    throw new UiMessageError({ id: "chat.composer.sendIdentityUnavailable" });
  attachmentDrafts.set(storageKey, job.files);
}
/** 在派发后等待回执期间立即持久化 stopOnAcceptance，仅匹配当前发送身份，防止多标签共享存储串改其他发送者的记录。 */
export function markPendingDraftStopOnAcceptance(
  key: string,
  commandId?: string,
  draftId?: string,
) {
  const items = read(key);
  const matchesActive = (item: OutgoingDraft) =>
    item.status === "active" &&
    !item.steer &&
    !item.stopOnAcceptance &&
    (commandId
      ? item.requestId === commandId || (!item.requestId && draftId === item.id)
      : Boolean(draftId && item.id === draftId));
  if (items.some(matchesActive)) {
    write(
      key,
      items.map((item) => (matchesActive(item) ? { ...item, stopOnAcceptance: true } : item)),
    );
  }
  if (!commandId) return;
  const storageKey = key + ":pending-outbox";
  const raw = composerDraftStorage.getItem(storageKey);
  if (raw) {
    try {
      const saved = JSON.parse(raw);
      if (
        isPersistedDraftRecord(saved) &&
        saved.requestId === commandId &&
        !saved.steer &&
        !saved.stopOnAcceptance
      ) {
        composerDraftStorage.setItem(
          storageKey,
          JSON.stringify({ ...saved, stopOnAcceptance: true }),
        );
      }
    } catch {
      // 存储损坏时跳过，不影响原提交身份核对。
    }
  }
  const records = listPipelinedPendingDrafts(key);
  const target = records.find(
    (row) => row.requestId === commandId && !row.steer && !row.stopOnAcceptance,
  );
  if (target) {
    target.stopOnAcceptance = true;
    composerDraftStorage.setItem(pipelinedStorageKey(key), JSON.stringify(records));
  }
}
export function forgetPendingDraft(key: string, requestId?: string) {
  const storageKey = key + ":pending-outbox";
  composerDraftStorage.removeItem(storageKey);
  attachmentDrafts.delete(storageKey);
  if (requestId) forgetPipelinedPendingDraft(key, requestId);
}
export function recoverPendingDraft(key: string, requestId: string) {
  const existing = read(key).find((item) => item.requestId === requestId);
  if (existing) return existing;
  const storageKey = key + ":pending-outbox";
  const raw = composerDraftStorage.getItem(storageKey);
  if (raw) {
    try {
      const saved = JSON.parse(raw);
      if (isPersistedDraftRecord(saved) && saved.requestId === requestId) {
        const item: OutgoingDraft = {
          ...saved,
          files: attachmentDrafts.get(storageKey) ?? [],
          status: "unknown",
        };
        upsertDraft(key, item);
        return item;
      }
    } catch {
      // 内容损坏时仍由原提交身份阻挡重发，核对不能依赖反序列化成功。
      return;
    }
  }
  const pipelined = listPipelinedPendingDrafts(key).find((item) => item.requestId === requestId);
  if (pipelined) {
    const item: OutgoingDraft = {
      ...pipelined,
      files: attachmentDrafts.get(pipelinedAttachmentKey(key, requestId)) ?? [],
      status: "unknown",
    };
    upsertDraft(key, item);
    return item;
  }
  return;
}

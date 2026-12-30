export type OutgoingDraft<Attachment = unknown, Context = unknown> = {
  id: string;
  text: string;
  files: Attachment[];
  steer: boolean;
  /** 捕获 steer 意图时锁定的目标轮次；等待期间轮次切换时不得误引导后续新轮次。 */
  expectedTurnId?: string;
  /** 同一次连续输入中紧跟本地待起轮草稿的 steer 意图，仅允许绑定该首条草稿产出的轮次，绝不作为通配 steer。 */
  steerTargetDraftId?: string;
  context: Context;
  status: "waiting" | "active" | "queued" | "failed" | "unknown";
  requestId?: string;
  stopOnAcceptance?: boolean;
  queueItemId?: string;
  creationCommandId?: string;
  reason?: string;
};

/** 在提交事件发出前登记草稿，输入框可以立即交给下一次输入。 */
export function enqueueDraft<T extends OutgoingDraft>(items: readonly T[], draft: T): T[] {
  return [...items, { ...draft, status: "waiting" } as T];
}

/** 仅按原草稿 ID 结算，迟到的旧回执不能修改后续草稿。 */
export function settleDraft<T extends OutgoingDraft>(items: readonly T[], id: string, status: T["status"], reason?: string): T[] {
  return items.map((item) => item.id === id ? { ...item, status, ...(reason ? { reason } : {}) } : item);
}

export function nextDraft<T extends OutgoingDraft>(items: readonly T[]) {
  if (items.some((item) => item.status === "active" || item.status === "unknown")) return;
  return items.find((item) => item.status === "waiting");
}

export function retryFailedDraft<T extends OutgoingDraft>(items: readonly T[], id: string) {
  const item = items.find((row) => row.id === id && row.status === "failed");
  if (item)
    return [
      ...items.filter((row) => row.id !== id),
      {
        ...item,
        status: "waiting" as const,
        requestId: undefined,
        stopOnAcceptance: undefined,
        queueItemId: undefined,
        reason: undefined,
      },
    ];
}

// 建会失败/取消时，仅结算归属该次 creationCommandId 的依赖行，防止残留 waiting 串入下一次新建会话。
export function failedCreationDrafts<T extends OutgoingDraft>(
  items: readonly T[],
  creationCommandId: string,
  reason: string,
  options?: { waitingOnly?: boolean },
) {
  const matchesStatus = (status: OutgoingDraft["status"]) =>
    options?.waitingOnly ? status === "waiting" : status === "waiting" || status === "active";
  const changed = items.some(
    (item) => item.creationCommandId === creationCommandId && matchesStatus(item.status),
  );
  if (!changed) return;
  return items.map((item) =>
    item.creationCommandId === creationCommandId && matchesStatus(item.status)
      ? { ...item, status: "failed" as const, reason }
      : item,
  );
}

// 配置失败时先冻结这一批，释放提交锁也不能让它们在旧权限下运行。
export function failedWaitingDrafts<T extends OutgoingDraft>(items: readonly T[], reason: string) {
  if (items.some((item) => item.status === "waiting"))
    return items.map((item) =>
      item.status === "waiting" ? { ...item, status: "failed" as const, reason } : item,
    );
}

export function persistedDraft<C>(requestId: string, job: OutgoingDraft<unknown, C>) {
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

export function nextUnknownRequest(
  items: readonly OutgoingDraft[],
  records: readonly { requestId: string }[],
) {
  const inMemory = items.find((item) => item.status === "unknown" && item.requestId);
  if (inMemory?.requestId) return inMemory.requestId;
  // 仍在当前进程在途（status === "active"）的管线请求尚未成为 UNKNOWN；仅在刷新重载后无内存 active 记录时进入恢复。
  const activeRequestIds = new Set(
    items
      .filter((item) => item.status === "active" && item.requestId)
      .map((item) => item.requestId!),
  );
  const persisted = records.find(
    (item) => !activeRequestIds.has(item.requestId),
  );
  return persisted?.requestId ?? null;
}

export function activeDraftStop<T extends OutgoingDraft>(items: readonly T[], commandId?: string, draftId?: string) {
  const matchesActive = (item: OutgoingDraft) =>
    item.status === "active" &&
    !item.steer &&
    !item.stopOnAcceptance &&
    (commandId
      ? item.requestId === commandId || (!item.requestId && draftId === item.id)
      : Boolean(draftId && item.id === draftId));
  if (items.some(matchesActive))
    return items.map((item) => (matchesActive(item) ? { ...item, stopOnAcceptance: true } : item));
}

export function pendingDraftStop(row: Pick<OutgoingDraft, "requestId" | "steer" | "stopOnAcceptance">, commandId: string) {
  return row.requestId === commandId && !row.steer && !row.stopOnAcceptance;
}

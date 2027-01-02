export type OutgoingDraft<Attachment = unknown, Context = unknown> = {
  id: string;
  text: string;
  files: Attachment[];
  steer: boolean;
  /** Set at submission or retry. Starting the RPC must not turn an idle send into a follow-up. */
  optimistic?: boolean;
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

export type AcceptedDraft = { draftId: string; turnId: string };

// 连发时只能绑定已知轮次或本批首条待起轮的草稿，不能在派发时再选择任意活动轮。
export function captureSteer(items: readonly OutgoingDraft[], wantSteer: boolean, turnId?: string) {
  const prior = wantSteer && !turnId ? items.find(item =>
    !item.steer && (item.status === "waiting" || item.status === "active")) : undefined;
  return {
    steer: wantSteer && Boolean(turnId || prior),
    expectedTurnId: wantSteer ? turnId : undefined,
    steerTargetDraftId: prior?.id,
  };
}

export function draftTarget(job: OutgoingDraft, running?: string, prior?: AcceptedDraft) {
  const turnId = running ?? prior?.turnId;
  if (!turnId) return;
  const pinned = job.expectedTurnId ?? (prior && prior.draftId === job.steerTargetDraftId ? prior.turnId : undefined);
  return { turnId, mode: job.steer && pinned === turnId ? "steer" as const : "queue" as const };
}

// 引导回执带消息 ID 时只注入原轮次。返回不同轮次且没有消息 ID 表示空闲降级起轮。
export function acceptedDraft(job: OutgoingDraft, steeredTurn: string | undefined,
  result: { turnId?: string; messageId?: string; queueItemId?: string }): AcceptedDraft | undefined {
  if (!result.turnId || result.queueItemId ||
      (steeredTurn && (result.turnId === steeredTurn || result.messageId))) return;
  return { draftId: job.id, turnId: result.turnId };
}

export function enqueueDraft<T extends OutgoingDraft>(items: readonly T[], draft: T): T[] {
  return [...items, { ...draft, status: "waiting" }];
}

/** Capture depends on this editor and its authority only. Receipt barriers belong to dispatch. */
export function canCapture(input: {
  hasContent: boolean; composing: boolean; invalidAttachment: boolean;
  writable: boolean; archived?: boolean; permitted: boolean;
  localOutbox: boolean; dispatchReady: boolean;
}) {
  return input.hasContent && !input.composing && !input.invalidAttachment &&
    input.writable && !input.archived && input.permitted && (input.localOutbox || input.dispatchReady);
}

export function ownsDraftRevision(current: number, captured?: number) {
  return captured === undefined || captured === current;
}

export function submitDraft<T extends OutgoingDraft>(items: readonly T[], draft: T, isTurnActive: boolean) {
  const starting = items.some(row => row.status === "waiting" || row.status === "active" || row.status === "unknown");
  return enqueueDraft<T>(items, { ...draft, optimistic: !isTurnActive && !starting });
}

export function outboxFrame<T extends OutgoingDraft>(
  items: readonly T[], echo?: { row: T; turnId: string }, publishedTurnId?: string,
) {
  const inline = (row: T) => row.optimistic && (row.status === "waiting" || row.status === "active");
  const optimistic = items.find(inline);
  return {
    optimistic: optimistic ?? (echo && echo.turnId !== publishedTurnId ? echo.row : undefined),
    queuedMessages: items.filter(row => row !== optimistic),
  };
}

export function settleDraft<T extends OutgoingDraft>(items: readonly T[], id: string,
  status: OutgoingDraft["status"], fields?: Pick<OutgoingDraft, "requestId" | "queueItemId" | "reason">) {
  const row = items.find(item => item.id === id);
  if (!row || row.status === "queued" || row.status === "failed" ||
      (row.status === "unknown" && (status === "active" || status === "waiting" ||
        (fields?.requestId && fields.requestId !== row.requestId)))) return items;
  return items.map(item => item.id === id ? { ...item, ...fields, status } : item);
}

export function canDispatch(items: readonly OutgoingDraft[], submissionPending = false, pendingUnknownCount = 0) {
  return !submissionPending && pendingUnknownCount === 0 &&
    !items.some(item => item.status === "active" || item.status === "unknown");
}

export function nextDraft<T extends OutgoingDraft>(items: readonly T[]) {
  if (!canDispatch(items)) return;
  return items.find((item) => item.status === "waiting");
}

/** Only the confirmed creation's uninterrupted text prefix may switch to Host FIFO.
 * Already captured rows own no revision of the new thread editor. */
export function creationPrefix<T extends OutgoingDraft<unknown, { revision: number }>>(
  items: readonly T[], revision: number,
) {
  const first = nextDraft(items);
  if (!first?.creationCommandId) return [];
  const rows: T[] = [];
  for (const row of items) {
    if (row.status !== "waiting") continue;
    if (row.creationCommandId !== first.creationCommandId || row.context.revision !== revision ||
        row.steer || row.files.length || row.requestId) break;
    rows.push(row);
  }
  return rows;
}

export function retryFailedDraft<T extends OutgoingDraft>(items: readonly T[], id: string, isTurnActive = false) {
  const item = items.find((row) => row.id === id && row.status === "failed");
  if (!item) return;
  return submitDraft<T>(items.filter(row => row.id !== id), {
    ...item,
    requestId: undefined,
    stopOnAcceptance: undefined,
    queueItemId: undefined,
    reason: undefined,
  }, isTurnActive);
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

type CreationKey = { scope: string; creationCommandId: string };
type CreationRow = OutgoingDraft<never, { draftRevision: number }>;

// A first message has no thread owner yet. Only its own receipt may release this FIFO.
export class CreationOutbox {
  private readonly key: CreationKey;
  private state: "creating" | "unknown" | "failed" | "transferred" = "creating";
  private items: CreationRow[] = [];

  constructor(key: CreationKey) {
    this.key = { ...key };
  }

  get rows(): readonly CreationRow[] {
    return this.items;
  }

  private matches(key: CreationKey) {
    return key.scope === this.key.scope && key.creationCommandId === this.key.creationCommandId;
  }

  canEnqueue(key: CreationKey) {
    return this.matches(key) && this.state === "creating";
  }

  discard(key: CreationKey, id: string) {
    if (!this.canEnqueue(key) || !this.items.some(row => row.id === id)) return false;
    this.items = this.items.filter(row => row.id !== id);
    return true;
  }

  enqueue(key: CreationKey, input: { id: string; text: string; draftRevision: number }) {
    const { id, text, draftRevision } = input;
    if (!this.canEnqueue(key) || !text.trim() || !id || id === key.creationCommandId ||
        this.items.some(row => row.id === id || row.context.draftRevision === draftRevision)) return false;
    this.items = enqueueDraft<CreationRow>(this.items, {
      id, text, creationCommandId: key.creationCommandId, context: { draftRevision },
      files: [], steer: false, status: "waiting",
    });
    return true;
  }

  freeze(key: CreationKey) {
    if (!this.canEnqueue(key)) return;
    this.state = "unknown";
    this.items = this.items.map(row => ({ ...row, status: "unknown" }));
  }

  fail(key: CreationKey, reason: string) {
    if (!this.matches(key) || this.state === "failed" || this.state === "transferred") return;
    this.state = "failed";
    const pending: CreationRow[] = this.items.map(row => ({ ...row, status: "waiting" }));
    this.items = failedCreationDrafts(pending, key.creationCommandId, reason) ?? this.items;
  }

  handoff(key: CreationKey, revision: number, fromReceiptLookup = false) {
    if (!this.matches(key) || !Number.isSafeInteger(revision) || revision < 0 ||
        !(this.state === "creating" || (this.state === "unknown" && fromReceiptLookup))) return;
    this.state = "transferred";
    const rows = this.items;
    this.items = [];
    // Creation revisions only deduplicate edits in the original editor. The thread owns a separate counter.
    return rows.map(row => ({ ...row, status: "waiting" as const, context: { revision } }));
  }
}

/** Host order is authoritative. A receipt can arrive before or after its queue snapshot. */
export function projectUnifiedQueue<S extends { id: string; status: string }, L extends OutgoingDraft>(
  serverPending: readonly S[], localOutbox: readonly L[],
) {
  const seen = new Set<string>();
  const pending = serverPending.filter(item => {
    if (item.status !== "pending" || seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });
  const local = localOutbox.filter(row => {
    if (!row.queueItemId) return true;
    if (seen.has(row.queueItemId)) return false;
    seen.add(row.queueItemId);
    return true;
  });
  return [
    ...pending.map(item => ({ source: "server" as const, item })),
    ...local.map(item => ({ source: "local" as const, item })),
  ];
}

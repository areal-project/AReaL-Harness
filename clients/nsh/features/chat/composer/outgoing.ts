import {
  acceptedDraft, activeDraftStop, captureSteer, creationMissing, creationPrefix, draftTarget, enqueueDraft, outboxFrame, submitDraft, failedCreationDrafts, nextDraft, retryFailedDraft, settleDraft,
  type AcceptedDraft, type OutgoingDraft,
} from "../../../../client-ts/src/composer-session/index.ts";
import type { RemoteCommandResult } from "../../../../client-ts/generated/host-protocol";
import type { Attachment, ReadingSnapshot, ReceiptCheckResult } from "../types";
import { tr } from "../../../shared/i18n";
import type { Message } from "./controller";

type Row = OutgoingDraft<Attachment, Pick<Message, "conversationQuotes"> & { revision: number; draftRevision?: number }>;
type Admission = { turnId?: string; queueItemId?: string; messageId?: string };

// 同一主体、项目和线程共享在途行。挂载只替换派发入口，原回执仍由原请求结算。
const sessions = new Map<string, ThreadOutbox>();
export function threadOutbox(key: string) {
  const existing = sessions.get(key);
  if (existing) return existing;
  const owner = new ThreadOutbox();
  sessions.set(key, owner);
  return owner;
}

export function publishedMessages(snapshot: ReadingSnapshot) {
  const turns = new Set<string>();
  const queue = new Set(snapshot.desktop?.queue?.items.map(item => item.id));
  for (const turn of snapshot.turns) {
    turns.add(turn.id);
    for (const item of turn.items)
      if ("queueItemId" in item && typeof item.queueItemId === "string") queue.add(item.queueItemId);
  }
  return { turns, queue, queueComplete: !!snapshot.desktop?.queue && snapshot.desktop.queue.complete !== false };
}

export class ThreadOutbox {
  // Only the newly confirmed thread can accept local text before its first live binding.
  private creation?: string;
  opening?: { creationCommandId: string; revision: number };

  adoptCreation(creationCommandId: string, revision: number | undefined, rows: readonly Row[]) {
    if (this.creation === creationCommandId) return;
    this.creation = creationCommandId;
    if (revision !== undefined) this.opening = { creationCommandId, revision };
    this.publish([...this.rows, ...rows]);
  }
  enqueueOpening(text: string) {
    const opening = this.opening;
    if (!opening || !text.trim() || this.turnStoppingSnapshot()) return false;
    this.publish(enqueueDraft<Row>(this.rows, {
      id: crypto.randomUUID(), text, files: [], status: "waiting", steer: false,
      creationCommandId: opening.creationCommandId, context: { revision: opening.revision },
    }));
    return true;
  }
  private stop?: { turnId: string; commandId?: string; connectionId?: string; unknown?: boolean };
  private terminal = new Set<string>();
  private direct?: { requestId: string; stopOnAcceptance?: boolean };
  private stopError?: string;

  takeStopError() {
    const message = this.stopError;
    this.stopError = undefined;
    return message;
  }

  beginDirect(requestId: string) {
    this.direct = { requestId };
    this.publish(this.rows);
  }
  endDirect(requestId: string) {
    if (this.direct?.requestId !== requestId) return;
    this.direct = undefined;
    this.publish(this.rows);
  }
  get pendingStart() {
    return this.direct ?? this.activeRow;
  }
  private get activeRow() {
    return this.rows.find(row => !row.steer && (row.status === "active" || row.status === "unknown"));
  }
  get stoppingTurn() {
    return this.stop?.turnId;
  }
  get unknownStop() {
    return this.stop?.unknown ? this.stop : undefined;
  }
  turnStoppingSnapshot() {
    return Boolean(this.stop || this.pendingStart?.stopOnAcceptance);
  }
  requestStop(turnId?: string) {
    if (this.turnStoppingSnapshot()) return;
    this.stopError = undefined;
    if (turnId) {
      if (this.terminal.has(turnId)) return;
      this.stop = { turnId };
      const cancelled = this.opening && failedCreationDrafts(this.rows, this.opening.creationCommandId,
        tr("Stopped"), { waitingOnly: true });
      this.opening = undefined;
      this.publish(cancelled ?? this.rows);
      return;
    }
    if (this.direct) {
      this.direct.stopOnAcceptance = true;
      this.publish(this.rows);
      return;
    }
    const job = this.activeRow;
    if (!job) return;
    const marked = activeDraftStop(this.rows, job.requestId, job.id);
    if (marked) this.publish(marked);
    else if (job.status === "unknown") this.publish(this.rows.map(row =>
      row === job ? { ...row, stopOnAcceptance: true } : row));
  }
  started(draftId: string, turnId: string, stop = false) {
    if (this.terminal.has(turnId)) return this.publish(this.rows);
    this.prior = { draftId, turnId };
    if (stop) this.stop = { turnId };
    this.publish(this.rows);
  }
  dispatchStop(interrupt: (turn: string, commandId: string) => Promise<void>,
    options?: { connectionId?: string; keepIfUnsent?: boolean }) {
    const stop = this.stop;
    if (!stop || stop.commandId) return;
    const id = crypto.randomUUID();
    stop.commandId = id;
    stop.connectionId = options?.connectionId;
    void interrupt(stop.turnId, id).catch(cause => {
      if (this.stop !== stop) return;
      // 首发可能早于线程打开。只有确认未发出的 Stop 才可交给实时订阅派发。
      if (cause?.notDispatched === true && options?.keepIfUnsent) stop.commandId = undefined;
      else if (cause?.notDispatched === true || (cause?.submissionUnknown === false && cause.commandId === id))
        this.stop = undefined;
      else stop.unknown = true;
      this.stopError = cause instanceof Error ? cause.message : String(cause);
      this.publish(this.rows);
    });
  }
  async checkStop(threadId: string, read: (id: string) => Promise<unknown>, connection?: () => string | undefined) {
    const stop = this.unknownStop;
    if (!stop?.commandId) return;
    const current = connection?.();
    const r = await read(stop.commandId) as RemoteCommandResult | undefined;
    if (this.unknownStop !== stop || current !== connection?.()) return;
    if (creationMissing(r, stop.commandId, stop.connectionId, current)) this.stop = undefined;
    else {
      if (r?.commandId !== stop.commandId || r.method !== "turn.stop" || r.target?.threadId !== threadId ||
          r.target.expectedTurnId !== stop.turnId || r.submissionUnknown !== false) return;
      if (r.admissionState === "rejected") this.stop = undefined;
      else if (r.admissionState === "accepted") stop.unknown = false;
      else return;
    }
    this.stopError = undefined;
    this.publish(this.rows);
  }
  rows: readonly Row[] = [];
  private prior?: AcceptedDraft;
  private echo?: { row: Row; turnId: string };
  frame(snapshot: ReadingSnapshot) {
    const published = this.echo && snapshot.turns.find(turn => turn.id === this.echo?.turnId &&
      (turn.items.some(item => item.type === "userMessage") || ["completed", "failed", "interrupted"].includes(turn.status)));
    return outboxFrame(this.rows, this.echo, published?.id);
  }
  private steeredTurn?: string;
  private listeners = new Set<() => void>();

  get acceptedTurn() {
    return this.prior?.turnId;
  }

  subscribe(update: () => void) {
    this.listeners.add(update);
    return () => this.listeners.delete(update);
  }
  private publish(rows: readonly Row[]) {
    this.rows = rows;
    if (!this.pendingStart) this.terminal.clear();
    for (const update of this.listeners) update();
  }
  project(snapshot: ReadingSnapshot) {
    const prior = this.prior, stop = this.stop;
    if (this.echo && !this.frame(snapshot).optimistic) this.echo = undefined;
    if (snapshot.freshness === "fresh") {
      const terminal = (id: string) => snapshot.turns.some(t => t.id === id &&
        ["completed", "failed", "interrupted"].includes(t.status));
      // 仅在等待首发回执时需要识别抢先到达的终态，不为每个历史会话保留整份轮次索引。
      if (this.pendingStart) {
        for (const t of snapshot.turns) {
          if (["completed", "failed", "interrupted"].includes(t.status)) this.terminal.add(t.id);
        }
      } else this.terminal.clear();
      if (prior && terminal(prior.turnId)) this.prior = undefined;
      if (stop && terminal(stop.turnId)) {
        this.stop = undefined;
        this.stopError = undefined;
      }
    }
    const published = this.rows.some(row => row.queueItemId) ? publishedMessages(snapshot) : undefined;
    const remaining = this.rows.filter(row => !row.queueItemId || !published?.queue.has(row.queueItemId));
    if (remaining.length !== this.rows.length || prior !== this.prior || stop !== this.stop) this.publish(remaining);
  }
  enqueue(message: Message, revision: number, steer: boolean, running?: string) {
    const { text, attachments, draftRevision, conversationQuotes } = message;
    this.publish(submitDraft<Row>(this.rows, {
      id: crypto.randomUUID(), text, files: [...(attachments ?? [])], status: "waiting",
      context: { revision, draftRevision, conversationQuotes },
      ...captureSteer(this.rows, steer, running ?? this.prior?.turnId),
    }, Boolean(running || this.prior || this.direct)));
  }
  takeCreation(revision: number) {
    const rows = creationPrefix(this.rows, revision);
    if (rows.length) this.publish(this.rows.filter(row => !rows.includes(row)));
    return rows;
  }
  take(running?: string) {
    if (this.turnStoppingSnapshot()) return;
    const row = nextDraft(this.rows);
    if (!row) return;
    const target = draftTarget(row, running, this.prior);
    this.steeredTurn = target?.mode === "steer" ? target.turnId : undefined;
    this.publish(settleDraft(this.rows, row.id, "active"));
    return { row, target };
  }
  retry(id: string, revision: number, isTurnActive: boolean) {
    const next = retryFailedDraft(this.rows, id, Boolean(isTurnActive || this.prior || this.direct));
    if (next) this.publish(next.map(row => row.id === id
      ? { ...row, context: { ...row.context, revision } }
      : row));
  }
  remove(id: string) {
    this.publish(this.rows.filter(row => row.id !== id ||
      (row.status !== "failed" && !(row.creationCommandId && row.status === "waiting"))));
  }
  pending(id: string, requestId: string) {
    this.publish(settleDraft(this.rows, id, "active", { requestId }));
  }
  reject(id: string, reason: string, unknownId?: string) {
    this.publish(settleDraft(this.rows, id, unknownId ? "unknown" : "failed", { reason, requestId: unknownId }));
  }
  accept(id: string, result: Admission) {
    const job = this.rows.find(row => row.id === id && (row.status === "active" || row.status === "unknown"));
    if (!job) return;
    const accepted = acceptedDraft(job, this.steeredTurn, result);
    if (accepted && job.optimistic) this.echo = { row: job, turnId: accepted.turnId };
    if (accepted && !this.terminal.has(accepted.turnId)) {
      this.prior = accepted;
      if (job.stopOnAcceptance) this.stop = { turnId: accepted.turnId };
    }
    this.publish(result.queueItemId
      ? settleDraft(this.rows, id, "queued", { queueItemId: result.queueItemId })
      : this.rows.filter(row => row.id !== id));
  }
  reconcile(requestId: string, result: ReceiptCheckResult) {
    if (this.direct?.requestId === requestId && result.outcome !== "stillUnknown") {
      const stop = this.direct.stopOnAcceptance;
      this.direct = undefined;
      if (result.outcome === "accepted" && result.turnId) this.started(requestId, result.turnId, stop);
      else this.publish(this.rows);
      return;
    }
    const job = this.rows.find(row => row.requestId === requestId && (row.status === "active" || row.status === "unknown"));
    if (!job) return;
    if (result.outcome === "accepted") this.accept(job.id, result);
    else if (result.outcome === "rejected") this.reject(job.id, result.message);
    else this.reject(job.id, "", requestId);
  }
}

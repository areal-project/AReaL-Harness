import {
  acceptedDraft, captureSteer, draftTarget, enqueueDraft, nextDraft, retryFailedDraft, settleDraft,
  type AcceptedDraft, type OutgoingDraft,
} from "../../../../client-ts/src/composer-session/index.ts";
import type { Attachment, ReadingSnapshot, ReceiptCheckResult } from "../types";
import type { Message } from "./controller";

type Row = OutgoingDraft<Attachment, Pick<Message, "conversationQuotes" | "draftRevision"> & { revision: number }>;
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

class ThreadOutbox {
  rows: readonly Row[] = [];
  private prior?: AcceptedDraft;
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
    for (const update of this.listeners) update();
  }
  project(snapshot: ReadingSnapshot) {
    if (this.prior && snapshot.turns.some(t => t.id === this.prior?.turnId && t.status !== "inProgress"))
      this.prior = undefined;
    const queue = snapshot.desktop?.queue;
    const remaining = this.rows.filter(row => !row.queueItemId || !(
      queue?.items.some(item => item.id === row.queueItemId) ||
      snapshot.turns.some(turn => turn.items.some(item => "queueItemId" in item && item.queueItemId === row.queueItemId))
    ));
    if (remaining.length !== this.rows.length) this.publish(remaining);
  }
  enqueue(message: Message, revision: number, steer: boolean, running?: string) {
    const { text, attachments, draftRevision, conversationQuotes } = message;
    this.publish(enqueueDraft<Row>(this.rows, {
      id: crypto.randomUUID(), text, files: [...(attachments ?? [])], status: "waiting",
      context: { revision, draftRevision, conversationQuotes },
      ...captureSteer(this.rows, steer, running ?? this.prior?.turnId),
    }));
  }
  take(running?: string) {
    const row = nextDraft(this.rows);
    if (!row) return;
    const target = draftTarget(row, running, this.prior);
    this.steeredTurn = target?.mode === "steer" ? target.turnId : undefined;
    this.publish(settleDraft(this.rows, row.id, "active"));
    return { row, target };
  }
  retry(id: string, revision: number) {
    const next = retryFailedDraft(this.rows, id);
    if (next) this.publish(next.map(row => row.id === id
      ? { ...row, context: { ...row.context, revision } }
      : row));
  }
  remove(id: string) {
    this.publish(this.rows.filter(row => row.id !== id || row.status !== "failed"));
  }
  pending(id: string, requestId: string) {
    this.publish(settleDraft(this.rows, id, "active", { requestId }));
  }
  reject(id: string, reason: string, unknownId?: string) {
    this.publish(settleDraft(this.rows, id, unknownId ? "unknown" : "failed", { reason, requestId: unknownId }));
  }
  accept(id: string, result: Admission) {
    const job = this.rows.find(row => row.id === id);
    if (!job) return;
    this.prior = acceptedDraft(job, this.steeredTurn, result) ?? this.prior;
    this.publish(result.queueItemId
      ? settleDraft(this.rows, id, "queued", { queueItemId: result.queueItemId })
      : this.rows.filter(row => row.id !== id));
  }
  reconcile(requestId: string, result: ReceiptCheckResult) {
    const job = this.rows.find(row => row.requestId === requestId && (row.status === "active" || row.status === "unknown"));
    if (!job) return;
    if (result.outcome === "accepted") this.accept(job.id, result);
    else if (result.outcome === "rejected") this.reject(job.id, result.message);
    else this.reject(job.id, "", requestId);
  }
}

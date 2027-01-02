import type { RemoteDeferredReceipt } from "../../generated/host-protocol.ts";
import type { OutgoingDraft } from "./outbox.ts";

export type DeferredIdentity = {
  commandId: string;
  projectId: string;
  executionProjectId: string;
  threadId: string;
  connectionId: string;
  storedAtMs?: number;
  receiptSequence?: number;
  cancelRequested?: boolean;
};

type Stage = "storing" | "stored" | "dispatching";
export type DeferredOutcome =
  | { kind: "accepted"; turnId?: string; queueItemId?: string }
  | { kind: "cancelled" }
  | { kind: "rejected"; code: string };
export type DeferredRow<T extends DeferredIdentity = DeferredIdentity> = {
  original: T;
  ordinal: number;
  phase: "local" | Stage | "unknown" | DeferredOutcome["kind"];
  uncertain?: Stage;
  outcome?: DeferredOutcome;
  cancelling: boolean;
  slow: boolean;
};

type Event =
  | { kind: "send" | "uncertain" | "slow" | "cancel" }
  | { kind: "receipt"; receipt: RemoteDeferredReceipt }
  | { kind: "cancelResult"; sequence: number; outcome: string }
  | { kind: "rejected"; code: string };

export function deferredRow<T extends DeferredIdentity>(original: T, ordinal: number, restored = false): DeferredRow<T> {
  return { original, ordinal, cancelling: false, slow: false,
    phase: restored ? original.storedAtMs === undefined ? "storing" : "stored" : "local" };
}

/** A failed lookup cannot undo evidence of storage or change the command being checked. */
export function reduceDeferred<T extends DeferredIdentity>(row: DeferredRow<T>, event: Event): DeferredRow<T> {
  if (row.outcome) return row;
  const { original, phase } = row;
  const sequence = original.receiptSequence ?? -1;
  const stage = row.uncertain ?? (phase === "dispatching" ? "dispatching" :
    original.storedAtMs === undefined ? "storing" : "stored");
  const unknown = (current: DeferredRow<T>): DeferredRow<T> => ({
    ...current, cancelling: false, phase: "unknown", uncertain: stage,
  });
  switch (event.kind) {
    case "send": return phase === "local" ? { ...row, phase: "storing" } : row;
    case "uncertain": return unknown(row);
    case "slow": return phase === "unknown" ? { ...row, slow: true } : row;
    case "rejected": return original.storedAtMs === undefined
      ? { ...row, phase: "rejected", outcome: event, slow: false, uncertain: undefined } : row;
    case "cancel": return { ...row, cancelling: true };
    case "cancelResult": {
      if (event.sequence < sequence) return { ...row, cancelling: false };
      const next = { ...row, cancelling: false, original: { ...original, receiptSequence: event.sequence, cancelRequested: true } };
      if (event.outcome === "cancelled")
        return { ...next, phase: "cancelled", outcome: { kind: "cancelled" }, slow: false, uncertain: undefined };
      return event.outcome === "unknown" ? unknown(next) : next;
    }
    case "receipt": {
      const r = event.receipt;
      if (r.commandId !== original.commandId || r.executionProjectId !== original.executionProjectId ||
          r.threadId !== original.threadId || r.receiptSequence < sequence) return row;
      if (original.storedAtMs !== undefined && original.storedAtMs !== r.storedAtMs) return unknown(row);
      const phase = r.preparationPhase;
      if (stage === "dispatching" && (phase === "stored" || phase === "preparing")) return row;
      const next = { ...row, original: { ...original, storedAtMs: r.storedAtMs, receiptSequence: r.receiptSequence,
        cancelRequested: !!(original.cancelRequested || r.cancelRequested) } };
      if (phase === "unknown") return { ...unknown(next), uncertain: "dispatching" };
      const confirmed = { ...next, slow: false, uncertain: undefined };
      if (phase === "accepted") {
        const target = "turnId" in r ? { turnId: r.turnId } : { queueItemId: r.queueItemId };
        return { ...confirmed, phase, outcome: { kind: phase, ...target } };
      }
      if (phase === "cancelled") return { ...confirmed, phase, outcome: { kind: phase } };
      if (phase === "rejected") return { ...confirmed, phase, outcome: { kind: phase, code: r.error.code } };
      return { ...confirmed, phase: phase === "preparing" ? "stored" : phase };
    }
  }
}

function deferredOrder(a: DeferredRow, b: DeferredRow) {
  return (a.original.storedAtMs ?? Infinity) - (b.original.storedAtMs ?? Infinity) || a.ordinal - b.ordinal;
}

/** One collection per authority, execution project and thread. Never infer identity from text. */
export function updateDeferred<T extends DeferredIdentity>(rows: readonly DeferredRow<T>[], row: DeferredRow<T>) {
  const id = row.original.commandId;
  const previous = rows.find(item => item.original.commandId === id);
  if (previous && (previous.outcome || previous.ordinal !== row.ordinal ||
      (previous.original.receiptSequence ?? -1) > (row.original.receiptSequence ?? -1) ||
      (previous.original.storedAtMs !== undefined && previous.original.storedAtMs !== row.original.storedAtMs))) return rows;
  return [...rows.filter(item => item !== previous), row].sort(deferredOrder);
}

/** The Host owns order once it confirms storage. Before that, a lost ack
 * must hold later writes even when an original-ID lookup returns notFound. */
export function nextDeferredWrite(rows: readonly DeferredRow[]) {
  const first = rows.find(row => !row.outcome && row.original.storedAtMs === undefined);
  return first?.phase === "local" ? first.original.commandId : undefined;
}

export function deferredCapture(input: {
  blocked: boolean; local: boolean; live: boolean; configureLocked: boolean;
  hasFiles: boolean; hasQuotes: boolean; steer: boolean; delta: boolean;
}) {
  return (input.local || input.live) && !input.blocked && !input.configureLocked &&
    !input.hasFiles && !input.hasQuotes && !input.steer && !input.delta;
}

export type DeferredEvidence = { turns: ReadonlySet<string>; queue: ReadonlySet<string>; queueComplete?: boolean };
export function deferredPublished(row: DeferredRow, evidence: DeferredEvidence) {
  const result = row.outcome;
  return result?.kind === "accepted" && Boolean(
    (result.turnId && evidence.turns.has(result.turnId)) ||
    (result.queueItemId && evidence.queue.has(result.queueItemId)));
}

export function deferredFrame<A>(rows: readonly DeferredRow<DeferredIdentity & {
  message: { text: string; attachments?: A[] }; presentation?: "inline" | "queue";
}>[]) {
  const items: OutgoingDraft<A>[] = [...rows].sort(deferredOrder).flatMap(({ original, outcome }) => {
    if (outcome && (outcome.kind !== "accepted" || original.cancelRequested)) return [];
    const queueItemId = outcome?.queueItemId;
    return [{ id: original.commandId, text: original.message.text, files: original.message.attachments ?? [],
      context: {}, steer: false, optimistic: original.presentation === "inline" && !queueItemId,
      status: queueItemId ? "queued" : "waiting", queueItemId }];
  });
  const optimistic = items.find(item => item.optimistic);
  return { optimistic, queuedMessages: items.filter(item => item !== optimistic) };
}

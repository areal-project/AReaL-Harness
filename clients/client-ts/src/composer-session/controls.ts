type Submission = {
  method: string;
  operation?: string;
  targetQueueItemId?: string;
  revision?: number;
};

export function showsWorking(status?: string) {
  return status === "starting" || status === "inProgress";
}

export function hasTurnActivityData(turn: {
  status: string; modelRetry?: unknown; usage?: unknown; durationMs?: number;
  interruption?: unknown; trace?: { activities?: readonly unknown[] };
}) {
  return showsWorking(turn.status) || Boolean(turn.modelRetry || turn.usage || turn.interruption ||
    turn.trace?.activities?.length) || turn.durationMs !== undefined;
}

export function modelChange<E extends string>(
  row: { providerId: string; modelId: string }, effort?: E, tier?: "default" | "fast",
) {
  return {
    model: { providerId: row.providerId, modelId: row.modelId },
    ...(effort || tier ? { parameters: {
      ...(effort && { reasoningEffort: effort }),
      ...(tier && { serviceTier: tier }),
    } } : {}),
  };
}

export function composerActions(canStop: boolean, hasDraft: boolean, resume: boolean) {
  return { showStop: canStop, showSend: !canStop || hasDraft || resume };
}

// Steering may start a turn. Only operations that manage the queue itself are independent.
export function submissionScope(p: Submission) {
  switch (p.operation) {
    case "queueRemove":
    case "queueUpdate":
      return { sendLocked: false, key: "row:" + p.targetQueueItemId };
    case "queueReorder":
      return { sendLocked: false, key: "order" };
    case "queuePause":
    case "queueResume":
      return { sendLocked: false, key: "pause" };
    default:
      return { sendLocked: true, key: "send" };
  }
}

/** Absence resolves the row lock, never proves admission of the command. */
export function reconcilePendingQueueMutation(
  pending: Submission, freshQueueItems: readonly { id: string; status: string }[],
) {
  return !submissionScope(pending).sendLocked && Boolean(pending.targetQueueItemId) &&
    !freshQueueItems.some(item => item.id === pending.targetQueueItemId && item.status === "pending");
}

export function pendingMessage(p: Submission) {
  switch (p.operation ?? p.method) {
    case "queueRemove": return "Checking whether a queued message was removed.";
    case "queueUpdate": return "Checking whether a queued message was edited.";
    case "queueReorder": return "Checking whether the queue order changed.";
    case "queuePause": return "Checking whether the queue was paused.";
    case "queueResume": return "Checking whether the queue was resumed.";
    case "configure": return "Checking whether model settings were saved.";
    case "session.create": return "Checking whether the conversation was created.";
    case "session.send":
    case "queueSteer":
    case "steer": return "Checking whether your previous message was delivered.";
    case "goalCreate": return "Checking whether the goal was created.";
    default: return "Checking the status of your previous action.";
  }
}

export function configurationRevision(result: { configRevision?: number; receipt?: object }) {
  const own = (obj: unknown, key: string) => obj && typeof obj === "object" && Object.hasOwn(obj, key)
    ? (obj as Record<string, unknown>)[key] : undefined;
  const receipt = own(result, "receipt");
  const value = own(result, "configRevision") ?? own(receipt, "configRevision") ?? own(receipt, "revision");
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** One ledger per authority/thread. Queue edits never consume the send slot. */
export class SubmissionLocks<T extends Submission & { sending: boolean }> {
  private readonly scopes = new Map<string, Map<string, T>>();

  send(key: string) { return this.scopes.get(key)?.get("send"); }
  queue(key: string) {
    return [...(this.scopes.get(key)?.values() ?? [])].filter(p => !submissionScope(p).sendLocked);
  }
  current(key: string, p: T) { return this.scopes.get(key)?.get(submissionScope(p).key) === p; }
  acquire(key: string, p: T) {
    const scope = submissionScope(p).key;
    const entries = this.scopes.get(key) ?? new Map<string, T>();
    if (entries.has(scope) || (p.targetQueueItemId && entries.has("row:" + p.targetQueueItemId)))
      throw Error("Submission pending");
    entries.set(scope, p);
    this.scopes.set(key, entries);
  }
  release(key: string, p: T) {
    if (!this.current(key, p)) return;
    const entries = this.scopes.get(key)!;
    entries.delete(submissionScope(p).key);
    if (!entries.size) this.scopes.delete(key);
  }
  reconcile(key: string, queue: {
    revision: number; complete?: boolean; items: readonly { id: string; status: string }[];
  }) {
    if (queue.complete === false) return false;
    let changed = false;
    for (const p of this.queue(key)) {
      if (p.sending || !(queue.revision > (p.revision ?? -1)) || !reconcilePendingQueueMutation(p, queue.items)) continue;
      this.release(key, p);
      changed = true;
    }
    return changed;
  }
}

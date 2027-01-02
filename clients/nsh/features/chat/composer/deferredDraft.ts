import type { RemoteSessionSendDeferredParams as Params } from "../../../../client-ts/generated/host-protocol";
import type {
  ChatHostAdapter,
  DeferredCommands,
  PendingSend,
  ThreadDraftMutation,
  ThreadDraftPayload,
  ThreadPersistenceStore,
} from "../types";
import type { ThreadOutbox } from "./outgoing";
import { preparation, trackDeferred } from "./deferredSubmission";
import {
  deferredFrame, deferredPublished, deferredRow, nextDeferredWrite, reduceDeferred, updateDeferred,
  type DeferredRow, type DeferredEvidence,
} from "../../../../client-ts/src/composer-session/index.ts";

export type Selection = Pick<Params, "model" | "options" | "parameters" | "expectedConfigRevision">;
type Listener = (draft?: ThreadDraftPayload) => void;
const owners = new WeakMap<ThreadPersistenceStore, Map<string, DeferredDraft>>();
// 同一主体下按执行项目与线程复用在途操作。切换视图只撤销视图监听，不撤销原命令。
export function deferredDraft(store: ThreadPersistenceStore, project: string, thread: string) {
  const key = JSON.stringify([project, thread]);
  const map = owners.get(store) ?? new Map<string, DeferredDraft>();
  owners.set(store, map);
  let owner = map.get(key);
  if (!owner) {
    owner = new DeferredDraft(store, project, thread, () => map.delete(key));
    map.set(key, owner);
  }
  return owner;
}
type Row = DeferredRow<PendingSend>;

class DeferredDraft {
  private listeners = new Set<Listener>();
  private readyWrites = new Map<string, () => void>();
  private monitors = new Map<string, ReturnType<typeof trackDeferred>>();
  private disconnect?: () => void;
  private reconnect?: () => void;
  private disconnectedWarning?: ReturnType<typeof setTimeout>;
  private host?: ChatHostAdapter;
  private rows: readonly Row[] = [];
  private echoes = new Set<Row>();
  private ordinal = 0;
  private settling = new Set<string>();
  private stopIntent?: { id: string; accepted: (commandId: string, turnId: string) => void };
  private evidence = { turns: new Set<string>(), queue: new Set<string>() };
  recalled = false;
  rejection?: string;
  delta?: Selection;
  // An explicitly retried settings rejection still goes through live configuration validation.
  rejectedSelectionRevision?: number;
  constructor(
    private store: ThreadPersistenceStore,
    private project: string,
    private thread: string,
    private release: () => void,
  ) {}
  private get head() {
    return this.rows.find(row => !row.outcome);
  }
  get stopping() {
    return !!this.stopIntent;
  }
  get canStop() {
    return !!this.head && !this.stopIntent;
  }
  requestStop(accepted: (commandId: string, turnId: string) => void) {
    if (!this.head || this.stopIntent) return;
    this.stopIntent = { id: this.head.original.commandId, accepted };
    this.notify();
  }
  get preparation() {
    const row = this.head;
    if (!row) return;
    const slow = this.rows.some(item => item.slow);
    return { ...preparation(row), slow, unknown: slow || row.phase === "unknown" };
  }
  get canCancel() {
    const row = this.head;
    return !!row && this.monitors.has(row.original.commandId) && row.original.storedAtMs !== undefined &&
      !preparation(row).cancelling;
  }
  get hasRows() {
    return this.rows.length > 0 || this.echoes.size > 0;
  }
  get busy() {
    return !!this.head;
  }
  get exclusive() {
    return this.rows.some(row => !row.outcome && row.original.presentation === undefined);
  }
  frame() {
    return deferredFrame([
      ...this.rows.filter(row => row.original.presentation !== undefined && !row.outcome),
      ...this.echoes,
    ]);
  }
  subscribe(listener: Listener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      this.prune();
    };
  }
  private prune() {
    if (this.listeners.size || this.busy || this.settling.size) return;
    this.evidence = { turns: new Set(), queue: new Set() };
    this.echoes.clear();
    this.disconnect?.();
    this.reconnect?.();
    clearTimeout(this.disconnectedWarning);
    this.host = undefined;
    if (!this.rows.length && !this.delta && !this.rejection) this.release();
  }
  private dispatchReady() {
    const id = nextDeferredWrite(this.rows);
    const write = id && this.readyWrites.get(id);
    if (!id || !write) return;
    this.readyWrites.delete(id);
    write();
  }
  private notify(draft?: ThreadDraftPayload) {
    for (const listener of this.listeners) listener(draft);
    this.prune();
  }
  private write(mutation: ThreadDraftMutation) {
    return this.store.mutateDraft!(this.project, this.thread, mutation);
  }
  dismissRejection() {
    if (this.rejection) {
      this.rejection = undefined;
      this.notify();
    }
  }
  reset() {
    this.delta = undefined;
    this.notify();
  }
  edit(value: Selection) {
    this.delta = value;
    this.rejection = undefined;
    this.notify();
  }
  private detach() {
    for (const monitor of this.monitors.values()) monitor.stop();
    if (this.monitors.size) console.warn("composer.deferred", "DISCONNECTED");
    this.monitors.clear();
    this.rows = this.rows.map(row => row.phase === "local" ? row : reduceDeferred(row, { kind: "uncertain" }));
    clearTimeout(this.disconnectedWarning);
    if (this.busy) this.disconnectedWarning = setTimeout(() => {
      this.rows = this.rows.map(row => reduceDeferred(row, { kind: "slow" }));
      this.notify();
    }, 1001);
    this.notify();
  }
  private bind(host: ChatHostAdapter) {
    if (this.host === host) return;
    this.disconnect?.();
    this.reconnect?.();
    if (this.host) this.detach();
    this.host = host;
    this.disconnect = host.onDisconnect?.(() => this.detach());
    this.reconnect = host.onDeferredReady?.(() => this.check());
  }
  restore(host: ChatHostAdapter, saved: ThreadDraftPayload | null | undefined) {
    this.bind(host);
    this.recalled = !!saved?.recalled;
    // command.read requires the original id. The draft contains only recovery data,
    // never a replayable request. Recreate observers even after a full process restart.
    for (const pending of saved?.deferredSends ?? (saved?.deferred ? [saved.deferred] : [])) {
      if (pending.executionProjectId !== this.project || pending.threadId !== this.thread ||
          this.rows.some(row => row.original.commandId === pending.commandId)) continue;
      this.rows = updateDeferred(this.rows, deferredRow(pending, ++this.ordinal, true));
    }
    this.notify();
    this.check();
  }
  // Consume the prefix synchronously so that the next Enter joins the same
  // persistence chain. No creation row owns the thread editor's current draft.
  adoptCreation(outgoing: ThreadOutbox, host: ChatHostAdapter, projectId: string, revision: number) {
    const commands = host.deferred?.();
    if (!commands || this.delta || this.exclusive) return false;
    const rows = outgoing.takeCreation(revision);
    for (const row of rows) {
      void this.submit(host, commands, projectId, {
        executionProjectId: this.project, threadId: this.thread, text: row.text,
        expectedConfigRevision: revision, draftRevision: 0,
      }, [], "queue").catch(() => this.storageError());
    }
    return rows.length > 0;
  }
  async submit(
    host: ChatHostAdapter,
    commands: DeferredCommands,
    projectId: string,
    params: Params,
    attachments: PendingSend["message"]["attachments"],
    presentation?: PendingSend["presentation"],
  ) {
    if (this.exclusive || (this.busy && presentation === undefined)) return;
    const { threadId, executionProjectId, draftRevision, text } = params;
    const pending: PendingSend = {
      commandId: crypto.randomUUID(), projectId, threadId, executionProjectId, draftRevision,
      connectionId: commands.connectionId, message: { text, attachments },
      presentation: presentation && this.hasRows ? "queue" : presentation,
    };
    this.bind(host);
    const row = deferredRow(pending, ++this.ordinal);
    this.rows = updateDeferred(this.rows, row);
    this.rejection = undefined;
    // mutateDraft serializes writes per thread. Start sends in that same order,
    // without waiting for any earlier command to reach a turn or queue item.
    const saved = this.write({ kind: "defer", pending });
    this.notify(presentation !== undefined && draftRevision > 0 ? { text: "", revision: draftRevision + 1 } : undefined);
    let draft: ThreadDraftPayload;
    try {
      draft = await saved;
    } catch (error) {
      this.remove(row);
      this.notify();
      throw error;
    }
    if (!draft.deferredSends?.some(item => item.commandId === pending.commandId)) {
      this.remove(row);
      this.rejection = "STORAGE";
      this.recalled = !!draft.recalled;
      this.notify(draft);
      return;
    }
    this.readyWrites.set(pending.commandId, () => this.start(commands, row, params));
    this.dispatchReady();
    this.notify(draft);
  }
  private start(commands: DeferredCommands, row: Row, send?: Params) {
    const id = row.original.commandId;
    const monitor = trackDeferred(commands, row.original, (state, next) => {
      const previous = this.rows.find(item => item.original.commandId === id);
      if (!previous) return;
      this.rows = updateDeferred(this.rows, next);
      const before = preparation(previous);
      if (state.storedAtMs !== undefined && (state.receiptSequence !== before.receiptSequence ||
          state.cancelRequested !== before.cancelRequested)) {
        void this.write({ kind: "progress", pending: next.original }).catch(() => this.storageError());
        if (before.storedAtMs === undefined) this.dispatchReady();
      }
      // Repeated identical reads must not remount a control between press and release.
      if (before.unknown !== state.unknown || before.slow !== state.slow ||
          before.cancelling !== state.cancelling || before.storedAtMs !== state.storedAtMs) this.notify();
    }, (result, next) => {
      this.monitors.delete(id);
      this.rows = updateDeferred(this.rows, next);
      if (this.stopIntent?.id === id) {
        const intent = this.stopIntent;
        this.stopIntent = undefined;
        if (result.kind === "accepted" && result.turnId) intent.accepted(id, result.turnId);
      }
      // A terminal receipt settles storage immediately. Only the visual echo waits for projection.
      if (result.kind === "accepted" && next.original.presentation && !next.original.cancelRequested &&
          !deferredPublished(next, this.evidence)) this.echoes.add(next);
      void this.finish(next);
      this.dispatchReady();
      this.notify();
    }, send, row);
    this.monitors.set(id, monitor);
  }
  reconcile(snapshot: DeferredEvidence) {
    if (this.busy) {
      for (const id of snapshot.turns) this.evidence.turns.add(id);
      for (const id of snapshot.queue) this.evidence.queue.add(id);
    }
    const count = this.echoes.size;
    for (const row of this.echoes) {
      if (row.outcome?.kind === "accepted" && row.outcome.queueItemId &&
          snapshot.queueComplete === false && !deferredPublished(row, snapshot)) continue;
      this.echoes.delete(row);
    }
    if (this.echoes.size !== count) this.notify();
  }
  private storageError() {
    this.rejection = "STORAGE";
    this.notify();
  }
  private remove(row: Row) {
    if (this.stopIntent?.id === row.original.commandId) this.stopIntent = undefined;
    this.rows = this.rows.filter(item => item.original.commandId !== row.original.commandId);
    this.dispatchReady();
    if (!this.rows.length) this.evidence = { turns: new Set(), queue: new Set() };
  }
  private async finish(row: Row) {
    const result = row.outcome;
    const { commandId } = row.original;
    if (!result || this.settling.has(commandId)) return;
    this.settling.add(commandId);
    let draft: ThreadDraftPayload;
    try {
      draft = await this.write({ kind: "settle", commandId, accepted: result.kind === "accepted" });
    } catch {
      this.settling.delete(commandId);
      this.storageError();
      return;
    }
    this.settling.delete(commandId);
    this.remove(row);
    this.recalled = !!draft.recalled;
    if (result.kind === "rejected") this.rejection = result.code;
    if (row.original.presentation === undefined) {
      if (this.delta && result.kind === "rejected" && !draft.recalled)
        this.rejectedSelectionRevision = draft.revision;
      if (result.kind === "accepted" || (result.kind === "rejected" &&
          ["TARGET_CHANGED", "CORE_INCOMPATIBLE", "EXPIRED", "FORBIDDEN"].includes(result.code)))
        this.delta = undefined;
      else if (this.delta) this.delta = { ...this.delta, expectedConfigRevision: undefined };
    }
    this.notify(result.kind === "accepted" ? undefined : draft);
  }
  check() {
    const commands = this.host?.deferred?.();
    if (!commands) return;
    clearTimeout(this.disconnectedWarning);
    for (const row of this.rows) {
      if (row.phase === "local") continue;
      if (row.outcome) {
        void this.finish(row);
        continue;
      }
      const monitor = this.monitors.get(row.original.commandId);
      if (monitor) void monitor.read();
      else this.start(commands, row);
    }
    this.notify();
  }
  cancel() {
    if (this.head) void this.monitors.get(this.head.original.commandId)?.cancel();
  }
  async recall() {
    const draft = await this.write({ kind: "recall" });
    this.recalled = false;
    this.notify(draft);
  }
}

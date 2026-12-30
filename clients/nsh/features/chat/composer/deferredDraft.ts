import type { RemoteSessionSendDeferredParams as Params } from "../../../../client-ts/generated/host-protocol";
import type {
  ChatHostAdapter,
  DeferredCommands,
  PendingSend,
  ThreadDraftMutation,
  ThreadDraftPayload,
  ThreadPersistenceStore,
} from "../types";
import { trackDeferred, type Outcome, type Preparation } from "./deferredSubmission";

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
class DeferredDraft {
  private listeners = new Set<Listener>();
  private monitor?: ReturnType<typeof trackDeferred>;
  private disconnect?: () => void;
  private host?: ChatHostAdapter;
  private pending?: PendingSend;
  private stopIntent?: (commandId: string, turnId: string) => void;
  get stopping() {
    return Boolean(this.pending && this.stopIntent);
  }
  get canStop() {
    return !!this.pending && !this.settling && !this.stopIntent;
  }
  requestStop(accepted: (commandId: string, turnId: string) => void) {
    if (!this.canStop) return;
    this.stopIntent = accepted;
    this.notify();
  }
  private settling = false;
  private saving = false;
  preparation?: Preparation;
  recalled = false;
  rejection?: string;
  delta?: Selection;
  constructor(
    private store: ThreadPersistenceStore,
    private project: string,
    private thread: string,
    private release: () => void,
  ) {}
  get canCancel() {
    return Boolean(
      this.monitor && this.preparation?.storedAtMs !== undefined && !this.preparation.cancelling,
    );
  }
  get busy() {
    return this.saving || !!this.pending;
  }
  subscribe(listener: Listener) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      this.prune();
    };
  }
  private prune() {
    if (this.listeners.size || this.busy) return;
    this.host = undefined;
    if (!this.delta && !this.rejection) this.release();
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
  restore(host: ChatHostAdapter, saved: ThreadDraftPayload | null | undefined) {
    this.host = host;
    if (this.saving || this.settling) return;
    this.recalled = !!saved?.recalled;
    if (saved?.deferred && !this.pending) {
      this.pending = saved.deferred;
      this.preparation = {
        unknown: true,
        receiptSequence: -1,
        cancelling: false,
        cancelRequested: false,
      };
    }
    this.notify();
    if (this.pending && !this.monitor) this.check();
  }
  async submit(
    host: ChatHostAdapter,
    commands: DeferredCommands,
    projectId: string,
    params: Params,
    attachments: PendingSend["message"]["attachments"],
  ) {
    if (this.busy) return;
    const { threadId, executionProjectId, draftRevision, text } = params;
    const pending: PendingSend = {
      commandId: crypto.randomUUID(),
      projectId,
      threadId,
      executionProjectId,
      draftRevision,
      connectionId: commands.connectionId,
      message: { text, attachments },
    };
    this.host = host;
    this.saving = true;
    this.rejection = undefined;
    this.notify();
    let draft: ThreadDraftPayload;
    try {
      draft = await this.write({ kind: "defer", pending });
    } catch (error) {
      this.saving = false;
      this.notify();
      throw error;
    }
    this.saving = false;
    this.pending = pending;
    this.preparation = {
      unknown: false,
      receiptSequence: -1,
      cancelling: false,
      cancelRequested: false,
    };
    this.notify(draft);
    this.start(commands, params);
  }
  private start(commands: DeferredCommands, send?: Params) {
    const pending = this.pending!;
    if (pending.executionProjectId !== this.project || pending.threadId !== this.thread) return;
    this.disconnect = this.host?.onDisconnect?.(() => {
      this.stop();
      if (this.preparation) this.preparation = { ...this.preparation, unknown: true };
      this.notify();
    });
    this.monitor = trackDeferred(
      commands,
      pending,
      (state) => {
        const previous = this.preparation;
        this.preparation = state;
        const current = this.pending!;
        if (
          state.storedAtMs !== undefined &&
          (state.receiptSequence !== current.receiptSequence ||
            state.cancelRequested !== current.cancelRequested)
        ) {
          this.pending = {
            ...current,
            storedAtMs: state.storedAtMs,
            receiptSequence: state.receiptSequence,
            cancelRequested: state.cancelRequested,
          };
          void this.write({ kind: "progress", pending: this.pending }).catch(() => {
            if (this.pending?.commandId === pending.commandId) {
              this.rejection = "STORAGE";
              this.notify();
            }
          });
        }
        // 轮询会反复返回相同状态。按下和释放之间重建按钮会丢失取消点击。
        if (
          this.monitor &&
          (previous?.unknown !== state.unknown ||
            previous.cancelling !== state.cancelling ||
            previous.storedAtMs !== state.storedAtMs)
        )
          this.notify();
      },
      (result) => void this.finish(result),
      send,
    );
    // 恢复会在设置 monitor 前同步发布首个状态，绑定完成后才可取消。
    if (!send) this.notify();
  }
  private stop() {
    this.monitor?.stop();
    this.disconnect?.();
    this.monitor = undefined;
    this.disconnect = undefined;
  }
  private async finish(result: Outcome) {
    this.settling = true;
    this.stop();
    const commandId = this.pending!.commandId;
    if (result.kind === "accepted" && result.turnId) this.stopIntent?.(commandId, result.turnId);
    this.stopIntent = undefined;
    let draft: ThreadDraftPayload;
    try {
      draft = await this.write({ kind: "settle", commandId, accepted: result.kind === "accepted" });
    } catch {
      this.settling = false;
      this.rejection = "STORAGE";
      if (this.preparation) this.preparation = { ...this.preparation, unknown: true };
      this.notify();
      return;
    }
    this.settling = false;
    this.pending = undefined;
    this.preparation = undefined;
    this.recalled = !!draft.recalled;
    this.rejection = result.kind === "rejected" ? result.code : undefined;
    if (
      result.kind === "accepted" ||
      (result.kind === "rejected" &&
        ["TARGET_CHANGED", "CORE_INCOMPATIBLE", "EXPIRED", "FORBIDDEN"].includes(result.code))
    )
      this.delta = undefined;
    else if (this.delta) this.delta = { ...this.delta, expectedConfigRevision: undefined };
    this.notify(result.kind === "accepted" ? undefined : draft);
  }
  check() {
    if (this.monitor) return void this.monitor.read();
    const commands = this.host?.deferred?.();
    if (this.pending && !this.settling && commands) this.start(commands);
  }
  cancel() {
    void this.monitor?.cancel();
  }
  async recall() {
    const draft = await this.write({ kind: "recall" });
    this.recalled = false;
    this.notify(draft);
  }
}

import { SessionBridge } from "areal-nsh-native";
import type {
  ChatHostAdapter,
  Attachment,
  Desktop,
  ReceiptCheckResult,
  OpenSessionResult,
  ReadingSnapshot,
  ThreadPersistenceStore,
  TimelineTurn,
} from "./types";

type RecoveryEffect =
  | {
      kind: "checkCommandReceipt";
      requestId: string;
      projectId: string;
      threadId: string;
    }
  | {
      kind: "clearDraftIfRevisionMatches";
      projectId: string;
      threadId: string;
      expectedDraftRevision: number;
    };

type ClientEffect =
  | { kind: "itemsChanged"; threadId: string; sequence: number }
  | { kind: "resubscribeSession"; projectId: string; threadId: string; reason: string }
  | { kind: "recovery"; effect: RecoveryEffect };

type Snapshot = {
  thread?: { id?: string; turns?: TimelineTurn[]; desktop?: Desktop };
  history?: { nextCursor?: string; complete?: boolean };
};

/**
 * 已有 Thread 的发送与恢复 Workflow：
 * 所有代际校验、增量补丁合并、UNKNOWN 不重发和草稿修订号保护全部委托给纯 Rust `SessionBridge`。
 */
export class ExistingThreadWorkflow {
  readonly bridge: SessionBridge;
  private readonly adapter: ChatHostAdapter;
  private readonly projectId: string;
  private readonly threadId: string;
  private readonly store?: ThreadPersistenceStore;
  private generation = 0;
  private cursor?: string;
  private complete = false;
  private receipt?: ReceiptCheckResult;
  private draftRevision = 1;
  private ledgerHydrated = false;
  private resubscribing = false;
  private opened?: OpenSessionResult;
  private benchmarkSequence = 1;
  private disposed = false;
  private stopObservingDisconnect?: () => void;
  private unsubscribe?: () => void;

  constructor(
    adapter: ChatHostAdapter,
    projectId: string,
    threadId: string,
    bridge?: SessionBridge,
    store?: ThreadPersistenceStore,
  ) {
    this.adapter = adapter;
    this.projectId = projectId;
    this.threadId = threadId;
    this.bridge = bridge ?? new SessionBridge();
    this.store = store;
  }

  setDraftRevision(revision: number): void {
    this.draftRevision = Math.max(1, Math.floor(revision));
  }

  currentDraftRevision(): number {
    return this.draftRevision;
  }

  private async hydrateLedger(): Promise<void> {
    if (this.ledgerHydrated || !this.store) return;
    const saved = await this.store.loadLedger(this.projectId, this.threadId);
    if (saved) this.bridge.restoreLedgerJson(saved);
    this.ledgerHydrated = true;
  }

  private async persistLedger(): Promise<void> {
    await this.store?.saveLedger(this.projectId, this.threadId, this.bridge.exportLedgerJson());
  }

  actions() {
    return this.opened && !this.disposed && this.bridge.freshness === "fresh"
      ? this.adapter.actions?.(this.opened.identity)
      : undefined;
  }

  private resetHistory() {
    this.generation++;
    const data: Snapshot = JSON.parse(this.bridge.snapshotJson);
    this.cursor = data.history?.nextCursor;
    this.complete = data.history?.complete === true;
  }

  async older(before: () => Promise<void>, publish: (s: ReadingSnapshot) => void) {
    const opened = this.opened,
      cursor = this.cursor,
      actions = this.actions(),
      generation = this.generation;
    if (!opened || !cursor || this.complete || !actions) throw Error("Older history unavailable");
    const page = await actions.history(cursor);
    await before();
    if (
      this.disposed ||
      opened !== this.opened ||
      this.generation !== generation ||
      cursor !== this.cursor
    )
      return;
    this.bridge.applyHistoryPage(
      JSON.stringify({
        subscriptionId: opened.identity.subscriptionId,
        threadId: this.threadId,
        snapshotId: page.snapshotId,
        requestCursor: cursor,
        nextCursor: page.nextCursor,
        complete: page.complete,
        turns: page.turns,
      }),
    );
    this.complete = page.complete;
    this.cursor = page.nextCursor ?? undefined;
    publish(this.readSnapshot());
  }

  noteDraftEdited(): number {
    this.draftRevision += 1;
    return this.draftRevision;
  }

  readSnapshot(): ReadingSnapshot {
    const data: Snapshot | null = JSON.parse(
      this.bridge.freshness === "stale" ? this.bridge.sanitizedDisplay() : this.bridge.snapshotJson,
    );
    const freshnessRaw = this.bridge.freshness;
    const freshness = freshnessRaw === "fresh" || freshnessRaw === "stale" ? freshnessRaw : "idle";
    return {
      threadId: data?.thread?.id ?? this.threadId,
      generation: this.generation,
      historyComplete: this.complete,
      desktop: data?.thread?.desktop,
      receipt: this.receipt,
      freshness,
      turns: data?.thread?.turns ?? [],
      pendingUnknownCount: this.bridge.pendingUnknownCount,
      canSend:
        freshness === "fresh" &&
        this.opened?.access.kind === "live" &&
        this.opened.writable !== false,
    };
  }

  async open(onChange: (snapshot: ReadingSnapshot) => void): Promise<ReadingSnapshot> {
    await this.hydrateLedger();
    if (this.disposed) return this.readSnapshot();
    this.stopObservingDisconnect?.();
    this.stopObservingDisconnect = this.adapter.onDisconnect?.(() => {
      this.bridge.onTransportLost("Host disconnected");
      void this.persistLedger().catch(() => {
        /* 原在途记录重启后仍为未知 */
      });
      onChange(this.readSnapshot());
    });
    const opened = await this.adapter.openThread(this.projectId, this.threadId);
    if (this.disposed) return this.readSnapshot();
    this.opened = opened;
    this.benchmarkSequence = opened.identity.sequence;
    this.bridge.installSession(
      JSON.stringify(opened.identity),
      JSON.stringify(opened.access),
      JSON.stringify(opened.snapshot),
    );
    this.resetHistory();
    this.unsubscribe?.();
    this.unsubscribe = this.adapter.onSessionEvent((eventJson) => {
      const effectsJson = this.bridge.applyEvent(eventJson);
      if (JSON.parse(effectsJson).some((e: { kind: string }) => e.kind === "snapshotReplaced"))
        this.resetHistory();
      onChange(this.readSnapshot());
      try {
        const effects = JSON.parse(effectsJson) as ClientEffect[];
        if (
          effects.some((item) => item.kind === "resubscribeSession") &&
          !this.disposed &&
          !this.resubscribing
        ) {
          this.resubscribing = true;
          void this.open(onChange)
            .catch(() => onChange(this.readSnapshot()))
            .finally(() => {
              this.resubscribing = false;
            });
        }
      } catch {
        // 忽略无法解析的副作用 JSON。
      }
    });
    const next = this.readSnapshot();
    onChange(next);
    return next;
  }

  /**
   * 逻辑提交：先登记不可变 `requestId` 和当前草稿修订号；
   * 若传输异常丢响应，仅转入 `UNKNOWN` 状态，绝不自动重发。
   */
  async submit(
    requestId: string,
    text: string,
    onClearDraft: () => void,
    onChange: (snapshot: ReadingSnapshot) => void,
    attachments?: Attachment[],
  ): Promise<void> {
    if (
      this.bridge.pendingUnknownCount ||
      this.bridge.freshness !== "fresh" ||
      this.opened?.access.kind !== "live" ||
      this.opened.writable === false
    )
      return;
    const original = this.opened;
    const expectedConfigRevision = JSON.parse(this.bridge.snapshotJson)?.thread?.desktop
      ?.configuration?.revision;
    const revisionAtSend = this.draftRevision;
    const expectedTurnId = this.readSnapshot().turns.find((t) => t.status === "inProgress")?.id;
    const previous = this.bridge.exportLedgerJson();
    const acceptedInLedger = this.bridge.beginSubmission(
      requestId,
      this.projectId,
      this.threadId,
      revisionAtSend,
    );
    if (!acceptedInLedger) {
      return;
    }
    try {
      await this.persistLedger();
    } catch {
      this.bridge.restoreLedgerJson(previous);
      throw Error("Could not save submission");
    }
    if (this.disposed) return;
    if (original !== this.opened || this.bridge.freshness !== "fresh") {
      this.bridge.onTransportLost("Session changed");
      onChange(this.readSnapshot());
      return;
    }
    let result: ReceiptCheckResult;
    try {
      result = await this.adapter.sendTurn({
        requestId,
        projectId: this.projectId,
        threadId: this.threadId,
        text,
        attachments: attachments?.length ? attachments : undefined,
        expectedTurnId,
        connectionId: original.identity.connectionId,
        subscriptionId: original.identity.subscriptionId,
        serviceGeneration: original.identity.serviceGeneration,
        gatewayGeneration: original.identity.gatewayGeneration,
        expectedConfigRevision,
      });
    } catch (error) {
      if (this.disposed) return;
      this.bridge.onTransportLost(error instanceof Error ? error.message : "transport_lost");
      onChange(this.readSnapshot());
      await this.persistLedger();
      return;
    }
    if (this.disposed) return;
    await this.settle(requestId, result, onClearDraft, onChange);
  }

  private async settle(
    requestId: string,
    receipt: ReceiptCheckResult,
    onClearDraft: () => void,
    onChange: (snapshot: ReadingSnapshot) => void,
  ) {
    const pending = this.bridge.exportLedgerJson();
    const effects = this.bridge.settleSubmissionReceipt(
      requestId,
      JSON.stringify(receipt),
      this.draftRevision,
    );
    try {
      await this.persistLedger();
    } catch {
      // 确认结果未能落盘时仍按同一请求核查，不能让用户以新 ID 再发。
      this.bridge.restoreLedgerJson(pending);
      onChange(this.readSnapshot());
      throw Error("Could not save receipt");
    }
    if (this.disposed) return;
    this.receipt = receipt;
    this.applyClearDraftEffects(effects, onClearDraft);
    onChange(this.readSnapshot());
  }

  /** 重连或重启后按原 `requestId` 只读核查回执，不重放未决提交。 */
  async reconcileUnknown(
    onClearDraft: () => void,
    onChange: (snapshot: ReadingSnapshot) => void,
  ): Promise<void> {
    await this.hydrateLedger();
    if (this.bridge.freshness !== "fresh" && !this.disposed) await this.open(onChange);
    if (this.disposed) return;
    const effects = JSON.parse(this.bridge.onConnected()) as ClientEffect[];
    for (const item of effects) {
      if (item.kind === "recovery" && item.effect.kind === "checkCommandReceipt") {
        const { requestId, projectId, threadId } = item.effect;
        const receipt = await this.adapter.checkCommandReceipt(requestId, projectId, threadId);
        if (this.disposed) return;
        await this.settle(requestId, receipt, onClearDraft, onChange);
      }
    }
    onChange(this.readSnapshot());
  }

  private applyClearDraftEffects(effectsJson: string, onClearDraft: () => void): void {
    if (this.disposed) return;
    const effects = JSON.parse(effectsJson) as ClientEffect[];
    for (const item of effects) {
      if (item.kind === "recovery" && item.effect.kind === "clearDraftIfRevisionMatches") {
        if (item.effect.expectedDraftRevision === this.draftRevision) onClearDraft();
      }
    }
  }

  /** 仅用于对比压测台：经真实 Rust `SessionBridge.installSession` 灌入合成历史并计量耗时。 */
  installSyntheticBenchmark(
    turns: TimelineTurn[],
    onChange: (snapshot: ReadingSnapshot) => void,
  ): { turnCount: number; installMs: number } {
    const baseIdentity = this.opened?.identity ?? {
      connectionId: "conn-bench",
      gatewayGeneration: "gw-1",
      subscriptionId: "sub-bench",
      projectId: this.projectId,
      serviceGeneration: "svc-1",
      threadId: this.threadId,
      sequence: 1,
    };
    const nextIdentity = { ...baseIdentity, sequence: 1 };
    this.opened = {
      identity: nextIdentity,
      access: { kind: "live" },
      writable: true,
      snapshot: {
        thread: { id: this.threadId, updatedAt: Date.now(), turns },
        history: { view: "own", complete: true },
      },
    };
    this.benchmarkSequence = 1;
    const started = Date.now();
    this.bridge.installSession(
      JSON.stringify(nextIdentity),
      JSON.stringify({ kind: "live" }),
      JSON.stringify(this.opened.snapshot),
    );
    this.resetHistory();
    const installMs = Math.max(0, Date.now() - started);
    onChange(this.readSnapshot());
    return { turnCount: turns.length, installMs };
  }

  /** 仅用于对比压测台：经真实 Rust `SessionBridge.applyEvent` 推送一条流式增量或新轮次补丁。 */
  applySyntheticPatch(
    patch: Record<string, unknown>,
    onChange?: (snapshot: ReadingSnapshot) => void,
  ): { wireBytes: number; snapshot?: ReadingSnapshot } {
    const identity = this.opened?.identity ?? {
      connectionId: "conn-bench",
      gatewayGeneration: "gw-1",
      subscriptionId: "sub-bench",
      projectId: this.projectId,
      serviceGeneration: "svc-1",
      threadId: this.threadId,
      sequence: 1,
    };
    this.benchmarkSequence += 1;
    const payload = JSON.stringify({
      event: "session.updated",
      identity: { ...identity, sequence: this.benchmarkSequence },
      view: "conversation",
      patch,
    });
    this.bridge.applyEvent(payload);
    if (!onChange) {
      return { wireBytes: payload.length };
    }
    const snapshot = this.readSnapshot();
    onChange(snapshot);
    return { wireBytes: payload.length, snapshot };
  }

  dispose(): void {
    this.disposed = true;
    this.stopObservingDisconnect?.();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }
}

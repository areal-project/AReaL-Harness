import { SessionBridge } from "areal-nsh-native";
import type {
  ChatHostAdapter,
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

function parseSnapshotTurns(snapshotJson: string): { threadId: string; turns: TimelineTurn[] } {
  try {
    const parsed = JSON.parse(snapshotJson) as {
      thread?: { id?: string; turns?: TimelineTurn[] };
    } | null;
    return {
      threadId: parsed?.thread?.id ?? "",
      turns: Array.isArray(parsed?.thread?.turns) ? parsed.thread.turns : [],
    };
  } catch {
    return { threadId: "", turns: [] };
  }
}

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
    this.ledgerHydrated = true;
    try {
      const saved = await this.store.loadLedger(this.projectId, this.threadId);
      if (saved) {
        this.bridge.restoreLedgerJson(saved);
      }
    } catch {
      // 存储不可用或损坏时保守忽略，不中断会话打开。
    }
  }

  private async persistLedger(): Promise<void> {
    if (!this.store) return;
    try {
      await this.store.saveLedger(this.projectId, this.threadId, this.bridge.exportLedgerJson());
    } catch {
      // 持久化失败不改变内存中的权威状态机。
    }
  }

  noteDraftEdited(): number {
    this.draftRevision += 1;
    return this.draftRevision;
  }

  readSnapshot(): ReadingSnapshot {
    const { threadId, turns } = parseSnapshotTurns(this.bridge.freshness === "stale" ? this.bridge.sanitizedDisplay() : this.bridge.snapshotJson);
    const freshnessRaw = this.bridge.freshness;
    const freshness = freshnessRaw === "fresh" || freshnessRaw === "stale" ? freshnessRaw : "idle";
    return {
      threadId: threadId || this.threadId,
      freshness,
      turns,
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
      void this.persistLedger();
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
    this.unsubscribe?.();
    this.unsubscribe = this.adapter.onSessionEvent((eventJson) => {
      const effectsJson = this.bridge.applyEvent(eventJson);
      onChange(this.readSnapshot());
      try {
        const effects = JSON.parse(effectsJson) as ClientEffect[];
        if (
          effects.some((item) => item.kind === "resubscribeSession") &&
          !this.disposed &&
          !this.resubscribing
        ) {
          this.resubscribing = true;
          void this.open(onChange).finally(() => {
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
  ): Promise<void> {
    if (
      this.bridge.pendingUnknownCount ||
      this.bridge.freshness !== "fresh" ||
      this.opened?.access.kind !== "live" ||
      this.opened.writable === false
    )
      return;
    const original = this.opened;
    const expectedConfigRevision = JSON.parse(this.bridge.snapshotJson)?.thread?.desktop?.configuration
      ?.revision;
    const revisionAtSend = this.draftRevision;
    const acceptedInLedger = this.bridge.beginSubmission(
      requestId,
      this.projectId,
      this.threadId,
      revisionAtSend,
    );
    if (!acceptedInLedger) {
      return;
    }
    await this.persistLedger();
    if (this.disposed) return;
    try {
      const result = await this.adapter.sendTurn({
        requestId,
        projectId: this.projectId,
        threadId: this.threadId,
        text,
        connectionId: original.identity.connectionId,
        subscriptionId: original.identity.subscriptionId,
        serviceGeneration: original.identity.serviceGeneration,
        gatewayGeneration: original.identity.gatewayGeneration,
        expectedConfigRevision,
      });
      if (this.disposed) return;
      const effectsJson = this.bridge.settleSubmissionReceipt(
        requestId,
        JSON.stringify(result),
        this.draftRevision,
      );
      await this.persistLedger();
      this.applyClearDraftEffects(effectsJson, onClearDraft);
    } catch (error) {
      if (this.disposed) return;
      const reason = error instanceof Error ? error.message : "transport_lost";
      this.bridge.onTransportLost(reason);
      await this.persistLedger();
    }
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
        const settleJson = this.bridge.settleSubmissionReceipt(
          requestId,
          JSON.stringify(receipt),
          this.draftRevision,
        );
        await this.persistLedger();
        this.applyClearDraftEffects(settleJson, onClearDraft);
      }
    }
    onChange(this.readSnapshot());
  }

  private applyClearDraftEffects(effectsJson: string, onClearDraft: () => void): void {
    if (this.disposed) return;
    const effects = JSON.parse(effectsJson) as ClientEffect[];
    for (const item of effects) {
      if (item.kind === "recovery" && item.effect.kind === "clearDraftIfRevisionMatches") {
        onClearDraft();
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

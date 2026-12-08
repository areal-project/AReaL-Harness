import { SessionBridge } from "areal-nsh-native";
import type { ChatHostAdapter, OpenSessionResult, ReadingSnapshot, TimelineTurn } from "./types";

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
  private draftRevision = 1;
  private opened?: OpenSessionResult;
  private disposed = false;
  private stopObservingDisconnect?: () => void;
  private unsubscribe?: () => void;

  constructor(
    adapter: ChatHostAdapter,
    projectId: string,
    threadId: string,
    bridge?: SessionBridge,
  ) {
    this.adapter = adapter;
    this.projectId = projectId;
    this.threadId = threadId;
    this.bridge = bridge ?? new SessionBridge();
  }

  noteDraftEdited(): number {
    this.draftRevision += 1;
    return this.draftRevision;
  }

  readSnapshot(): ReadingSnapshot {
    const { threadId, turns } = parseSnapshotTurns(this.bridge.snapshotJson);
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
    this.stopObservingDisconnect?.();
    this.stopObservingDisconnect = this.adapter.onDisconnect?.(() => {
      this.bridge.onTransportLost("Host disconnected");
      onChange(this.readSnapshot());
    });
    const opened = await this.adapter.openThread(this.projectId, this.threadId);
    if (this.disposed) return this.readSnapshot();
    this.opened = opened;
    this.bridge.installSession(
      JSON.stringify(opened.identity),
      JSON.stringify(opened.access),
      JSON.stringify(opened.snapshot),
    );
    this.unsubscribe?.();
    this.unsubscribe = this.adapter.onSessionEvent((eventJson) => {
      this.bridge.applyEvent(eventJson);
      onChange(this.readSnapshot());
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
    try {
      const result = await this.adapter.sendTurn({
        requestId,
        projectId: this.projectId,
        threadId: this.threadId,
        text,
        serviceGeneration: this.opened.identity.serviceGeneration,
        gatewayGeneration: this.opened.identity.gatewayGeneration,
        expectedConfigRevision: JSON.parse(this.bridge.snapshotJson)?.thread?.desktop?.configuration
          ?.revision,
      });
      const effectsJson = this.bridge.settleSubmissionReceipt(
        requestId,
        JSON.stringify(result),
        this.draftRevision,
      );
      this.applyClearDraftEffects(effectsJson, onClearDraft);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "transport_lost";
      this.bridge.onTransportLost(reason);
    }
    onChange(this.readSnapshot());
  }

  /** 重连或重启后按原 `requestId` 只读核查回执，不重放未决提交。 */
  async reconcileUnknown(
    onClearDraft: () => void,
    onChange: (snapshot: ReadingSnapshot) => void,
  ): Promise<void> {
    const effects = JSON.parse(this.bridge.onConnected()) as ClientEffect[];
    for (const item of effects) {
      if (item.kind === "recovery" && item.effect.kind === "checkCommandReceipt") {
        const { requestId, projectId, threadId } = item.effect;
        const receipt = await this.adapter.checkCommandReceipt(requestId, projectId, threadId);
        const settleJson = this.bridge.settleSubmissionReceipt(
          requestId,
          JSON.stringify(receipt),
          this.draftRevision,
        );
        this.applyClearDraftEffects(settleJson, onClearDraft);
      }
    }
    onChange(this.readSnapshot());
    if (this.bridge.freshness !== "fresh" && !this.disposed) await this.open(onChange);
  }

  private applyClearDraftEffects(effectsJson: string, onClearDraft: () => void): void {
    const effects = JSON.parse(effectsJson) as ClientEffect[];
    for (const item of effects) {
      if (item.kind === "recovery" && item.effect.kind === "clearDraftIfRevisionMatches") {
        onClearDraft();
      }
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopObservingDisconnect?.();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }
}

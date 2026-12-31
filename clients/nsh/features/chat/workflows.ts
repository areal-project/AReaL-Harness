import { DecisionController, failure, type LoadState } from "./decisions";
import { SessionProjection } from "../../../client-ts/src/session/projection.ts";
import type {
  ChatHostAdapter,
  SessionActions,
  Attachment,
  Desktop,
  HistoryFragmentPage,
  ReceiptCheckResult,
  OpenSessionResult,
  ReadingSnapshot,
  ThreadGoalState,
  ThreadPersistenceStore,
  TimelineTurn,
} from "./types";

import {
  appendText,
  commitBatch,
  type ChatRow,
  type CommitDelta,
  type Projection,
} from "./commits";

type HistoryState = {
  subscriptionGeneration: number;
  viewGeneration: number;
  sequence: number;
  nextCursor?: string;
  complete: boolean;
  gap: boolean;
  snapshotId?: string;
};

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
  | { kind: "historyRefetchRequired"; nextCursor?: string }
  | { kind: "itemsChanged"; threadId: string; sequence: number }
  | { kind: "resubscribeSession"; projectId: string; threadId: string; reason: string }
  | { kind: "recovery"; effect: RecoveryEffect };

type Snapshot = {
  thread?: {
    id?: string;
    turns?: TimelineTurn[];
    desktop?: Desktop;
    contextCheckpoint?: { compactions?: number } | null;
    goals?: ThreadGoalState;
    conversation?: { kind?: string; historySeed?: { snapshotId?: string } };
    parentThreadId?: string;
    source?: string;
  };
  history?: { nextCursor?: string; complete?: boolean };
};

/**
 * 已有 Thread 的发送与恢复 Workflow：
 * 所有代际校验、增量补丁合并、UNKNOWN 不重发和草稿修订号保护全部委托给共享 `SessionProjection`。
 */
export class ExistingThreadWorkflow {
  readonly bridge: SessionProjection;
  private readonly adapter: ChatHostAdapter;
  private readonly projectId: string;
  private readonly threadId: string;
  private readonly store?: ThreadPersistenceStore;
  private generation = 0;

  private complete = false;
  private receipt?: ReceiptCheckResult;
  onMessageReceipt?: (requestId: string, receipt: ReceiptCheckResult) => void;
  onTurnAccepted?: (requestId: string, turnId: string, generation: string) => void;
  private draftRevision = 1;
  private ledgerHydrated = false;
  private resubscribing = false;
  private opened?: OpenSessionResult;
  private benchmarkSequence = 1;
  private disposed = false;
  private stopObservingDisconnect?: () => void;
  private unsubscribe?: () => void;
  private readonly identityListeners = new Set<() => void>();
  private lastGoals?: ThreadGoalState;
  private lastConversation?: { kind?: string; historySeed?: { snapshotId?: string } };
  private lastParentThreadId?: string;
  private lastSource?: string;

  /** 订阅底层会话身份变更（含自动重订阅/reopen），用于及时重绑 Composer 与失效 ContextMeter。 */
  onIdentityChange(listener: () => void): () => void {
    this.identityListeners.add(listener);
    return () => this.identityListeners.delete(listener);
  }

  private notifyIdentityChange() {
    for (const listener of this.identityListeners) {
      listener();
    }
  }

  constructor(
    adapter: ChatHostAdapter,
    projectId: string,
    threadId: string,
    bridge?: SessionProjection,
    store?: ThreadPersistenceStore,
  ) {
    this.adapter = adapter;
    this.projectId = projectId;
    this.threadId = threadId;
    this.bridge = bridge ?? new SessionProjection();
    this.store = store;
  }

  setDraftRevision(revision: number): void {
    this.draftRevision = Math.max(1, Math.floor(revision));
  }

  currentDraftRevision(): number {
    return this.draftRevision;
  }

  async hydrateLedger(): Promise<void> {
    if (this.ledgerHydrated || !this.store) return;
    const saved = await this.store.loadLedger(this.projectId, this.threadId);
    if (saved) this.bridge.restoreLedgerJson(saved);
    this.ledgerHydrated = true;
  }

  private async persistLedger(): Promise<void> {
    await this.store?.saveLedger(this.projectId, this.threadId, this.bridge.exportLedgerJson());
  }

  private decisionScope(): string {
    const auth = (
      this.adapter as ChatHostAdapter & {
        authority?: () => { hostId: string; principal: string } | undefined;
      }
    ).authority?.();
    const principal = auth ? `${auth.hostId}:${auth.principal}` : "default";
    return JSON.stringify([principal, this.projectId, this.threadId]);
  }

  readonly decisions = new DecisionController(
    () => this.actions(),
    () => this.decisionScope(),
  );

  async loadDetail<T>(
    read: (actions: SessionActions) => Promise<T>,
    publish: (state: LoadState<T>) => void,
  ) {
    const owner = this.opened,
      opening = this.opening;
    const actions = this.actions();
    if (!owner || !actions) {
      publish(failure(Error("Session unavailable")));
      return;
    }
    publish({ kind: "loading" });
    const current = () =>
      !this.disposed &&
      this.opened === owner &&
      this.opening === opening &&
      this.bridge.freshness === "fresh";
    let value: T;
    try {
      value = await read(actions);
    } catch (error) {
      if (current()) publish(failure(error));
      return;
    }
    if (current()) publish({ kind: "ready", value });
  }

  actions() {
    return this.opened && !this.disposed && this.bridge.freshness === "fresh"
      ? this.adapter.actions?.(this.opened.identity)
      : undefined;
  }

  /** 返回原始 `opened.identity` 对象引用（严禁浅拷贝，供 Stage A Composer 校验实时订阅存活）。 */
  sessionIdentity(): OpenSessionResult["identity"] | undefined {
    return this.opened && !this.disposed ? this.opened.identity : undefined;
  }

  persisted() {
    return this.opened?.access.kind === "persisted";
  }

  gatewayGeneration(): string {
    return this.opened?.identity.gatewayGeneration ?? "";
  }

  private projection?: Projection<ChatRow>;
  private timer?: number;
  private publishedTurns?: TimelineTurn[];
  private opening = 0;

  private history(): HistoryState {
    return JSON.parse(this.bridge.historyStateJson);
  }

  private cancelFlush() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private resetHistory(initial = true) {
    this.cancelFlush();
    const state = this.history();
    this.generation = state.subscriptionGeneration;
    this.complete = state.complete;
    const next = this.readSnapshot();
    const rows = new Map<string, ChatRow>([["desktop", next.desktop ?? null]]);
    for (const turn of next.turns) rows.set("t:" + turn.id, turn);
    const keys = JSON.stringify([...rows.keys()]);
    if (initial) this.bridge.installCommitRows(this.generation, keys);
    else this.bridge.reconcileCommitRows(this.generation, keys);
    this.publishedTurns = next.turns;
    this.projection = { generation: this.generation, sequence: state.sequence, rows };
    return next;
  }

  private commit(batch: CommitDelta<ChatRow>[], publish: (s: ReadingSnapshot) => void) {
    if (!batch.length || !this.projection || this.disposed) return;
    this.cancelFlush();
    const next = commitBatch(this.projection, batch, appendText);
    this.projection = next;
    const turns: TimelineTurn[] = [];
    for (const [key, row] of next.rows) if (key !== "desktop") turns.push(row as TimelineTurn);
    this.publishedTurns = turns;
    if (this.receipt?.outcome === "accepted") {
      const acceptedTurnId = this.receipt.turnId;
      if (!acceptedTurnId || turns.some((t) => t.id === acceptedTurnId)) {
        this.receipt = undefined;
      }
    }
    publish(
      this.describe({
        thread: {
          turns,
          desktop: (next.rows.get("desktop") as Desktop) ?? undefined,
          goals: this.lastGoals,
          conversation: this.lastConversation,
        },
      }),
    );
  }

  flush(publish: (s: ReadingSnapshot) => void) {
    if (!this.projection || this.disposed || this.bridge.freshness !== "fresh") return;
    this.cancelFlush();
    this.commit(JSON.parse(this.bridge.flushCommits(this.generation)), publish);
  }

  async older(before: () => Promise<void>, publish: (s: ReadingSnapshot) => void) {
    const opened = this.opened,
      actions = this.actions(),
      request = this.history();
    const cursor = request?.nextCursor;
    if (!opened || !cursor || request.complete || !actions)
      throw Error("Older history unavailable");
    const current = () => {
      if (this.disposed || this.bridge.freshness !== "fresh" || this.opened !== opened)
        return false;
      const now = this.history();
      return now.viewGeneration === request.viewGeneration && now.nextCursor === cursor;
    };
    const page = await actions.history(cursor, request.sequence);
    if (!current()) return;
    // 分片独立前进，整页成功校验后才替换占位。每次 await 后复验原视图。
    const fragments: {
      requestCursor: string;
      page: HistoryFragmentPage;
    }[] = [];
    for (const { item, sourceTurnId } of page.data) {
      if (item.type !== "historyDeferred") continue;
      // 翻页可能与已装载的轮次重叠，分页去重时不会替换已有正文。
      const existing = this.projection?.rows.get("t:" + sourceTurnId) as TimelineTurn | undefined;
      if (existing?.items.some((e) => e.id === item.id)) continue;
      let part = item.cursor,
        offset = 0;
      const seen = new Set<string>();
      if (!part || !item.totalBytes || item.totalBytes > 4 * 1024 * 1024) continue;
      while (part) {
        if (seen.has(part)) throw Error("History fragment cursor cycle");
        seen.add(part);
        const chunk = await actions.fragment(part, request.sequence);
        if (!current()) return;
        // 读取下一片之前限制累计体积，完整的条目身份、版本和字节边界由内核复验。
        if (!chunk.data.length || chunk.snapshotId !== page.snapshotId)
          throw Error("Invalid fragment page");
        for (const { fragment } of chunk.data) {
          offset += new TextEncoder().encode(fragment.text).length;
          if (!fragment.text || offset !== fragment.nextOffsetUtf8 || offset > item.totalBytes)
            throw Error("Invalid fragment offset");
        }
        fragments.push({ requestCursor: part, page: chunk });
        if (chunk.complete) break;
        if (!chunk.nextCursor) throw Error("Missing history fragment cursor");
        part = chunk.nextCursor;
      }
    }
    await before();
    if (!current()) return;
    this.flush(publish);
    if (!current()) return;
    const identity = opened.identity;
    this.bridge.applyHistoryPage(
      JSON.stringify({
        subscriptionId: identity.subscriptionId,
        threadId: this.threadId,
        snapshotId: page.snapshotId,
        viewGeneration: request.viewGeneration,
        requestCursor: cursor,
        nextCursor: page.nextCursor,
        complete: page.complete,
        data: page.data,
      }),
    );
    try {
      for (const { requestCursor, page: fragment } of fragments)
        this.bridge.applyHistoryFragment(
          JSON.stringify({
            identity,
            requestCursor,
            snapshotId: page.snapshotId,
            viewGeneration: request.viewGeneration,
          }),
          JSON.stringify(fragment),
        );
    } finally {
      publish(this.resetHistory(false));
    }
  }

  noteDraftEdited(): number {
    this.draftRevision += 1;
    return this.draftRevision;
  }

  /** 返回当前已安装会话的权威三元组（供外层核对同线程代际与点击回跳完成回执）。 */
  openedIdentity(): {
    projectId: string;
    serviceGeneration: string;
    threadId: string;
    connectionId: string;
    gatewayGeneration: string;
  } | null {
    if (!this.opened) return null;
    return {
      projectId: this.opened.identity.projectId,
      serviceGeneration: this.opened.identity.serviceGeneration,
      threadId: this.opened.identity.threadId,
      connectionId: this.opened.identity.connectionId,
      gatewayGeneration: this.opened.identity.gatewayGeneration,
    };
  }

  readSnapshot(): ReadingSnapshot {
    const data: Snapshot | null = JSON.parse(
      this.bridge.freshness === "stale" ? this.bridge.sanitizedDisplay() : this.bridge.snapshotJson,
    );
    // 丢弃旧代队列时不得经脱敏快照重新发布尚未冲刷的后缀。
    if (this.bridge.freshness === "stale" && data?.thread && this.publishedTurns)
      data.thread.turns = this.publishedTurns;
    return this.describe(data);
  }

  private describe(data: Snapshot | null): ReadingSnapshot {
    const freshnessRaw = this.bridge.freshness;
    if (freshnessRaw === "fresh")
      this.decisions.update(data?.thread?.desktop?.interactions ?? [], this.generation);
    else this.decisions.invalidate();
    const freshness = freshnessRaw === "fresh" || freshnessRaw === "stale" ? freshnessRaw : "idle";
    if (data?.thread?.goals !== undefined) this.lastGoals = data.thread.goals;
    if (data?.thread?.conversation !== undefined) this.lastConversation = data.thread.conversation;
    if (data?.thread?.parentThreadId !== undefined)
      this.lastParentThreadId = data.thread.parentThreadId;
    if (data?.thread?.source !== undefined) this.lastSource = data.thread.source;
    return {
      threadId: data?.thread?.id ?? this.threadId,
      generation: this.generation,
      historyComplete: this.complete,
      desktop: data?.thread?.desktop,
      contextCheckpoint: data?.thread?.contextCheckpoint,
      goals: data?.thread?.goals ?? this.lastGoals,
      conversation: data?.thread?.conversation ?? this.lastConversation,
      parentThreadId: data?.thread?.parentThreadId ?? this.lastParentThreadId,
      source: data?.thread?.source ?? this.lastSource,
      writable: this.opened ? this.opened.writable !== false : undefined,
      receipt: this.receipt,
      freshness,
      turns: data?.thread?.turns ?? [],
      pendingUnknownCount: this.bridge.pendingUnknownCount,
      canSend:
        freshness === "fresh" &&
        (this.opened?.access.kind === "live" ||
          (this.opened?.access.kind === "persisted" && !!this.adapter.activateProject)) &&
        this.opened.writable !== false,
    };
  }

  async open(
    onChange: (snapshot: ReadingSnapshot) => void,
    expected?: { connectionId: string; gatewayGeneration: string; serviceGeneration: string },
  ): Promise<ReadingSnapshot> {
    this.decisions.invalidate();
    const opening = ++this.opening;
    this.cancelFlush();
    this.unsubscribe?.();
    this.stopObservingDisconnect?.();
    if (this.opened && this.bridge.freshness === "fresh")
      this.bridge.onTransportLost("Session switched");
    await this.hydrateLedger();
    if (this.disposed || opening !== this.opening) return this.readSnapshot();
    this.stopObservingDisconnect = this.adapter.onDisconnect?.(() => {
      if (this.disposed || opening !== this.opening) return;
      this.opening++;
      this.cancelFlush();
      this.bridge.onTransportLost("Host disconnected");
      void this.persistLedger().catch(() => {
        /* 原在途记录重启后仍为未知 */
      });
      onChange(this.readSnapshot());
    });
    const opened = await this.adapter.openThread(
      this.projectId,
      this.threadId,
      expected?.serviceGeneration,
    );
    if (this.disposed || opening !== this.opening) return this.readSnapshot();
    if (
      expected &&
      (opened.access.kind !== "live" ||
        opened.identity.projectId !== this.projectId ||
        opened.identity.threadId !== this.threadId ||
        opened.identity.connectionId !== expected.connectionId ||
        opened.identity.gatewayGeneration !== expected.gatewayGeneration ||
        opened.identity.serviceGeneration !== expected.serviceGeneration)
    ) {
      onChange(this.readSnapshot());
      throw Error("session.open/RESYNC_REQUIRED");
    }
    this.opened = opened;
    this.benchmarkSequence = opened.identity.sequence;
    // access 标识持久文件，翻页游标绑定首屏 history 的视图标识。两者不一定相等。
    const history = opened.snapshot.history as { snapshotId?: string } | undefined;
    const pageAccess =
      opened.access.kind === "persisted" &&
      typeof history?.snapshotId === "string" &&
      history.snapshotId.length > 0
        ? { ...opened.access, snapshotId: history.snapshotId }
        : opened.access;
    this.bridge.installSession(
      JSON.stringify(opened.identity),
      JSON.stringify(pageAccess),
      JSON.stringify(opened.snapshot),
    );
    const next = this.resetHistory();
    const reopen = () => {
      if (this.disposed || this.resubscribing || this.opened !== opened || this.opening !== opening)
        return;
      this.resubscribing = true;
      void this.open(onChange)
        .catch(() => {
          if (!this.disposed && this.opening === opening + 1) onChange(this.readSnapshot());
        })
        .finally(() => {
          this.resubscribing = false;
        });
    };
    this.unsubscribe = this.adapter.onSessionEvent((eventJson) => {
      if (
        this.disposed ||
        this.opened !== opened ||
        opening !== this.opening ||
        this.bridge.freshness !== "fresh"
      )
        return;
      try {
        const { effects, batch, accepted, history } = JSON.parse(
          this.bridge.applyStreamEvent(eventJson),
        ) as {
          effects: ClientEffect[];
          batch: CommitDelta<ChatRow>[];
          accepted: boolean;
          history: HistoryState;
        };
        if (this.bridge.freshness !== "fresh") {
          this.cancelFlush();
          onChange(this.readSnapshot());
          if (effects.some((item) => item.kind === "resubscribeSession")) reopen();
          return;
        }
        if (!accepted) return;
        this.complete = history.complete;
        if (batch.length) this.commit(batch, onChange);
        else if (this.timer === undefined) {
          const generation = this.generation;
          this.timer = setTimeout(() => {
            if (generation === this.generation && opening === this.opening) this.flush(onChange);
          }, 16);
        }
        if (effects.some((item) => item.kind === "historyRefetchRequired")) {
          if (!history.nextCursor) reopen();
          else
            void this.older(async () => {}, onChange).catch(() => {
              if (
                !this.disposed &&
                this.opened === opened &&
                this.history().viewGeneration === history.viewGeneration
              )
                reopen();
            });
        }
      } catch {
        this.cancelFlush();
        this.bridge.onTransportLost("Invalid session update");
        onChange(this.readSnapshot());
        reopen();
      }
    });
    this.notifyIdentityChange();
    onChange(next);
    return next;
  }

  /** 用户主动使用需要实时租约的能力时，沿用发送前的激活及代际核验，不提交消息。 */
  async ensureLive(onChange: (snapshot: ReadingSnapshot) => void): Promise<boolean> {
    if (
      this.opened?.access.kind === "persisted" &&
      this.adapter.activateProject &&
      this.opened.writable !== false &&
      this.bridge.freshness === "fresh" &&
      !this.bridge.pendingUnknownCount
    ) {
      const before = this.opened;
      const revision = this.draftRevision;
      const activated = await this.adapter.activateProject(this.projectId).catch(() => {
        throw Error("project.activate/ACTIVATION_FAILED");
      });
      if (
        this.disposed ||
        this.opened !== before ||
        revision !== this.draftRevision ||
        activated.connectionId !== before.identity.connectionId
      )
        throw Error("project.activate/RESYNC_REQUIRED");
      await this.open(onChange, {
        ...activated,
        gatewayGeneration: before.identity.gatewayGeneration,
      }).catch((error) => {
        throw Error(
          error?.message === "session.open/RESYNC_REQUIRED"
            ? error.message
            : "session.open/LIVE_UNAVAILABLE",
        );
      });
      if (
        this.disposed ||
        revision !== this.draftRevision ||
        this.opened?.identity.connectionId !== activated.connectionId ||
        this.opened.identity.serviceGeneration !== activated.serviceGeneration
      )
        throw Error("session.open/RESYNC_REQUIRED");
    }
    return (
      !this.disposed && this.bridge.freshness === "fresh" && this.opened?.access.kind === "live"
    );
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
    submittedRevision?: number,
  ): Promise<void> {
    if (this.opened?.access.kind === "persisted") await this.ensureLive(onChange);
    if (
      this.bridge.pendingUnknownCount ||
      this.bridge.freshness !== "fresh" ||
      this.opened?.access.kind !== "live" ||
      this.opened.writable === false
    )
      return;
    const original = this.opened;
    const expectedConfigRevision = (this.projection?.rows.get("desktop") as Desktop | null)
      ?.configuration?.revision;
    const revisionAtSend = submittedRevision ?? this.draftRevision;
    const expectedTurnId = this.publishedTurns?.find((t) => t.status === "inProgress")?.id;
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
    if (original !== this.opened) return;
    if (this.bridge.freshness !== "fresh") {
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
      // 原连接迟到的拒绝不能清空新订阅的提交队列。换代时原账本已标记为 UNKNOWN。
      if (this.disposed || original !== this.opened) return;
      this.cancelFlush();
      this.bridge.onTransportLost(error instanceof Error ? error.message : "transport_lost");
      onChange(this.readSnapshot());
      await this.persistLedger();
      return;
    }
    // 视图离开不会撤销已派发的发送，精确的 Stop 交接也不能等待本地账本落盘。
    if (result.outcome === "accepted" && result.turnId)
      this.onTurnAccepted?.(requestId, result.turnId, original.identity.serviceGeneration);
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
    // 已确认接受且对应轮次已进入时间线时不再保留临时回执，避免在输入框上方长期滞留。
    const acceptedVisible =
      receipt.outcome === "accepted" &&
      Boolean(receipt.turnId && this.publishedTurns?.some((t) => t.id === receipt.turnId));
    this.receipt = acceptedVisible ? undefined : receipt;
    this.onMessageReceipt?.(requestId, receipt);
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

  /** 仅用于对比压测台：经共享 `SessionProjection.installSession` 灌入合成历史并计量耗时。 */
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

  /** 仅用于对比压测台：经共享 `SessionProjection.applyEvent` 推送一条流式增量或新轮次补丁。 */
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
    this.decisions.invalidate();
    this.disposed = true;
    this.cancelFlush();
    if (this.opened) this.bridge.onTransportLost("Session closed");
    this.stopObservingDisconnect?.();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }
}

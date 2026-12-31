import {
  SIDE_START, SIDE_CREATE, sideKeyForClose, sideKeyForSend,
  sideRequests, pendingFor, resolveExecutableCreate, recoverSideRequest, type PendingSideRequest,
} from "../../../client-ts/src/side-chat-session/requests.ts";

import { tr } from "../../shared/i18n";
import { SessionProjection } from "../../../client-ts/src/session/projection.ts";
import { Storage } from "nsh";
import { isNotDispatchedError, settledReceiptError } from "../../shared/hostRpcError";
import { validateSideDesktopCommand } from "./command";
import {
  awaitingCreation,
  beginSideSubmit,
  settleSideClose,
  type SideSlot,
} from "../../../client-ts/src/side-chat-session/index.ts";
import type {
  OpenSessionResult,
  ShellHostAdapter,
  SideContextResult,
  SideConversationSummary,
  SideEvidenceRow,
  SideListResult,
  SidePolicyKind,
  SideRecoverMethod,
  SideRecoverResult,
  SideStartResult,
  SideWorkspaceAccess,
  TimelineTurn,
} from "../chat/types";

export type SideStorageBackend = {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem?(key: string): Promise<void>;
};

export type SideSelectionState = { mode: "thread"; sideId: string } | { mode: "new" };

export type SideExecutableThreadEntry = {
  threadId: string;
  closing?: boolean;
  closeRequestId?: string;
  cleanupConfirmed?: boolean;
};

export type SideDraftRecord = {
  text: string;
  revision: number;
};

/**
 * 跨面板生命周期的父线程 Side 所有者（由 `AppShell` 按主线程持有）：
 * 即使在 V2 `create` 或 `close` 在途时卸载 `SidePane`，结果仍安全落到该所有者，绝不丢失运行中的 V2 任务。
 */
export type SideParentOwner = {
  getSelection(): SideSelectionState | undefined;
  setSelection(selection: SideSelectionState): void;
  getExecutableThreads(): SideExecutableThreadEntry[];
  registerExecutableThread(threadId: string): void;
  updateExecutableThread(
    threadId: string,
    patch: Partial<Omit<SideExecutableThreadEntry, "threadId">>,
  ): void;
  removeExecutableThread(threadId: string): void;
  subscribe(listener: () => void): () => void;
};

export function createSideParentOwner(initial?: {
  selection?: SideSelectionState;
  executableThreads?: SideExecutableThreadEntry[];
}): SideParentOwner {
  let selection: SideSelectionState | undefined = initial?.selection;
  let executableThreads: SideExecutableThreadEntry[] = initial?.executableThreads
    ? initial.executableThreads.map((item) => ({ ...item }))
    : [];
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  return {
    getSelection: () => selection,
    setSelection(next) {
      selection = next;
      notify();
    },
    getExecutableThreads: () => executableThreads.map((item) => ({ ...item })),
    registerExecutableThread(threadId) {
      if (!threadId) return;
      if (executableThreads.some((item) => item.threadId === threadId)) return;
      executableThreads = [...executableThreads, { threadId }];
      notify();
    },
    updateExecutableThread(threadId, patch) {
      let changed = false;
      executableThreads = executableThreads.map((item) => {
        if (item.threadId !== threadId) return item;
        changed = true;
        return { ...item, ...patch };
      });
      if (changed) notify();
    },
    removeExecutableThread(threadId) {
      const next = executableThreads.filter((item) => item.threadId !== threadId);
      if (next.length !== executableThreads.length) {
        executableThreads = next;
        notify();
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export type SideChatStore = {
  loadDraft(projectId: string, sourceThreadId: string, sideThreadId: string): Promise<string>;
  loadDraftEntry(
    projectId: string,
    sourceThreadId: string,
    sideThreadId: string,
  ): Promise<SideDraftRecord>;
  saveDraft(
    projectId: string,
    sourceThreadId: string,
    sideThreadId: string,
    text: string,
  ): Promise<SideDraftRecord>;
  clearDraftIfRevisionMatches(
    projectId: string,
    sourceThreadId: string,
    sideThreadId: string,
    expectedRevision: number,
  ): Promise<boolean>;
  requests: ReturnType<typeof sideRequests>;
  flush(): Promise<void>;
};

function parseDraftRecord(raw: string | null): SideDraftRecord {
  if (!raw) return { text: "", revision: 0 };
  try {
    const parsed = JSON.parse(raw) as { text?: unknown; revision?: unknown };
    if (
      parsed &&
      typeof parsed === "object" &&
      typeof parsed.text === "string" &&
      typeof parsed.revision === "number" &&
      Number.isSafeInteger(parsed.revision) &&
      parsed.revision >= 0
    ) {
      return { text: parsed.text, revision: parsed.revision };
    }
  } catch {
    // 兼容旧版纯文本草稿格式。
  }
  return { text: raw, revision: 1 };
}

/** Storage 仅用于可编辑草稿。Host 持有讨论与回执。 */
export function createSideChatStore(
  namespace: string,
  storage: SideStorageBackend = Storage,
): SideChatStore {
  let pending = Promise.resolve();
  const track = <T,>(task: Promise<T>): Promise<T> => {
    pending = pending.then(() => task.then(() => {}, () => {}));
    return task;
  };
  const drafts = new Map<string, SideDraftRecord>();
  const draftChains = new Map<string, Promise<SideDraftRecord>>();

  const draftKey = (projectId: string, sourceThreadId: string, sideThreadId: string) =>
    JSON.stringify(["areal:nsh:side", namespace, "draft", projectId, sourceThreadId, sideThreadId]);

  const readDraftFromStorage = async (key: string): Promise<SideDraftRecord> => {
    if (drafts.has(key)) return drafts.get(key)!;
    try {
      const raw = await storage.getItem(key);
      if (drafts.has(key)) return drafts.get(key)!;
      const record = parseDraftRecord(raw);
      drafts.set(key, record);
      return record;
    } catch {
      return { text: "", revision: 0 };
    }
  };

  const ensureDraftChain = (key: string): Promise<SideDraftRecord> => {
    const existing = draftChains.get(key);
    if (existing) return existing;
    const initial = readDraftFromStorage(key);
    draftChains.set(key, initial);
    return initial;
  };

  return {
    flush: () => pending,
    loadDraftEntry(projectId, sourceThreadId, sideThreadId) {
      return ensureDraftChain(draftKey(projectId, sourceThreadId, sideThreadId));
    },
    async loadDraft(projectId, sourceThreadId, sideThreadId) {
      const rec = await ensureDraftChain(draftKey(projectId, sourceThreadId, sideThreadId));
      return rec.text;
    },
    saveDraft(projectId, sourceThreadId, sideThreadId, text) {
      const key = draftKey(projectId, sourceThreadId, sideThreadId);
      const prev = ensureDraftChain(key);
      const next = prev.then(async (current) => {
        const updated: SideDraftRecord = { text, revision: current.revision + 1 };
        drafts.set(key, updated);
        await storage.setItem(key, JSON.stringify(updated)).catch(() => {});
        return updated;
      });
      draftChains.set(key, next);
      return track(next);
    },
    clearDraftIfRevisionMatches(projectId, sourceThreadId, sideThreadId, expectedRevision) {
      const key = draftKey(projectId, sourceThreadId, sideThreadId);
      const prev = ensureDraftChain(key);
      let cleared = false;
      const next = prev.then(async (current) => {
        if (current.revision !== expectedRevision) {
          cleared = false;
          return current;
        }
        cleared = true;
        const updated: SideDraftRecord = { text: "", revision: current.revision + 1 };
        drafts.set(key, updated);
        await storage.setItem(key, JSON.stringify(updated)).catch(() => {});
        return updated;
      });
      draftChains.set(key, next);
      return track(next.then(() => cleared));
    },
    requests: sideRequests(),
  };
}

export type SideRecoveryPhase =
  | "idle"
  | "recovering"
  | "unconfirmed"
  | "recovered"
  | "failed";

export type SideActivePolicy = "unknown" | SidePolicyKind;

export type SidePaneSnapshot = {
  parentProjectId: string;
  parentThreadId: string;
  sideExecutableV2: boolean;
  activePolicy: SideActivePolicy;
  discussions: SideConversationSummary[];
  executableThreads: SideExecutableThreadEntry[];
  activeSideId: string;
  selectionMode: "auto" | "new" | "thread";
  switching: boolean;
  watchState: "idle" | "watching" | "fresh" | "stale";
  watchSubscriptionId: string | null;
  turns: TimelineTurn[];
  evidenceSnapshotId: string;
  evidence: SideEvidenceRow[];
  evidenceCursor: string | null;
  evidenceLoading: boolean;
  workspaceAccess: SideWorkspaceAccess;
  draft: string;
  busy: boolean;
  sending: boolean;
  canSend: boolean;
  canCreateExecutable: boolean;
  sendDisabledReason: string;
  recoveryPhase: SideRecoveryPhase;
  recoveryMessage: string;
  dismissibleRequestId?: string;
  pendingEntry: PendingSideRequest | null;
  pendingEntries: PendingSideRequest[];
  error: string;
};

export type SideControllerOptions = {
  host: ShellHostAdapter;
  projectId: string;
  aliasProjectId?: string;
  sourceId?: string;
  serviceGeneration?: string;
  sourceThreadId: string;
  store: SideChatStore;
  owner?: SideParentOwner;
  initialSelection?: SideSelectionState;
  onSelectionChange?: (selection: SideSelectionState) => void;
  initialExecutableThreads?: SideExecutableThreadEntry[];
  onExecutableThreadsChange?: (threads: SideExecutableThreadEntry[]) => void;
  onChange: (state: SidePaneSnapshot) => void;
};

type SnapshotThread = {
  id?: string;
  turns?: TimelineTurn[];
  conversation?: {
    kind?: string;
    origin?: { sourceThreadId?: string };
    policy?: { kind?: string; workspaceAccess?: string };
    referenceSnapshot?: { snapshotId?: string };
  };
};

function readTurnsFromBridge(bridge: SessionProjection): {
  turns: TimelineTurn[];
  policy: SideActivePolicy;
  snapshotId: string;
} {
  try {
    const raw =
      bridge.freshness === "stale" ? bridge.sanitizedDisplay() : bridge.snapshotJson;
    const parsed = JSON.parse(raw) as { thread?: SnapshotThread } | null;
    const thread = parsed?.thread;
    const kind = thread?.conversation?.policy?.kind;
    const policy: SideActivePolicy =
      thread?.conversation?.kind === "side" &&
      (kind === "sideReadOnlyV1" || kind === "sideExecutableV2")
        ? kind
        : "unknown";
    const snapshotId = thread?.conversation?.referenceSnapshot?.snapshotId ?? "";
    const turns = Array.isArray(thread?.turns) ? thread.turns : [];
    return { turns, policy, snapshotId };
  } catch {
    return { turns: [], policy: "unknown", snapshotId: "" };
  }
}

/** 视图负责草稿和选择，订阅与请求恢复由 client-ts 处理。 */
export class SideChatController {
  private readonly host: ShellHostAdapter;
  private readonly projectId: string;
  private readonly commandProjectId: string;
  private readonly sourceId?: string;
  private serviceGeneration?: string;
  private readonly sourceThreadId: string;
  private readonly store: SideChatStore;
  private readonly owner: SideParentOwner;
  private readonly onSelectionChange?: (selection: SideSelectionState) => void;
  private readonly onExecutableThreadsChange?: (threads: SideExecutableThreadEntry[]) => void;
  private readonly onChange: (state: SidePaneSnapshot) => void;
  private readonly bridge = new SessionProjection();
  private state: SidePaneSnapshot;
  private activeWatch?: OpenSessionResult["identity"];
  private unsubscribeWatch?: () => void;
  private unsubscribeDisconnect?: () => void;
  private unsubscribeOwner?: () => void;
  private selectionEpoch = 0;
  private contextEpoch = 0;
  private listEpoch = 0;
  private generationEpoch = 0;
  private draftEditSeq = 0;
  private disposed = false;
  private currentDraftRevision = 0;
  private readonly requests: Map<string, PendingSideRequest>;
  private readonly activeSendOps = new Map<string, { targetKey: string }>();
  private activeCreate?: SideSlot;

  constructor(options: SideControllerOptions) {
    this.host = options.host;
    this.projectId = options.projectId;
    this.commandProjectId = options.aliasProjectId ?? options.projectId;
    this.sourceId = options.sourceId;
    this.serviceGeneration = options.serviceGeneration;
    this.sourceThreadId = options.sourceThreadId;
    this.store = options.store;
    this.requests = this.store.requests(this.projectId, this.sourceThreadId);
    this.owner =
      options.owner ??
      createSideParentOwner({
        selection: options.initialSelection,
        executableThreads: options.initialExecutableThreads,
      });
    this.onSelectionChange = options.onSelectionChange;
    this.onExecutableThreadsChange = options.onExecutableThreadsChange;
    this.onChange = options.onChange;

    const restoredSelection = this.owner.getSelection() ?? options.initialSelection;
    const initialSideId =
      restoredSelection?.mode === "thread" ? restoredSelection.sideId : "";
    const initialMode =
      restoredSelection?.mode === "thread"
        ? "thread"
        : restoredSelection?.mode === "new"
          ? "new"
          : "auto";
    this.state = this.withDerivedState({
      parentProjectId: options.projectId,
      parentThreadId: options.sourceThreadId,
      sideExecutableV2: false,
      activePolicy: initialSideId ? "unknown" : "sideReadOnlyV1",
      discussions: [],
      executableThreads: this.owner.getExecutableThreads(),
      activeSideId: initialSideId,
      selectionMode: initialMode,
      switching: false,
      watchState: "idle",
      watchSubscriptionId: null,
      turns: [],
      evidenceSnapshotId: "",
      evidence: [],
      evidenceCursor: null,
      evidenceLoading: false,
      workspaceAccess: "none",
      draft: "",
      busy: false,
      sending: false,
      canSend: false,
      canCreateExecutable: false,
      sendDisabledReason: "",
      recoveryPhase: "idle",
      recoveryMessage: "",
      pendingEntry: null,
      pendingEntries: [],
      error: "",
    });
  }

  snapshot(): SidePaneSnapshot {
    return this.state;
  }

  /** 当项目 serviceGeneration 响应式变更时：作废旧代际未发操作、撤销旧 watch 并按新代际重校验与重订。 */
  setServiceGeneration(nextGen: string | undefined): void {
    if (this.disposed || this.serviceGeneration === nextGen) return;
    this.serviceGeneration = nextGen;
    const genEpoch = ++this.generationEpoch;
    const epoch = ++this.selectionEpoch;
    this.contextEpoch++;
    this.listEpoch++;
    const hasActiveSide = Boolean(this.state.activeSideId);
    this.emit({
      sideExecutableV2: false,
      dismissibleRequestId: undefined,
      ...(hasActiveSide
        ? {
            switching: true,
            watchState: "stale" as const,
            watchSubscriptionId: null,
            activePolicy: "unknown" as const,
          }
        : {}),
    });
    void this.handleGenerationRotation(epoch, genEpoch, nextGen);
  }

  private async handleGenerationRotation(
    epoch: number,
    genEpoch: number,
    expectedGen: string | undefined,
  ): Promise<void> {
    await this.unwatchActive();
    if (this.disposed || epoch !== this.selectionEpoch || genEpoch !== this.generationEpoch) return;
    await this.refreshCapabilities(expectedGen);
    if (this.disposed || epoch !== this.selectionEpoch || genEpoch !== this.generationEpoch) return;
    if (this.state.activeSideId) {
      await this.watchSideThreadForEpoch(this.state.activeSideId, epoch);
    }
  }

  private getCapabilities(): { canSideRead: boolean; canSideSubmit: boolean } {
    const caps = this.host.authority?.()?.capabilities;
    if (!caps) {
      return { canSideRead: !this.host.authority, canSideSubmit: !this.host.authority };
    }
    const canSideRead = caps.canSideRead !== false;
    const canSideSubmit = canSideRead && caps.canSideSubmit !== false;
    return { canSideRead, canSideSubmit };
  }

  private selectionMatchesOrigin(
    method: SideRecoverMethod,
    origin?: SideSelectionState,
  ): boolean {
    if (method === "areal/side/create") {
      if (!origin) return false;
      if (origin.mode === "new") return this.state.activeSideId === "";
      return this.state.activeSideId === origin.sideId;
    }
    if (method === "areal/side/start") {
      return this.state.activeSideId === "";
    }
    return true;
  }

  private hasActiveSendFor(targetKey: string): boolean {
    for (const op of this.activeSendOps.values()) {
      if (op.targetKey === targetKey) return true;
    }
    return false;
  }

  private get createOwner() {
    return { projectId: this.projectId, parentThreadId: this.sourceThreadId };
  }

  // 面板重挂后只从未决请求投影创建槽，不读取可能已被修改的草稿，也不重发创建。
  private get createSlot(): SideSlot | undefined {
    if (this.activeCreate) return this.activeCreate;
    const entry = this.requests.get(SIDE_CREATE);
    if (!entry) return;
    return {
      ...this.createOwner,
      requestId: entry.requestId,
      createdAt: entry.createdAt,
      slotId: "pending:" + entry.requestId,
      ordinal: 1,
      prompt: "",
      status: "unknown",
    };
  }

  private withDerivedState(next: SidePaneSnapshot): SidePaneSnapshot {
    const { canSideRead, canSideSubmit } = this.getCapabilities();
    const { primary, all } = pendingFor(this.requests, next.activeSideId);
    const sending = this.hasActiveSendFor(next.activeSideId);
    const sendKey = next.activeSideId
      ? sideKeyForSend(next.activeSideId)
      : SIDE_START;
    const closeKey = next.activeSideId ? sideKeyForClose(next.activeSideId) : "";
    const blockedByPending =
      this.requests.has(sendKey) ||
      (closeKey !== "" && this.requests.has(closeKey));

    let reason = "";
    if (!canSideRead || !canSideSubmit) {
      reason = "Side chat requires manage and submit permissions on Host";
    } else if (next.switching) {
      reason = "Switching side discussion…";
    } else if (sending) {
      reason = "Sending…";
    } else if (blockedByPending) {
      reason = "Pending recovery must settle before sending again";
    } else if (next.activeSideId) {
      if (next.watchState !== "fresh" || next.activePolicy === "unknown") {
        reason = "Watch active side thread to confirm policy before sending";
      } else if (next.activePolicy === "sideExecutableV2" && !next.sideExecutableV2) {
        reason = "Executable side-chat unavailable (sideExecutableV2 disabled)";
      }
    }
    const canSend = reason === "" && next.draft.trim().length > 0;
    const createSlot = this.createSlot;
    const canCreateExecutable =
      next.sideExecutableV2 &&
      canSideRead &&
      canSideSubmit &&
      !next.switching &&
      !(createSlot && awaitingCreation(createSlot));

    return {
      ...next,
      sending,
      dismissibleRequestId: next.recoveryPhase === "unconfirmed" &&
        next.dismissibleRequestId === primary?.requestId && primary?.draftTargetKey === next.activeSideId &&
        !sending ? next.dismissibleRequestId : undefined,
      pendingEntry: primary,
      pendingEntries: all,
      canSend,
      canCreateExecutable,
      sendDisabledReason: reason,
    };
  }

  private emit(patch: Partial<SidePaneSnapshot> = {}) {
    if (this.disposed) return;
    this.state = this.withDerivedState({ ...this.state, ...patch });
    this.onChange(this.state);
  }

  private recordSelection(selection: SideSelectionState) {
    this.owner.setSelection(selection);
    this.onSelectionChange?.(selection);
  }

  private sideParams<
    T extends Parameters<NonNullable<ShellHostAdapter["sideCommand"]>>[0]["request"],
  >(request: T, pinnedServiceGeneration: string | undefined = this.serviceGeneration) {
    return {
      projectId: this.projectId,
      ...(this.sourceId ? { sourceId: this.sourceId } : {}),
      ...(pinnedServiceGeneration ? { serviceGeneration: pinnedServiceGeneration } : {}),
      request,
    };
  }

  private settle(key: string, requestId: string) {
    if (this.requests.get(key)?.requestId !== requestId) return false;
    return this.requests.delete(key);
  }

  private async applyConditionalDraftClear(
    draftTargetKey: string,
    expectedRevision: number,
  ): Promise<boolean> {
    const cleared = await this.store.clearDraftIfRevisionMatches(
      this.projectId,
      this.sourceThreadId,
      draftTargetKey,
      expectedRevision,
    );
    if (!this.disposed && cleared && this.state.activeSideId === draftTargetKey) {
      const latest = await this.store.loadDraftEntry(
        this.projectId,
        this.sourceThreadId,
        draftTargetKey,
      );
      if (!this.disposed && this.state.activeSideId === draftTargetKey) {
        this.currentDraftRevision = latest.revision;
        this.emit({ draft: latest.text });
      }
    }
    return cleared;
  }

  async init(): Promise<void> {
    if (this.disposed) return;
    const epoch = ++this.selectionEpoch;

    this.unsubscribeOwner?.();
    this.unsubscribeOwner = this.owner.subscribe(() => {
      if (this.disposed) return;
      const list = this.owner.getExecutableThreads();
      this.emit({ executableThreads: list });
      this.onExecutableThreadsChange?.(list);
    });

    this.unsubscribeDisconnect?.();
    this.unsubscribeDisconnect = this.host.onDisconnect?.(() => {
      if (this.disposed) return;
      this.selectionEpoch++;
      this.contextEpoch++;
      this.unsubscribeWatch?.();
      this.unsubscribeWatch = undefined;
      this.activeWatch = undefined;
      if (this.bridge.freshness === "fresh") {
        this.bridge.onTransportLost("Host disconnected");
      }
      this.emit({
        dismissibleRequestId: undefined,
        ...(this.activeCreate && this.requests.has(SIDE_CREATE)
          ? { recoveryPhase: "unconfirmed" as const, recoveryMessage: "Executable side-chat create unconfirmed; original requestId preserved." }
          : {}),
        watchState: this.state.activeSideId ? "stale" : "idle",
        watchSubscriptionId: null,
        activePolicy: this.state.activeSideId ? "unknown" : "sideReadOnlyV1",
        sideExecutableV2: false,
        switching: false,
        evidenceLoading: false,
      });
    });

    const initialKey = this.state.activeSideId;
    const editSeqAtLoad = this.draftEditSeq;
    const draftRecord = await this.store.loadDraftEntry(this.projectId, this.sourceThreadId, initialKey);
    if (this.disposed || epoch !== this.selectionEpoch) return;
    const draftUntouched = this.draftEditSeq === editSeqAtLoad;
    if (draftUntouched) {
      this.currentDraftRevision = draftRecord.revision;
    }

    const { primary } = pendingFor(this.requests, initialKey);
    this.emit({
      ...(draftUntouched ? { draft: draftRecord.text } : {}),
      ...(primary
        ? {
            recoveryPhase: "unconfirmed" as const,
            recoveryMessage: "Pending side-chat request found; verifying outcome…",
          }
        : {}),
    });

    await this.refreshCapabilities(this.serviceGeneration);
    if (this.disposed || epoch !== this.selectionEpoch) return;

    if (primary) {
      await this.recoverPending(primary.key);
      if (this.disposed || epoch !== this.selectionEpoch) return;
    }

    if (this.state.activeSideId) {
      await this.watchSideThreadForEpoch(this.state.activeSideId, epoch);
      if (this.disposed || epoch !== this.selectionEpoch) return;
      await this.refreshDiscussions();
      return;
    }

    await this.refreshDiscussions();
  }

  async reconnect(): Promise<void> {
    if (this.disposed) return;
    const epoch = ++this.selectionEpoch;
    await this.refreshCapabilities();
    if (this.disposed || epoch !== this.selectionEpoch) return;
    if (this.disposed || epoch !== this.selectionEpoch) return;
    const { primary } = pendingFor(this.requests, this.state.activeSideId);
    if (primary) {
      await this.recoverPending(primary.key);
      if (this.disposed || epoch !== this.selectionEpoch) return;
    }
    if (this.state.activeSideId) {
      await this.watchSideThreadForEpoch(this.state.activeSideId, epoch);
      if (this.disposed || epoch !== this.selectionEpoch) return;
    }
    await this.refreshDiscussions();
  }

  async refreshCapabilities(expectedGen: string | undefined = this.serviceGeneration): Promise<boolean> {
    if (!this.host.sideCapabilities) {
      this.emit({ sideExecutableV2: false });
      return false;
    }
    const genEpoch = this.generationEpoch;
    try {
      const caps = await this.host.sideCapabilities(this.projectId, expectedGen);
      if (this.disposed || genEpoch !== this.generationEpoch || this.serviceGeneration !== expectedGen) {
        return false;
      }
      const enabled = caps?.sideExecutableV2 === true;
      this.emit({ sideExecutableV2: enabled });
      return enabled;
    } catch {
      if (!this.disposed && genEpoch === this.generationEpoch && this.serviceGeneration === expectedGen) {
        this.emit({ sideExecutableV2: false });
      }
      return false;
    }
  }

  async refreshDiscussions(): Promise<void> {
    if (!this.host.sideCommand || this.disposed) return;
    const { canSideRead } = this.getCapabilities();
    if (!canSideRead) {
      this.emit({
        busy: false,
        error: this.host.authority?.()?.capabilities.diagnostic ?? "Side chat requires manage permission on Host",
      });
      return;
    }
    const epoch = ++this.listEpoch;
    this.emit({ busy: true, error: "" });
    try {
      const page = await this.host.sideCommand<SideListResult>(
        this.sideParams({
          operation: "list",
          projectId: this.commandProjectId,
          sourceThreadId: this.sourceThreadId,
          includeArchived: false,
        }),
      );
      if (this.disposed || epoch !== this.listEpoch) return;
      const rows = Array.isArray(page?.data) ? page.data : [];
      for (const row of rows) {
        if (row.conversation?.policy?.kind === "sideExecutableV2")
          this.owner.registerExecutableThread(row.id);
      }
      this.emit({ discussions: rows, busy: false });
      if (this.state.selectionMode === "auto" && !this.state.activeSideId && rows.length > 0) {
        await this.selectSideThread(rows[0].id);
      } else if (
        this.state.activeSideId &&
        (this.state.watchState !== "fresh" || this.state.activePolicy === "unknown")
      ) {
        // 首次 watch 失败或订阅陈旧时，刷新/重试需重建当前活动旁聊的 session.watch，且不覆盖待核查的请求。
        await this.watchSideThread(this.state.activeSideId);
      }
    } catch (error) {
      if (this.disposed || epoch !== this.listEpoch) return;
      this.emit({
        busy: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** 诊断态显式重试入口：刷新能力/列表并在已有 activeSideId 订阅失效时重建 session.watch，绝不自动重发未决请求。 */
  async retry(): Promise<void> {
    if (this.disposed) return;
    await this.refreshCapabilities();
    await this.refreshDiscussions();
    if (
      !this.disposed &&
      this.state.activeSideId &&
      (this.state.watchState !== "fresh" || this.state.activePolicy === "unknown")
    ) {
      await this.watchSideThread(this.state.activeSideId);
    }
  }

  setWorkspaceAccess(access: SideWorkspaceAccess) {
    if (access !== "none" && access !== "readOnly") return;
    this.emit({ workspaceAccess: access });
  }

  setDraft(text: string) {
    const targetKey = this.state.activeSideId;
    const epoch = this.selectionEpoch;
    this.draftEditSeq += 1;
    this.currentDraftRevision += 1;
    this.emit({ draft: text });
    void this.store
      .saveDraft(this.projectId, this.sourceThreadId, targetKey, text)
      .then((saved) => {
        if (!this.disposed && epoch === this.selectionEpoch && this.state.activeSideId === targetKey) {
          this.currentDraftRevision = Math.max(this.currentDraftRevision, saved.revision);
        }
      });
  }

  async startNewDraft(): Promise<void> {
    const epoch = ++this.selectionEpoch;
    this.contextEpoch++;
    const editSeqAtLoad = this.draftEditSeq;
    this.recordSelection({ mode: "new" });
    this.emit({
      selectionMode: "new",
      activeSideId: "",
      activePolicy: "sideReadOnlyV1",
      switching: true,
      watchState: "idle",
      watchSubscriptionId: null,
      turns: [],
      draft: "",
      evidenceSnapshotId: "",
      evidence: [],
      evidenceCursor: null,
      evidenceLoading: false,
      recoveryPhase: "idle",
      recoveryMessage: "",
      error: "",
    });
    await this.unwatchActive();
    if (this.disposed || epoch !== this.selectionEpoch) return;

    const draftRecord = await this.store.loadDraftEntry(this.projectId, this.sourceThreadId, "");
    if (this.disposed || epoch !== this.selectionEpoch) return;
    const draftUntouched = this.draftEditSeq === editSeqAtLoad;
    if (draftUntouched) {
      this.currentDraftRevision = draftRecord.revision;
    }
    const { primary } = pendingFor(this.requests, "");
    this.emit({
      switching: false,
      ...(draftUntouched ? { draft: draftRecord.text } : {}),
      ...(primary
        ? {
            recoveryPhase: "unconfirmed" as const,
            recoveryMessage: "Pending side-chat request found; verify before sending.",
          }
        : {}),
    });
  }

  async selectSideThread(sideThreadId: string): Promise<void> {
    if (!sideThreadId) {
      await this.startNewDraft();
      return;
    }
    if (
      this.state.activeSideId === sideThreadId &&
      this.state.watchState === "fresh" &&
      this.state.activePolicy !== "unknown" &&
      (!this.serviceGeneration || this.activeWatch?.serviceGeneration === this.serviceGeneration) &&
      !this.state.switching
    ) {
      return;
    }
    const epoch = ++this.selectionEpoch;
    this.contextEpoch++;
    const editSeqAtLoad = this.draftEditSeq;
    this.recordSelection({ mode: "thread", sideId: sideThreadId });
    this.emit({
      selectionMode: "thread",
      activeSideId: sideThreadId,
      activePolicy: "unknown",
      switching: true,
      watchState: "watching",
      watchSubscriptionId: null,
      turns: [],
      draft: "",
      evidence: [],
      evidenceCursor: null,
      evidenceSnapshotId: "",
      evidenceLoading: false,
      recoveryPhase: "idle",
      recoveryMessage: "",
      error: "",
    });

    await this.unwatchActive();
    if (this.disposed || epoch !== this.selectionEpoch) return;

    const draftRecord = await this.store.loadDraftEntry(this.projectId, this.sourceThreadId, sideThreadId);
    if (this.disposed || epoch !== this.selectionEpoch) return;
    // 若加载草稿/请求期间用户已经输入新内容，绝不用旧快照覆盖界面输入！
    const draftUntouched = this.draftEditSeq === editSeqAtLoad;
    if (draftUntouched) {
      this.currentDraftRevision = draftRecord.revision;
    }
    const { primary } = pendingFor(this.requests, sideThreadId);
    this.emit({
      ...(draftUntouched ? { draft: draftRecord.text } : {}),
      ...(primary
        ? {
            recoveryPhase: "unconfirmed" as const,
            recoveryMessage: "Pending side-chat request found; verify before resending.",
          }
        : {}),
    });

    await this.watchSideThreadForEpoch(sideThreadId, epoch);
  }

  private async unwatchActive(): Promise<void> {
    this.unsubscribeWatch?.();
    this.unsubscribeWatch = undefined;
    const previous = this.activeWatch;
    this.activeWatch = undefined;
    if (previous && this.host.unwatchThread) {
      await this.host
        .unwatchThread({
          subscriptionId: previous.subscriptionId,
          projectId: previous.projectId,
          serviceGeneration: previous.serviceGeneration,
        })
        .catch(() => {});
    }
  }

  async watchSideThread(sideThreadId: string): Promise<void> {
    const epoch = ++this.selectionEpoch;
    this.contextEpoch++;
    await this.watchSideThreadForEpoch(sideThreadId, epoch);
  }

  private async watchSideThreadForEpoch(sideThreadId: string, epoch: number): Promise<void> {
    if (!this.host.watchThread || !this.host.onWatchedSessionEvent || this.disposed) {
      if (!this.disposed && epoch === this.selectionEpoch) {
        this.emit({ switching: false, watchState: "stale", activePolicy: "unknown" });
      }
      return;
    }
    await this.unwatchActive();
    if (this.disposed || epoch !== this.selectionEpoch) return;
    this.emit({
      activeSideId: sideThreadId,
      activePolicy: "unknown",
      watchState: "watching",
      watchSubscriptionId: null,
      error: "",
    });
    const pinnedGeneration = this.serviceGeneration;
    const genEpoch = this.generationEpoch;
    try {
      const opened = await this.host.watchThread(
        this.projectId,
        sideThreadId,
        pinnedGeneration,
      );
      if (
        this.disposed ||
        epoch !== this.selectionEpoch ||
        genEpoch !== this.generationEpoch ||
        (pinnedGeneration && opened.identity.serviceGeneration !== pinnedGeneration)
      ) {
        if (this.host.unwatchThread) {
          void this.host
            .unwatchThread({
              subscriptionId: opened.identity.subscriptionId,
              projectId: opened.identity.projectId,
              serviceGeneration: opened.identity.serviceGeneration,
            })
            .catch(() => {});
        }
        return;
      }
      this.activeWatch = opened.identity;
      try {
        this.bridge.installSession(
          JSON.stringify(opened.identity),
          JSON.stringify(opened.access),
          JSON.stringify(opened.snapshot),
        );
      } catch (error) {
        await this.unwatchActive();
        throw error;
      }
      const parsed = readTurnsFromBridge(this.bridge);
      const historyState = JSON.parse(this.bridge.historyStateJson) as {
        subscriptionGeneration: number;
      };
      const rowKeys = ["desktop", ...parsed.turns.map((turn) => `t:${turn.id}`)];
      this.bridge.installCommitRows(historyState.subscriptionGeneration, JSON.stringify(rowKeys));
      this.emit({
        activeSideId: sideThreadId,
        activePolicy: parsed.policy,
        switching: false,
        watchState: "fresh",
        watchSubscriptionId: opened.identity.subscriptionId,
        turns: parsed.turns,
        evidenceSnapshotId: parsed.snapshotId,
      });
      this.unsubscribeWatch = this.host.onWatchedSessionEvent(
        opened.identity.subscriptionId,
        (eventJson) => {
          if (this.disposed || epoch !== this.selectionEpoch || genEpoch !== this.generationEpoch) return;
          try {
            const applied = JSON.parse(this.bridge.applyStreamEvent(eventJson)) as {
              effects?: Array<{ kind: string }>;
              accepted?: boolean;
            };
            if (this.bridge.freshness !== "fresh") {
              const staleSnapshot = readTurnsFromBridge(this.bridge);
              this.activeWatch = undefined;
              this.emit({
                watchState: "stale",
                watchSubscriptionId: null,
                activePolicy: "unknown",
                turns: staleSnapshot.turns,
              });
              if (applied.effects?.some((e) => e.kind === "resubscribeSession")) {
                void this.watchSideThreadForEpoch(sideThreadId, epoch).catch(() => {});
              }
              return;
            }
            if (!applied.accepted) return;
            this.bridge.flushCommits(historyState.subscriptionGeneration);
            const next = readTurnsFromBridge(this.bridge);
            this.emit({
              turns: next.turns,
              activePolicy: next.policy,
              ...(next.snapshotId ? { evidenceSnapshotId: next.snapshotId } : {}),
            });
          } catch {
            this.activeWatch = undefined;
            this.bridge.onTransportLost("Invalid watched session update");
            this.emit({
              watchState: "stale",
              watchSubscriptionId: null,
              activePolicy: "unknown",
            });
          }
        },
      );
      await this.loadContext(undefined, epoch);
    } catch (error) {
      if (this.disposed || epoch !== this.selectionEpoch) return;
      this.emit({
        switching: false,
        watchState: "stale",
        watchSubscriptionId: null,
        activePolicy: "unknown",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async loadContext(cursor?: string, expectedSelectionEpoch = this.selectionEpoch): Promise<void> {
    if (
      !this.host.sideCommand ||
      !this.state.activeSideId ||
      this.disposed ||
      expectedSelectionEpoch !== this.selectionEpoch
    ) {
      return;
    }
    const { canSideRead } = this.getCapabilities();
    if (!canSideRead) return;
    const targetSideId = this.state.activeSideId;
    const ctxEpoch = ++this.contextEpoch;
    this.emit({ evidenceLoading: true });
    try {
      const result = await this.host.sideCommand<SideContextResult>(
        this.sideParams({
          operation: "context",
          projectId: this.commandProjectId,
          threadId: targetSideId,
          ...(cursor ? { cursor } : {}),
          maxBytes: 4096,
        }),
      );
      if (
        this.disposed ||
        expectedSelectionEpoch !== this.selectionEpoch ||
        ctxEpoch !== this.contextEpoch ||
        this.state.activeSideId !== targetSideId
      ) {
        return;
      }
      const rows = Array.isArray(result?.evidence) ? result.evidence : [];
      this.emit({
        evidenceLoading: false,
        evidenceSnapshotId: result?.snapshotId ?? this.state.evidenceSnapshotId,
        evidence: cursor ? [...this.state.evidence, ...rows] : rows,
        evidenceCursor: result?.nextCursor ?? null,
      });
    } catch (error) {
      if (
        this.disposed ||
        expectedSelectionEpoch !== this.selectionEpoch ||
        ctxEpoch !== this.contextEpoch ||
        this.state.activeSideId !== targetSideId
      ) {
        return;
      }
      this.emit({
        evidenceLoading: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async sendQuestion(): Promise<void> {
    if (!this.host.sideCommand || this.disposed) return;
    const targetSideId = this.state.activeSideId;
    const key = targetSideId ? sideKeyForSend(targetSideId) : SIDE_START;
    if (
      !this.state.draft.trim() ||
      this.state.switching ||
      this.hasActiveSendFor(targetSideId) ||
      this.requests.has(key) ||
      (targetSideId && this.requests.has(sideKeyForClose(targetSideId)))
    ) {
      return;
    }

    const { canSideRead, canSideSubmit } = this.getCapabilities();
    if (!canSideRead || !canSideSubmit) {
      this.emit({ error: "Side chat requires manage and submit permissions on Host" });
      return;
    }

    const sendEpoch = this.selectionEpoch;
    const pinnedGeneration = this.serviceGeneration;
    const genEpoch = this.generationEpoch;
    const requestId = crypto.randomUUID().toLowerCase();

    if (targetSideId) {
      if (this.state.watchState !== "fresh" || this.state.activePolicy === "unknown") {
        this.emit({ error: "Watch active side thread to confirm policy before sending" });
        return;
      }
      if (this.state.activePolicy === "sideExecutableV2" && !this.state.sideExecutableV2) {
        this.emit({ error: "Executable side-chat unavailable (sideExecutableV2 disabled)" });
        return;
      }
    }

    const opId = requestId;
    this.activeSendOps.set(opId, { targetKey: targetSideId });
    this.emit({ error: "", recoveryPhase: "idle", recoveryMessage: "" });

    try {
      // 从共享持久化存储读取同一原子快照 (text, revision)，杜绝发出旧文本却绑定新版本！
      const draftSnapshot = await this.store.loadDraftEntry(
        this.projectId,
        this.sourceThreadId,
        targetSideId,
      );
      if (
        this.disposed ||
        sendEpoch !== this.selectionEpoch ||
        genEpoch !== this.generationEpoch ||
        this.serviceGeneration !== pinnedGeneration
      ) {
        return;
      }
      const text = draftSnapshot.text.trim();
      const sendDraftRevision = draftSnapshot.revision;
      if (!text) return;

      const sideRequest = targetSideId
        ? ({
            operation: "send",
            projectId: this.commandProjectId,
            threadId: targetSideId,
            text,
            requestId,
          } as const)
        : ({
            operation: "start",
            projectId: this.commandProjectId,
            sourceThreadId: this.sourceThreadId,
            text,
            requestId,
            workspaceAccess: this.state.workspaceAccess,
          } as const);
      try {
        validateSideDesktopCommand(this.sideParams(sideRequest, pinnedGeneration), {
          sideExecutableV2: this.state.sideExecutableV2,
          canManage: canSideRead,
          canSubmit: canSideSubmit,
          ...(targetSideId && this.state.activePolicy !== "unknown"
            ? { targetPolicy: this.state.activePolicy }
            : {}),
        });
      } catch (error) {
        this.emit({ error: error instanceof Error ? error.message : String(error) });
        return;
      }

      const pendingRequest: PendingSideRequest = {
        requestId,
        method: targetSideId ? "areal/turn/start" : "areal/side/start",
        sourceThreadId: this.sourceThreadId,
        ...(targetSideId ? { threadId: targetSideId } : {}),
        key,
        draftTargetKey: targetSideId,
        draftRevision: sendDraftRevision,
        originSelection: targetSideId ? { mode: "thread", sideId: targetSideId } : { mode: "new" },
        createdAt: Date.now(),
      };
      if (this.requests.has(key)) return;
      this.requests.set(key, pendingRequest);
      this.emit();

      if (!targetSideId) {
        try {
          const result = await this.host.sideCommand<SideStartResult>(
            this.sideParams(sideRequest, pinnedGeneration),
          );
          if (!result?.threadId || (result.requestId && result.requestId !== requestId)) {
            if (!this.disposed && sendEpoch === this.selectionEpoch) {
              this.emit({
                recoveryPhase: "unconfirmed",
                recoveryMessage:
                  "Side-chat start response lacked thread identity; check recovery without resending.",
              });
            }
            return;
          }
          if (!this.settle(key, requestId)) return;
          await this.applyConditionalDraftClear("", sendDraftRevision);
          if (this.disposed) return;
          if (sendEpoch !== this.selectionEpoch) {
            void this.refreshDiscussions();
            return;
          }
          const nextEpoch = ++this.selectionEpoch;
          this.contextEpoch++;
          const editSeqAtSwitch = this.draftEditSeq;
          this.recordSelection({ mode: "thread", sideId: result.threadId });
          const nextDraft = await this.store.loadDraftEntry(
            this.projectId,
            this.sourceThreadId,
            result.threadId,
          );
          if (this.disposed || nextEpoch !== this.selectionEpoch) return;
          const draftUntouched = this.draftEditSeq === editSeqAtSwitch;
          if (draftUntouched) this.currentDraftRevision = nextDraft.revision;
          this.emit({
            ...(draftUntouched ? { draft: nextDraft.text } : {}),
            recoveryPhase: "idle",
            recoveryMessage: "",
            selectionMode: "thread",
            activeSideId: result.threadId,
            activePolicy: "unknown",
          });
          await this.watchSideThreadForEpoch(result.threadId, nextEpoch);
          if (!this.disposed) await this.refreshDiscussions();
        } catch (error) {
          if (isNotDispatchedError(error) || settledReceiptError(error, requestId)) {
            this.settle(key, requestId);
            if (!this.disposed && sendEpoch === this.selectionEpoch) {
              this.emit({
                recoveryPhase: "idle",
                recoveryMessage: "",
                error: error instanceof Error ? error.message : String(error),
              });
            }
            return;
          }
          if (!this.disposed && sendEpoch === this.selectionEpoch) {
            this.emit({
              recoveryPhase: "unconfirmed",
              recoveryMessage:
                "Outcome unconfirmed after transport error; draft preserved. Use Check Recovery without resending.",
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        return;
      }

      // 追问 send（独立 key = send:<targetSideId>，严格沿用发起时代际 pinnedGeneration）
      try {
        await this.host.sideCommand(this.sideParams(sideRequest, pinnedGeneration));
        if (!this.settle(key, requestId)) return;
        await this.applyConditionalDraftClear(targetSideId, sendDraftRevision);
        if (!this.disposed && sendEpoch === this.selectionEpoch) {
          this.emit({
            recoveryPhase: "idle",
            recoveryMessage: "",
          });
        }
      } catch (error) {
        if (isNotDispatchedError(error) || settledReceiptError(error, requestId)) {
          this.settle(key, requestId);
          if (!this.disposed && sendEpoch === this.selectionEpoch) {
            this.emit({
              recoveryPhase: "idle",
              recoveryMessage: "",
              error: error instanceof Error ? error.message : String(error),
            });
          }
          return;
        }
        if (!this.disposed && sendEpoch === this.selectionEpoch) {
          this.emit({
            recoveryPhase: "unconfirmed",
            recoveryMessage:
              "Follow-up outcome unconfirmed; original requestId preserved. Use Check Recovery without resending.",
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    } finally {
      // 按操作 ID 必然释放忙态，即使期间已切换到其它讨论也绝不卡死新讨论的 sending / canSend！
      this.activeSendOps.delete(opId);
      if (!this.disposed) this.emit();
    }
  }

  async dismissPending(requestId: string): Promise<void> {
    const entry = this.state.pendingEntry;
    if (this.disposed || !entry || entry.requestId !== requestId ||
        this.state.dismissibleRequestId !== requestId) return;
    if (this.settle(entry.key, requestId))
      this.emit({ recoveryPhase: "idle", recoveryMessage: "", error: "" });
  }

  async recoverPending(targetKey?: string): Promise<void> {
    const entry = targetKey
      ? this.requests.get(targetKey)
      : this.state.pendingEntry;
    if (!entry || !this.host.sideCommand || this.disposed || this.activeSendOps.has(entry.requestId)) return;
    const { canSideRead } = this.getCapabilities();
    if (!canSideRead) {
      this.emit({
        recoveryPhase: "failed",
        recoveryMessage: "Side chat recovery requires manage permission on Host.",
      });
      return;
    }
    if (
      (entry.method === "areal/side/create" || entry.method === "areal/side/close") &&
      !this.state.sideExecutableV2
    ) {
      this.emit({
        recoveryPhase: "failed",
        recoveryMessage: "Executable side-chat recovery requires Host sideExecutableV2.",
      });
      return;
    }
    const genEpoch = this.generationEpoch;
    if (entry.method === "areal/side/close") {
      if (!entry.threadId || entry.sourceThreadId !== this.sourceThreadId ||
          entry.key !== sideKeyForClose(entry.threadId)) return;
      const owner = this.closeOwner(entry.threadId);
      if (owner?.closeRequestId && owner.closeRequestId !== entry.requestId) return;
      if (owner && !owner.closeRequestId) {
        this.owner.updateExecutableThread(entry.threadId, { closeRequestId: entry.requestId });
      }
    }
    const recoverEpoch = this.selectionEpoch;
    const pinnedGeneration = this.serviceGeneration;
    const key = entry.key;
    this.emit({
      recoveryPhase: "recovering",
      recoveryMessage: tr("Recovering request {0}…", entry.requestId.slice(0, 8)),
      error: "",
    });
    try {
      const result = await this.host.sideCommand<SideRecoverResult>(
        this.sideParams(
          {
            operation: "recover",
            projectId: this.commandProjectId,
            requestId: entry.requestId,
            sourceThreadId: entry.sourceThreadId,
            ...(entry.threadId ? { threadId: entry.threadId } : {}),
            method: entry.method,
          },
          pinnedGeneration,
        ),
      );
      if (entry.method === "areal/side/close") {
        return this.settleExecutableClose(entry, genEpoch, recoverEpoch, result);
      }
      const creating = entry.method === "areal/side/create";
      if (this.requests.get(key)?.requestId !== entry.requestId) return;
      const createOutcome = creating
        ? resolveExecutableCreate(this.createOwner, this.createSlot, result)
        : undefined;
      if (genEpoch !== this.generationEpoch) return;
      const resolution = recoverSideRequest(entry, result);
      if (resolution === "unknown" || (creating && !createOutcome)) {
        if (!this.disposed && recoverEpoch === this.selectionEpoch) {
          // 未查到回执不代表请求不会迟到。仅用户可放弃本次发送的跟踪，不重放或清空草稿。
          const dismissible = result?.confirmed === false &&
            (result.requestId === undefined || result.requestId === entry.requestId) &&
            (entry.method === "areal/side/start" || entry.method === "areal/turn/start") &&
            this.state.pendingEntry?.requestId === entry.requestId && entry.draftTargetKey === this.state.activeSideId;
          this.emit({
            recoveryPhase: "unconfirmed",
            dismissibleRequestId: dismissible ? entry.requestId : undefined,
            recoveryMessage: dismissible
              ? "The original request may still succeed. Dismissing keeps your draft and does not resend it."
              : "Request outcome still unconfirmed; will not resend.",
          });
        }
        return;
      }

      if (resolution === "failed") {
        this.settle(key, entry.requestId);
        if (!this.disposed && recoverEpoch === this.selectionEpoch) {
          this.emit({
            recoveryPhase: "failed",
            recoveryMessage: result.message || "Previous side-chat request failed; draft preserved.",
          });
        }
        return;
      }

      if (entry.method === "areal/turn/start") {
        this.settle(key, entry.requestId);
        await this.applyConditionalDraftClear(entry.draftTargetKey, entry.draftRevision);
        if (!this.disposed && recoverEpoch === this.selectionEpoch) {
          this.emit({
            recoveryPhase: "recovered",
            recoveryMessage: "Recovered follow-up side submission.",
          });
          if (this.state.activeSideId && this.state.watchState !== "fresh") {
            await this.watchSideThreadForEpoch(this.state.activeSideId, recoverEpoch);
          }
        }
        return;
      }

      const childId = createOutcome?.kind === "watching" ? createOutcome.childId : result.threadId;
      if (childId) {
        if (createOutcome?.kind === "watching") {
          this.owner.registerExecutableThread(childId);
        }
        this.settle(key, entry.requestId);
        await this.applyConditionalDraftClear(entry.draftTargetKey, entry.draftRevision);
        if (this.disposed || recoverEpoch !== this.selectionEpoch) return;

        // 过期 V2 create / start 自动恢复时，若用户已切到其它线程（如 B），只登记到 owner，绝不抢走焦点！
        if (!this.selectionMatchesOrigin(entry.method, entry.originSelection)) {
          this.emit({
            recoveryPhase: "recovered",
            recoveryMessage:
              entry.method === "areal/side/create"
                ? tr("Recovered executable side-chat ({0}) in list.", childId.slice(0, 8))
                : tr("Recovered side discussion ({0}).", childId.slice(0, 8)),
          });
          if (entry.method === "areal/side/start") {
            void this.refreshDiscussions();
          }
          return;
        }

        const nextEpoch = ++this.selectionEpoch;
        this.contextEpoch++;
        const editSeqAtSwitch = this.draftEditSeq;
        this.recordSelection({ mode: "thread", sideId: childId });
        const nextDraft = await this.store.loadDraftEntry(
          this.projectId,
          this.sourceThreadId,
          childId,
        );
        if (this.disposed || nextEpoch !== this.selectionEpoch) return;
        const draftUntouched = this.draftEditSeq === editSeqAtSwitch;
        if (draftUntouched) this.currentDraftRevision = nextDraft.revision;
        this.emit({
          ...(draftUntouched ? { draft: nextDraft.text } : {}),
          recoveryPhase: "recovered",
          recoveryMessage: tr("Recovered side discussion ({0}).", childId.slice(0, 8)),
          selectionMode: "thread",
          activeSideId: childId,
          activePolicy: "unknown",
        });
        await this.watchSideThreadForEpoch(childId, nextEpoch);
        if (!this.disposed) await this.refreshDiscussions();
      } else {
        this.settle(key, entry.requestId);
        if (!this.disposed && recoverEpoch === this.selectionEpoch) {
          this.emit({
            recoveryPhase: "recovered",
            recoveryMessage: "Request settled.",
          });
        }
      }
    } catch (error) {
      if (entry.method === "areal/side/close") {
        return this.settleExecutableClose(entry, genEpoch, recoverEpoch, undefined, error);
      }
      if (!this.disposed && recoverEpoch === this.selectionEpoch) {
        this.emit({
          recoveryPhase: "unconfirmed",
          recoveryMessage: "Recovery check failed; original requestId preserved.",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /**
   * 仅在 Host 明确宣告当前代际 `sideExecutableV2 === true` 时允许创建可执行 Side Chat：
   * - 使用独立请求键 `v2:create`（绝不覆盖 `new:start`）；
   * - 创建结果无条件先写入跨面板 `SideParentOwner` 再释放请求，即使面板卸载也不丢失运行中的 V2；
   * - 仅当当前选择代次未变时才切换视图，绝不打断用户已切走的其它讨论输入。
   */
  async createExecutableSide(): Promise<void> {
    if (!this.state.sideExecutableV2) {
      this.emit({ error: "Executable side-chat unavailable (sideExecutableV2 disabled)" });
      return;
    }
    const { canSideRead, canSideSubmit } = this.getCapabilities();
    if (!canSideRead || !canSideSubmit) {
      this.emit({ error: "Side chat creation requires manage and submit permissions on Host" });
      return;
    }
    if (!this.host.sideCommand || this.disposed || this.state.switching) return;
    const sendEpoch = this.selectionEpoch;
    const pinnedGeneration = this.serviceGeneration;
    const genEpoch = this.generationEpoch;
    const draftTargetKey = this.state.activeSideId;
    const originSelection: SideSelectionState = draftTargetKey
      ? { mode: "thread", sideId: draftTargetKey }
      : { mode: "new" };
    const current = this.createSlot;
    const submit = beginSideSubmit(current ? [current] : [], {
      owner: this.createOwner,
      requestId: crypto.randomUUID().toLowerCase(),
      now: Date.now(),
      prompt: this.state.draft.trim(),
    });
    if (!submit.accepted) return;
    const { slot } = submit.effects[0];
    this.activeCreate = slot;
    const { requestId } = slot;
    this.emit({ error: "" });

    try {
      // 从共享持久化存储读取同一原子快照 (text, revision)，杜绝文本与版本错配。
      const draftSnapshot = await this.store.loadDraftEntry(
        this.projectId,
        this.sourceThreadId,
        draftTargetKey,
      );
      if (
        this.disposed ||
        sendEpoch !== this.selectionEpoch ||
        genEpoch !== this.generationEpoch ||
        this.serviceGeneration !== pinnedGeneration
      ) {
        return;
      }
      const text = draftSnapshot.text.trim();
      const sendDraftRevision = draftSnapshot.revision;
      const createRequest = {
        operation: "create" as const,
        projectId: this.commandProjectId,
        sourceThreadId: this.sourceThreadId,
        requestId,
        ...(text ? { firstInput: { text } } : {}),
      };
      try {
        validateSideDesktopCommand(this.sideParams(createRequest, pinnedGeneration), {
          sideExecutableV2: true,
          canManage: canSideRead,
          canSubmit: canSideSubmit,
        });
      } catch (error) {
        this.emit({ error: error instanceof Error ? error.message : String(error) });
        return;
      }

      const pendingRequest: PendingSideRequest = {
        requestId,
        method: "areal/side/create",
        sourceThreadId: this.sourceThreadId,
        key: SIDE_CREATE,
        draftTargetKey,
        draftRevision: sendDraftRevision,
        originSelection,
        createdAt: slot.createdAt,
      };
      if (this.requests.has(SIDE_CREATE)) return;
      this.requests.set(SIDE_CREATE, pendingRequest);
      this.emit();

      let releaseWatch: (() => void) | undefined;
      try {
        const result = await this.host.sideCommand<SideStartResult>(
          this.sideParams(createRequest, pinnedGeneration),
          release => { releaseWatch = release; },
        );
        if (this.requests.get(SIDE_CREATE)?.requestId !== requestId) return;
        const outcome = resolveExecutableCreate(this.createOwner, slot, result);
        if (outcome?.kind !== "watching") {
          if (!this.disposed && sendEpoch === this.selectionEpoch) {
            this.emit({
              recoveryPhase: "unconfirmed",
              recoveryMessage:
                "Executable side-chat create unconfirmed; original requestId preserved.",
            });
          }
          return;
        }
        // 先无条件落到跨面板 owner 并清理 v2:create 请求（即使面板已卸载也绝不丢 V2 句柄）！
        this.owner.registerExecutableThread(outcome.childId);
        this.settle(SIDE_CREATE, requestId);
        if (text) await this.applyConditionalDraftClear(draftTargetKey, sendDraftRevision);

        // 仅在仍处于发起创建时的同一选择代次时，才切换可见目标与草稿，绝不打断用户切走后的输入！
        if (this.disposed || sendEpoch !== this.selectionEpoch) return;

        const nextEpoch = ++this.selectionEpoch;
        this.contextEpoch++;
        const editSeqAtSwitch = this.draftEditSeq;
        this.recordSelection({ mode: "thread", sideId: outcome.childId });
        const nextDraft = await this.store.loadDraftEntry(
          this.projectId,
          this.sourceThreadId,
          outcome.childId,
        );
        if (this.disposed || nextEpoch !== this.selectionEpoch) return;
        const draftUntouched = this.draftEditSeq === editSeqAtSwitch;
        if (draftUntouched) this.currentDraftRevision = nextDraft.revision;
        this.emit({
          ...(draftUntouched ? { draft: nextDraft.text } : {}),
          selectionMode: "thread",
          activeSideId: outcome.childId,
          activePolicy: "unknown",
        });
        await this.watchSideThreadForEpoch(outcome.childId, nextEpoch);
      } catch (error) {
        if (isNotDispatchedError(error)) {
          this.settle(SIDE_CREATE, requestId);
          if (!this.disposed && sendEpoch === this.selectionEpoch) {
            this.emit({
              recoveryPhase: "idle",
              recoveryMessage: "",
              error: error instanceof Error ? error.message : String(error),
            });
          }
          return;
        }
        if (!this.disposed && sendEpoch === this.selectionEpoch) {
          this.emit({
            recoveryPhase: "unconfirmed",
            recoveryMessage:
              "Executable side-chat create unconfirmed; original requestId preserved.",
            error: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        releaseWatch?.();
      }
    } finally {
      this.activeCreate = undefined;
      if (!this.disposed) this.emit();
    }
  }

  private closeOwner(threadId: string) {
    return this.owner.getExecutableThreads().find(item => item.threadId === threadId);
  }

  private async settleExecutableClose(
    entry: PendingSideRequest,
    genEpoch: number,
    recoverEpoch: number | undefined,
    result?: Partial<SideRecoverResult>,
    error?: unknown,
  ): Promise<void> {
    const { threadId, key, requestId } = entry;
    if (!threadId || key !== sideKeyForClose(threadId)) return;
    const current = () => {
      const owner = this.closeOwner(threadId);
      return genEpoch === this.generationEpoch &&
        this.requests.get(key)?.requestId === requestId &&
        (!owner || owner.closeRequestId === requestId);
    };
    if (!current()) return;
    const recovering = recoverEpoch !== undefined;
    // 查询失败只能说明本次查询未完成，不能当作原关闭请求被拒绝。
    const confirmed = recovering
      ? result?.confirmed === true && result.requestId === requestId
      : result?.confirmed !== false;
    const decision = settleSideClose({
      originalRequest: requestId,
      parentTarget: this.sourceThreadId,
      childTarget: threadId,
      currentRecord: this.requests.get(key),
      receipt: result,
      definiteRejection: (!recovering && isNotDispatchedError(error)) ||
        (confirmed && (result?.status === "failed" || result?.accepted === false)),
      cleanupConfirmed: confirmed && result?.cleanupConfirmed,
    });
    const visible = () => !this.disposed && (!recovering || recoverEpoch === this.selectionEpoch);
    const keep = (cause: unknown) => {
      if (!current()) return;
      this.owner.updateExecutableThread(threadId, { closing: false, closeRequestId: requestId, cleanupConfirmed: false });
      if (visible()) this.emit({
        recoveryPhase: "unconfirmed",
        recoveryMessage: "Executable side-chat close unconfirmed; use Check Recovery with original requestId.",
        error: cause instanceof Error ? cause.message : cause === undefined ? "" : String(cause),
      });
    };
    if (decision === "keep") return keep(error);
    if (!this.settle(key, requestId)) return;
    if (decision === "fail") {
      this.owner.updateExecutableThread(threadId, { closing: false, closeRequestId: undefined });
      if (visible()) this.emit({
        recoveryPhase: "failed",
        recoveryMessage: result?.message || "Previous side-chat request failed; draft preserved.",
        error: error instanceof Error ? error.message : error === undefined ? "" : String(error),
      });
      return;
    }
    this.owner.removeExecutableThread(threadId);
    if (visible()) {
      this.emit({
        recoveryPhase: recovering ? "recovered" : "idle",
        recoveryMessage: recovering ? "Executable side-chat closed and cleanup confirmed." : "",
      });
      if (this.state.activeSideId === threadId) await this.startNewDraft();
    }
  }

  /**
   * 显式关闭可执行 V2 旁聊：
   * - 使用独立请求键 `close:<threadId>`（绝不覆盖 `send:<threadId>`）；
   * - 若已有 `close:<threadId>` 请求记录，绝不再重复提交 `close` 变更（避免 Host `RejectKnown` 返回 COMMAND_FAILED），
   *   而是直接以原 `requestId` 调用 `recover` 查询确认；
   * - 仅在 `cleanupConfirmed === true` 时才释放请求并从跨面板 owner 移出，同时保留尚未结算的 `send:<threadId>` 恢复入口。
   */
  async closeExecutableSide(threadId: string): Promise<void> {
    if (!this.state.sideExecutableV2) {
      this.emit({ error: "Executable side-chat unavailable (sideExecutableV2 disabled)" });
      return;
    }
    const { canSideRead } = this.getCapabilities();
    if (!canSideRead || !this.host.sideCommand || this.disposed) return;

    const pinnedGeneration = this.serviceGeneration;
    const genEpoch = this.generationEpoch;
    const key = sideKeyForClose(threadId);
    const ownerEntry = this.closeOwner(threadId);
    if (!ownerEntry) return;
    const knownPending = this.requests.get(key);
    if (knownPending) {
      if (knownPending.method !== "areal/side/close" || knownPending.threadId !== threadId ||
          knownPending.key !== key || knownPending.sourceThreadId !== this.sourceThreadId ||
          (ownerEntry.closeRequestId && ownerEntry.closeRequestId !== knownPending.requestId)) return;
      await this.recoverPending(key);
      return;
    }

    const requestId = ownerEntry.closeRequestId ?? crypto.randomUUID().toLowerCase();
    const closeRequest = {
      operation: "close" as const,
      projectId: this.commandProjectId,
      threadId,
      requestId,
    };
    try {
      validateSideDesktopCommand(this.sideParams(closeRequest, pinnedGeneration), {
        sideExecutableV2: true,
        canManage: canSideRead,
        canSubmit: true,
      });
    } catch (error) {
      this.emit({ error: error instanceof Error ? error.message : String(error) });
      return;
    }

    const pendingRequest: PendingSideRequest = {
      requestId,
      method: "areal/side/close",
      sourceThreadId: this.sourceThreadId,
      threadId,
      key,
      draftTargetKey: threadId,
      draftRevision: 0,
      createdAt: Date.now(),
    };

    this.requests.set(key, pendingRequest);
    // 跨面板 owner 仍记得未决请求时，只补回原记录并查询，不能再次发送关闭命令。
    if (ownerEntry.closeRequestId) return this.recoverPending(key);
    this.owner.updateExecutableThread(threadId, { closing: true, closeRequestId: requestId });
    this.emit({ error: "" });

    try {
      const result = await this.host.sideCommand<Partial<SideRecoverResult>>(
        this.sideParams(closeRequest, pinnedGeneration),
      );
      return this.settleExecutableClose(pendingRequest, genEpoch, undefined, result);
    } catch (error) {
      return this.settleExecutableClose(pendingRequest, genEpoch, undefined, undefined, error);
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.selectionEpoch++;
    this.contextEpoch++;
    this.listEpoch++;
    this.unsubscribeOwner?.();
    this.unsubscribeOwner = undefined;
    this.unsubscribeDisconnect?.();
    this.unsubscribeDisconnect = undefined;
    await this.unwatchActive();
  }
}

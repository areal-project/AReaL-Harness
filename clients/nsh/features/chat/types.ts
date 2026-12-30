import type { TraceRead } from "../../../client-ts/src/trajectory/inspection.ts";
import type {
  RemoteDeferredReceipt,
  RemoteCommandCancelParams,
  RemoteCommandCancelResult,
  RemoteCommandReadResult,
  RemoteSessionSendDeferredParams,
  LocalSchedulesChanged,
  NativeTerminalsSettleResult,
  RemoteMethodMap,
  RemoteCommandResult,
  RemoteTaskQuestionReadParams,
  RemoteTaskQuestionReadResult,
  RemoteTaskQuestionReplyParams,
  RemoteSessionSendParams,
  RemoteSessionControlParams,
  WorkbenchManagedExecutionTraceResult,
  WorkbenchManagedExecutionsResult,
  WorkbenchExecutionCoreModelParameters,
} from "../../../client-ts/generated/host-protocol";
import type { Catalog, Project } from "./composer/catalog";
import type { Queue } from "./composer/controller";

/**
 * `features/chat` 的公共领域契约：
 * - `SessionCapabilities` 只描述界面“展示哪些操作及禁用原因”，绝不替代 Host 授权。
 * - `ChatHostAdapter` 由 `app-shell` 注入具体传输实现，Feature 自身零传输依赖。
 */
export type SessionCapabilities = {
  canOpen?: boolean;
  canCreate?: boolean;
  canManageSurface?: boolean;
  canReadNativeTasks?: boolean;
  canTerminal?: boolean;
  diagnostic?: string;
  restartGuidance?: string;
  canApprove?: boolean;
  canInterrupt?: boolean;
  canAnswerTask?: boolean;
  canStopTaskRun?: boolean;
  canManage?: boolean;
  canSurfaceBootstrap?: boolean;
  canSurfaceV2?: boolean;
  canSettingsReadOnlyBootstrap?: boolean;
  canChooseProjectlessDirectory?: boolean;
  unavailableFeatures?: readonly string[];
  canWatchSide?: boolean;
  canSideRead?: boolean;
  canSideSubmit?: boolean;
  hostOwner?: "external_desktop_owner" | "managed_service" | "standalone_or_nsh_owned";
  canRestartHostWhenIdle?: boolean;
  hostRestartRequired?: boolean;
  managementRestartRequired?: boolean;
  scopedSettingsCapabilities?: { pages: readonly string[]; writableOps: readonly string[] };
  writeMethods?: readonly string[];
  readMethods?: readonly string[];
  canSend: boolean;
  sendDisabledReason?: string;
  canLoadHistory: boolean;
  canCheckReceipt: boolean;
};

export type SideOperation = "list" | "context" | "start" | "send" | "recover" | "create" | "close";
export type SideWorkspaceAccess = "none" | "readOnly";
export type SideRecoverMethod =
  | "areal/side/start"
  | "areal/side/create"
  | "areal/side/close"
  | "areal/turn/start";
export type SidePolicyKind = "sideReadOnlyV1" | "sideExecutableV2";

export type SideDesktopRequest =
  | {
      operation: "list";
      projectId: string;
      sourceThreadId: string;
      includeArchived?: boolean;
      cursor?: string;
    }
  | {
      operation: "context";
      projectId: string;
      threadId: string;
      cursor?: string;
      evidenceRef?: string;
      maxBytes?: number;
    }
  | {
      operation: "start";
      projectId: string;
      sourceThreadId: string;
      text: string;
      requestId: string;
      workspaceAccess?: SideWorkspaceAccess;
    }
  | {
      operation: "send";
      projectId: string;
      threadId: string;
      text: string;
      requestId: string;
    }
  | {
      operation: "recover";
      projectId: string;
      requestId: string;
      sourceThreadId?: string;
      threadId?: string;
      method?: SideRecoverMethod;
    }
  | {
      operation: "create";
      projectId: string;
      executionProjectId?: string;
      sourceThreadId: string;
      requestId: string;
      firstInput?: { text: string };
    }
  | {
      operation: "close";
      projectId: string;
      threadId: string;
      requestId: string;
    };

export type SideCommandParams = {
  projectId: string;
  sourceId?: string;
  serviceGeneration?: string;
  request: SideDesktopRequest;
};

export type SideCapabilities = {
  sideExecutableV2: boolean;
};

export type SideConversationSummary = {
  id: string;
  preview?: string;
  updatedAt?: number;
  createdAt?: number;
  desktop?: { archived?: boolean };
  conversation?: {
    kind?: string;
    origin?: { sourceThreadId?: string };
    policy?: { kind?: string; workspaceAccess?: string };
    referenceSnapshot?: { snapshotId?: string };
  };
};

export type SideListResult = {
  data: SideConversationSummary[];
  nextCursor?: string | null;
};

export type SideEvidenceRow = {
  evidenceRef?: string;
  sourceTurnId?: string;
  sourceItemId?: string;
  sourceTurnStatus?: string;
  text: string;
  range?: { startUtf8: number; endUtf8: number; totalBytes: number };
};

export type SideContextResult = {
  snapshotId?: string;
  evidence?: SideEvidenceRow[];
  nextCursor?: string | null;
};

export type SideStartResult = {
  threadId: string;
  requestId: string;
  turnId?: string;
};

export type SideRecoverResult = {
  confirmed: boolean;
  requestId?: string;
  threadId?: string;
  turnId?: string;
  status?: string;
  accepted?: boolean;
  message?: string;
  cleanupConfirmed?: boolean;
};

export type ModeASurfaceKind = "settings" | "tasks" | "trajectory";

export type SurfaceMintParams = {
  pageOrigin?: string;
  windowInstanceId: string;
  committedDocumentGeneration: number;
  surface: ModeASurfaceKind;
  readOnly?: boolean;
  projectId?: string;
  threadId?: string;
};

export type SurfaceMintResult = {
  bootstrapGrant: string;
  expiresAt: number;
};

export type SurfaceRedeemParams = {
  windowInstanceId: string;
  committedDocumentGeneration: number;
  bootstrapGrant: string;
};

export type SurfaceRedeemResult = {
  pageOrigin?: string;
  surfaceProtocol?: "surface-v1" | "surface-v2";
  version: 1;
  hostId: string;
  generation: string;
  origin: string;
  websocketUrl: string;
  expiresAt: number;
  preferredSourceId?: string;
  scopedWsTicket: string;
};

export type SurfaceRevokeParams = {
  windowInstanceId: string;
  committedDocumentGeneration: number;
};

export type SurfaceRevokeResult = {
  revoked: boolean;
};

export type SurfaceBootstrapClient = {
  mint(params: SurfaceMintParams, expectedConnectionId: string): Promise<SurfaceMintResult>;
  redeem(params: SurfaceRedeemParams, expectedConnectionId: string): Promise<SurfaceRedeemResult>;
  revoke(params: SurfaceRevokeParams, expectedConnectionId: string): Promise<SurfaceRevokeResult>;
};

export type ContentPart = {
  contextParts?: unknown;
  type: string;
  text?: string;
  name?: string;
  path?: string;
  uri?: string;
  url?: string;
  attachmentId?: string;
  mimeType?: string;
  sizeBytes?: number;
  modality?: string;
  media?: Omit<ContentPart, "type">;
};
export type ProcessObservation = {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  truncated?: boolean;
  processId?: string;
  nextCursor?: string;
  gap?: boolean;
  outputIntegrity?: string;
  state?: string;
  commandStatus?: string;
  stopReason?: string;
  outputReadComplete?: boolean;
  prefix?: string;
  error?: unknown;
};
export type TimelineItem = {
  historySource?: { threadId: string; turnId: string; itemId: string };
  content?: ContentPart[] | string[];
  preview?: string | TimelineItem;
  originalType?: string;
  historyActivityBreak?: boolean;
  historyOmitted?: boolean;
  topologyKnown?: boolean;
  createdAtMs?: number;
  completedAtMs?: number;
  detailsOmitted?: boolean;
  tool?: string;
  callId?: string;
  arguments?: Record<string, unknown> | string;
  status?: string;
  success?: boolean | null;
  durationMs?: number;
  execution?: ProcessObservation & {
    outcome?: string;
    durationMs?: number;
    startedAtMs?: number | null;
    completedAtMs?: number;
    scopeId?: string;
    runtimeEpoch?: string;
    operationId?: string;
    backend?: string;
    interactiveResult?: boolean;
  };
  processRecords?: TimelineItem[];
  processObservations?: ProcessObservation[];
  processResult?: ProcessObservation;
  processOutputIncomplete?: boolean;
  contentItems?: ContentPart[] | null;
  summary?: string[] | string;
  modality?: string;
  media?: Omit<ContentPart, "type">;
  retry?: number;
  delayMs?: number;
  message?: string;
  progress?: string;
  question?: string;
  cursor?: string;
  version?: string;
  totalBytes?: number;
  id: string;
  type: string;
  text: string;
};

export type TraceActivity = {
  id: string;
  kind: string;
  status: string;
  label?: string;
  logicalId?: string | null;
  afterItemId?: string | null;
  retryDelayMs?: number;
  retryDisposition?: string;
  error?: string | null;
  startedAtMs?: number;
  completedAtMs?: number | null;
  durationMs?: number | null;
  usage?: { inputTokens: number; cachedInputTokens?: number; outputTokens: number } | null;
};
export type TimelineTurn = {
  continuedFromTurnId?: string;
  goal?: { origin?: string; goalId?: string };
  configuration?: Configuration;
  modelRetry?: { retry: number; delayMs: number; message?: string; purpose?: string };
  trace?: { activities: TraceActivity[] };
  usage?: { inputTokens: number; cachedInputTokens?: number; outputTokens: number } | null;
  interruption?: string;
  durationMs?: number;
  startedAt?: number;
  completedAt?: number;
  error?: { message: string; outcome?: { code: string } | null } | null;
  id: string;
  status: string;
  items: TimelineItem[];
};

export type ReadingSnapshot = {
  threadId: string;
  freshness: "idle" | "fresh" | "stale";
  turns: TimelineTurn[];
  generation?: number;
  historyComplete?: boolean;
  desktop?: Desktop;
  contextCheckpoint?: { compactions?: number } | null;
  /** 与 `core/protocol/src/lib.rs:934-942` 对齐：顶层 goals 与 conversation，不挂在 desktop 下。 */
  goals?: ThreadGoalState;
  conversation?: { kind?: string; historySeed?: { snapshotId?: string } };
  parentThreadId?: string;
  source?: string;
  writable?: boolean;
  receipt?: ReceiptCheckResult;
  pendingUnknownCount: number;
  canSend: boolean;
};

export type ThreadGoalState = {
  revision?: number;
  eventSequence?: number;
  goal?: { id?: string; objective?: string; status?: string } | null;
};

export type OpenSessionResult = {
  identity: {
    connectionId: string;
    gatewayGeneration: string;
    subscriptionId: string;
    projectId: string;
    serviceGeneration: string;
    threadId: string;
    sequence: number;
  };
  writable?: boolean;
  access: { kind: "live" } | { kind: "persisted"; snapshotId: string };
  snapshot: Record<string, unknown>;
};

export type SendTurnRequest = {
  connectionId: string;
  subscriptionId: string;
  requestId: string;
  projectId: string;
  threadId: string;
  text: string;
  attachments?: Attachment[];
  expectedTurnId?: string;
  expectedConfigRevision?: number;
  serviceGeneration?: string;
  gatewayGeneration?: string;
};

export type ReceiptCheckResult =
  | { outcome: "accepted"; turnId?: string; queueItemId?: string }
  | { outcome: "rejected"; code: string; message: string; noMutation: boolean }
  | { outcome: "stillUnknown" };

export type DeferredCommands = {
  connectionId: string;
  send(
    projectId: string,
    id: string,
    params: RemoteSessionSendDeferredParams,
  ): Promise<RemoteDeferredReceipt>;
  read(
    projectId: string,
    id: string,
    target: RemoteCommandCancelParams,
  ): Promise<RemoteCommandReadResult>;
  cancel(
    projectId: string,
    id: string,
    target: RemoteCommandCancelParams,
  ): Promise<RemoteCommandCancelResult>;
  watch(
    id: string,
    target: RemoteCommandCancelParams,
    listener: (r: RemoteDeferredReceipt) => void,
  ): () => void;
};

export type ChatHostAdapter = {
  deferred?(): DeferredCommands | undefined;
  actions?(identity: OpenSessionResult["identity"]): SessionActions;
  activateProject?(
    projectId: string,
    isCurrent?: () => boolean,
  ): Promise<{ connectionId: string; serviceGeneration: string }>;
  readFrozenReceipt?(projectId: string, commandId: string): Promise<unknown>;
  interruptAccepted?(projectId: string, threadId: string, serviceGeneration: string, expectedTurnId: string, commandId: string): Promise<void>;
  openThread(
    projectId: string,
    threadId: string,
    expectedServiceGeneration?: string,
  ): Promise<OpenSessionResult>;
  sendTurn(request: SendTurnRequest): Promise<ReceiptCheckResult>;
  checkCommandReceipt(
    requestId: string,
    projectId: string,
    threadId: string,
  ): Promise<ReceiptCheckResult>;
  onDisconnect?(listener: () => void): () => void;
  onSessionEvent(listener: (eventJson: string) => void): () => void;
};

export type ShellFrame = {
  connectionId: string;
  gatewayGeneration: string;
  subscriptionId: string;
  sequence: number;
  snapshot?: Record<string, unknown>;
  delta?: Record<string, unknown>;
};

export type WorkbenchCommandMethod =
  | "library.command"
  | "worktree.command"
  | "providers.command"
  | "plugins.command"
  | "manage.command"
  | "trajectory.command";

export type WorkbenchReadMethod =
  | "worktree.read"
  | "providers.read"
  | "plugins.read"
  | "manage.read"
  | "tasks.read"
  | "project.models"
  | "browser.runtime.status"
  | "browser.provider.effective"
  | "projectless.summary"
  | "desktop.command";

export type WorkbenchWriteMethod = WorkbenchCommandMethod | "desktop.command";

export type WorkbenchWriteResult<T = Record<string, unknown>> = {
  commandId: string;
  method: WorkbenchWriteMethod;
  admissionState: "accepted";
  submissionUnknown: boolean;
  receipt?: T;
};

export type WorkbenchCommandReceipt = {
  status: "accepted" | "rejected" | "stillUnknown";
  code?: string;
  message?: string;
  receipt?: unknown;
};

export type HostThreadResolution =
  | {
      kind: "coreThread";
      projectId: string;
      serviceGeneration: string;
      threadId: string;
    }
  | {
      kind: "inspectorOnly";
      reason: string;
    };

type ScheduleMethod = Extract<keyof RemoteMethodMap, `schedules.${string}`>;
export type ScheduleEvent = LocalSchedulesChanged["params"];
export type ScheduleApi = {
  call<M extends ScheduleMethod>(
    method: M,
    params: RemoteMethodMap[M]["request"]["params"],
  ): Promise<RemoteMethodMap[M]["result"]>;
  listen(listener: (event: ScheduleEvent) => void): () => void;
};

type TraceRequest = Parameters<TraceRead>[0];
type ResultTarget = { projectId: string; threadId: string; uri: string };
export type TrajectoryReads = {
  readExecutionTrace(params: Extract<TraceRequest, { operation: "executionTrace" }>): Promise<WorkbenchManagedExecutionTraceResult>;
  readExecutions(params: Extract<TraceRequest, { operation: "executions" }>): Promise<WorkbenchManagedExecutionsResult>;
  readExecutionTraceResult(params: ResultTarget & { operation: "executionTraceResult"; executionId: string; workerThreadId: string }): Promise<{ bytes: number[] }>;
  readMedia(params: ResultTarget & { operation: "read" }): Promise<{ bytes: Uint8Array }>;
};

export type ShellHostAdapter = ChatHostAdapter & Partial<TrajectoryReads> & {
  domainTransport?: import("../../shared/domainTransport").DomainTransport;
  swarm?: () => import("../../../client-ts/src/swarm/index.ts").SwarmTransport | undefined;
  swarmReadOnly?: (projectId:string,threadId:string)=>boolean;
  schedules?: ScheduleApi;
  readNativeReceipt?(commandId:string, method:string, connectionId:string): Promise<WorkbenchCommandReceipt>;
  openTerminalWindow?(projectId: string): {
    reconnect(): Promise<void>;
    read<T = Record<string, unknown>>(params: Record<string, unknown>): Promise<T>;
    write(params: Record<string, unknown>): Promise<Record<string, unknown>>;
    settle(): Promise<NativeTerminalsSettleResult | undefined>;
  };
  composerModels?(projectId: string, serviceGeneration: string): Promise<Catalog>;
  composerLive?(identity: OpenSessionResult["identity"]): boolean;
  composerSend?(
    identity: OpenSessionResult["identity"],
    commandId: string,
    params: Extract<RemoteSessionSendParams, {threadId:string}>,
  ): Promise<RemoteCommandResult>;
  composerControl?(
    identity: OpenSessionResult["identity"],
    commandId: string,
    params: RemoteSessionControlParams,
  ): Promise<RemoteCommandResult>;
  composerConfigure?(
    identity: OpenSessionResult["identity"],
    selection: { model: Model; parameters: WorkbenchExecutionCoreModelParameters; expectedRevision: number },
    alias?: Project["alias"],
  ): Promise<void>;
  httpOrigin?(): string | null;
  connectionIdentity?(): { connectionId: string; generation: string } | null;
  liveServiceGeneration?(projectId: string): string | null;
  surfaceBootstrap?: SurfaceBootstrapClient;
  readTaskQuestion?(
    projectId: string,
    serviceGeneration: string,
    params: RemoteTaskQuestionReadParams,
  ): Promise<RemoteTaskQuestionReadResult>;
  replyTaskQuestion?(
    projectId: string,
    serviceGeneration: string,
    params: RemoteTaskQuestionReplyParams,
    commandId: string,
    connectionId: string,
  ): Promise<RemoteCommandResult>;
  resolveTaskRunThread?(
    params: { sourceProjectId: string; taskId: string; runId?: string },
    expectedConnectionId: string,
  ): Promise<HostThreadResolution>;
  setProjectlessDirectory?(
    path: string,
    expectedConnectionId: string,
  ): Promise<{ directory: string }>;
  prepareProjectless?(requestId: string): Promise<{ projectId: string }>;
  projectlessCatalog?(): Promise<Record<string, unknown>>;
  readWorkbenchCommandReceipt?(
    commandId: string,
    expectedMethod: WorkbenchCommandMethod,
    expectedConnectionId: string,
  ): Promise<WorkbenchCommandReceipt>;
  resolveWorkspace?(projectId:string,threadId?:string):Promise<string>;
  localSettings?(
    method: "lifecycle.read" | "providers.revealKey" | "subscription.read" | "subscription.command" | "subscription.handoff" | "host.operation",
    params: Record<string, unknown>,
    connectionId: string,
  ): Promise<unknown>;
  settingsDesktop?(
    sourceId: string,
    command: "resources" | "manage",
    request: Record<string, unknown>,
    connectionId: string,
  ): Promise<unknown>;
  workbenchRead?<T = Record<string, unknown>>(
    method: WorkbenchReadMethod,
    params?: Record<string, unknown>,
    context?: { projectId?: string; serviceGeneration?: string },
  ): Promise<T>;
  workbenchWrite?<T = Record<string, unknown>>(
    method: WorkbenchWriteMethod,
    params: Record<string, unknown>,
    options: { commandId: string; expectedConnectionId?: string },
  ): Promise<WorkbenchWriteResult<T>>;
  refreshShell?(): Promise<void>;
  request?<T>(method: string, params?: Record<string, unknown>): Promise<T>;
  command?<T>(method: string, params?: Record<string, unknown>): Promise<T>;
  watchThread?(
    projectId: string,
    threadId: string,
    serviceGeneration?: string,
  ): Promise<OpenSessionResult>;
  unwatchThread?(
    identity: Pick<
      OpenSessionResult["identity"],
      "subscriptionId" | "projectId" | "serviceGeneration"
    >,
  ): Promise<void>;
  onWatchedSessionEvent?(
    subscriptionId: string,
    listener: (eventJson: string) => void,
  ): () => void;
  sideCommand?<T>(params: SideCommandParams, holdWatch?: (release: () => void) => void): Promise<T>;
  sideCapabilities?(projectId: string, serviceGeneration?: string): Promise<SideCapabilities>;
  restartHostWhenIdle?(): Promise<string>;
  onHostStopState?(listener: (state: string) => void): () => void;
  authority?():
    | { hostId: string; principal: string; nativeDesktop?: boolean; capabilities: SessionCapabilities }
    | undefined;
  subscribeShell(listener: (frame: ShellFrame) => void): Promise<void>;
  close(): void;
};

export type PersistedPastedBlock = {
  id: string;
  kind: "pasted-text";
  text: string;
};

export type DeferredMessage = { text: string; attachments?: Attachment[] };
export type PendingSend = import("./composer/deferredSubmission").DeferredIdentity & {
  draftRevision: number;
  message: DeferredMessage;
};
export type ThreadDraftPayload = {
  deferred?: PendingSend;
  recalled?: DeferredMessage;
  /** 只在线程内存中保留原始字节，禁止序列化到 Storage。 */
  files?: Upload[];
  text: string;
  revision: number;
  attachments?: Attachment[];
  pastedBlocks?: PersistedPastedBlock[];
};

export type ThreadDraftMutation =
  | { kind: "defer"; pending: PendingSend }
  | { kind: "progress"; pending: PendingSend }
  | { kind: "settle"; commandId: string; accepted: boolean }
  | { kind: "recall" }
  | { kind: "handoff"; draft: Omit<ThreadDraftPayload, "revision"> }
  | { kind: "finish_upload"; file: Upload; attachment?: Attachment }
  | { kind: "set_text"; text: string }
  | { kind: "set_attachments"; attachments: Attachment[] }
  | { kind: "set_pasted_blocks"; pastedBlocks: PersistedPastedBlock[] }
  | { kind: "set_content"; text: string; pastedBlocks: PersistedPastedBlock[] }
  | { kind: "clear"; expectedRevision?: number };

/** 跨 Thread 切换与客户端重启持久化的提交账本与草稿存储契约（具体存储后端由 app-shell 注入）。 */
export type ThreadPersistenceStore = {
  loadLedger(projectId: string, threadId: string): Promise<string | null> | string | null;
  saveLedger(projectId: string, threadId: string, ledgerJson: string): Promise<void> | void;
  loadDraft(
    projectId: string,
    threadId: string,
  ): Promise<ThreadDraftPayload | null> | ThreadDraftPayload | null;
  saveDraft(
    projectId: string,
    threadId: string,
    draft: ThreadDraftPayload,
  ): Promise<void> | void;
  /** 按线程串联读盘与草稿变更（正文/附件/引用），保证异步读盘未完成时的编辑按序合并落盘、切线程不丢不复现。 */
  mutateDraft?(
    projectId: string,
    threadId: string,
    mutation: ThreadDraftMutation,
  ): Promise<ThreadDraftPayload>;
};

export type Attachment = {
  type: "image" | "audio" | "file";
  name: string;
  url: string;
  mimeType: string;
  browserCitation?: { rect: string; source?: string };
};
export type Upload = Omit<Attachment, "url"> & { sizeBytes: number; chunks: string[] };
export type Model = { providerId: string; modelId: string };
export type Permission = "ask" | "autoReview" | "fullAccess";
export type Configuration = {
  revision: number;
  model?: Model;
  readOnly?: boolean;
  profile?: { readOnly?: boolean; kind?: string };
  permissions?: { fullAccessAvailable?: boolean };
  parameters?: WorkbenchExecutionCoreModelParameters;
  options?: {
    permissionPreset?: Permission;
    readOnly?: boolean;
    appendInstructions?: string;
  };
};
export type Interaction = {
  requestId: string;
  turnId: string;
  status: string;
  kind: string;
  tool?: string;
  argumentsDigest?: string;
  questions?: Question[];
  expiresAt?: number | null;
  effectivePermissions?: { rememberAllowed?: boolean; reviewFallback?: string };
};
export type Desktop = {
  archived?: boolean;
  configuration?: Configuration;
  interactions?: Interaction[];
  queue?: Queue;
  task?: { id?: string };
  taskRun?: { id?: string };
};
export type HistoryEntry = {
  sourceThreadId: string;
  sourceTurnId: string;
  sourceItemId: string;
  sourceTurnStatus: string;
  turn: Omit<TimelineTurn, "items">;
  item: TimelineItem;
};
export type HistoryPage = {
  snapshotId: string;
  data: HistoryEntry[];
  nextCursor?: string | null;
  complete: boolean;
};
export type HistoryFragmentPage = Omit<HistoryPage, "data"> & {
  data: (Pick<HistoryEntry, "sourceThreadId" | "sourceTurnId" | "sourceItemId"> & {
    fragment: {
      version: string;
      text: string;
      offsetUtf8: number;
      nextOffsetUtf8: number;
      totalBytes: number;
    };
  })[];
};
export type Target = { turnId: string; interactionId: string };
export type Question = { id: string; title: string; options: string[]; allowFreeText: boolean };
export type Decision = "allowOnce" | "allowSession" | "allowProject" | "deny";
export type Answer = Decision | Record<string, string>;
export type Review = Target & {
  kind: "approval" | "syncQuestion";
  expiresAt?: number | null;
  argumentsDigest: string | null;
  reviewToken: string;
  body: {
    tool?: string;
    questions?: Question[];
    effectiveArguments?: Record<string, unknown>;
    effectivePermissions?: { rememberAllowed?: boolean; reviewFallback?: string };
    [key: string]: unknown;
  };
};
export type PreviewTarget = {
  uri: string;
  artifact?: { turnId: string; itemId: string; sourceThreadId?: string };
};
export type Preview = { mimeType: string; totalBytes: number; chunks: string[] };
export type DiffHunk = {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: {
    kind: "add" | "del" | "context" | "meta";
    text: string;
    oldLine: number | null;
    newLine: number | null;
  }[];
};
export type ChangedFile = {
  path: string;
  additions: number;
  deletions: number;
  status: "changed";
  hunks: DiffHunk[];
  reference: { turnId: string; itemId?: string; path: string };
};
export type TurnFileSummary =
  | {
      state: "available";
      files: ChangedFile[];
      base: string;
      head: string;
      notice: string;
      partial: boolean;
    }
  | { state: "unavailable"; notice: string };
export type SessionActions = {
  body(turnId: string, item: TimelineItem): Promise<TimelineItem>;
  files(turnId: string, itemId?: string): Promise<TurnFileSummary>;
  preview(target: PreviewTarget): Promise<Preview>;
  decisionReceipt(commandId: string, target: Target): Promise<"accepted" | "rejected" | "unknown">;
  history(cursor: string, sequence: number): Promise<HistoryPage>;
  fragment(cursor: string, sequence: number): Promise<HistoryFragmentPage>;
  interrupt(expectedTurnId: string, commandId?: string): Promise<void>;
  review(target: Target): Promise<Review>;
  denyPending?(target: Target, argumentsDigest: string, commandId: string): Promise<void>;
  respond(review: Review, answer: Answer, commandId?: string): Promise<void>;
  upload(file: Upload): Promise<Attachment>;
  models(): Promise<Model[]>;
  configure(
    expectedRevision: number,
    values: { model: Model } | { options: { permissionPreset: Permission } },
  ): Promise<void>;
};

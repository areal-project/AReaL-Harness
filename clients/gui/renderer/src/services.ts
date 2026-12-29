// 界面通过平台服务契约消费领域类型，桌面传输依赖留在适配器。
import type {
  LifecycleBlocker,
  CommandName,
  CommandParams,
  CommandResponse,
  DesktopResult,
  PreviewRequest,
  NotificationTarget,
  QuitProgress,
  ChatGPTStatus,
  SnapShotServices,
} from "./desktop-services.js";
export type { CommandName, CommandParams, CommandResponse, PreviewRequest };
export type {
  Attachment,
  ChatGPTStatus,
  DesktopError,
  DesktopSnapShot,
  DesktopSnapShotState,
  DiscoveryConnection,
  Hook,
  ManagementRequest,
  ManagementRequestMap,
  ManagementResponse,
  ManagementResponseMap,
  ModelParameters,
  ObservedCatalogOwner,
  OwnedPreviewRequest,
  PluginCommandRef,
  PluginMutation,
  PluginStoreOperation,
  PreviewViewport,
  ResourceRequest,
  Scope,
  SideAnchor,
  SideSelection,
  SidebarItem,
  SnapShotModifier,
  SnapShotServices,
  SnapShotSettings,
  SnapShotShortcut,
  SnapShotSource,
  TrajectoryStatus,
  WorktreeOptions,
} from "./desktop-services.js";
export {
  commandResponseError,
  isDesktopSnapshot,
  outcomeUnknown,
  isUnsettledOutcomeKind,
  generationStats,
  hostPluginStoreParams,
  isModifierPairShortcut,
  isRequest,
  isSnapShotSource,
  modelRecord,
  modelUsage,
  marketplaceRequest,
  pluginStoreOperation,
  readLibraryRequest,
  readSnapShotSettings,
  sideAnchor,
  sideSelection,
  snapShotShortcutModifierPair,
} from "./desktop-services.js";
export type Data = Record<string, any>;
export type FileOpenTargets = {
  targets: { id: string; label: string }[];
  preferred: string;
  preferredLabel: string;
};
export type FileOpenRequest =
  | { operation: "targets" }
  | { operation: "setDefault"; target: string }
  | {
      operation: "openHtml";
      projectId: string;
      threadId: string;
      path: string;
    }
  | {
      operation: "open" | "reveal" | "saveAs" | "readImage" | "readPdf";
      target?: string;
      projectId: string;
      threadId?: string;
      path: string;
    };
export type WorkspaceImage = { mimeType: string; bytes: Uint8Array };
export type HostPrerequisite = {
  kind: "macos-command-line-tools";
  reason: "developer-tools-unavailable" | "python-unavailable";
  title: string;
  detail: string;
  installLabel: string;
  retryLabel: string;
  requestedMessage: string;
};
export type WatchedTarget = { projectId: string; threadId: string; parentThreadId?: string };
export interface Snapshot {
  windowVisible?: boolean;
  projects: Data[];
  providerRevision?: string;
  subscription?: ChatGPTStatus;
  desktopCapabilities?: { currentCommands: boolean };
  verifiedDesktopHost?: { hostId: string; generation: string };
  power?: { enabled: boolean; active: boolean; error: string | null } | null;
  menuBar?: { supported: boolean; active: boolean; error: string | null } | null;
  networkPolicy?: {
    blocked: boolean;
    code: "ca_cert_invalid" | "network_policy_failed" | "config_unreadable" | null;
    message: string | null;
    updatedAt?: string;
  } | null;
  diagnosticsRecall?: {
    degraded: boolean;
    signalDigest?: string;
    reasons: string[];
  } | null;
  projectless?: { directory: string };
  revision?: number;
  scopedSettingsCapabilities?: import("@areal/client").ScopedSettingsCapabilities;
  browserProviderEffective?: import("@areal/client").BrowserProviderEffective;
  sideConnectionId?: string;
  connection?: {
    code?: string;
    state: "connecting" | "ready" | "unavailable";
    stage?: string;
    message?: string;
    recovery?: "check" | "reconnect";
    prerequisite?: HostPrerequisite;
  };
  serviceSummary?: { state: "running" | "stopped" | "unknown"; busy: boolean };
  unavailableWorkspaceIds?: string[];
  lifecycle?: {
    blocker?: LifecycleBlocker;
    supported: boolean;
    phase?: string;
    message?: string;
    error?: string;
    requestId?: string;
    kind?: string;
    desktopExit?: string;
    targets?: { projectId: string; phase: string; message?: string }[];
    operations: {
      blocker?: LifecycleBlocker;
      requestId: string;
      kind: string;
      phase: string;
      message?: string;
      threadId?: string;
      turnId?: string;
      desktopExit?: string;
      targets: { projectId: string; phase: string; message?: string }[];
    }[];
  };
  library?: Data;
}
export interface UpdateState {
  enabled: boolean;
  channel?: "stable" | "beta";
  checking?: boolean;
  lastCheckedAt?: number;
  checkFailed?: boolean;
  diagnosticCode?: string;
  status:
    | "idle"
    | "available"
    | "downloading"
    | "ready"
    | "validating"
    | "deferred"
    | "installing"
    | "error";
  currentVersion?: string;
  version?: string;
  downloaded?: string;
  installing?: boolean;
  percent?: number | null;
  detail?: string;
}
export type { NotificationTarget, QuitProgress } from "./desktop-services.js";
export interface PlatformReadServices {
  status(): import("@areal/client").HostReadState;
  canPrewarm?(): boolean;
  cancelSessionRecovery?(next?: { projectId: string; threadId: string }): void;
  recoveringSession?(error: unknown): boolean;
  /** 目标本地会话是否已命中同步展示缓存（内存或已预热的持久缓存镜像）。 */
  hasCachedSession?(target: { projectId: string; threadId: string }): boolean;
  subscribe(listener: () => void): () => void;
  refreshProjects?(): Promise<void>;
  /** connect 返回前已核对本次启动的目录代次。 */
  connectRefreshesProjects?: boolean;
  selectSession(
    target: {
      projectId: string;
      threadId: string;
      persisted?: boolean;
      mode?: "auto" | "live" | "persisted";
      reconnect?: boolean;
      holdPrevious?: boolean;
    } | null,
  ): Promise<void>;
  /** 在选中会话之外再观察一个会话（侧边讨论）；返回的函数结束观察。 */
  watch?(target: WatchedTarget): () => void;
  readWatched?(target: WatchedTarget): Promise<Snapshot>;
  history(
    options: {
      view: "own" | "inherited" | "reference";
      cursor?: string;
      maxBytes?: number;
    },
    target?: { projectId: string; threadId: string },
  ): Promise<import("./host-services.js").HostHistoryPage>;
  media(
    source: import("@areal/client").MediaSource,
    signal?: AbortSignal,
    target?: { projectId: string; threadId: string },
  ): Promise<import("@areal/client").MediaBytes>;
  acquire(viewId: string, generation: string): Promise<void>;
  release(viewId: string, generation: string): Promise<void>;
  retain(
    viewId: string,
    revision: number,
    anchor: Pick<import("./readingViews.js").ReadingAnchor, "turnId" | "itemId"> | null,
    generation: string,
    viewIntentEpoch?: number,
  ): Promise<void>;
  ensureAnchor(
    viewId: string,
    revision: number,
    anchor: Pick<import("./readingViews.js").ReadingAnchor, "turnId" | "itemId">,
    generation: string,
    viewIntentEpoch?: number,
  ): Promise<"ready" | import("./conversationReading.js").ReadingBlock>;
  loadOlder(
    pageId?: string,
    generation?: string,
    demand?: {
      viewId?: string;
      viewIntentEpoch?: number;
      reason?: "user" | "disjoint";
    },
  ): Promise<void>;
  loadItem(itemId: string, target?: { projectId: string; threadId: string }): Promise<void>;
  readInteractionDetail?(target: {
    projectId: string;
    threadId: string;
    turnId: string;
    requestId: string;
  }): Promise<import("./host-auxiliary-reads.js").AttentionDetail>;
}
export type PickBrowserProject = (
  register: (root: string) => Promise<string>,
) => Promise<string | null>;

export type NativeServices = Omit<PlatformServices, "chooseProject" | "command" | "preview">;

export interface PlatformServices {
  pickProjectDirectory?: PickBrowserProject;
  shell?: import("./desktop-services.js").ShellBridge;
  capabilities?: {
    mutations: boolean;
    conversationSubmit?: boolean;
    conversationCreate?: boolean;
    native: boolean;
    library?: boolean;
    taskCatalog?: boolean;
    taskManage?: boolean;
    bots?: boolean;
    settings?: readonly string[];
    scopedSettings?: import("@areal/client").ScopedSettingsCapabilities;
  };
  scopedSettingsRead?(
    method: "projectless.summary" | "browser.runtime.status" | "browser.provider.effective",
  ): Promise<Data>;
  reads?: PlatformReadServices;
  /** 写开关打开时由 Host 接管的命令；返回 undefined 表示仍走桌面原路径。 */
  writes?: {
    /** 仅本地有效。捕获发送目标，等到真正派发前才登记回执身份。 */
    deferred?(
      projectId: string,
      threadId: string,
    ):
      | {
          projectId: string;
          executionProjectId: string;
          commands: import("@areal/client").DeferredCommands;
        }
      | undefined;
    stageSend?(
      projectId: string,
      threadId: string,
      requestId: string,
      dispatch: (previousUserIds: readonly string[]) => void,
      signal?: AbortSignal,
      side?: boolean,
      origin?: { projectId: string; generation: string; configuration: unknown; steer: boolean },
    ): () => void;
    isPreparingSend?(requestId: string): boolean;
    route(
      name: string,
      params: Record<string, unknown>,
    ): Promise<
      { routed: true; value?: unknown } | { routed: true; snapshot: Snapshot } | undefined
    >;
  };
  /** 按领域切到 Host 工作台服务的命令；返回 undefined 表示仍走桌面原路径。 */
  workbench?: {
    call(name: string, params: Record<string, unknown>): Promise<{ value: unknown } | undefined>;
  };
  /** Personal Agent / Bot 服务（经由 Host 统一驱动，桌面与网页共享）。 */
  schedules?: {
    call(method: string, params: Data): Promise<Data>;
    listen(listener: (event: Data) => void): () => void;
  };
  bots?: import("./host-bots.js").BotServices;
  /** 默认桌面的受阻历史视图；null 关闭视图，不能恢复执行或重放原请求。 */
  recoverPersistedHistory?(target: { projectId: string; threadId: string } | null): Promise<void>;
  hostBrowser?: boolean;
  browserPrefetchAllowed?: boolean;
  getHostTicket?(projectId?: string, threadId?: string): Promise<unknown>;
  snapShots?: SnapShotServices;
  /** The themed initial window has painted; desktop may reveal before backend or history restoration. */
  presentReady?(): Promise<void>;
  installCommandLineTools?(): Promise<{ started: boolean; message?: string }>;
  onQuitRequested?(listener: (prompting: (open: boolean) => void) => Promise<boolean>): () => void;
  onWindowClosing?(listener: () => Promise<boolean>): () => void;
  onWindowVisibility?(listener: (visible: boolean) => void): () => void;
  onWindowOpened?(listener: () => void): () => void;
  onQuitProgress?(listener: (progress: QuitProgress) => void): () => void;
  onNotificationOpen?(listener: (target: NotificationTarget) => void): () => void;
  updateState?(): Promise<UpdateState>;
  downloadUpdate?(action: "check" | "download" | "install", target?: string): Promise<UpdateState>;
  recoverUpdateResources?(): Promise<UpdateState>;
  retryNetworkPolicy?(): Promise<unknown>;
  onUpdate?(listener: (state: UpdateState) => void): () => void;
  snapshot(): Promise<Snapshot>;
  onState(listener: (state: Snapshot) => void): () => void;
  chooseProject(pick: PickBrowserProject): Promise<string | null>;
  chooseTaskDirectory?(): Promise<{ cwd: string } | null>;
  chooseProjectlessDirectory?(): Promise<{ directory: string } | null>;
  /** 用系统浏览器打开外部链接（登录授权页等）。 */
  openExternal?(url: string): Promise<void>;
  fileOpen?(
    request: FileOpenRequest,
  ): Promise<FileOpenTargets | { saved: boolean } | WorkspaceImage | Record<string, never>>;
  command<N extends CommandName>(
    name: N,
    params: CommandParams<N>,
  ): Promise<DesktopResult<unknown>>;
  theme(id?: string): Promise<{
    platform?: string;
    dark: boolean;
    id: string;
  }>;
  onTheme(listener: (theme: { platform?: string; dark: boolean; id: string }) => void): () => void;
  preview(params: Exclude<PreviewRequest, { operation: "show" }>): Promise<Data>;
  preview(params: PreviewRequest): Promise<Data | null>;
  browserProfile?(params: {
    projectId: string;
    threadId: string;
    operation: "clearCache" | "clearAll" | "status";
  }): Promise<Data>;
  browserRuntime?: import("@areal/client").RuntimeRequest;
  browserFrames?(
    listener: (image?: ImageBitmap, viewport?: { width: number; height: number }) => void,
  ): () => void;
  onPreviewEvent?(listener: (event: Data) => void): () => void;
}
export type PreparedCreator = CommandResponse<"prepareCreator">;
export interface Action {
  <N extends CommandName, P extends CommandParams<N>>(
    name: N,
    params: P,
  ): Promise<CommandResponse<N, P>>;
}
const READ_OPERATIONS: Readonly<Record<string, ReadonlySet<string>>> = {
  tasks: new Set([
    "list",
    "preview",
    "observe",
    "inbox",
    "task",
    "taskDraftRead",
    "taskDraftHistory",
    "taskHistoryCapabilities",
  ]),
  providers: new Set(["list"]),
  manage: new Set(["inspect", "list", "context"]),
  workspace: new Set([
    "list",
    "read",
    "info",
    "status",
    "worktreeList",
    "worktreeOptions",
    "worktreeStatus",
  ]),
};
type ServiceReadGuard = {
  inFlightExact: Map<string, Promise<unknown>>;
  inFlightCatalog: Map<string, string>;
  turnTargets: Map<string, string>;
  turnScheduled: boolean;
};
const serviceReadGuards = new WeakMap<PlatformServices, ServiceReadGuard>();
function getReadGuard(services: PlatformServices): ServiceReadGuard {
  let guard = serviceReadGuards.get(services);
  if (!guard) {
    guard = {
      inFlightExact: new Map(),
      inFlightCatalog: new Map(),
      turnTargets: new Map(),
      turnScheduled: false,
    };
    serviceReadGuards.set(services, guard);
  }
  return guard;
}
function stableJson(value: unknown, omitKeys?: ReadonlySet<string>): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return JSON.stringify(value);
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .filter((key) => record[key] !== undefined && !omitKeys?.has(key))
    .sort()
    .map((key) => [key, record[key]]);
  return JSON.stringify(Object.fromEntries(entries));
}
const TRANSIENT_READ_KEYS = new Set(["requestId", "viewEpoch"]);
function classifyReadCall(name: string, params: unknown) {
  const record =
    params && typeof params === "object" && !Array.isArray(params)
      ? (params as Record<string, unknown>)
      : {};
  const operation =
    typeof record.operation === "string" ? record.operation : name === "tasks" ? "list" : undefined;
  const isRead =
    name === "history" ||
    (operation !== undefined && READ_OPERATIONS[name]?.has(operation) === true);
  if (!isRead) return null;
  const exactKey = `${name}:${stableJson(record)}`;
  const logicalKey = `${name}:${operation ?? ""}:${stableJson(record, TRANSIENT_READ_KEYS)}`;
  const requestId = typeof record.requestId === "string" ? record.requestId : "";
  const catalogTarget =
    name === "tasks" && (operation === "preview" || operation === "observe" || operation === "list")
      ? `${typeof record.projectId === "string" ? record.projectId : "*"}:${typeof record.sourceThreadId === "string" ? record.sourceThreadId : "*"}`
      : null;
  return { operation: operation ?? "read", exactKey, logicalKey, requestId, catalogTarget };
}
async function executeCall<N extends CommandName, P extends CommandParams<N>>(
  services: PlatformServices,
  name: N,
  params: P,
): Promise<CommandResponse<N, P>> {
  const contract: typeof import("./desktop-services.js") = await import("./desktop-services.js");
  const shell = contract.shellOperation(name, params);
  if (shell) {
    if (!services.shell)
      throw Object.assign(new Error("此功能需要桌面应用"), { code: "CAPABILITY_UNAVAILABLE" });
    return (await contract.callShell(services.shell, shell, name, params)) as CommandResponse<N, P>;
  }
  await contract.validateCommand(name, params);
  const routed = await services.workbench?.call(name, params as Record<string, unknown>);
  if (routed) {
    try {
      await contract.validateCommandResponse(name, params, routed.value);
    } catch (error) {
      // 进程写已由 Host 受理；坏回执时保留原请求，防止进程面板清掉待核查的创建记录。
      if (
        name === "manage" &&
        "operation" in params &&
        String(params.operation).startsWith("process")
      )
        throw contract.commandResponseError(name, params, error);
      throw error;
    }
    return routed.value as CommandResponse<N, P>;
  }
  const written = await services.writes?.route(name, params as Record<string, unknown>);
  if (written) {
    if ("snapshot" in written) return written.snapshot as CommandResponse<N, P>;
    const value =
      "value" in written
        ? written.value
        : name === "connect" || name === "respond" || name === "steer"
          ? await services.snapshot()
          : { stopped: true };
    if ("value" in written) await contract.validateCommandResponse(name, params, value);
    return value as CommandResponse<N, P>;
  }
  const result = await services.command(name, params);
  if (!result.ok) throw Object.assign(new Error(result.error.message), result.error); // raw-error-ok: 传输层解码，不上屏
  try {
    await contract.validateCommandResponse(name, params, result.value);
  } catch (error) {
    throw contract.commandResponseError(name, params, error);
  }
  return result.value as CommandResponse<N, P>;
}
export async function call<N extends CommandName, P extends CommandParams<N>>(
  services: PlatformServices,
  name: N,
  params: P,
): Promise<CommandResponse<N, P>> {
  const readMeta = classifyReadCall(name, params);
  if (!readMeta) return executeCall(services, name, params);
  const guard = getReadGuard(services);
  const existingExact = guard.inFlightExact.get(readMeta.exactKey);
  if (existingExact) return existingExact as Promise<CommandResponse<N, P>>;
  if (readMeta.catalogTarget) {
    const activeOp = guard.inFlightCatalog.get(readMeta.catalogTarget);
    if (
      activeOp &&
      activeOp !== readMeta.operation &&
      (activeOp === "preview" || readMeta.operation === "preview")
    ) {
      throw Object.assign(
        new Error(
          `禁止对同一目标 (${readMeta.catalogTarget}) 并发发起 ${activeOp} 与 ${readMeta.operation} 双重读取 (FANOUT_N_TIMES_2_FORBIDDEN)`,
        ),
        { code: "FANOUT_N_TIMES_2_FORBIDDEN" },
      );
    }
  }
  const existingTurnReq = guard.turnTargets.get(readMeta.logicalKey);
  if (existingTurnReq !== undefined && existingTurnReq !== readMeta.requestId) {
    throw Object.assign(
      new Error(
        `禁止在同一事件轮次对同一目标重复扇出读取请求 (${readMeta.logicalKey}) (FANOUT_DUPLICATE_TARGET_FORBIDDEN)`,
      ),
      { code: "FANOUT_DUPLICATE_TARGET_FORBIDDEN" },
    );
  }
  guard.turnTargets.set(readMeta.logicalKey, readMeta.requestId);
  if (!guard.turnScheduled) {
    guard.turnScheduled = true;
    queueMicrotask(() => {
      guard.turnTargets.clear();
      guard.turnScheduled = false;
    });
  }
  if (readMeta.catalogTarget) {
    guard.inFlightCatalog.set(readMeta.catalogTarget, readMeta.operation);
  }
  const promise = executeCall(services, name, params).finally(() => {
    guard.inFlightExact.delete(readMeta.exactKey);
    if (
      readMeta.catalogTarget &&
      guard.inFlightCatalog.get(readMeta.catalogTarget) === readMeta.operation
    ) {
      guard.inFlightCatalog.delete(readMeta.catalogTarget);
    }
  });
  guard.inFlightExact.set(readMeta.exactKey, promise);
  return promise;
}

export { isLibraryState } from "./desktop-response.js";

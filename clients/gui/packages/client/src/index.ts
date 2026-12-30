export { readModelCatalog } from "./model-catalog.js";
import type {
  HostStatus,
  LoopbackMethodMap,
  ConversationOpenParams,
  LoopbackSessionOpenParams,
  ConversationHistoryParams,
  ConversationMediaParams,
} from "./protocol.js";
import { deferredCommands } from "./deferred.js";
export type { DeferredCommands } from "./deferred.js";
import { record } from "./bootstrap.js";
import { connectWebSocket } from "./websocket.js";
import { WatchedSessionSet } from "./watched-sessions.js";
import { joinChunks, mediaChunk } from "./media.js";
export type { WatchedSessions } from "./watched-sessions.js";
import {
  applyConversationPatch,
  applyShellDelta,
  identity,
  previous,
  readShell,
  stale,
  sessionDisplayKey,
  sanitizeSessionDisplay,
  SESSION_DISPLAY_CACHE_MS,
  SESSION_READ_CACHE_LIMIT,
  type ReadSnapshot,
  type ReadFailure,
  type SessionRead,
  type ShellProject,
  type ShellRead,
  type ScopedSettingsCapabilities,
  type JsonObject,
  type MediaSource,
  type MediaBytes,
  type Fresh,
} from "./read-state.js";
export { readScopedV2Bootstrap, readHostBootstrap, type HostBootstrap } from "./bootstrap.js";
export type * from "./read-state.js";
export {
  applyConversationPatch,
  applyShellDelta,
  isTextAppendContinuation,
  readShell,
  sessionReadKey,
  sessionDisplayKey,
  sanitizeSessionDisplay,
  threadStructuralRevision,
  SESSION_READ_CACHE_MS,
  SESSION_DISPLAY_CACHE_MS,
  SESSION_READ_CACHE_LIMIT,
} from "./read-state.js";
export { beginSessionLoad, sessionLoadTiming } from "./session-load-timing.js";
import { sessionLoadTiming } from "./session-load-timing.js";
export type HostReadState =
  | {
      connection: "connecting" | "offline";
      freshness: "unavailable" | "stale";
      previous?: HostStatus;
    }
  | {
      connection: "ready";
      freshness: "fresh" | "unavailable";
      value?: HostStatus;
      degraded?: boolean;
      identity: ReadConnectionIdentity;
    };
export type ReadConnectionIdentity = {
  hostId: string;
  hostGeneration: string;
  connectionId: string;
  gatewayGeneration: string;
  deferredSendV1?: boolean;
  persistedHistory?: boolean;
  persistedWatch?: boolean;
  sessionOpenAuto?: boolean;
  methods?: readonly string[];
  scopedSettingsCapabilities?: ScopedSettingsCapabilities;
  writeMethods?: readonly string[];
  /** 与桌面输入框一致的上限：正文、附件、引用与 MCP 内容。 */
  writeLimits?: Readonly<Record<string, number>>;
};
/** 写命令的结果。传输中断时只返回 unknown，由调用方用同一 commandId 查 command.read，绝不重发。 */
export type HostCommandResult =
  | { admissionState: "unknown"; commandId: string; transportError: string; clientCode?: string }
  | (JsonObject & { commandId?: string });
export type HostCommandContext = { projectId: string; serviceGeneration?: string };
export type ReadConnection = {
  transport: ReadTransport;
  identity: ReadConnectionIdentity;
  status?: HostStatus;
};
export type ReadContext = import("./protocol.js").ReadContext;
export interface ReadTransport {
  write?(
    method: string,
    params: JsonObject,
    context: HostCommandContext | null,
    commandId?: string,
  ): Promise<unknown>;
  request(
    method: keyof LoopbackMethodMap,
    params: JsonObject,
    context?: ReadContext | import("./protocol.js").BrowserContext,
  ): Promise<unknown>;
  close(): void;
}
export interface HostReadCache {
  loadShell?(): Promise<ShellRead | undefined>;
  saveShell?(shell: ShellRead): void | Promise<void>;
  /** 同步读取已预热到内存镜像的纯历史展示快照，命中时可在点击当帧零加载渲染。 */
  peekSession?(target: {
    hostId?: string;
    projectId: string;
    threadId: string;
  }): SessionRead | undefined;
  /** 收到目录后后台批量将侧栏可见/近期本地会话从持久缓存预热到同步内存镜像。 */
  prewarmSessions?(
    hostId: string,
    targets: { projectId: string; threadId: string }[],
  ): void | Promise<void>;
  loadSession?(target: {
    hostId?: string;
    projectId: string;
    threadId: string;
  }): Promise<SessionRead | undefined>;
  saveSession?(session: SessionRead, hostId?: string): void | Promise<void>;
  /** 当 Host 权威确认目标会话已不可用/已删除时，主动清除该会话的本地展示缓存。 */
  deleteSession?(target: {
    hostId?: string;
    projectId: string;
    threadId: string;
  }): void | Promise<void>;
}
export { BrowserRuntime, type RuntimeRequest, type RuntimeAction } from "./browser/runtime.js";
export {
  HostBrowser,
  viewportPoint,
  decodeBrowserFrame,
  type BrowserCandidate,
} from "./browser.js";
export interface HostClientOptions {
  scopedProtocol?: "surface-v1" | "surface-v2";
  scopedSurface?: import("./protocol.js").SurfaceMintParams["surface"];
  browserRuntime?: import("./browser/runtime.js").BrowserRuntime;
  browser?: import("./browser.js").HostBrowser;
  browserChannel?: Pick<import("./browser.js").HostBrowser, "connect" | "event" | "frame">;
  bootstrap(): Promise<unknown>;
  origin: string;
  /** 只有桌面外壳签发的票据能协商写入；浏览器传 false 或不传。 */
  writes?: boolean;
  events?: Pick<Window, "addEventListener" | "removeEventListener">;
  cache?: HostReadCache;
  transport?(options: {
    signal: AbortSignal;
    current(): boolean;
    onEvent(event: unknown): void;
    onClose(): void;
  }): Promise<ReadConnection>;
}
function isCloudProject(project: ShellProject | undefined, projectId?: string) {
  return project?.kind === "cloud" || Boolean(projectId?.startsWith("cloud-session:"));
}
function readFailure(error: unknown, fallback = "Conversation unavailable"): ReadFailure {
  if (record(error)) {
    const message = typeof error.message === "string" && error.message ? error.message : fallback;
    const code =
      typeof error.code === "string"
        ? error.code
        : typeof error.clientCode === "string"
          ? error.clientCode
          : undefined;
    return {
      message,
      ...(code ? { code } : {}),
      ...(typeof error.stage === "string" ? { stage: error.stage } : {}),
      ...(typeof error.detail === "string" ? { detail: error.detail } : {}),
      ...(typeof error.diagnosticId === "string" ? { diagnosticId: error.diagnosticId } : {}),
      ...(typeof error.retryable === "boolean" ? { retryable: error.retryable } : {}),
      ...(record(error.coreError) ? { coreError: error.coreError as JsonObject } : {}),
    };
  }
  return { message: error instanceof Error && error.message ? error.message : fallback };
}

function isAuthoritativeSessionUnavailable(code?: string): boolean {
  return (
    code === "PERSISTED_HISTORY_UNAVAILABLE" ||
    code === "PERSISTED_HISTORY_IDENTITY_MISMATCH" ||
    code === "THREAD_NOT_FOUND" ||
    code === "NOT_FOUND"
  );
}

// 只接受原生和适配器在停止准入之前的拒绝。写入后仍会检查权限和读取回执，其他错误必须核对原命令。
const STOP_REJECTIONS = new Set([
  "INVALID_PARAMS",
  "TARGET_CHANGED",
  "TASK_CONTROL_REQUIRED",
  "CORE_INCOMPATIBLE",
  "CAPACITY_EXCEEDED",
  "CAPABILITY_UNAVAILABLE",
  "LIMIT_EXCEEDED",
]);
function commandNotSent(message: string) {
  return Object.assign(new Error(message), { outcome: { kind: "noMutation" } });
}

const UPLOAD_REJECTIONS = new Set([
  "LOCAL_NOT_SENT",
  "INVALID_PARAMS",
  "ATTACHMENT_UNSUPPORTED",
  "LIMIT_EXCEEDED",
  "CAPACITY_EXCEEDED",
  "COMMAND_CONFLICT",
  "TARGET_CHANGED",
  "RESOURCE_UNAVAILABLE",
]);
function submissionFlag(value: unknown) {
  return record(value) ? value.submissionUnknown : undefined;
}
export function hasDefiniteSubmission(value: unknown) {
  return submissionFlag(value) === false;
}
export function hasUnknownSubmission(value: unknown) {
  return submissionFlag(value) === true;
}
function uploadFailure(cause: unknown, submissionUnknown: boolean) {
  if (submissionUnknown)
    return Object.assign(new Error("SUBMISSION_UNKNOWN", { cause }), {
      code: "SUBMISSION_UNKNOWN",
      submissionUnknown: true,
    });
  // 配对传输可能把仅有前缀的断线也标记为未知，但尚未派发末块就没有附件提交。
  if (hasUnknownSubmission(cause))
    return Object.assign(new Error("Attachment upload interrupted before completion", { cause }), {
      submissionUnknown: false,
    });
  return cause;
}

type SessionOpenMode = "auto" | "live" | "persisted";
type SessionTarget = {
  projectId: string;
  threadId: string;
  persisted?: boolean;
  mode?: SessionOpenMode;
};

type SessionRetry = { error: unknown; timer?: ReturnType<typeof setTimeout>; resume?: () => void };
type SessionOpening = {
  mode: SessionOpenMode;
  generation?: string;
  selection: number;
  promise: Promise<void>;
  successor?: SessionOpening;
};

export class HostClient {
  #state: HostReadState = { connection: "offline", freshness: "unavailable" };
  // 命令回执用 snapshot 对象身份判断是否换代。能力变化只更新展示，不替换连接身份。
  #degradedStatus?: HostReadState;
  #unavailable = new Set<string>();
  #capabilityRequests = new Map<string, symbol>();
  #reads: ReadSnapshot = { shell: { state: "loading" }, session: { state: "unavailable" } };
  #listeners = new Set<() => void>();
  #readListeners = new Set<() => void>();
  #scheduleListeners = new Set<(event: Record<string, unknown>) => void>();
  onSchedules(listener: (event: Record<string, unknown>) => void) {
    this.#scheduleListeners.add(listener);
    return () => {
      this.#scheduleListeners.delete(listener);
    };
  }
  #botListeners = new Set<(event: unknown) => void>();
  #epoch = 0;
  #selection = 0;
  #userSelection = 0;
  #shellEpoch = 0;
  #closed = false;
  #transport?: ReadTransport;
  #abort?: AbortController;
  #timer?: ReturnType<typeof setTimeout>;
  #attempt = 0;
  #target?: SessionTarget;
  #opening?: SessionOpening;
  #sessionRetry?: SessionRetry;
  #sessionCache = new Map<string, { value: SessionRead; expires: number }>();
  #watched = new WatchedSessionSet({
    transport: () => this.#transport,
    connection: () => (this.#state.connection === "ready" ? this.#state.identity : undefined),
    project: (id) =>
      previous(this.#reads.shell)?.snapshot.projects.find((value) => value.projectId === id),
    changed: () => {
      for (const listener of this.#readListeners) listener();
    },
    peekCached: (target) => {
      const project = previous(this.#reads.shell)?.snapshot.projects.find(
        (value) => value.projectId === target.projectId,
      );
      return this.#peekCachedSession(project, target);
    },
    cacheSession: (session) => this.#cacheDisplaySession(session, true),
    evictCached: (target) => this.#evictCachedSession(target),
    isAuthoritativeUnavailable: (error) =>
      isAuthoritativeSessionUnavailable(readFailure(error, "").code),
    readFailure: (error) => readFailure(error),
  });
  #cacheTimer?: ReturnType<typeof setTimeout>;
  #sessionPersistTimer?: ReturnType<typeof setTimeout>;
  #cacheLoadedShell = false;
  #connectedHost?: string;
  #mediaQueue = Promise.resolve();
  #wake = () => {
    if (this.#state.connection === "offline") this.retry();
    else this.#sessionRetry?.resume?.();
  };
  #restore = (event: PageTransitionEvent) => {
    if (event.persisted) this.retry();
  };
  constructor(private readonly options: HostClientOptions) {
    options.events?.addEventListener("online", this.#wake);
    options.events?.addEventListener("focus", this.#wake);
    options.events?.addEventListener("pageshow", this.#restore);
  }
  snapshot = () => this.#state;
  serviceStatus = () => this.#degradedStatus ?? this.#state;
  readsSnapshot = () => this.#reads;
  watchedSnapshot = () => this.#watched.view;
  subscribe = (listener: () => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };
  subscribeReads = (listener: () => void) => {
    this.#readListeners.add(listener);
    return () => {
      this.#readListeners.delete(listener);
    };
  };
  subscribeBotEvents = (listener: (event: unknown) => void) => {
    this.#botListeners.add(listener);
    return () => {
      this.#botListeners.delete(listener);
    };
  };
  #publish(state: HostReadState) {
    this.#unavailable.clear();
    this.#capabilityRequests.clear();
    this.#degradedStatus = undefined;
    this.#state = state;
    for (const listener of this.#listeners) listener();
  }
  #publishReads(state: ReadSnapshot) {
    this.#reads = { sessionTarget: this.#reads.sessionTarget, ...state };
    for (const listener of this.#readListeners) listener();
  }
  /** 在选中会话之外再观察一个会话（如侧边讨论）；返回的函数结束观察。 */
  watchedLease(target: { projectId: string; threadId: string }) {
    return this.#watched.lease(target);
  }
  watchSession(target: { projectId: string; threadId: string }) {
    return this.#watched.watch(target);
  }
  captureWatchedSession<T>(target: { projectId: string; threadId: string }, snapshot: () => T) {
    return this.#watched.capture(target, snapshot);
  }
  #pruneSessionCache() {
    clearTimeout(this.#cacheTimer);
    for (const [key, entry] of this.#sessionCache)
      if (entry.expires <= Date.now()) this.#sessionCache.delete(key);
    const active =
      this.#reads.session.state === "fresh" && this.#state.connection === "ready"
        ? sessionDisplayKey(this.#state.identity.hostId, this.#reads.session.value)
        : undefined;
    const limit =
      SESSION_READ_CACHE_LIMIT - Number(active !== undefined && !this.#sessionCache.has(active));
    while (this.#sessionCache.size > limit)
      this.#sessionCache.delete(this.#sessionCache.keys().next().value!);
    const expires = Math.min(...[...this.#sessionCache.values()].map((entry) => entry.expires));
    if (Number.isFinite(expires))
      this.#cacheTimer = setTimeout(
        () => this.#pruneSessionCache(),
        Math.max(0, expires - Date.now()),
      );
  }
  #cacheDisplaySession(session: SessionRead, persist = true) {
    if (this.#state.connection !== "ready") return;
    const project = previous(this.#reads.shell)?.snapshot.projects.find(
      (value) => value.projectId === session.projectId,
    );
    // Cloud 会话维持独立租约与绑定校验，不跨代际或跨重启进入本地展示缓存。
    if (isCloudProject(project, session.projectId)) return;
    const hostId = this.#state.identity.hostId;
    const sanitized = sanitizeSessionDisplay(session);
    const key = sessionDisplayKey(hostId, session);
    this.#sessionCache.delete(key);
    this.#sessionCache.set(key, {
      value: sanitized,
      expires: Date.now() + SESSION_DISPLAY_CACHE_MS,
    });
    this.#pruneSessionCache();
    if (persist)
      void Promise.resolve(this.options.cache?.saveSession?.(sanitized, hostId)).catch(() => {});
  }
  #retainSession() {
    const session = this.#reads.session;
    if (session.state !== "fresh" || this.#state.connection !== "ready") return;
    this.#cacheDisplaySession(session.value, true);
  }
  #peekCachedSession(
    project: ShellProject | undefined,
    target: { projectId: string; threadId: string },
  ): SessionRead | undefined {
    if (isCloudProject(project, target.projectId)) return undefined;
    const hostId = this.#state.connection === "ready" ? this.#state.identity.hostId : undefined;
    if (hostId) {
      const mem = this.#sessionCache.get(sessionDisplayKey(hostId, target))?.value;
      if (mem) return mem;
    }
    const peeked = this.options.cache?.peekSession?.({
      ...(hostId ? { hostId } : {}),
      projectId: target.projectId,
      threadId: target.threadId,
    });
    if (peeked && peeked.projectId === target.projectId && peeked.threadId === target.threadId) {
      return sanitizeSessionDisplay(peeked);
    }
    return undefined;
  }
  #evictCachedSession(target: { projectId: string; threadId: string }) {
    const hostId = this.#state.connection === "ready" ? this.#state.identity.hostId : undefined;
    if (hostId) {
      this.#sessionCache.delete(sessionDisplayKey(hostId, target));
    }
    void Promise.resolve(
      this.options.cache?.deleteSession?.({
        ...(hostId ? { hostId } : {}),
        projectId: target.projectId,
        threadId: target.threadId,
      }),
    ).catch(() => {});
  }
  hasCachedSession(target: { projectId: string; threadId: string }): boolean {
    const project = previous(this.#reads.shell)?.snapshot.projects.find(
      (value) => value.projectId === target.projectId,
    );
    return this.#peekCachedSession(project, target) !== undefined;
  }
  retry() {
    if (this.#closed) return;
    if (!this.#cacheLoadedShell && this.options.cache?.loadShell) {
      this.#cacheLoadedShell = true;
      void Promise.resolve(this.options.cache.loadShell())
        .then((cached) => {
          if (this.#closed || !cached || this.#reads.shell.state === "fresh") return;
          const shell: ShellRead = { ...cached, snapshot: readShell(cached.snapshot) };
          this.#publishReads({ ...this.#reads, shell: { state: "stale", value: shell } });
        })
        .catch(() => {});
    }
    this.#retainSession();
    clearTimeout(this.#timer);
    this.#clearSessionRetry();
    const epoch = ++this.#epoch;
    this.#abort?.abort();
    const abort = (this.#abort = new AbortController());
    ++this.#selection;
    ++this.#shellEpoch;
    this.#transport?.close();
    this.#transport = undefined;
    const value = this.#state.connection === "ready" ? this.#state.value : this.#state.previous;
    this.#publish({
      connection: "connecting",
      freshness: value ? "stale" : "unavailable",
      previous: value,
    });
    this.#publishReads({ shell: stale(this.#reads.shell), session: stale(this.#reads.session) });
    this.#watched.markStale();
    const current = () => !this.#closed && epoch === this.#epoch;
    return (async () => {
      const connection = this.options.transport
        ? await this.options.transport({
            signal: abort.signal,
            current,
            onEvent: (event) => this.#onEvent(event),
            onClose: () => {
              if (current()) this.retry();
            },
          })
        : await this.#connectWebSocket(current, abort.signal);
      if (!current()) {
        connection.transport.close();
        return;
      }
      this.#transport = connection.transport;
      this.#attempt = 0;
      const connectedHost = JSON.stringify([
        connection.identity.hostId,
        connection.identity.hostGeneration,
      ]);
      const changedHost =
        this.#connectedHost !== undefined && this.#connectedHost !== connectedHost;
      this.#connectedHost = connectedHost;
      if (changedHost) this.#watched.resetOwner();
      this.#publish({
        connection: "ready",
        freshness: connection.status ? "fresh" : "unavailable",
        value: connection.status,
        identity: connection.identity,
      });
      if (changedHost)
        this.#publishReads({ shell: { state: "loading" }, session: { state: "loading" } });
      const selection = this.#selection;
      await this.#subscribeShell();
      if (current() && selection === this.#selection && this.#target)
        await this.#openSession().catch(() => {});
    })().catch(() => {
      if (!current()) return;
      ++this.#epoch;
      this.#clearSessionRetry();
      abort.abort();
      this.#transport?.close();
      this.#transport = undefined;
      this.#publish({
        connection: "offline",
        freshness: value ? "stale" : "unavailable",
        previous: value,
      });
      this.#publishReads({
        shell: stale(this.#reads.shell, "Host unavailable"),
        // 重连等待期仍由当前选择自动恢复；传输离线不是一次对话读取失败。
        session: stale(this.#reads.session),
      });
      const delay = Math.min(30_000, 500 * 2 ** Math.min(this.#attempt++, 6));
      this.#timer = setTimeout(() => this.retry(), delay * (0.8 + Math.random() * 0.4));
    });
  }
  #scopedProtocol?: HostClientOptions["scopedProtocol"];
  #connectWebSocket(current: () => boolean, signal: AbortSignal) {
    return connectWebSocket(
      this.options,
      current,
      signal,
      (event) => this.#onEvent(event),
      () => this.retry(),
      undefined,
      (protocol) => {
        this.#scopedProtocol ??= protocol;
        if (this.#scopedProtocol !== protocol) throw new Error("Scoped protocol changed");
      },
    );
  }
  async #subscribeShell(refresh = false): Promise<ShellRead | null> {
    const transport = this.#transport;
    if (!transport) return null;
    const epoch = ++this.#shellEpoch;
    const old = previous(this.#reads.shell);
    // 同一连接上的主动重读保留原目录直到新基线到达；标成过期会让界面把项目当成断开并卸下正在提交的输入框。
    if (!refresh || !old) this.#publishReads({ ...this.#reads, shell: stale(this.#reads.shell) });
    if (old && !this.options.scopedSurface)
      void transport
        .request("shell.unsubscribe", { subscriptionId: old.subscriptionId })
        .catch(() => {});
    const value = await transport.request(
      this.options.scopedSurface === "trajectory" ? "web.surfaceSession" : "shell.subscribe",
      {},
    );
    if (epoch !== this.#shellEpoch || transport !== this.#transport) return null;
    if (
      !identity(value) ||
      value.sequence !== 0 ||
      this.#state.connection !== "ready" ||
      value.connectionId !== this.#state.identity.connectionId ||
      value.gatewayGeneration !== this.#state.identity.gatewayGeneration
    )
      throw new Error("Invalid shell baseline");
    const shell: ShellRead = { ...value, snapshot: readShell(value.snapshot) };
    this.#acceptShell(shell, true);
    return shell;
  }
  #acceptShell(value: ShellRead, fullSnapshot = false) {
    const find = (shell: ShellRead | undefined, id: string | undefined) =>
      shell?.snapshot.projects.find((project) => project.projectId === id);
    const selected = (shell?: ShellRead) => find(shell, this.#target?.projectId);
    const old = previous(this.#reads.shell);
    const before = selected(old),
      after = selected(value);
    this.#publishReads({ ...this.#reads, shell: { state: "fresh", value } });
    void Promise.resolve(this.options.cache?.saveShell?.(value)).catch(() => {});
    if (this.#state.connection === "ready" && this.options.cache?.prewarmSessions) {
      const targets = value.snapshot.projects
        .filter((project) => !isCloudProject(project, project.projectId))
        .flatMap((project) =>
          project.summaries.items
            .filter((summary) => !summary.desktop?.archived && !summary.cloud)
            .map((summary) => ({
              projectId: project.projectId,
              threadId: summary.id,
              updatedAt: summary.updatedAt ?? summary.createdAt ?? 0,
            })),
        )
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, SESSION_READ_CACHE_LIMIT)
        .map(({ projectId, threadId }) => ({ projectId, threadId }));
      if (targets.length) {
        void Promise.resolve(
          this.options.cache.prewarmSessions(this.#state.identity.hostId, targets),
        ).catch(() => {});
      }
    }
    this.#watched.reopen((id) => {
      const a = find(old, id),
        b = find(value, id);
      return (
        old?.connectionId !== value.connectionId ||
        old?.gatewayGeneration !== value.gatewayGeneration ||
        a?.serviceGeneration !== b?.serviceGeneration ||
        a?.state !== b?.state
      );
    });
    const canReadPersisted =
      this.#state.connection === "ready" && this.#state.identity.persistedHistory === true;
    if (this.#sessionRetry) {
      const archived = after?.summaries.items.some(
        (item) => item.id === this.#target?.threadId && item.desktop?.archived,
      );
      if (
        !archived &&
        before?.serviceGeneration === after?.serviceGeneration &&
        before?.state === after?.state
      ) {
        if (fullSnapshot || before !== after) this.#sessionRetry.resume?.();
        return;
      }
      // 即使 auto 请求不限定服务代次，旧代重试也不能接管新代选择。
      this.#clearSessionRetry();
      ++this.#selection;
      if (archived) return;
    }
    const cloudTarget = isCloudProject(after, this.#target?.projectId);
    if (this.#target && cloudTarget) {
      if (after && after.state !== "ready") {
        // Cloud 会话断线或仍在连接中：保留已有正文为 stale，绝不转入本地 session.openPersisted。
        if (this.#reads.session.state === "fresh") {
          this.#publishReads({ ...this.#reads, session: stale(this.#reads.session) });
        }
        return;
      }
      if (
        after?.state === "ready" &&
        (before?.state !== "ready" || before?.serviceGeneration !== after.serviceGeneration) &&
        !(
          this.#reads.session.state === "fresh" &&
          this.#reads.session.value.projectId === after.projectId &&
          this.#reads.session.value.serviceGeneration === after.serviceGeneration
        ) &&
        !this.#opening
      ) {
        this.#publishReads({
          ...this.#reads,
          session:
            this.#reads.session.state === "loading"
              ? this.#reads.session
              : stale(this.#reads.session),
        });
        void this.#openSession().catch(() => {});
      }
      return;
    }
    const settledFromTransition =
      after?.state === "stopped" && (before?.state === "stopping" || before?.state === "starting");
    // 持久化快照在执行启动/停止过渡中仍可读；一旦过渡结束进入 stopped（写盘完成）或 ready，
    // 需重新读取一次以确保过渡期交付或仍在途的旧基线升级到最新持久事实（不唤醒 Core）。
    if (
      this.#target &&
      after &&
      before &&
      after.state !== "ready" &&
      !settledFromTransition &&
      before.serviceGeneration === after.serviceGeneration &&
      previous(this.#reads.session)?.access?.kind === "persisted"
    )
      return;
    if (
      !this.#target ||
      (before?.serviceGeneration === after?.serviceGeneration &&
        before?.state === after?.state &&
        !(previous(this.#reads.session)?.access?.kind === "persisted" && after?.state === "ready"))
    )
      return;
    if (canReadPersisted && after?.state === "stopping" && previous(this.#reads.session)) {
      // 项目进入停止过渡期时先保住上一份会话画面，等进入 stopped 再切到持久化历史，不闪现不可用错误。
      this.#publishReads({
        ...this.#reads,
        session: stale(this.#reads.session),
      });
      return;
    }
    if (after && after.state !== "ready") this.#target = { ...this.#target, persisted: true };
    if (settledFromTransition) {
      // 过渡态发出的读取可能仍在途；推进 #selection 使新刷新拥有独立请求身份并丢弃迟到的过渡期旧首屏。
      ++this.#selection;
    }
    this.#publishReads({
      ...this.#reads,
      session:
        this.#reads.session.state === "loading" ? this.#reads.session : stale(this.#reads.session),
    });
    void this.#openSession().catch(() => {});
  }
  /** 当前连接是否能写，以及 Host 允许的方法。 */
  writable(method: string) {
    return (
      this.#state.connection === "ready" &&
      this.#transport?.write !== undefined &&
      this.#state.identity.writeMethods?.includes(method) === true
    );
  }
  /** 仅限域 Settings 连接读取 Host 投影的页面与可写操作集，绝不从 writeMethods 反推。 */
  scopedSettingsCapabilities(): ScopedSettingsCapabilities | undefined {
    if (this.options.scopedSurface !== "settings") return undefined;
    const fromShell = previous(this.#reads.shell)?.snapshot.scopedSettingsCapabilities;
    if (fromShell) return fromShell;
    return this.#state.connection === "ready"
      ? this.#state.identity.scopedSettingsCapabilities
      : undefined;
  }
  /** 限域 Settings 专用空参只读查询（无 context、无 commandId）。 */
  async scopedSettingsRead(
    method: "projectless.summary" | "browser.runtime.status" | "browser.provider.effective",
  ): Promise<unknown> {
    const transport = this.#transport;
    if (
      this.options.scopedSurface !== "settings" ||
      this.#state.connection !== "ready" ||
      !transport ||
      !this.#state.identity.methods?.includes(method)
    )
      throw new Error("Scoped settings read unavailable");
    return transport.request(method as keyof LoopbackMethodMap, {});
  }
  #commandContext(projectId: string): HostCommandContext {
    const project = previous(this.#reads.shell)?.snapshot.projects.find(
      (value) => value.projectId === projectId,
    );
    if (!project?.serviceGeneration || project.state !== "ready")
      throw commandNotSent("Project Core unavailable");
    return { projectId, serviceGeneration: project.serviceGeneration };
  }
  /** 带回执的写命令：commandId 由调用方保存，回复丢失时用 commandStatus 查原 ID。 */
  async command(
    method: string,
    projectId: string,
    params: JsonObject,
    commandId: string = crypto.randomUUID(),
  ): Promise<HostCommandResult> {
    const transport = this.#transport;
    if (!transport?.write || !this.writable(method))
      throw commandNotSent("Host writes unavailable");
    const context = this.#commandContext(projectId);
    try {
      const value = await transport.write(method, params, context, commandId);
      if (!record(value)) throw new Error("Invalid Host command result");
      return { ...value, commandId };
    } catch (error) {
      if (method === "session.create" && record(error) && error.submissionUnknown === false)
        throw error;
      if (record(error) && typeof error.code === "string") {
        if (method !== "turn.stop") throw error;
        const uncertain = submissionFlag(error);
        if (!uncertain && error.code === "LOCAL_NOT_SENT")
          throw commandNotSent("Host writes unavailable");
        if (!uncertain && STOP_REJECTIONS.has(error.code))
          return {
            commandId,
            admissionState: "rejected",
            error: {
              code: error.code,
              ...(typeof error.message === "string" ? { message: error.message } : {}),
              ...(typeof error.reason === "string" ? { reason: error.reason } : {}),
            },
          };
      }
      return {
        admissionState: "unknown",
        commandId,
        transportError: error instanceof Error ? error.message : String(error),
        ...(record(error) && typeof error.clientCode === "string"
          ? { clientCode: error.clientCode }
          : {}),
      };
    }
  }
  /** 只读的写前查询（review.read、task.read、project.models 等），不带 commandId。 */
  async query(method: string, projectId: string, params: JsonObject) {
    const transport = this.#transport;
    if (!transport?.write || !this.writable(method)) throw new Error("Host writes unavailable");
    return transport.write(
      method,
      params,
      ["project.models", "project.activate"].includes(method) ||
        (method === "command.read" &&
          this.#state.connection === "ready" &&
          this.#state.identity.deferredSendV1)
        ? { projectId }
        : this.#commandContext(projectId),
    );
  }
  async attachment(projectId: string, threadId: string, uri: string): Promise<MediaBytes> {
    const transport = this.#transport;
    const state = this.#state;
    const context = this.#commandContext(projectId);
    const request = this.#mediaQueue.then(async () => {
      if (!transport?.write || state.connection !== "ready" || !this.writable("attachment.read"))
        throw new Error("Attachment read unavailable");
      const current = () => {
        const active = this.#commandContext(projectId);
        const connection = this.#state;
        if (
          transport !== this.#transport ||
          active.serviceGeneration !== context.serviceGeneration ||
          connection.connection !== "ready" ||
          connection.identity.connectionId !== state.identity.connectionId ||
          connection.identity.gatewayGeneration !== state.identity.gatewayGeneration
        )
          throw new Error("Attachment identity changed");
      };
      const parts: Uint8Array[] = [];
      let offset = 0;
      let total: number | undefined;
      let mime: string | undefined;
      const chunkSize = 256 * 1024;
      do {
        current();
        const value = await transport.write("attachment.read", { threadId, uri, offset }, context);
        current();
        if (
          !record(value) ||
          value.projectId !== projectId ||
          value.threadId !== threadId ||
          value.uri !== uri ||
          value.serviceGeneration !== context.serviceGeneration ||
          value.offset !== offset ||
          typeof value.totalBytes !== "number" ||
          !Number.isSafeInteger(value.totalBytes) ||
          value.totalBytes < 0 ||
          value.totalBytes > 16 * 1024 * 1024 ||
          typeof value.mimeType !== "string" ||
          !value.mimeType ||
          typeof value.base64 !== "string" ||
          value.base64.length > Math.ceil(chunkSize / 3) * 4 ||
          (total !== undefined && (value.totalBytes !== total || value.mimeType !== mime))
        )
          throw new Error("Invalid attachment chunk");
        total = value.totalBytes;
        mime = value.mimeType;
        const bytes = Uint8Array.from(atob(value.base64), (char) => char.charCodeAt(0));
        const end = offset + bytes.length;
        if (
          bytes.length !== Math.min(chunkSize, total - offset) ||
          value.nextOffset !== (end < total ? end : null)
        )
          throw new Error("Invalid attachment range");
        parts.push(bytes);
        offset = end;
      } while (offset < total);
      return { mime, bytes: joinChunks(parts, total) };
    });
    this.#mediaQueue = request.then(
      () => {},
      () => {},
    );
    return request;
  }
  /**
   * 附件分块交给 Host，再由 Host 存进 Core；返回 areal://blob/ 引用。
   * Host 校验重发块与已收内容一致，所以传输失败时同一块可以原样重发一次。
   */
  async upload(
    projectId: string,
    threadId: string,
    bytes: Uint8Array,
    mimeType: string,
    uploadId: string = crypto.randomUUID(),
  ): Promise<{ uri: string; mimeType: string; sizeBytes: number }> {
    const state = this.#state;
    const transport = this.#transport;
    if (state.connection !== "ready" || !transport?.write || !this.writable("attachment.upload"))
      throw new Error("Host writes unavailable");
    const epoch = this.#epoch;
    const {
      hostId,
      hostGeneration,
      connectionId,
      gatewayGeneration,
      writeLimits: limits,
    } = state.identity;
    const context = this.#commandContext(projectId);
    const sameConnection = () => {
      const connection = this.#state;
      return (
        epoch === this.#epoch &&
        transport === this.#transport &&
        connection.connection === "ready" &&
        connection.identity.hostId === hostId &&
        connection.identity.hostGeneration === hostGeneration &&
        connection.identity.connectionId === connectionId &&
        connection.identity.gatewayGeneration === gatewayGeneration
      );
    };
    const current = (allowTransientUnavailable = false) => {
      if (!sameConnection()) return false;
      const project = previous(this.#reads.shell)?.snapshot.projects.find(
        (p) => p.projectId === projectId,
      );
      if (!project) return false;
      if (project.state === "ready") return project.serviceGeneration === context.serviceGeneration;
      // shell 瞬态探测未完成时会暂时发布 unavailable 并隐藏 serviceGeneration；
      // 已发往原连接末块的重查与成功回执由 Host 按原 context.serviceGeneration 权威核实。
      return (
        allowTransientUnavailable &&
        project.state === "unavailable" &&
        (!project.serviceGeneration || project.serviceGeneration === context.serviceGeneration)
      );
    };
    const originalUploadId = uploadId.toLowerCase();
    const chunk = limits?.uploadChunkBytes ?? 256 * 1024;
    if (!Number.isSafeInteger(chunk) || chunk <= 0) throw new Error("Invalid Host upload limit");
    if (bytes.length === 0)
      throw Object.assign(new Error("Empty attachment"), { code: "ATTACHMENT_UNSUPPORTED" });
    if (bytes.length > (limits?.uploadBytes ?? 16 * 1024 * 1024))
      throw Object.assign(new Error("Attachment too large"), { code: "LIMIT_EXCEEDED" });
    for (let offset = 0; ; offset += chunk) {
      const part = bytes.subarray(offset, offset + chunk);
      let binary = "";
      for (let at = 0; at < part.length; at += 0x8000)
        binary += String.fromCharCode(...part.subarray(at, at + 0x8000));
      const params = {
        threadId,
        uploadId: originalUploadId,
        mimeType,
        sizeBytes: bytes.length,
        offset,
        base64: btoa(binary),
      };
      const end = offset + part.length;
      const final = end === bytes.length;
      let pendingFinal = false;
      let value: unknown;
      for (let attempt = 0; ; attempt++) {
        if (!current(pendingFinal))
          throw uploadFailure(new Error("Attachment upload identity changed"), pendingFinal);
        try {
          value = await transport.write("attachment.upload", params, context);
          break;
        } catch (error) {
          const code = record(error) && typeof error.code === "string" ? error.code : undefined;
          // Host 的未决标记属于原上传；传输超时只涉及当前块，不能把未发末块的前缀当成已提交。
          const chunkTransportError =
            !code ||
            code === "TIMEOUT" ||
            code === "REQUEST_TIMEOUT" ||
            code === "CONNECTION_CLOSED";
          const recoverOriginalReceipt = final && code === "CORE_UNAVAILABLE";
          if (
            code === "SUBMISSION_UNKNOWN" ||
            (!chunkTransportError && !recoverOriginalReceipt && hasUnknownSubmission(error))
          )
            throw uploadFailure(error, true);
          if (hasDefiniteSubmission(error)) throw uploadFailure(error, pendingFinal);
          if (code && UPLOAD_REJECTIONS.has(code)) throw uploadFailure(error, pendingFinal);
          // 代际或授权可能在 Core 落盘后才失效；不可把交付失败当作拒绝，也不向新授权重发。
          if (!chunkTransportError && !recoverOriginalReceipt) throw uploadFailure(error, final);
          // 已派发的末块只能靠原连接的成功回执结算，重试本身的拒绝不能推翻第一次提交。
          pendingFinal = final;
          if (attempt === 1) throw uploadFailure(error, pendingFinal);
        }
      }
      if (!current(final))
        throw uploadFailure(new Error("Attachment upload identity changed"), final);
      if (!record(value) || value.uploadId !== originalUploadId || value.receivedBytes !== end)
        throw uploadFailure(new Error("Invalid Host upload result"), final);
      const attachment = value.attachment;
      if (final) {
        if (
          !record(attachment) ||
          typeof attachment.uri !== "string" ||
          !/^areal:\/\/blob\/[0-9a-f]{64}$/.test(attachment.uri) ||
          typeof attachment.mimeType !== "string" ||
          !attachment.mimeType ||
          attachment.sizeBytes !== bytes.length
        )
          throw uploadFailure(new Error("Invalid Host upload result"), true);
        return {
          uri: attachment.uri,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
        };
      }
      if (attachment !== undefined) throw new Error("Invalid Host upload result");
    }
  }
  /** 跨项目的工作台方法（由 Host 转给工作台服务），不带项目上下文；写方法使用原 commandId 查询回执。 */
  async workbench(method: string, params: JsonObject = {}, commandId?: string) {
    const transport = this.#transport;
    if (!transport?.write || !this.writable(method)) throw new Error("Host writes unavailable");
    const capability = method === "desktop.command" ? String(params.command) : method;
    const request = Symbol();
    this.#capabilityRequests.set(capability, request);
    const report = (unavailable: boolean) => {
      if (
        this.#capabilityRequests.get(capability) !== request ||
        this.#state.connection !== "ready" ||
        this.#closed
      )
        return;
      if (unavailable) this.#unavailable.add(capability);
      else this.#unavailable.delete(capability);
      const degraded = this.#unavailable.size > 0;
      if (Boolean(this.#degradedStatus) === degraded) return;
      this.#degradedStatus = degraded ? { ...this.#state, degraded: true } : undefined;
      for (const listener of this.#listeners) listener();
    };
    try {
      const result = await transport.write(method, params, null, commandId);
      report(false);
      return result;
    } catch (error) {
      if (record(error) && error.code === "CAPABILITY_UNAVAILABLE") report(true);
      throw error;
    } finally {
      if (this.#capabilityRequests.get(capability) === request)
        this.#capabilityRequests.delete(capability);
    }
  }
  commandStatus(projectId: string, commandId: string) {
    return this.query("command.read", projectId, { commandId });
  }
  /** 创建回执之后重读目录，使新执行项目与会话立即进入同一投影；被并发刷新取代或未连接时返回 null。 */
  refreshShell(): Promise<ShellRead | null> {
    return this.#subscribeShell(true);
  }
  #sessionOpenMode(project: ShellProject | undefined, target: SessionTarget): SessionOpenMode {
    if (this.#state.connection !== "ready" || target.mode === "live") return "live";
    const cloud = isCloudProject(project, target.projectId);
    if (this.#state.identity.sessionOpenAuto && (target.mode === "auto" || cloud)) return "auto";
    if (
      !cloud &&
      target.persisted &&
      project?.state !== "ready" &&
      this.#state.identity.persistedHistory
    )
      return "persisted";
    return "live";
  }
  #matchesSession(target: SessionTarget, mode: SessionOpenMode, generation?: string) {
    const session = this.#reads.session;
    if (session.state !== "fresh" || this.#state.connection !== "ready") return false;
    const { value } = session;
    return (
      value.projectId === target.projectId &&
      value.threadId === target.threadId &&
      value.connectionId === this.#state.identity.connectionId &&
      value.gatewayGeneration === this.#state.identity.gatewayGeneration &&
      (mode === "auto" ||
        (mode === "persisted"
          ? value.access?.kind === "persisted"
          : value.access === undefined && value.serviceGeneration === generation))
    );
  }
  #clearSessionRetry() {
    clearTimeout(this.#sessionRetry?.timer);
    this.#sessionRetry = undefined;
  }
  recoveringSession(error: unknown) {
    return !!this.#sessionRetry && this.#sessionRetry.error === error;
  }
  shouldCancelSessionRecovery(next?: SessionTarget) {
    if (
      next &&
      next.projectId === this.#target?.projectId &&
      next.threadId === this.#target.threadId
    )
      return false;
    return !!this.#sessionRetry || (!!this.#opening && this.#reads.session.state !== "fresh");
  }
  async selectSession(
    target: (SessionTarget & { reconnect?: boolean; holdPrevious?: boolean }) | null,
  ) {
    // 读取方式服从当前项目所有者；Core 已运行时不能再争用其 Store 锁。
    const project = previous(this.#reads.shell)?.snapshot.projects.find(
      (value) => value.projectId === target?.projectId,
    );
    const timing = target ? sessionLoadTiming(target.threadId) : undefined;
    // reconnect 与 holdPrevious 是一次性用户动作，绝不常驻在 #target 上。
    const reconnect = target?.reconnect === true;
    const holdPrevious = target?.holdPrevious === true;
    const normalizedTarget = target
      ? {
          projectId: target.projectId,
          threadId: target.threadId,
          ...(target.persisted ? { persisted: true } : {}),
          ...(target.mode ? { mode: target.mode } : {}),
        }
      : undefined;
    if (
      normalizedTarget &&
      normalizedTarget.projectId === this.#target?.projectId &&
      normalizedTarget.threadId === this.#target.threadId
    ) {
      if (normalizedTarget.persisted && !this.#target.persisted)
        this.#target = { ...this.#target, persisted: true };
      if (normalizedTarget.mode) this.#target = { ...this.#target, mode: normalizedTarget.mode };
      // 提交前省略 mode 的读取也需要就绪项目的实时基线，不能继承导航的 auto 回退。
      const request = !reconnect && project?.state === "ready" ? normalizedTarget : this.#target;
      if (
        !reconnect &&
        this.#matchesSession(
          request,
          this.#sessionOpenMode(project, request),
          project?.serviceGeneration,
        )
      ) {
        timing?.mark("cache", true);
        return;
      }
      return this.#openSession(reconnect, request);
    }
    this.#retainSession();
    this.#clearSessionRetry();
    this.#target = normalizedTarget;
    ++this.#selection;
    const userSelection = ++this.#userSelection;
    const heldPrevious = holdPrevious ? previous(this.#reads.session) : undefined;
    const old = this.#reads.session.state === "fresh" ? this.#reads.session.value : undefined;
    if (old && this.#transport)
      void this.#transport
        .request("subscription.close", { subscriptionId: old.subscriptionId }, old)
        .catch(() => {});
    this.#pruneSessionCache();
    const cached = normalizedTarget
      ? this.#peekCachedSession(project, normalizedTarget)
      : undefined;
    timing?.mark("cache", !!cached);
    this.#publishReads({
      ...this.#reads,
      sessionTarget: normalizedTarget
        ? { ...normalizedTarget, serviceGeneration: project?.serviceGeneration }
        : undefined,
      session: cached
        ? { state: "stale", value: cached }
        : heldPrevious
          ? { state: "loading", previous: heldPrevious }
          : { state: "loading" },
    });
    if (
      normalizedTarget &&
      !cached &&
      !isCloudProject(project, normalizedTarget.projectId) &&
      this.options.cache?.loadSession
    ) {
      const loadTarget = normalizedTarget;
      const loadEpoch = this.#epoch;
      const hostId = this.#state.connection === "ready" ? this.#state.identity.hostId : undefined;
      void Promise.resolve(
        this.options.cache.loadSession({
          ...(hostId ? { hostId } : {}),
          projectId: normalizedTarget.projectId,
          threadId: normalizedTarget.threadId,
        }),
      )
        .then((persistedSession) => {
          // 仅在仍处于 loading 态且归属当前 userSelection 与 epoch 时回填，
          // 既不被 #readSession 自增 #selection 误伤，也绝不覆盖 Host 已返回的 fresh 结果或权威错误。
          if (
            this.#closed ||
            this.#userSelection !== userSelection ||
            this.#epoch !== loadEpoch ||
            this.#target !== loadTarget ||
            !persistedSession ||
            persistedSession.projectId !== loadTarget.projectId ||
            persistedSession.threadId !== loadTarget.threadId ||
            this.#reads.session.state !== "loading"
          )
            return;
          const sanitized = sanitizeSessionDisplay(persistedSession);
          this.#publishReads({
            ...this.#reads,
            session: { state: "stale", value: sanitized },
          });
        })
        .catch(() => {});
    }
    if (normalizedTarget && this.#transport) await this.#openSession(reconnect);
  }
  async #openSession(reconnect = false, target = this.#target, attempt = 0): Promise<void> {
    if (!target) return;
    const startEpoch = this.#epoch;
    const startUserSelection = this.#userSelection;
    const sameVisit = () =>
      this.#epoch === startEpoch && this.#userSelection === startUserSelection;
    const project = previous(this.#reads.shell)?.snapshot.projects.find(
      (value) => value.projectId === target.projectId,
    );
    const mode = this.#sessionOpenMode(project, target);
    const generation = mode === "live" ? project?.serviceGeneration : undefined;
    let opening = this.#opening;
    // #selection 在换连接、切换会话和实际发起读取时递增。auto 不绑定目录代次，
    // 与 live 交错时先等在途请求，只有结果满足调用方要求才能共用。
    if (
      reconnect ||
      // 发布失败时可能同步收到目录更新，此时原请求已失败，尚未从 #opening 移除。
      attempt > 0 ||
      !opening ||
      opening.selection !== this.#selection ||
      (opening.mode === mode
        ? opening.generation !== generation
        : opening.mode === "persisted" || mode === "persisted")
    ) {
      const previousOpening = opening;
      const promise = this.#readSession(reconnect, target, attempt);
      opening = { mode, generation, selection: this.#selection, promise };
      // 后继可能先于旧请求的取消响应结算，保留其结果供同一次选择中的等待者核对。
      if (previousOpening) previousOpening.successor = opening;
      this.#opening = opening;
    }
    while (sameVisit()) {
      try {
        await opening.promise;
      } catch (error) {
        // 固定代次的失败不代表 auto 无法找到新代次，反向也不能用 auto 的失败代替实时读取。
        if (
          !sameVisit() ||
          opening.mode === mode ||
          mode === "persisted" ||
          opening.mode === "persisted"
        )
          throw error;
      } finally {
        if (this.#opening === opening) this.#opening = undefined;
      }
      if (!sameVisit()) return;
      // 同一次选择中的强制重连或持久化升级可以接管读取，离开再回来属于另一次选择。
      if (opening.successor) {
        opening = opening.successor;
        continue;
      }
      if (mode === "persisted" || (mode === "auto" && opening.mode === mode)) return;
      if (this.#matchesSession(target, mode, generation)) return;
      if (mode === "live" && opening.mode === "live")
        throw Object.assign(new Error("Live session baseline changed"), {
          code: "RESYNC_REQUIRED",
        });
      return this.#openSession(false, target);
    }
  }
  async #readSession(reconnect = false, target = this.#target, attempt = 0): Promise<void> {
    if (!attempt) this.#clearSessionRetry();
    const transport = this.#transport,
      selection = ++this.#selection;
    if (!transport || !target) return;
    const timing = sessionLoadTiming(target.threadId);
    const shell = previous(this.#reads.shell);
    const project = shell?.snapshot.projects.find((p) => p.projectId === target.projectId);
    const cloudTarget = isCloudProject(project, target.projectId);
    const mode = this.#sessionOpenMode(project, target);
    const autoOpen = mode === "auto";
    const persisted = mode === "persisted";
    const previousSession = previous(this.#reads.session);
    const samePreviousTarget =
      previousSession?.projectId === target.projectId &&
      previousSession?.threadId === target.threadId;
    this.#publishReads({
      ...this.#reads,
      sessionTarget: { ...target, serviceGeneration: project?.serviceGeneration },
      // 后台重读期间保留失败屏障，只有新基线通过校验后才恢复。
      session: attempt
        ? this.#reads.session
        : previousSession
          ? samePreviousTarget
            ? { state: "stale", value: previousSession }
            : { state: "loading", previous: previousSession }
          : { state: "loading" },
    });
    const staleForCurrentTarget = (failure: ReadFailure): Fresh<SessionRead> => {
      // 当 Host 权威报告历史源已不存在/不可用/归属不匹配时，无论缓存先到还是后到都必须清除旧正文并淘汰缓存；
      // 瞬时故障（如 CORE_UNAVAILABLE / RESOURCE_BUSY / 断线）仍保留 stale 预览。
      if (isAuthoritativeSessionUnavailable(failure.code)) {
        this.#evictCachedSession(target);
        return stale<SessionRead>({ state: "unavailable" }, failure);
      }
      const latestPrevious = previous(this.#reads.session);
      const matchesTarget =
        latestPrevious?.projectId === target.projectId &&
        latestPrevious?.threadId === target.threadId;
      return stale<SessionRead>(
        matchesTarget ? this.#reads.session : { state: "unavailable" },
        failure,
      );
    };
    if (
      !autoOpen &&
      (!project || (!persisted && (!project.serviceGeneration || project.state !== "ready")))
    ) {
      this.#publishReads({
        ...this.#reads,
        session: staleForCurrentTarget({
          message: "Project Core unavailable",
          code: "CORE_UNAVAILABLE",
          stage: "client_precheck",
          retryable: true,
        }),
      });
      throw Object.assign(new Error("Project Core unavailable"), {
        code: "CORE_UNAVAILABLE",
        stage: "client_precheck",
        retryable: true,
      });
    }
    const context = {
      projectId: target.projectId,
      ...(project?.serviceGeneration ? { serviceGeneration: project.serviceGeneration } : {}),
    };
    const openParams: LoopbackSessionOpenParams | ConversationOpenParams = autoOpen
      ? {
          threadId: target.threadId,
          view: "conversation",
          mode: "auto",
          ...(reconnect ? { reconnect: true } : {}),
        }
      : { threadId: target.threadId, view: "conversation" };
    try {
      timing?.mark("request");
      const value = await transport.request(
        persisted ? "session.openPersisted" : "session.open",
        openParams,
        context,
      );
      timing?.mark("response");
      if (selection !== this.#selection || transport !== this.#transport) {
        if (identity(value))
          void transport
            .request("subscription.close", { subscriptionId: value.subscriptionId }, context)
            .catch(() => {});
        return;
      }
      const validPersistedAccess =
        record(value) &&
        record(value.access) &&
        value.access.kind === "persisted" &&
        value.access.readOnly === true &&
        typeof value.access.snapshotId === "string";
      const accessValid = autoOpen
        ? record(value) && (value.access === undefined || validPersistedAccess)
        : persisted
          ? validPersistedAccess
          : record(value) && value.access === undefined;
      if (
        !identity(value) ||
        value.sequence !== 0 ||
        value.projectId !== target.projectId ||
        value.threadId !== target.threadId ||
        typeof value.serviceGeneration !== "string" ||
        !value.serviceGeneration ||
        (!autoOpen &&
          context.serviceGeneration !== undefined &&
          value.serviceGeneration !== context.serviceGeneration) ||
        !accessValid ||
        value.view !== "conversation" ||
        !record(value.snapshot) ||
        this.#state.connection !== "ready" ||
        value.connectionId !== this.#state.identity.connectionId ||
        value.gatewayGeneration !== this.#state.identity.gatewayGeneration
      )
        throw new Error("Invalid conversation baseline");
      const session: SessionRead = {
        ...value,
        projectId: target.projectId,
        serviceGeneration: value.serviceGeneration as string,
        threadId: target.threadId,
        view: "conversation",
        snapshot: value.snapshot,
      };
      this.#clearSessionRetry();
      timing?.mark("baseline");
      this.#publishReads({
        ...this.#reads,
        sessionTarget: { ...target, serviceGeneration: session.serviceGeneration },
        session: { state: "fresh", value: session },
      });
      this.#cacheDisplaySession(session, true);
    } catch (error) {
      // 已被换代或取消的读取不能把旧连接的失败交给当前对话。
      if (selection !== this.#selection || transport !== this.#transport) return;
      if (record(error) && error.clientCode === "DISCONNECTED") {
        // 只重建读取订阅。写命令仍通过原 commandId 核对。
        void this.retry();
        return;
      }
      if (persisted && selection === this.#selection) {
        const latest = previous(this.#reads.shell)?.snapshot.projects.find(
          (value) => value.projectId === target.projectId,
        );
        if (
          latest?.state === "ready" &&
          latest.serviceGeneration &&
          this.#target?.projectId === target.projectId &&
          this.#target?.threadId === target.threadId
        ) {
          this.#target.persisted = false;
          return this.#readSession();
        }
        const failure = readFailure(error);
        if (
          latest?.state === "starting" &&
          !isAuthoritativeSessionUnavailable(failure.code) &&
          previousSession?.projectId === target.projectId &&
          previousSession?.threadId === target.threadId
        ) {
          this.#publishReads({
            ...this.#reads,
            session: { state: "stale", value: previousSession },
          });
          return;
        }
      }
      if (
        !persisted &&
        !cloudTarget &&
        selection === this.#selection &&
        this.#state.connection === "ready" &&
        this.#state.identity.persistedHistory === true &&
        previousSession?.projectId === target.projectId &&
        previousSession?.threadId === target.threadId &&
        record(error) &&
        (error.code === "RESYNC_REQUIRED" ||
          error.code === "CORE_UNAVAILABLE" ||
          error.code === "scheduleHostUnavailable" ||
          error.code === "CORE_CONNECTION_TIMEOUT")
      ) {
        // 本地 Core 休眠时若 session.invalidated 先于 shell.updated 到达，先刷新目录核对真实项目状态，
        // 避免在 stopping/stopped 过渡期向界面闪现临时错误。
        const currentState = previous(this.#reads.shell)?.snapshot.projects.find(
          (value) => value.projectId === target.projectId,
        )?.state;
        if (currentState === "ready") {
          try {
            await this.#subscribeShell(true);
          } catch {
            // 目录刷新失败时交由后续常规错误处理。
          }
        }
        if (selection !== this.#selection || transport !== this.#transport) return;
        const latest = previous(this.#reads.shell)?.snapshot.projects.find(
          (value) => value.projectId === target.projectId,
        );
        if (latest?.state === "stopping") {
          this.#publishReads({
            ...this.#reads,
            session: { state: "stale", value: previousSession },
          });
          return;
        }
        if (
          latest?.state === "stopped" &&
          this.#target?.projectId === target.projectId &&
          this.#target?.threadId === target.threadId
        ) {
          this.#target = { ...this.#target, persisted: true };
          return this.#readSession();
        }
      }
      const failure = readFailure(error);
      const latest = previous(this.#reads.shell)?.snapshot.projects.find(
        (value) => value.projectId === target.projectId,
      );
      if (
        !persisted &&
        !cloudTarget &&
        latest?.state === "ready" &&
        latest.serviceGeneration === project?.serviceGeneration &&
        !(record(error) && (error.submissionUnknown || error.outcome)) &&
        failure.retryable !== false &&
        [
          "RESOURCE_BUSY",
          "TIMEOUT",
          "REQUEST_TIMEOUT",
          "CORE_CONNECTION_TIMEOUT",
          "CORE_UNAVAILABLE",
          "RESYNC_REQUIRED",
          "scheduleHostUnavailable",
        ].includes(failure.code ?? "") &&
        !latest.summaries.items.some(
          (item) => item.id === target.threadId && item.desktop?.archived,
        )
      ) {
        // 选择序号在切换会话、换连接及每次新读取时递增。恢复只重订阅，绝不重放调用方。
        if (attempt < 3) {
          const retry: SessionRetry = { error };
          this.#sessionRetry = retry;
          retry.resume = () => {
            if (selection !== this.#selection || transport !== this.#transport || !retry.resume)
              return;
            clearTimeout(retry.timer);
            retry.resume = undefined;
            void this.#openSession(false, target, attempt + 1).catch(() => {
              if (this.#sessionRetry === retry) this.#clearSessionRetry();
            });
          };
          retry.timer = setTimeout(retry.resume, 250 * 2 ** attempt);
        }
      }
      this.#publishReads({
        ...this.#reads,
        session: staleForCurrentTarget(failure),
      });
      throw error;
    }
  }
  async history(
    options: {
      view: "own" | "inherited" | "reference";
      cursor?: string;
      maxBytes?: number;
    },
    target?: { projectId: string; threadId: string },
  ) {
    const state = target
        ? this.#watched.view.get(`${target.projectId}:${target.threadId}`)
        : this.#reads.session,
      transport = this.#transport,
      selection = this.#selection;
    if (state?.state !== "fresh" || !transport) throw new Error("Conversation unavailable");
    const owner = state.value;
    const result = await transport.request(
      "session.history",
      {
        threadId: owner.threadId,
        subscriptionId: owner.subscriptionId,
        ...options,
      } satisfies ConversationHistoryParams,
      owner,
    );
    const current = target
      ? this.#watched.view.get(`${target.projectId}:${target.threadId}`)
      : this.#reads.session;
    if (
      transport !== this.#transport ||
      (!target && selection !== this.#selection) ||
      current?.state !== "fresh" ||
      current.value.subscriptionId !== owner.subscriptionId
    )
      throw new Error("History read cancelled");
    if (
      !identity(result) ||
      [
        "connectionId",
        "gatewayGeneration",
        "subscriptionId",
        "projectId",
        "serviceGeneration",
        "threadId",
      ].some((key) => result[key] !== owner[key as keyof SessionRead]) ||
      !record(result.page) ||
      result.view !== "conversation" ||
      result.sequence < owner.sequence
    )
      throw new Error("History identity changed");
    return result.page;
  }
  media(
    source: MediaSource,
    signal?: AbortSignal,
    target?: { projectId: string; threadId: string },
  ): Promise<MediaBytes> {
    if (!/^areal:\/\/blob\/[a-f0-9]{64}$/.test(source.uri))
      return Promise.reject(new Error("Conversation media unavailable"));
    const selection = this.#selection;
    const key = target && `${target.projectId}:${target.threadId}`;
    const observed = () => (key ? this.#watched.view.get(key) : this.#reads.session);
    const initial = observed();
    const request = this.#mediaQueue.then(() => {
      if (signal?.aborted || (!key && selection !== this.#selection))
        throw new DOMException("Media read cancelled", "AbortError");
      if (initial?.state !== "fresh") throw new Error("Conversation unavailable");
      return this.#readMedia(source, initial.value, observed, signal);
    });
    this.#mediaQueue = request.then(
      () => {},
      () => {},
    );
    return request;
  }
  async #readMedia(
    source: MediaSource,
    owner: SessionRead,
    observed: () => Fresh<SessionRead> | undefined,
    signal?: AbortSignal,
  ): Promise<MediaBytes> {
    const transport = this.#transport;
    if (!transport) throw new Error("Conversation unavailable");
    const parts: Uint8Array[] = [];
    let offset = 0,
      totalBytes: number | undefined,
      mime: string | undefined;
    const current = () => {
      const state = observed();
      if (
        signal?.aborted ||
        transport !== this.#transport ||
        state?.state !== "fresh" ||
        state.value.subscriptionId !== owner.subscriptionId ||
        state.value.connectionId !== owner.connectionId
      )
        throw new DOMException("Media read cancelled", "AbortError");
    };
    do {
      current();
      const value = await transport.request(
        "artifact.read",
        {
          view: "conversation",
          threadId: owner.threadId,
          subscriptionId: owner.subscriptionId,
          serviceGeneration: owner.serviceGeneration,
          ...source,
          offset,
          length: 65536,
        } satisfies ConversationMediaParams,
        owner,
      );
      current();
      const chunk = mediaChunk(value, owner, source, offset, totalBytes, mime);
      ({ totalBytes, mime } = chunk);
      parts.push(chunk.bytes);
      offset += chunk.bytes.length;
    } while (offset < totalBytes);
    return { mime: mime!, bytes: joinChunks(parts, totalBytes!) };
  }
  #deferredListeners = new Set<(value: unknown) => void>();
  deferredCommands() {
    const state = this.#state;
    if (
      state.connection !== "ready" ||
      !state.identity.deferredSendV1 ||
      !["session.sendDeferred", "command.read", "command.cancel"].every((method) =>
        this.writable(method),
      )
    )
      return;
    const { hostId, connectionId } = state.identity;
    return deferredCommands(
      hostId,
      (method, params, context, commandId) => {
        const current = this.#state;
        if (
          current.connection !== "ready" ||
          current.identity.hostId !== hostId ||
          !current.identity.deferredSendV1 ||
          !this.writable(method) ||
          !this.#transport?.write ||
          (method === "session.sendDeferred" && current.identity.connectionId !== connectionId)
        )
          throw Object.assign(commandNotSent("Host writes unavailable"), {
            submissionUnknown: false,
          });
        return this.#transport.write(method, params, context, commandId);
      },
      (listener) => {
        const originalHost = (value: unknown) => {
          if (this.#state.connection === "ready" && this.#state.identity.hostId === hostId)
            listener(value);
        };
        this.#deferredListeners.add(originalHost);
        return () => {
          this.#deferredListeners.delete(originalHost);
        };
      },
      submissionFlag,
      () =>
        this.#state.connection === "ready" &&
        this.#state.identity.connectionId === connectionId &&
        this.#state.identity.hostId === hostId,
    );
  }
  #onEvent(event: unknown) {
    if (
      record(event) &&
      event.event === "command.updated" &&
      this.#state.connection === "ready" &&
      this.#state.identity.deferredSendV1
    ) {
      for (const listener of this.#deferredListeners) listener(event.receipt);
      return;
    }
    if (record(event) && event.event === "schedules.changed") {
      for (const listener of this.#scheduleListeners) listener(event);
      return;
    }
    if (record(event) && event.event === "bots.event") {
      const state = this.#state;
      if (
        this.#closed ||
        state.connection !== "ready" ||
        event.connectionId !== state.identity.connectionId ||
        event.gatewayGeneration !== state.identity.gatewayGeneration ||
        !record(event.notification)
      )
        return;
      const botEvent = {
        event: "bots.event",
        connectionId: state.identity.connectionId,
        gatewayGeneration: state.identity.gatewayGeneration,
        notification: event.notification,
      };
      for (const listener of this.#botListeners) listener(botEvent);
      return;
    }
    if (!identity(event)) return;
    const shell = this.#reads.shell;
    if (
      (event.event === "shell.updated" || event.event === "shell.invalidated") &&
      shell.state === "fresh"
    ) {
      const current = shell.value;
      if (
        ["connectionId", "gatewayGeneration", "subscriptionId"].some(
          (key) => event[key] !== current[key as keyof ShellRead],
        ) ||
        event.sequence <= current.sequence
      )
        return;
      if (event.sequence !== current.sequence + 1 || event.event === "shell.invalidated") {
        void this.#subscribeShell().catch(() => this.retry());
        return;
      }
      try {
        this.#acceptShell({
          ...current,
          sequence: event.sequence,
          snapshot: applyShellDelta(current.snapshot, event.delta),
        });
      } catch {
        void this.#subscribeShell().catch(() => this.retry());
      }
      return;
    }
    if (String(event.event).startsWith("session.") && this.#watched.accept(event)) return;
    const session = this.#reads.session;
    if (!String(event.event).startsWith("session.")) return;
    // Host 先推送 shell.updated 再推送 session.invalidated：当目录更新先把 Cloud 会话标成 stale 后，
    // 紧随而至的同订阅 session.invalidated 应把结构化失败详情挂到该 stale Cloud 会话上；
    // 本地项目处于 stopping -> persisted 静默休眠过渡期时不得附加错误，避免闪现红条。
    if (session.state === "stale" && event.event === "session.invalidated") {
      const current = session.value;
      const staleProject = previous(this.#reads.shell)?.snapshot.projects.find(
        (project) => project.projectId === current.projectId,
      );
      if (
        isCloudProject(staleProject, current.projectId) &&
        [
          "connectionId",
          "gatewayGeneration",
          "subscriptionId",
          "projectId",
          "serviceGeneration",
          "threadId",
        ].every((key) => event[key] === current[key as keyof SessionRead]) &&
        event.sequence > current.sequence &&
        record(event.error)
      ) {
        this.#publishReads({
          ...this.#reads,
          session: stale(session, readFailure(event.error)),
        });
      }
      return;
    }
    if (session.state !== "fresh") return;
    const current = session.value;
    if (
      [
        "connectionId",
        "gatewayGeneration",
        "subscriptionId",
        "projectId",
        "serviceGeneration",
        "threadId",
      ].some((key) => event[key] !== current[key as keyof SessionRead]) ||
      event.sequence <= current.sequence
    )
      return;
    if (
      event.sequence !== current.sequence + 1 ||
      event.view !== "conversation" ||
      event.event === "session.invalidated"
    ) {
      if (current.access?.kind === "persisted" && event.event === "session.invalidated") {
        const currentProject = previous(this.#reads.shell)?.snapshot.projects.find(
          (value) => value.projectId === current.projectId,
        );
        if (currentProject?.state === "starting") {
          this.#publishReads({ ...this.#reads, session: stale(session) });
          return;
        }
        if (
          currentProject?.state === "ready" &&
          this.#target?.projectId === current.projectId &&
          this.#target?.persisted === true
        ) {
          this.#target.persisted = false;
        }
      }
      const selectedProject = previous(this.#reads.shell)?.snapshot.projects.find(
        (project) => project.projectId === (this.#target?.projectId ?? current.projectId),
      );
      const cloudTarget = isCloudProject(
        selectedProject,
        this.#target?.projectId ?? current.projectId,
      );
      const deterministicInvalidation =
        event.event === "session.invalidated" &&
        record(event.error) &&
        (event.error.code === "HISTORY_BUDGET_TOO_SMALL" ||
          event.error.code === "RESPONSE_TOO_LARGE");
      const invalidationFailure =
        (cloudTarget || deterministicInvalidation) &&
        event.event === "session.invalidated" &&
        record(event.error)
          ? readFailure(event.error)
          : undefined;
      this.#publishReads({ ...this.#reads, session: stale(session, invalidationFailure) });
      if (deterministicInvalidation) {
        return;
      }
      if (cloudTarget) {
        // 序号缺口且远端仍在线时重新观察以补齐事件；显式失效（断连/换代）则保留 stale 正文与错误详情，不走本地 openPersisted。
        if (event.event !== "session.invalidated" && selectedProject?.state === "ready") {
          void this.#openSession().catch(() => {});
        }
        return;
      }
      const canReadPersisted =
        this.#state.connection === "ready" && this.#state.identity.persistedHistory === true;
      if (canReadPersisted && this.#target) {
        if (selectedProject?.state === "stopping") return;
        if (selectedProject?.state === "stopped" && !this.#target.persisted) {
          this.#target = { ...this.#target, persisted: true };
        }
      }
      void this.#openSession().catch(() => {});
      return;
    }
    try {
      const nextSession: SessionRead = {
        ...current,
        sequence: event.sequence,
        snapshot: applyConversationPatch(current.snapshot, event.patch),
      };
      this.#publishReads({
        ...this.#reads,
        session: {
          state: "fresh",
          value: nextSession,
        },
      });
      if (this.options.cache?.saveSession) {
        clearTimeout(this.#sessionPersistTimer);
        this.#sessionPersistTimer = setTimeout(() => {
          if (!this.#closed && this.#reads.session.state === "fresh") {
            this.#cacheDisplaySession(this.#reads.session.value, true);
          }
        }, 500);
      }
    } catch {
      this.#publishReads({ ...this.#reads, session: stale(session) });
      void this.#openSession().catch(() => {});
    }
  }
  close() {
    this.#closed = true;
    this.#clearSessionRetry();
    ++this.#epoch;
    ++this.#selection;
    ++this.#shellEpoch;
    clearTimeout(this.#timer);
    clearTimeout(this.#cacheTimer);
    clearTimeout(this.#sessionPersistTimer);
    this.#sessionCache.clear();
    this.#watched.clear();
    this.#abort?.abort();
    this.#transport?.close();
    this.#transport = undefined;
    this.options.events?.removeEventListener("online", this.#wake);
    this.options.events?.removeEventListener("focus", this.#wake);
    this.options.events?.removeEventListener("pageshow", this.#restore);
    this.#listeners.clear();
    this.#readListeners.clear();
  }
}
export { createNoiseReadTransport, remoteCapabilities, remoteReadConnection } from "./noise.js";
export * from "./command.js";
export * from "./sidebar.js";
export * from "./find.js";

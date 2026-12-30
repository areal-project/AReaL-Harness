import { previewReader } from "../features/chat/detailReads";
import { decodeBase64Chunks } from "../features/chat/chatFormat";
import { canDefer, deferredCommands, notSent, parseReceipt } from "./deferred";
import { LOWERCASE_UUID_PATTERN, requireLowerUuid, requireNonEmptyId } from "../shared/commandIdentity";
import { validateSideDesktopCommand } from "../features/side/command";
import { terminalWindow } from "./windowTerminal";
import { nativeGateway, desktopEvents, type HostNotice, type ShellSettings } from "./nativeDesktop";
import { hostRpcError, isPlainRecord, localSettingsError, preDispatchError, settledReceiptError, sentPhase, transportError } from "../shared/hostRpcError";
export { hostRpcError, isNotDispatchedError, preDispatchError, type PreDispatchRejectionError } from "../shared/hostRpcError";
import {
  LoopbackWsTransport,
  type DomainTransport,
  type DomainWireContext,
  type LoopbackDomainActiveSession,
} from "../shared/domainTransport";
import { hostStopMonitor } from "./hostStopMonitor";
import { isOlderManagementHost } from "../shared/managementHost";
import { settingsRoute, type SettingsTransport, type LocalSettingsCall } from "../features/settings/controls/wire";
import { swarmAccess, switchGeneration, type Push, type SwarmTransport } from "../../client-ts/src/swarm/index.ts";
import { continuedTurnId } from "../../client-ts/src/composer-session/receipt.ts";
import { readModelCatalog } from "../../client-ts/src/model-catalog/index.ts";
import {
  Viewport,
  type PendingBrowserCommand,
  type Request,
} from "../features/browser/viewport";
import type {
  RemoteMethodMap,
  RemoteProjectActivateResult,
  RemoteProjectModelsResult,
  RemoteProjectModelsPageResult,
  RemoteCommandResult,
  RemoteTaskQuestionReadResult,
  RemoteSessionSendParams,
  BrowserPage,
  BrowserState,
  BrowserTarget,
  SessionCapabilities,
} from "../../client-ts/generated/host-protocol";
import { validateDesktopCommandReceipt, validateSideCreateReceipt } from "../../client-ts/generated/host-protocol.ts";
import { SessionBridge } from "areal-nsh-native";
import { sessionActions } from "../features/chat/actions";
import { connect } from "websocket";
import type {
  HostThreadResolution,
  OpenSessionResult,
  ReceiptCheckResult,
  ScheduleApi,
  ScheduleEvent,
  ShellFrame,
  ShellHostAdapter,
  SideCapabilities,
  SideCommandParams,
  SidePolicyKind,
  SideRecoverResult,
  SurfaceMintParams,
  SurfaceMintResult,
  SurfaceRedeemParams,
  SurfaceRedeemResult,
  SurfaceRevokeParams,
  SurfaceRevokeResult,
  WorkbenchCommandMethod,
  WorkbenchReadMethod,
  WorkbenchWriteMethod,
  WorkbenchWriteResult,
} from "../features/chat/types";

/**
 * 写路径调用 desktop.command 时强制在派发前保证 request.requestId === commandId：
 * - 缺少 request 对象或 request.requestId 与 commandId 不一致时，在派发前 fail-closed 拒绝（notDispatched=true）；
 * - 若调用方省略 request.requestId，则由适配器确定性注入 commandId。
 */
export function prepareDesktopCommandWriteParams(
  wireParams: Record<string, unknown>,
  commandId: string,
): Record<string, unknown> {
  if (!isPlainRecord(wireParams.request)) {
    throw preDispatchError("desktop.command write requires a request object");
  }
  const existingRequestId = wireParams.request.requestId;
  if (existingRequestId !== undefined) {
    if (typeof existingRequestId !== "string" || existingRequestId !== commandId) {
      throw preDispatchError("desktop.command request.requestId must match commandId");
    }
    return wireParams;
  }
  return {
    ...wireParams,
    request: {
      ...wireParams.request,
      requestId: commandId,
    },
  };
}

function unsentCreation(cause: unknown) {
  const message = cause instanceof Error ? cause.message : "Host unavailable";
  return Object.assign(transportError("HOST_CONNECTION_CLOSED", message, "beforeSend"), {
    submissionUnknown: false, transportError: message,
  });
}

export function interpretDesktopCommandWriteResponse<T = Record<string, unknown>>(
  raw: unknown,
  commandId: string,
  method: WorkbenchWriteMethod,
  preparedParams?: Record<string, unknown>,
): WorkbenchWriteResult<T> {
  if (method === "desktop.command" && preparedParams?.command === "continue") {
    const request = preparedParams.request;
    if (!isPlainRecord(request) || typeof request.threadId !== "string" || typeof request.expectedTurnId !== "string" ||
        !continuedTurnId(raw, commandId, request.threadId, request.expectedTurnId)) {
      throw Object.assign(Error("Invalid continuation receipt"), {
        commandId, method, code: "RECEIPT_RESULT_INVALID", submissionUnknown: true,
      });
    }
    return { commandId, method, admissionState: "accepted", submissionUnknown: false, receipt: raw as T };
  }
  const verified = validateDesktopCommandReceipt<T>(raw, commandId, method, preparedParams);
  return { ...verified, method };
}

function normalizeReconcileTurnStartOutcome(
  raw: unknown,
  requestId: string,
  expectedThreadId: string,
): SideRecoverResult {
  if (!isPlainRecord(raw) || !isPlainRecord(raw.outcomes)) {
    return { confirmed: false };
  }
  const outcome = raw.outcomes[requestId];
  if (!isPlainRecord(outcome)) {
    return { confirmed: false };
  }
  const method = typeof outcome.method === "string" ? outcome.method : undefined;
  if (method && method !== "areal/turn/start" && method !== "turn/start") {
    return { confirmed: false };
  }
  const threadId = typeof outcome.threadId === "string" ? outcome.threadId : undefined;
  if (threadId && threadId !== expectedThreadId) {
    return { confirmed: false };
  }
  const status = typeof outcome.status === "string" ? outcome.status : undefined;
  const accepted = typeof outcome.accepted === "boolean" ? outcome.accepted : undefined;
  if (!status && accepted === undefined) {
    return { confirmed: false };
  }
  const turnId = typeof outcome.turnId === "string" ? outcome.turnId : undefined;
  const message = typeof outcome.message === "string" ? outcome.message : undefined;
  if (status === "failed" || accepted === false) {
    return {
      confirmed: true,
      requestId,
      status: "failed",
      accepted: false,
      ...(threadId ? { threadId } : { threadId: expectedThreadId }),
      ...(message ? { message } : {}),
    };
  }
  return {
    confirmed: true,
    requestId,
    status: status ?? "completed",
    accepted: true,
    threadId: threadId ?? expectedThreadId,
    ...(turnId ? { turnId } : {}),
  };
}

const surfaceMethods = [
  "web.mintSurfaceBootstrap",
  "web.redeemSurfaceBootstrap",
  "web.revokeSurfaceBootstrap",
];

// surface-v1 只用于限域票的子连接。普通连接以 manage 授权后可见的方法为准。
export function unavailableFeatures(
  local: readonly string[] | null | undefined,
  methods: readonly string[],
  manage: boolean,
) {
  const missing: string[] = [];
  // 文件票据未探测本地能力。原生握手返回 null 时，旧 Host 未声明任何能力。
  if (local !== undefined) {
    const capabilities = Array.isArray(local) ? local : [];
    if (!capabilities.includes("nativeDesktopV2")) missing.push("Terminal");
    if (!capabilities.includes("browserNativeV1")) missing.push("Browser");
  }
  if (manage && !surfaceMethods.every((method) => methods.includes(method)))
    missing.push("Management windows");
  return missing;
}

export type LocalTicket = {
  nativeParent?: string;
  localCapabilities?: string[] | null;
  shellSettings?: ShellSettings;
  configurationError?: boolean;
  shutdownBlocked?: boolean;
  restartAvailable?: boolean;
  executableVersion?: string;
  executableDigest?: string;
  packagedDigest?: string;
  ownerKind?: "external_desktop_owner" | "managed_service" | "standalone_or_nsh_owned";
  origin: string;
  websocketUrl: string;
  hostId: string;
  generation: string;
  ticket: string;
  principal: string;
};

// 判断是否需要升级只取决于聊天写入和回执能力。包摘要仅供诊断，可选功能在相应入口说明。
export function chatWriteCapabilities(
  ticket: Pick<LocalTicket, "principal" | "shutdownBlocked">,
  submit: boolean,
  permitted: (method: string) => boolean,
) {
  const writable = !ticket.shutdownBlocked && submit && permitted("command.read");
  const canSend = writable && permitted("session.send");
  const canCreate = writable && permitted("session.create");
  return {
    canSend,
    canCreate,
    hostRestartRequired: ticket.principal === "local-desktop" && !ticket.shutdownBlocked && (!canSend || !canCreate),
  };
}

type Socket = Pick<Awaited<ReturnType<typeof connect>>, "write" | "read" | "close"> & { readonly closeCode?: number | null };
type OpenSocket = (...args: Parameters<typeof connect>) => Promise<Socket>;
type Fields = Record<string, unknown>;

function isFileQuery(request: Fields, fields: Fields, projectId: string) {
  const { operation, path, query } = request;
  if (operation === "status" || operation === "search") {
    const { sourceId, serviceGeneration } = fields;
    const keys = ["operation", "projectId", "threadId"];
    if (operation === "search") keys.push("query");
    if (
      typeof request.projectId !== "string" || !request.projectId.trim() ||
      (sourceId === undefined ? request.projectId !== projectId : typeof sourceId !== "string" || !sourceId.trim()) ||
      (serviceGeneration !== undefined && (typeof serviceGeneration !== "string" || !serviceGeneration)) ||
      Object.keys(fields).some(key => !["projectId", "serviceGeneration", "command", "request", "threadId", "sourceId"].includes(key)) ||
      Object.keys(request).some(key => !keys.includes(key))
    ) return false;
    if (operation === "status") return true;
    const trimmed = typeof query === "string" ? query.trim() : "";
    return trimmed.length > 0 && Array.from(trimmed).length <= 256;
  }
  if ((operation !== "list" && operation !== "read") || typeof path !== "string" ||
      Object.keys(request).some(key => !["operation", "path", "projectId", "threadId"].includes(key)))
    return false;
  if (!path) return operation === "list";
  return !path.includes("\0") && path.split("/").every(part => part && part !== "." && part !== "..");
}
function executionProject(params?: Fields) {
  const id = params?.executionProjectId;
  return typeof id === "string" && id.length > 0 ? id : undefined;
}
type OpenResult = OpenSessionResult["identity"] & {
  sessionCapabilities?: SessionCapabilities;
  snapshot: OpenSessionResult["snapshot"];
  access?: OpenSessionResult["access"];
};
export async function callLocalSettings(
  hostId: string, generation: string, connectionId: string, method: string, params: Fields,
) {
  let raw: string;
  try {
    raw = await SessionBridge.localSettings(hostId, generation, connectionId, method, JSON.stringify(params));
  } catch (error) {
    throw localSettingsError(method, params, error);
  }
  return JSON.parse(raw);
}

/** 每个连接独立持有等待队列；重连只重新协商和订阅，不重放请求。 */
export function createOrdinaryHostWsAdapter(
  bootstrap: () => LocalTicket | Promise<LocalTicket>,
  openSocket: OpenSocket = connect,
  options?: {
    settingsLocalCall?: LocalSettingsCall;
    onNotice?: (notice: string | HostNotice) => void;
    onShellSettings?: (snapshot: ShellSettings) => void;
    rpcTimeoutMs?: number;
    shellRecoveryDelayMs?: number;
    stopClock?: Pick<typeof globalThis, "setTimeout" | "clearTimeout">;
    lifecycle?: Pick<typeof SessionBridge, "observeHostStop" | "restartHostWhenIdle">;
    expectedHostId?: string;
    requireNativeParent?: boolean;
  },
): ShellHostAdapter & SettingsTransport & {
  domainTransport: LoopbackWsTransport;
  readFrozenReceipt(projectId: string, commandId: string): Promise<unknown>;
  browser(project: string, thread: string): Viewport | undefined;
} {
  const lifecycle = options?.lifecycle ?? SessionBridge;
  const stopClock = options?.stopClock ?? globalThis;
  let eventsTimer: ReturnType<typeof setTimeout> | undefined;
  let stopMonitor: ReturnType<typeof hostStopMonitor> | undefined;
  let stopListener: ((state: string) => void) | undefined;
  // refresh_gui may itself take 30 seconds before creation admission.
  const rpcTimeoutMs = (method: string) => options?.rpcTimeoutMs ?? (method === "session.create" ? 45_000 : 30_000);
  const shellRecoveryDelayMs = options?.shellRecoveryDelayMs ?? 150;
  let browser: Viewport | undefined;
  // 断连只记当前页的订阅地址。旧像素、控制权、导航和标签列表不得跨连接复用。
  let disconnectedPage: { key: string; page: BrowserPage } | undefined;
  const pendingBrowserCommands = new Map<string, PendingBrowserCommand>();
  let browserKey = "";
  function remember() {
    if (browser?.view.pendingCommand) {
      pendingBrowserCommands.set(browserKey, { ...browser.view.pendingCommand, state: "unknown" });
      if (pendingBrowserCommands.size > 32) {
        pendingBrowserCommands.delete(pendingBrowserCommands.keys().next().value!);
      }
    } else if (browser) {
      pendingBrowserCommands.delete(browserKey);
    }
  }
  function detach() {
    remember();
    const old = browser;
    browser = undefined;
    if (old) {
      void old.hide().catch(() => {});
      old.disconnect();
    }
  }
  const listeners = new Set<(event: string) => void>();
  const disconnectListeners = new Set<() => void>();
  // 旁聊独立槽：按 subscriptionId 路由 session.watch 事件，绝不触碰主对话 selected/live/reader。
  const watched = new Map<string, OpenSessionResult["identity"]>();
  const staged = new Map<string, { open: OpenResult; events: string[]; adopted: boolean }>();
  const watchedListeners = new Map<string, Set<(event: string) => void>>();
  const watchGenerations = new Map<string, number>();
  const watchedPolicyByThread = new Map<string, SidePolicyKind>();
  // 权威项目代际表：仅由 shell.snapshot 与 shell.updated (projects.upsert/remove) 驱动，断连立即清空，绝不接受其他只读 RPC 回写。
  const logicalProjects = new Map<string, string>();
  const authoritativeShellGenerations = new Map<string, string>();
  // Workbench reads use the source alias. Stopped projects still own their aliases.
  const manageProjectIds = new Map<string, string>();
  // 旁聊 V2 能力追踪代际表：同步 shell 权威代际并接受 project.models 回报，仅用于 sideCommand V2 门禁与旧代缓存作废。
  const latestSideGenerationByProject = new Map<string, string>();
  const sideCapKey = (projectId: string, serviceGeneration: string) =>
    JSON.stringify([projectId, serviceGeneration]);
  const watchedPolicyKey = (projectId: string, serviceGeneration: string, threadId: string) =>
    JSON.stringify([projectId, serviceGeneration, threadId]);
  const recordSideGeneration = (projectId: string, gen: string | undefined) => {
    if (!projectId || !gen) return;
    const prev = latestSideGenerationByProject.get(projectId);
    if (prev && prev !== gen) {
      sideExecutableV2ByProject.delete(sideCapKey(projectId, prev));
      for (const key of [...watchedPolicyByThread.keys()]) {
        if (key.startsWith(`["${projectId}","${prev}",`)) {
          watchedPolicyByThread.delete(key);
        }
      }
    }
    latestSideGenerationByProject.set(projectId, gen);
  };
  const recordAuthoritativeShellGeneration = (projectId: string, gen: string | undefined) => {
    if (!projectId || !gen) return;
    authoritativeShellGenerations.set(projectId, gen);
    recordSideGeneration(projectId, gen);
  };
  const clearProjectGeneration = (projectId: string) => {
    const prevAuth = authoritativeShellGenerations.get(projectId);
    const prevSide = latestSideGenerationByProject.get(projectId);
    authoritativeShellGenerations.delete(projectId);
    latestSideGenerationByProject.delete(projectId);
    for (const prev of new Set([prevAuth, prevSide])) {
      if (!prev) continue;
      sideExecutableV2ByProject.delete(sideCapKey(projectId, prev));
      for (const key of [...watchedPolicyByThread.keys()]) {
        if (key.startsWith(`["${projectId}","${prev}",`)) {
          watchedPolicyByThread.delete(key);
        }
      }
    }
  };
  const syncShellProjectGenerations = (frame: ShellFrame | undefined) => {
    if (!frame) return;
    const applyList = (list: unknown, seen?: Set<string>) => {
      if (!Array.isArray(list)) return;
      for (const item of list) {
        if (!isPlainRecord(item)) continue;
        const pid = typeof item.projectId === "string" ? item.projectId : "";
        if (!pid) continue;
        seen?.add(pid);
        const alias = isPlainRecord(item.alias) ? item.alias.projectId : undefined;
        manageProjectIds.set(pid, typeof alias === "string" ? alias : pid);
        if (deferred && typeof item.logicalProjectId === "string" && item.logicalProjectId)
          logicalProjects.set(pid, item.logicalProjectId);
        else logicalProjects.delete(pid);
        const gen = typeof item.serviceGeneration === "string" ? item.serviceGeneration : "";
        if (gen) recordAuthoritativeShellGeneration(pid, gen);
        else clearProjectGeneration(pid);
      }
    };
    if (isPlainRecord(frame.snapshot)) {
      // 全量快照替换时必须清理已从权威快照消失的项目旧代际。
      const seen = new Set<string>();
      logicalProjects.clear();
      manageProjectIds.clear();
      applyList(frame.snapshot.projects, seen);
      for (const existing of [
        ...new Set([
          ...authoritativeShellGenerations.keys(),
          ...latestSideGenerationByProject.keys(),
        ]),
      ]) {
        if (!seen.has(existing)) clearProjectGeneration(existing);
      }
    }
    if (isPlainRecord(frame.delta)) {
      const deltaProjects = frame.delta.projects;
      if (Array.isArray(deltaProjects)) {
        applyList(deltaProjects);
      } else if (isPlainRecord(deltaProjects)) {
        applyList(deltaProjects.upsert);
        if (Array.isArray(deltaProjects.remove)) {
          for (const removed of deltaProjects.remove) {
            if (typeof removed === "string") {
              logicalProjects.delete(removed);
              manageProjectIds.delete(removed);
              clearProjectGeneration(removed);
            }
          }
        }
      }
    }
  };
  const extractSnapshotSidePolicy = (
    snapshot: Record<string, unknown>,
  ): SidePolicyKind | undefined => {
    const thread = isPlainRecord(snapshot?.thread) ? snapshot.thread : undefined;
    const conversation = isPlainRecord(thread?.conversation) ? thread.conversation : undefined;
    if (conversation?.kind !== "side") return undefined;
    const policy = isPlainRecord(conversation.policy) ? conversation.policy : undefined;
    if (policy?.kind === "sideReadOnlyV1" || policy?.kind === "sideExecutableV2") {
      return policy.kind;
    }
    return undefined;
  };
  // 按 (projectId, serviceGeneration) 缓存 Host 上报的 sideExecutableV2 能力，断连立即清空，默认 fail-closed。
  const sideExecutableV2ByProject = new Map<string, boolean>();
  let shellListener: ((frame: ShellFrame) => void) | undefined;
  let current: ReturnType<typeof start> | undefined;
  const scheduleListeners = new Set<(event: ScheduleEvent) => void>();
  const schedules: ScheduleApi = {
    async call(method, params) {
      const active = current && await current;
      if (!active || closed || socket !== active.ws || !active.permitted(method) ||
          !active.scopes.includes("manage") || authority?.capabilities.scopedSettingsCapabilities)
        throw preDispatchError("Schedule operation unavailable");
      const result = await active.rpc<RemoteMethodMap[typeof method]["result"]>(method, params);
      if (closed || socket !== active.ws) throw Error("Host connection changed");
      return result;
    },
    listen(listener) {
      scheduleListeners.add(listener);
      return () => scheduleListeners.delete(listener);
    },
  };
  let deferred: ReturnType<typeof deferredCommands> | undefined;
  let socket: Socket | undefined;
  let releaseParent: (() => void) | undefined;
  let closed = false;
  const bridge = new SessionBridge();
  let owner: string | undefined;
  let authority: ReturnType<NonNullable<ShellHostAdapter["authority"]>>;
  let live: (OpenSessionResult["identity"] & { sessionCapabilities?: SessionCapabilities }) | undefined;
  let selected: typeof live;
  let origin: string | null = null;
  const selectSession = switchGeneration();
  let swarm: SwarmTransport | undefined;
  let shell: ShellFrame | undefined;
  const domainTransport = new LoopbackWsTransport({
    ensureConnected: async () => (await ready()).domainSession,
  });
  function receipt(
    value: unknown,
    id: string,
    project: string,
    thread: string,
  ): ReceiptCheckResult {
    if (!authority) return { outcome: "stillUnknown" };
    return JSON.parse(
      bridge.sendReceipt(authority.hostId, project, thread, id, JSON.stringify(value)),
    );
  }

  async function start() {
    const ticket = await bootstrap();
    const parent = ticket.nativeParent;
    let released = false;
    const release = () => {
      if (parent && !released) SessionBridge.releaseNativeParent(parent);
      released = true;
      if (releaseParent === release) releaseParent = undefined;
    };
    releaseParent = release;
    try {
      return await attach(ticket, release);
    } catch (error) {
      release();
      throw error;
    }
  }
  async function attach(ticket: LocalTicket, release: () => void) {
    if (closed) throw transportError("HOST_CONNECTION_CLOSED", "Host connection closed", "beforeSend");
    if (options?.expectedHostId && ticket.hostId !== options.expectedHostId) {
      throw Error(`Expected isolated Host ${options.expectedHostId}, got ${ticket.hostId || "<empty>"}`);
    }
    if (options?.requireNativeParent && !ticket.nativeParent) {
      throw Error("Native parent connection required");
    }
    const key = JSON.stringify([ticket.hostId, ticket.principal]);
    if (
      !/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(ticket.origin) ||
      ticket.websocketUrl !== `ws${ticket.origin.slice(4)}/host/socket` ||
      !ticket.hostId ||
      !ticket.generation ||
      !/^[a-f0-9]{64}$/.test(ticket.ticket) ||
      !ticket.principal ||
      (owner && key !== owner)
    )
      throw Error("Invalid local Host ticket");
    const ws = await openSocket(ticket.websocketUrl, { headers: { Origin: ticket.nativeParent ? "areal-nsh://app" : ticket.origin } });
    if (closed) {
      await ws.close();
      throw transportError("HOST_CONNECTION_CLOSED", "Host connection closed", "beforeSend");
    }
    socket = ws;
    const domainEpoch = domainTransport.allocateConnectionEpoch();
    const swarmListeners = new Set<(push: Push) => void>();
    let established = false;
    let sequence = 0;
    let connId = "";
    let connGen = "";
    let shellUncertain = false;
    let recoveryTimer: ReturnType<typeof setTimeout> | undefined;
    let recoveryInFlight = false;
    const timedOutShellSubscribes = new Set<string>();
    const timedOutWatchRequests = new Map<
      string,
      { projectId: string; serviceGeneration: string }
    >();
    const pending = new Map<
      string,
      { method: string; phase: "sent" | "read"; resolve(value: unknown): void; reject(reason: Error): void }
    >();
    function adoptShell(frame: ShellFrame): boolean {
      if (
        closed ||
        socket !== ws ||
        !frame ||
        frame.connectionId !== connId ||
        frame.gatewayGeneration !== connGen ||
        !frame.subscriptionId ||
        !frame.snapshot
      )
        return false;
      shell = frame;
      syncShellProjectGenerations(frame);
      shellUncertain = false;
      clearTimeout(recoveryTimer);
      recoveryTimer = undefined;
      shellListener?.(frame);
      return true;
    }
    function scheduleShellRecovery(delayMs: number) {
      if (closed || socket !== ws || !established) return;
      shellUncertain = true;
      if (recoveryInFlight || recoveryTimer) return;
      recoveryTimer = setTimeout(() => {
        recoveryTimer = undefined;
        if (closed || socket !== ws || !shellUncertain || recoveryInFlight) return;
        recoveryInFlight = true;
        void rpc<ShellFrame>("shell.subscribe", {})
          .then((fresh) => {
            if (!adoptShell(fresh) && !closed && socket === ws && shellUncertain) {
              // 仍无法确认权威订阅 ID，主动断开当前 WS 由上层重新建连同步。
              void ws.close().catch(() => {});
            }
          })
          .catch(() => {
            if (!closed && socket === ws && shellUncertain) {
              void ws.close().catch(() => {});
            }
          })
          .finally(() => {
            recoveryInFlight = false;
          });
      }, delayMs);
    }
    function rpc<T>(method: string, params: Fields, extra: Fields = {}): Promise<T> {
      const id = String(++sequence);
      const execution = method === "side.create" ? executionProject(params) : undefined;
      const owner =
        (method === "session.send" || method === "command.read") &&
        isPlainRecord(extra.context) &&
        extra.context.projectId === live?.projectId
          ? live
          : undefined;
      const phase = sentPhase(method, method === "desktop.command" && params.command !== "reconcile"
        ? params.request : params, extra.commandId);
      const previous = owner?.sessionCapabilities;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          if (method === "shell.subscribe" && established) {
            timedOutShellSubscribes.add(id);
            scheduleShellRecovery(shellRecoveryDelayMs);
          } else if ((method === "session.watch" || (method === "side.create" && params.watch)) && established) {
            const ctx = isPlainRecord(extra.context) ? extra.context : params;
            timedOutWatchRequests.set(id, {
              projectId: execution ?? (typeof ctx?.projectId === "string" ? ctx.projectId : ""),
              serviceGeneration:
                typeof ctx?.serviceGeneration === "string" ? ctx.serviceGeneration : "",
            });
          }
          reject(transportError("HOST_REQUEST_TIMEOUT", `Host timeout (${method})`, phase));
        }, rpcTimeoutMs(method));
        const done = () => {
          clearTimeout(timer);
          pending.delete(id);
        };
        pending.set(id, {
          method, phase,
          resolve(value) {
            done();
            if (method === "side.create" && params.watch) {
              try {
                const { watch } = validateSideCreateReceipt(value, {
                  requestId: String(params.requestId), watch: true, projectId: execution ?? String(params.projectId),
                  serviceGeneration: String(params.serviceGeneration), expectedGeneration: connGen,
                  connectionId: connId,
                });
                if (watch) {
                  const open = watch as OpenResult;
                  if (open.subscriptionId === live?.subscriptionId || watched.has(open.subscriptionId) ||
                    !isPlainRecord(open.snapshot.thread) || open.snapshot.thread.id !== open.threadId) throw Error("Foreign watched session snapshot");
                  // 先接管事件，再唤醒仍需清账、恢复草稿的控制器。
                  staged.set(open.subscriptionId, { open, events: [], adopted: false });
                  watched.set(open.subscriptionId, open);
                }
              } catch (error) {
                const w = isPlainRecord(value) && isPlainRecord(value.watch) ? value.watch : undefined;
                if (typeof w?.subscriptionId === "string" && w.subscriptionId.length > 0 && w.subscriptionId !== live?.subscriptionId &&
                    !watched.has(w.subscriptionId)) {
                  void rpc("subscription.close", { subscriptionId: w.subscriptionId },
                    { context: {
                      projectId: (typeof w.projectId === "string" && w.projectId) || execution || params.projectId,
                      serviceGeneration: (typeof w.serviceGeneration === "string" && w.serviceGeneration) || params.serviceGeneration,
                    } }).catch(() => {});
                }
                reject(error);
                return;
              }
            }
            // 同一连接也可能重开同一线程。迟到的回执不得覆盖新订阅或已刷新的版本。
            if (
              owner && owner === live && owner.sessionCapabilities === previous &&
              isPlainRecord(value) && value.method === "session.send" &&
              value.commandId === (method === "session.send" ? extra.commandId : params.commandId) &&
              isPlainRecord(value.target) && value.target.threadId === owner.threadId &&
              (value.threadId === undefined || value.threadId === owner.threadId) &&
              (value.projectId === undefined || value.projectId === owner.projectId) &&
              (value.target.projectId === undefined || value.target.projectId === owner.projectId) &&
              isPlainRecord(value.sessionCapabilities) &&
              value.sessionCapabilities.backendId === (previous?.backendId ?? "areal-core") &&
              typeof value.sessionCapabilities.capabilitiesRevision === "string" &&
              value.sessionCapabilities.capabilitiesRevision
            ) {
              owner.sessionCapabilities = value.sessionCapabilities as SessionCapabilities;
            }
            resolve(value as T);
          },
          reject(e) {
            done();
            reject(e);
          },
        });
        try {
          if (closed || socket !== ws || (method === "session.create" && ws.closeCode != null))
            throw preDispatchError("Host unavailable");
          void ws.write(JSON.stringify({ version: 1, id, method, params, ...extra })).catch(() => {
            pending.get(id)?.reject(Error("Host communication failed. Try again."));
          });
        } catch (error) {
          pending.get(id)?.reject(method === "session.create" ? unsentCreation(error) :
            method === "session.sendDeferred" || method === "command.cancel" ? notSent() :
              error instanceof Error ? error : Error("Host unavailable"));
        }
      });
    }
    async function receive() {
      try {
        for (;;) {
          const raw = await ws.read();
          if (closed || socket !== ws) break;
          if (raw === null) break;
          if (typeof raw !== "string") {
            browser?.frame(raw);
            continue;
          }
          const frame = JSON.parse(raw);
          if (frame.method === "command.updated") {
            // 推送不含订阅身份，按本连接的命令与目标核对。坏帧只丢弃本次提示，查询仍可继续。
            if (frame.version === 1 && !frame.id) {
              try { deferred?.update(frame.params); }
              catch { options?.onNotice?.("Invalid command update"); }
            }
            continue;
          }
          if (frame.version !== 1) break;
          if (frame.id) {
            const waiter = pending.get(frame.id);
            if (!waiter && timedOutShellSubscribes.delete(frame.id)) {
              // 迟到的 shell.subscribe 响应到达时立即接管新订阅 ID，避免后续增量被旧 ID 过滤。
              if (!frame.error && frame.result) {
                adoptShell(frame.result as ShellFrame);
              } else if (shellUncertain) {
                scheduleShellRecovery(0);
              }
              continue;
            }
            const timedOutWatch = !waiter ? timedOutWatchRequests.get(frame.id) : undefined;
            if (timedOutWatch) {
              timedOutWatchRequests.delete(frame.id);
              // 迟到的 session.watch 成功响应若已由 Host 写入 watched，立即定向释放该旁槽，绝不碰主对话 live。
              if (!frame.error && isPlainRecord(frame.result)) {
                if (isPlainRecord(frame.result.watch)) frame.result = frame.result.watch;
                const subId =
                  typeof frame.result.subscriptionId === "string"
                    ? frame.result.subscriptionId
                    : "";
                if (subId && subId !== live?.subscriptionId && !watched.has(subId)) {
                  const lateProjectId =
                    typeof frame.result.projectId === "string"
                      ? frame.result.projectId
                      : timedOutWatch.projectId;
                  const lateSvcGen =
                    typeof frame.result.serviceGeneration === "string"
                      ? frame.result.serviceGeneration
                      : timedOutWatch.serviceGeneration;
                  if (lateProjectId) {
                    void rpc(
                      "subscription.close",
                      { subscriptionId: subId },
                      {
                        context: {
                          projectId: lateProjectId,
                          ...(lateSvcGen ? { serviceGeneration: lateSvcGen } : {}),
                        },
                      },
                    ).catch(() => {});
                  }
                }
              }
              continue;
            }
            if (frame.error) waiter?.reject(hostRpcError(waiter.method, frame.error));
            else waiter?.resolve(frame.result);
          } else if (frame.method === "domain.event" || frame.method === "domain.invalidated") {
            domainTransport.handlePushFrame(frame.method, frame.params, domainEpoch);
          } else if (frame.params?.event === frame.method) {
            const event = frame.params;
            if (frame.method === "swarm.updated" || frame.method === "swarm.board.posted" ||
                frame.method === "swarm.member.stateChanged") {
              for (const listener of swarmListeners) listener(event);
              continue;
            }
            if (frame.method === "schedules.changed") {
              for (const listener of scheduleListeners) listener(event);
              continue;
            }
            if (frame.method === "browser.updated" || frame.method === "browser.invalidated") {
              browser?.event(event);
              continue;
            }
            if (
              !shell ||
              event.connectionId !== shell.connectionId ||
              event.gatewayGeneration !== shell.gatewayGeneration
            )
              continue;
            if (frame.method.startsWith("shell.") && event.subscriptionId !== shell.subscriptionId) {
              if (shellUncertain) scheduleShellRecovery(0);
              continue;
            }
            if (frame.method === "shell.updated") {
              syncShellProjectGenerations(event);
              shellListener?.(event);
            }
            if (frame.method === "shell.invalidated") break;
            if (frame.method === "session.updated" || frame.method === "session.invalidated") {
              const watchedEntry = watched.get(event.subscriptionId);
              if (watchedEntry) {
                if (
                  event.projectId !== watchedEntry.projectId ||
                  event.threadId !== watchedEntry.threadId ||
                  event.serviceGeneration !== watchedEntry.serviceGeneration
                )
                  continue;
                if (frame.method === "session.invalidated") {
                  watched.delete(event.subscriptionId);
                  watchedPolicyByThread.delete(
                    watchedPolicyKey(
                      watchedEntry.projectId,
                      watchedEntry.serviceGeneration,
                      watchedEntry.threadId,
                    ),
                  );
                }
                const { event: name, patch, view, error, ...identity } = event;
                const json = JSON.stringify({ event: name, patch, view, error, identity });
                const subs = watchedListeners.get(event.subscriptionId);
                const waiting = staged.get(event.subscriptionId);
                if (waiting) {
                  if (!waiting.adopted && (waiting.events.length >= 64 || name === "session.invalidated")) {
                    staged.delete(event.subscriptionId);
                    watched.delete(event.subscriptionId);
                    void rpc("subscription.close", { subscriptionId: event.subscriptionId },
                      { context: { projectId: event.projectId, serviceGeneration: event.serviceGeneration } }).catch(() => {});
                  } else waiting.events.push(json);
                } else if (subs) {
                  for (const listener of subs) listener(json);
                }
                continue;
              }
              if (
                !live ||
                event.subscriptionId !== live.subscriptionId ||
                event.projectId !== live.projectId ||
                event.threadId !== live.threadId ||
                event.serviceGeneration !== live.serviceGeneration
              )
                continue;
              const { event: name, patch, view, error, ...identity } = event;
              const json = JSON.stringify({ event: name, patch, view, error, identity });
              for (const listener of listeners) listener(json);
            }
          }
        }
      } finally {
        release();
        clearTimeout(recoveryTimer);
        recoveryTimer = undefined;
        timedOutShellSubscribes.clear();
        timedOutWatchRequests.clear();
        for (const waiter of pending.values()) waiter.reject(transportError("HOST_CONNECTION_CLOSED", "Host disconnected", waiter.phase));
        if (socket === ws) {
          clearTimeout(eventsTimer);
          stopMonitor?.dispose();
          stopMonitor = undefined;
          remember();
          const page = browser?.view.state?.fence.page;
          disconnectedPage = page && !closed ? { key: browserKey, page } : undefined;
          browser?.disconnect();
          browser = undefined;
          current = undefined;
          deferred = undefined;
          socket = undefined;
          selected = live = shell = authority = undefined;
          staged.clear();
          watched.clear();
          watchedListeners.clear();
          watchGenerations.clear();
          watchedPolicyByThread.clear();
          logicalProjects.clear();
          manageProjectIds.clear();
          authoritativeShellGenerations.clear();
          latestSideGenerationByProject.clear();
          sideExecutableV2ByProject.clear();
          origin = null;
          selectSession();
          swarm = undefined;
          domainTransport.notifyDisconnected();
          if (established) for (const notify of disconnectListeners) notify();
        }
        await ws.close().catch(() => {});
      }
    }
    void receive().catch(() => {});
    try {
      const capabilities = [
        "gui-read-v1",
        "gui-write-v1", "sideCreateWatchV1", "deferredSendV1", "swarmV1",
        "persistedHistoryV1",
        "sessionOpenAutoV1",
        "activationErrorV1",
        "conversationTextAppendV1",
        "modelsCatalogV1",
        "sessionCapabilitiesV1",
        "browserServiceV1",
        "browserRuntimeV1",
        "browserFramesV1",
        "browserProfileV1", "browserTransferV1", "sessionWatchPersistedV1",
        "browserPageV1",
        ...(ticket.nativeParent ? ["browserInteractiveV1", "surfaceV2"] : []),
        "browserAnnotationV1",
        "domainsV1",
      ];
      const hello = await rpc<{
        version: number;
        transport: string;
        scopes: string[];
        grantRevision?: number;
        hostId: string;
        generation: string;
        gatewayGeneration: string;
        connectionId: string;
        methods: string[];
        negotiatedCapabilities: string[];
        writeMethods?: string[];
        scopedSettingsCapabilities?: { pages: string[]; writableOps: string[] };
      }>("hello", {
        ticket: ticket.ticket,
        expectedGeneration: ticket.generation,
        protocolVersions: [1],
        capabilities,
      });
      ticket.ticket = "";
      if (
        hello.version !== 1 ||
        hello.transport !== "loopback" ||
        !Array.isArray(hello.scopes) ||
        !hello.scopes.includes("observe") ||
        !Array.isArray(hello.methods) ||
        !Array.isArray(hello.negotiatedCapabilities) ||
        (hello.writeMethods !== undefined && !Array.isArray(hello.writeMethods)) ||
        (hello.grantRevision !== undefined && hello.grantRevision !== 0) ||
        hello.hostId !== ticket.hostId ||
        hello.generation !== ticket.generation ||
        hello.gatewayGeneration !== ticket.generation ||
        !hello.connectionId ||
        !["session.open", "shell.subscribe"].every((method) => hello.methods.includes(method)) ||
        !["gui-read-v1", "sessionOpenAutoV1", "conversationTextAppendV1"].every((cap) =>
          hello.negotiatedCapabilities?.includes(cap),
        )
      )
        throw Error("Host grant or capabilities unavailable");
      const first = await rpc<ShellFrame>("shell.subscribe", {});
      if (
        closed ||
        socket !== ws ||
        first.connectionId !== hello.connectionId ||
        first.gatewayGeneration !== hello.generation ||
        !first.subscriptionId ||
        !first.snapshot
      )
        throw Error("Foreign shell snapshot");
      const permitted = (method: string) =>
        hello.negotiatedCapabilities.includes("gui-write-v1") &&
        hello.writeMethods?.includes(method) === true;
      const local = ticket.localCapabilities;
      const blocked = ticket.shutdownBlocked === true;
      const invalid = !!local && !local.includes("nativeDesktopV2") && ticket.principal !== "local-desktop";
      const manage = hello.scopes.includes("manage");
      const submit = hello.scopes.includes("submit");
      const missing = unavailableFeatures(local, hello.methods, manage);
      const localDesktop = ticket.principal === "local-desktop";
      const hostOwner = ticket.ownerKind;
      const { canSend, canCreate, hostRestartRequired: incompatible } = chatWriteCapabilities(ticket, submit, permitted);
      const guidance = hostOwner === "external_desktop_owner"
        ? "Desktop app owns this Host. Restart it from that app when idle. NSH will reconnect automatically."
        : hostOwner === "managed_service"
          ? "Use the system service manager to upgrade and restart this Host when idle."
          : undefined;
      const diagnostic = blocked
        ? "Host shutdown blocked. Check the original operation before restarting."
        : !submit && !localDesktop ? "Read-only account."
        : incompatible ? guidance ?? "Restart Host when idle"
        : !manage && !localDesktop ? "Account lacks management access."
        : ticket.configurationError ? "Invalid Host configuration. Fix config.toml and reconnect." : undefined;
      const canTerminal =
        submit && manage && !blocked && local?.includes("nativeDesktopV2") === true &&
        (!invalid || localDesktop) && permitted("manage.command") && permitted("manage.read");
      deferred = canSend && canDefer(hello)
        ? deferredCommands(hello.connectionId, rpc, () => !closed && socket === ws)
        : undefined;
      const canSurfaceBootstrap =
        !blocked && (!invalid || localDesktop) && manage &&
        hello.negotiatedCapabilities.includes("gui-write-v1") &&
        surfaceMethods.every((method) => hello.methods.includes(method));
      const canSurfaceV2 = !!ticket.nativeParent && canSurfaceBootstrap &&
        hello.negotiatedCapabilities.includes("surfaceV2");
      if (ticket.nativeParent && !SessionBridge.confirmSurfaceParent(ticket.nativeParent!, hello.connectionId))
        throw Error("Native surface parent unavailable");
      const canSettingsReadOnlyBootstrap =
        !blocked &&
        !invalid &&
        !manage &&
        surfaceMethods.every((method) => hello.methods.includes(method));
      const canChooseProjectlessDirectory =
        !blocked && !invalid && manage && hello.methods.includes("projectless.command");
      const canWatchSide =
        hello.methods.includes("session.watch") && hello.methods.includes("subscription.close");
      const canSideRead =
        !blocked && !invalid && manage && hello.methods.includes("side.list");
      const canSideSubmit = canSideRead && hello.scopes.includes("submit");
      owner = key;
      origin = ticket.origin;
      connId = hello.connectionId;
      connGen = hello.generation;
      shell = first;
      syncShellProjectGenerations(first);
      const rawScopedCaps =
        (isPlainRecord(first.snapshot?.scopedSettingsCapabilities)
          ? (first.snapshot.scopedSettingsCapabilities as {
              pages?: unknown;
              writableOps?: unknown;
            })
          : undefined) ??
        (isPlainRecord(hello.scopedSettingsCapabilities)
          ? (hello.scopedSettingsCapabilities as {
              pages?: unknown;
              writableOps?: unknown;
            })
          : undefined);
      const scopedSettingsCapabilities =
        rawScopedCaps &&
        Array.isArray(rawScopedCaps.pages) &&
        Array.isArray(rawScopedCaps.writableOps)
          ? {
              pages: rawScopedCaps.pages.filter((p): p is string => typeof p === "string"),
              writableOps: rawScopedCaps.writableOps.filter(
                (op): op is string => typeof op === "string",
              ),
            }
          : undefined;
      const nativeTasks = permitted("schedules.list") || permitted("tasks.read");
      const managementRestartRequired = localDesktop && manage && !scopedSettingsCapabilities &&
        (!nativeTasks || ["manage.command", "providers.command", "plugins.command"].some(method => !permitted(method)));
      authority = {
        hostId: hello.hostId,
        principal: ticket.principal,
        nativeDesktop: !!ticket.nativeParent,
        capabilities: {
          canOpen: hello.methods.includes("session.open"),
          canCreate,
          canManageSurface: canSurfaceBootstrap,
          canReadNativeTasks: localDesktop && !blocked && manage && nativeTasks,
          canTerminal,
          diagnostic,
          restartGuidance: incompatible || managementRestartRequired || blocked ? guidance : undefined,
          canSend,
          canCheckReceipt: permitted("command.read"),
          canLoadHistory: hello.methods.includes("session.history"),
          canInterrupt: hello.scopes.includes("submit") && permitted("turn.stop"),
          // loopback 的 approve / submit 分别承载 answer / interrupt。
          canAnswerTask: !blocked && hello.scopes.includes("approve") &&
            permitted("task.question.reply") && permitted("command.read"),
          canStopTaskRun: !blocked && hello.scopes.includes("submit") && permitted("manage.command"),
          canApprove: hello.scopes.includes("approve") && permitted("interaction.respond"),
          canManage: hello.scopes.includes("manage") && permitted("manage.command"),
          canSurfaceBootstrap,
          canSurfaceV2,
          canSettingsReadOnlyBootstrap,
          canChooseProjectlessDirectory,
          unavailableFeatures: missing,
          canWatchSide,
          canSideRead,
          canSideSubmit,
          hostOwner,
          canRestartHostWhenIdle: localDesktop && ticket.restartAvailable === true &&
            hostOwner === "standalone_or_nsh_owned" && !blocked,
          hostRestartRequired: incompatible,
          // 聊天可以正常连接时，缺失的管理接口只影响管理页面。限域连接仍按授权解释。
          managementRestartRequired,
          scopedSettingsCapabilities,
          writeMethods: Array.isArray(hello.writeMethods) ? [...hello.writeMethods] : [],
          readMethods: [...hello.methods],
        },
      };
      established = true;
      if (localDesktop) {
        stopMonitor = hostStopMonitor(stopClock, () => lifecycle.observeHostStop(hello.generation),
          state => {
            stopListener?.(state);
            // 停机期间协商过的能力已失效，恢复后重新握手。
            if (state === "changed" || (blocked && state === "attachable")) void ws.close().catch(() => {});
          }, () => lifecycle.restartHostWhenIdle(crypto.randomUUID(), hello.hostId, hello.generation));
        if (hostOwner === "external_desktop_owner" || blocked) stopMonitor.watch();
      }
      const native = nativeGateway(hello.generation, hello.methods, rpc);
      const localCall = async <T>(method: string, params: Fields = {}): Promise<T> => {
        if (closed || socket !== ws || !ticket.nativeParent) throw preDispatchError("Native parent unavailable");
        const raw = await SessionBridge.localSettings(hello.hostId, hello.generation, hello.connectionId, method, JSON.stringify(params));
        if (closed || socket !== ws) throw Error("Native parent changed");
        return JSON.parse(raw);
      };
      if (ticket.nativeParent && ticket.shellSettings) {
        const lifecycle=await localCall<{desktopGeneration:string;ownedRequestIds:string[]}>("lifecycle.read",{operation:"snapshot"});
        if (!lifecycle.desktopGeneration || !Array.isArray(lifecycle.ownedRequestIds)) throw Error("Invalid lifecycle snapshot");
        for (const requestId of lifecycle.ownedRequestIds) {
          await localCall("lifecycle.read",{operation:"reconcile",desktopGeneration:lifecycle.desktopGeneration,requestId});
        }
        if(canSideRead && hello.methods.includes("side.openOwned"))await native.read("side.openOwned");
        const accept = desktopEvents(ticket.shellSettings, () => localCall("host.shellSettings.read"),
          snapshot => options?.onShellSettings?.(snapshot), notice => options?.onNotice?.(notice));
        const poll = async () => {
          if (closed || socket !== ws) return;
          try {
            await accept(await localCall("native.events"));
            if (!closed && socket === ws) eventsTimer = setTimeout(poll, 350);
          } catch (error) {
            if (!closed && socket === ws) {
              options?.onNotice?.(String(error));
              await ws.close().catch(() => {});
            }
          }
        };
        void poll();
      }
      const access = swarmAccess({ ...hello, writeMethods: !blocked && submit &&
        hello.negotiatedCapabilities.includes("gui-write-v1") ? hello.writeMethods : [] });
      if (access("swarm.subscribe") && access("swarm.unsubscribe") && access("swarm.read")) {
        swarm = {
          generation: hello.generation,
          allows: method => socket === ws && !closed && access(method),
          async call(method, params) {
            if (closed || socket !== ws) throw preDispatchError("Host changed");
            if (!access(method)) throw hostRpcError(method, { code: "FORBIDDEN" });
            return rpc(method, params);
          },
          listen(listener) {
            swarmListeners.add(listener);
            return () => swarmListeners.delete(listener);
          },
        };
      }
      shellListener?.(first);
      const domainSession: LoopbackDomainActiveSession = {
        connectionEpoch: domainEpoch,
        hostId: hello.hostId,
        hostGeneration: hello.generation,
        connectionId: hello.connectionId,
        domainsV1Negotiated: hello.negotiatedCapabilities.includes("domainsV1"),
        nativeParent: Boolean(ticket.nativeParent),
        readOnly: blocked || (!submit && !localDesktop),
        rpc: <T>(
          method: string,
          params: Record<string, unknown>,
          extra?: { context?: DomainWireContext; commandId?: string },
        ) => {
          if (closed || socket !== ws) {
            throw preDispatchError("Host connection changed");
          }
          const wireExtra: Fields = {};
          if (extra?.context) wireExtra.context = extra.context;
          if (extra?.commandId) wireExtra.commandId = extra.commandId;
          return rpc<T>(method, params, wireExtra);
        },
        resolveServiceGeneration: (projectId, explicit) =>
          resolveServiceGeneration(projectId, explicit),
      };
      domainTransport.notifyConnected(domainSession);
      return {
        rpc,
        domainSession,
        native, localCall,
        adoptShell,
        scheduleShellRecovery,
        permitted,
        settingsAvailable: !blocked && localDesktop,
        localRuntime: !!ticket.nativeParent && local?.includes("browserRuntimeV1"),
        methods: hello.methods,
        negotiatedCapabilities: hello.negotiatedCapabilities,
        scopes: hello.scopes,
        generation: hello.generation,
        connectionId: hello.connectionId,
        writable: canSend,
        ws,
      };
    } catch (error) {
      await ws.close().catch(() => {});
      throw error;
    }
  }
  function ready() {
    if (closed) throw transportError("HOST_CONNECTION_CLOSED", "Host connection closed", "beforeSend");
    if (!current) {
      const connecting = start();
      current = connecting;
      void connecting.catch(() => {
        if (current === connecting) current = undefined;
      });
    }
    return current;
  }
  const pagedModels = (active: Awaited<ReturnType<typeof start>>) =>
    active.negotiatedCapabilities.includes("modelsCatalogV1") && active.permitted("project.models.page");
  async function modelsFor<T>(active: Awaited<ReturnType<typeof start>>, projectId: string): Promise<T> {
    return (await readModelCatalog(projectId, pagedModels(active), async (method, params) => {
      const page = await active.rpc<unknown>(method, params, { context: { projectId } });
      if (closed || socket !== active.ws) throw preDispatchError("Host unavailable");
      return page;
    })) as T;
  }
  async function restartHostWhenIdle() {
    if (!authority?.capabilities.canRestartHostWhenIdle || !shell) return "detached";
    // 原连接的 receive 会清除旧代订阅并通知 AppShell，避免覆盖已重连的新代 socket。
    return stopMonitor?.restart() ?? "detached";
  }
  // 所有补充操作只使用已协商的连接；等待期间切换目标即作废。
  async function scoped<T>(
    write: boolean,
    method: string,
    fields: Fields = {},
    target = selected,
  ): Promise<T> {
    const active = current && (await current);
    // 旁路订阅只能读取自己订阅的历史，绝不能借用当前主会话的写权限。
    const ownsTarget = () => selected === target || (!write && method === "session.history" &&
      !!target && fields.subscriptionId === target.subscriptionId && watched.get(target.subscriptionId) === target);
    if (!active || closed || socket !== active.ws || !ownsTarget() || !authority)
      throw method === "session.create" ? unsentCreation(Error("Host unavailable")) : preDispatchError("Host unavailable");
    const { projectId = target?.projectId, serviceGeneration, commandId, ...params } = fields;
    const create = method === "session.create";
    const generation =
      serviceGeneration ?? (target && target.projectId === projectId ? target.serviceGeneration : undefined);
    if (create) {
      if (
        !authority.capabilities.canCreate ||
        typeof projectId !== "string" ||
        !projectId ||
        typeof generation !== "string" ||
        !generation
      )
        throw Object.assign(preDispatchError("Creation unavailable"), { submissionUnknown: false });
      resolveServiceGeneration(projectId, generation);
    }
    const history = ["session.history", "artifact.read"].includes(method);
    const mutation = write || method === "attachment.upload";
    const chat = [
      "turn.stop",
      "interaction.respond",
      "session.control",
      "attention.read",
      "review.read",
      "attachment.read",
      "attachment.upload",
    ].includes(method);
    const allowed = write
      ? [
          "desktop.command",
          "session.create",
          "library.command",
          "manage.command",
          "turn.stop",
          "interaction.respond",
          "session.control",
        ]
      : [
          "desktop.command",
          "session.history",
          "artifact.read",
          "attachment.read",
          "attention.read",
          "attachment.upload",
          "project.models",
          "review.read",
          "manage.read",
          "command.read",
          "worktree.read",
        ];
    if (
      !allowed.includes(method) ||
      !projectId ||
      !(history ? active.methods.includes(method) : active.permitted(method)) ||
      ((chat || history) &&
        (!target || projectId !== target.projectId || params.threadId !== target.threadId)) ||
      (chat && (!live || live !== target)) ||
      (!create &&
        serviceGeneration &&
        target?.projectId === projectId &&
        serviceGeneration !== target.serviceGeneration)
    )
      throw Error("Operation unavailable");
    if (method === "command.read" && commandId) params.commandId = commandId;
    if (method === "artifact.read") {
      if (serviceGeneration !== target?.serviceGeneration || params.subscriptionId !== target?.subscriptionId)
        throw Error("Media target changed");
      params.serviceGeneration = serviceGeneration;
    }
    const workspace = method === "desktop.command";
    const library = method === "library.command" || method === "manage.command";
    if (workspace) {
      const request = params.request as Fields;
      if (
        !target ||
        target.projectId !== projectId ||
        params.threadId !== target.threadId ||
        request?.threadId !== target.threadId ||
        !request.projectId ||
        params.command !== "workspace" ||
        typeof request.operation !== "string" ||
        !(write
          ? ["gitStage", "gitUnstage", "gitCommit", "gitPush"].includes(request.operation)
          : ["review", "turnReview", "gitState"].includes(request.operation) || isFileQuery(request, fields, target.projectId))
      )
        throw Error("Review target changed");
      // Host 对收到的原串计数，两个分支都发送校验过的去空白查询。
      if (request.operation === "search" && typeof request.query === "string")
        params.request = { ...request, query: request.query.trim() };
      delete params.threadId;
    }
    if (library) params.projectId = projectId;
    const scope = method === "interaction.respond" ? "approve" : library || workspace ? "manage" : "submit";
    if (mutation && !active.scopes.includes(scope)) throw Error("Permission required");
    const context = {
      projectId,
      ...(!["project.models", "command.read"].includes(method) && {
        serviceGeneration: generation,
      }),
      ...((mutation || method === "attachment.read") && {
        gatewayGeneration: active.generation,
        grantRevision: 0,
      }),
    };
    const id = write ? (commandId ?? crypto.randomUUID()) : undefined;
    if (workspace && write) {
      if (!live || live !== target) throw preDispatchError("Review target changed");
      // 原生网关在请求体中绑定命令号并核对回执，普通桌面命令只返回操作结果。
      const result = authority.nativeDesktop
        ? await active.native.write("workspace.command", { ...(params.request as Fields), projectId },
            requireLowerUuid(id, "commandId"))
        : await active.rpc<T>(method, params);
      if (closed || socket !== active.ws || !ownsTarget())
        throw Object.assign(Error("UNKNOWN"), { submissionUnknown: true });
      return result as T;
    }
    const result = workspace && authority?.nativeDesktop
      ? await active.native.read<T>("workspace.command",{...(params.request as Fields),projectId})
      : method === "project.models" ? await modelsFor<T>(active, String(projectId)) : await active.rpc<T>(method, params, {
      context: workspace || library ? undefined : context,
      commandId: id,
    });
    if (closed || socket !== active.ws || !ownsTarget()) throw Error("Session changed");
    if (method === "project.models" && isPlainRecord(result)) {
      const features = isPlainRecord(result.features) ? result.features : undefined;
      const executable = features?.sideExecutableV2 === true;
      const projectKey = String(projectId);
      const gen = typeof result.serviceGeneration === "string" ? result.serviceGeneration : generation;
      // 绝不从 project.models 回写 shell 权威项目代际表，仅更新旁聊 V2 能力缓存代际。
      if (typeof gen === "string" && gen) {
        recordSideGeneration(projectKey, gen);
        sideExecutableV2ByProject.set(sideCapKey(projectKey, gen), executable);
      }
    }
    if (write && (result as Fields)?.commandId !== id) throw Error("UNKNOWN");
    return result;
  }
  async function surfaceRpc<T>(
    method:
      | "web.mintSurfaceBootstrap"
      | "web.redeemSurfaceBootstrap"
      | "web.revokeSurfaceBootstrap",
    params: Fields,
    expectedConnectionId: string,
  ): Promise<T> {
    const active = current && (await current);
    if (
      !active ||
      closed ||
      socket !== active.ws ||
      (!authority?.capabilities.canSurfaceBootstrap &&
        !authority?.capabilities.canSettingsReadOnlyBootstrap) ||
      active.connectionId !== expectedConnectionId
    )
      throw Error("Host surface bootstrap unavailable");
    // Host 端强制要求限域引导控制请求不携带 context。
    const result = await active.rpc<T>(method, params);
    if (closed || socket !== active.ws || active.connectionId !== expectedConnectionId)
      throw Error("Host connection changed");
    return result;
  }
  let refreshingShell: Promise<void> | undefined;
  function resolveServiceGeneration(projectId: string, explicit?: string): string | undefined {
    const latest =
      latestSideGenerationByProject.get(projectId) ??
      authoritativeShellGenerations.get(projectId) ??
      (live?.projectId === projectId ? live.serviceGeneration : undefined) ??
      (
        shell?.snapshot as
          | { projects?: Array<{ projectId?: string; serviceGeneration?: string }> }
          | undefined
      )?.projects?.find((p) => p.projectId === projectId)?.serviceGeneration;
    // 明确拒绝携带过期 serviceGeneration 的旧面板调用，杜绝旧代缓存绕过新代能力位。
    if (explicit && latest && explicit !== latest) {
      throw preDispatchError("Stale project serviceGeneration; resync required");
    }
    return latest ?? explicit;
  }
  function cachedSideExecutableV2(projectId: string, serviceGeneration?: string): boolean | undefined {
    const resolved = resolveServiceGeneration(projectId, serviceGeneration);
    if (!resolved) return undefined;
    return sideExecutableV2ByProject.get(sideCapKey(projectId, resolved));
  }
  async function readSideCapabilities(
    projectId: string,
    serviceGeneration?: string,
  ): Promise<SideCapabilities> {
    const active = await ready();
    if (closed || socket !== active.ws) throw preDispatchError("Host unavailable");
    const knownLatest = latestSideGenerationByProject.get(projectId);
    const fallbackGen =
      serviceGeneration ??
      knownLatest ??
      authoritativeShellGenerations.get(projectId) ??
      (live?.projectId === projectId ? live.serviceGeneration : undefined);
    if (active.negotiatedCapabilities.includes("sideExecutableV2")) {
      if (serviceGeneration && knownLatest && serviceGeneration !== knownLatest) {
        return { sideExecutableV2: false };
      }
      if (fallbackGen) {
        recordSideGeneration(projectId, fallbackGen);
        sideExecutableV2ByProject.set(sideCapKey(projectId, fallbackGen), true);
      }
      return { sideExecutableV2: true };
    }
    if (!active.permitted("project.models")) {
      if (fallbackGen) {
        recordSideGeneration(projectId, fallbackGen);
        sideExecutableV2ByProject.set(sideCapKey(projectId, fallbackGen), false);
      }
      return { sideExecutableV2: false };
    }
    try {
      const result = await modelsFor<Record<string, unknown>>(active, projectId);
      if (closed || socket !== active.ws) throw preDispatchError("Host unavailable");
      const features = isPlainRecord(result?.features) ? result.features : undefined;
      const sideExecutableV2 = features?.sideExecutableV2 === true;
      const returnedGen =
        typeof result?.serviceGeneration === "string" && result.serviceGeneration
          ? result.serviceGeneration
          : fallbackGen;
      // 只读能力查询不得回写或复活 authoritativeShellGenerations，仅更新旁聊 V2 能力缓存。
      if (returnedGen) {
        recordSideGeneration(projectId, returnedGen);
        sideExecutableV2ByProject.set(sideCapKey(projectId, returnedGen), sideExecutableV2);
      }
      // 若调用方指定了预期 serviceGeneration 且 Host 已换代，拒绝继续把旧代视为支持 V2。
      if (serviceGeneration && returnedGen && returnedGen !== serviceGeneration) {
        return { sideExecutableV2: false };
      }
      return { sideExecutableV2: Boolean(returnedGen) && sideExecutableV2 };
    } catch {
      if (!closed && socket === active.ws && fallbackGen) {
        recordSideGeneration(projectId, fallbackGen);
        sideExecutableV2ByProject.set(sideCapKey(projectId, fallbackGen), false);
      }
      return { sideExecutableV2: false };
    }
  }
  // 普通发送与运行中排队共用同一能力修订和准入条件。旧发送流程仍交 Rust 账本结算。
  async function submitTurn(
    active: Awaited<ReturnType<typeof start>>,
    owner: NonNullable<typeof live>,
    commandId: string,
    params: RemoteSessionSendParams,
  ) {
    const { projectId, gatewayGeneration, serviceGeneration } = owner;
    const previous = owner.sessionCapabilities;
    try {
      return await active.rpc<RemoteCommandResult>(
        "session.send",
        {
          ...params,
          ...(active.negotiatedCapabilities.includes("sessionCapabilitiesV1") &&
            previous && { capabilitiesRevision: previous.capabilitiesRevision }),
        },
        { commandId, context: { projectId, gatewayGeneration, serviceGeneration, grantRevision: 0 } },
      );
    } catch (error) {
      const failure = error as { code?: string; commandId?: string; submissionUnknown?: boolean };
      if (failure.code === "TARGET_CHANGED" && failure.commandId === commandId &&
          failure.submissionUnknown === false && live === owner && owner.sessionCapabilities === previous)
        delete owner.sessionCapabilities;
      throw error;
    }
  }
  function trajectoryManageId(projectId: string) {
    const id = manageProjectIds.get(projectId);
    if (!id) throw Error("RESYNC_REQUIRED");
    for (const [other, alias] of manageProjectIds) {
      if (other !== projectId && alias === id) throw Error("RESYNC_REQUIRED");
    }
    return id;
  }
  async function trajectoryRead<T>(method: "manage.read" | "desktop.command", projectId: string, params: Fields) {
    const active = current && await current;
    const generation = authoritativeShellGenerations.get(projectId);
    if (!active || closed || socket !== active.ws || !active.permitted(method))
      throw preDispatchError(method + " unavailable");
    const manageProjectId = trajectoryManageId(projectId);
    const request = { ...params, projectId: manageProjectId };
    const result = await active.rpc<T>(method, method === "manage.read" ? request : { command: "manage", request });
    if (closed || socket !== active.ws || generation !== authoritativeShellGenerations.get(projectId) ||
        manageProjectId !== trajectoryManageId(projectId))
      throw Error("RESYNC_REQUIRED");
    return result;
  }
  return {
    domainTransport,
    schedules,
    readExecutionTrace(params) {
      return trajectoryRead("manage.read", params.projectId, { ...params, operation: "executionTrace" });
    },
    readExecutions(params) {
      return trajectoryRead("manage.read", params.projectId, { ...params, operation: "executions" });
    },
    async readExecutionTraceResult({ projectId, threadId, workerThreadId, executionId, uri }) {
      // WorkbenchManageReadParams excludes executionTraceResult. Like Electron, use the
      // Host's desktop manage query lane, with no mutation id or caller-controlled operation.
      const value = await trajectoryRead<{ bytes: number[] }>("desktop.command", projectId, {
        operation: "executionTraceResult", threadId, workerThreadId, executionId, uri,
      });
      if (!Array.isArray(value?.bytes) || value.bytes.some(b => !Number.isInteger(b) || b < 0 || b > 255))
        throw Error("Invalid trace result");
      return value;
    },
    async readMedia({ projectId, threadId, uri }) {
      // The GUI media/read action maps to the chunked attachment.read wire protocol.
      const active = current && await current;
      const serviceGeneration = authoritativeShellGenerations.get(projectId);
      if (!active || !active.permitted("attachment.read") || !serviceGeneration)
        throw preDispatchError("Attachment read unavailable");
      const check = () => {
        if (closed || socket !== active.ws || authoritativeShellGenerations.get(projectId) !== serviceGeneration)
          throw Error("RESYNC_REQUIRED");
      };
      const read = previewReader({ projectId, threadId, serviceGeneration, connectionId: active.connectionId },
        async <T>(method: string, params: Fields) => {
          check();
          const result = await active.rpc<T>(method, params, {
            context: { projectId, serviceGeneration, gatewayGeneration: active.generation, grantRevision: 0 },
          });
          check();
          return result;
        });
      return { bytes: decodeBase64Chunks((await read({ uri })).chunks) };
    },
    async activateProject(projectId, isCurrent) {
      const active = current && (await current);
      const previous = selected;
      // 未指定独立导航归属的操作仍绑定原 Chat 订阅。
      const ownsActivation = isCurrent ?? (() => selected === previous);
      if (
        !active ||
        closed ||
        socket !== active.ws ||
        !active.scopes.includes("submit") ||
        !ownsActivation() ||
        !active.permitted("project.activate")
      )
        throw Object.assign(preDispatchError("ACTIVATION_UNAVAILABLE"), { code: "ACTIVATION_UNAVAILABLE" });
      const result = await active.rpc<RemoteProjectActivateResult>("project.activate", {}, { context: { projectId } });
      const { serviceGeneration } = result;
      if (
        closed ||
        socket !== active.ws ||
        !ownsActivation() ||
        result.projectId !== projectId
      )
        throw preDispatchError("ACTIVATION_FAILED");
      if (result.state !== "ready" || typeof serviceGeneration !== "string" || !serviceGeneration) {
        const codes = {
          workspaceMissing: "WORKSPACE_MISSING",
          credentialHostRestartRequired: "CREDENTIAL_HOST_RESTART_REQUIRED",
          storageLocked: "STORAGE_LOCKED",
          storageAuthorizationRequired: "STORAGE_AUTHORIZATION_REQUIRED",
          migrationBlocked: "MIGRATION_BLOCKED",
        };
        const reason = result.error?.code;
        const code = reason && Object.hasOwn(codes, reason) ? codes[reason]
          : result.state === "pending" ? "ACTIVATION_PENDING"
          : result.reason === "explicitlyStopped" ? "PROJECT_STOPPED" : "ACTIVATION_FAILED";
        throw Object.assign(preDispatchError(code), { code });
      }
      const fresh = await active.rpc<ShellFrame>("shell.subscribe", {});
      if (
        !active.adoptShell(fresh) ||
        !ownsActivation() ||
        !Array.isArray(fresh.snapshot?.projects) ||
        !fresh.snapshot.projects.some(
          (p) => p.projectId === projectId && p.serviceGeneration === serviceGeneration,
        )
      )
        throw preDispatchError("RESYNC_REQUIRED");
      return { connectionId: active.connectionId, serviceGeneration };
    },
    async interruptAccepted(projectId, threadId, serviceGeneration, expectedTurnId, commandId) {
      // 建会首发和延迟发送可能先于 session.open 返回确切的轮次。
      const active = current && await current;
      if (!active || closed || socket !== active.ws || !authority?.capabilities.canInterrupt ||
          !active.permitted("turn.stop")) throw preDispatchError("Stop unavailable");
      resolveServiceGeneration(projectId, serviceGeneration);
      const result = await active.rpc<RemoteCommandResult>("turn.stop", { threadId, expectedTurnId }, {
        commandId, context: { projectId, serviceGeneration, gatewayGeneration: active.generation, grantRevision: 0 },
      });
      if (result.commandId !== commandId || result.method !== "turn.stop" || result.submissionUnknown !== false ||
          result.target?.threadId !== threadId || result.target.expectedTurnId !== expectedTurnId) throw Error("UNKNOWN");
      if (result.admissionState !== "accepted") throw Object.assign(Error(result.error?.code ?? "UNKNOWN"), {
        commandId, submissionUnknown: result.admissionState !== "rejected",
      });
    },
    async readFrozenReceipt(projectId, commandId) {
      const active = await ready();
      if (!active.permitted("command.read")) throw Error("Receipt permission required");
      return active.rpc("command.read", { commandId }, { context: { projectId } });
    },
    async readWorkbenchCommandReceipt(
      commandId: string,
      expectedMethod: WorkbenchCommandMethod,
      expectedConnectionId: string,
    ) {
      if (
        typeof commandId !== "string" ||
        commandId === "00000000-0000-0000-0000-000000000000" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(commandId) ||
        ![
          "library.command",
          "worktree.command",
          "providers.command",
          "plugins.command",
          "manage.command",
          "trajectory.command",
        ].includes(expectedMethod)
      ) {
        throw Error("Invalid commandId or method");
      }
      const active = current && (await current);
      if (
        !active ||
        closed ||
        socket !== active.ws ||
        active.connectionId !== expectedConnectionId ||
        !active.scopes.includes("manage") ||
        !active.permitted("command.read")
      ) {
        return { status: "stillUnknown" };
      }
      try {
        // 工作台写命令回执仅经受信任父连接以无 context 的 command.read 核对，绝不开放给限域 WebView。
        const res = await active.rpc<Record<string, unknown>>("command.read", { commandId });
        if (closed || socket !== active.ws || active.connectionId !== expectedConnectionId) {
          return { status: "stillUnknown" };
        }
        // 必须核对原 commandId、域对应 method、明确结算标记 submissionUnknown === false 及回执，缺证据一律保持 UNKNOWN。
        if (
          !isPlainRecord(res) ||
          res.commandId !== commandId ||
          res.method !== expectedMethod
        ) {
          return { status: "stillUnknown" };
        }
        if (
          res.admissionState === "accepted" &&
          res.submissionUnknown === false &&
          Object.prototype.hasOwnProperty.call(res, "receipt") &&
          res.receipt !== undefined &&
          res.receipt !== null
        ) {
          return { status: "accepted", receipt: res.receipt };
        }
        if (res.admissionState === "rejected" && res.submissionUnknown === false) {
          const err = isPlainRecord(res.error) ? res.error : undefined;
          return {
            status: "rejected",
            code: typeof err?.code === "string" ? err.code : "REJECTED",
            message: typeof err?.message === "string" ? err.message : undefined,
          };
        }
        return { status: "stillUnknown" };
      } catch (error) {
        // Host 对已结算拒绝的 workbench command.read 以结构化 RPC error 返回（workbench_route.rs:531-548）；
        // 传输断开、超时或暂态错误绝不误判为拒绝。
        if (settledReceiptError(error, commandId)) {
          return { status: "rejected", code: error.code, message: error.rpcMessage ?? error.code };
        }
        return { status: "stillUnknown" };
      }
    },
    browser(project, thread) {
      return browser?.target.projectId === project && browser.target.threadId === thread
        ? browser
        : undefined;
    },
    httpOrigin: () => origin,
    connectionIdentity: () =>
      !closed && socket && shell
        ? { connectionId: shell.connectionId, generation: shell.gatewayGeneration }
        : null,
    liveServiceGeneration(projectId: string): string | null {
      // 始终以经 shell.snapshot 与 shell.updated (projects.upsert/remove) 权威维护的项目映射为准，绝不回读已过期快照或只读 RPC 缓存。
      if (closed || !socket || !shell) return null;
      return authoritativeShellGenerations.get(projectId) ?? null;
    },
    async readTaskQuestion(projectId, serviceGeneration, params) {
      const active = current && (await current);
      if (
        !active ||
        closed ||
        socket !== active.ws ||
        !active.permitted("task.question.read") ||
        authoritativeShellGenerations.get(projectId) !== serviceGeneration
      )
        throw preDispatchError("Task question unavailable");
      const result = await active.rpc<RemoteTaskQuestionReadResult>("task.question.read", params, {
        context: { projectId, serviceGeneration },
      });
      if (
        closed ||
        socket !== active.ws ||
        authoritativeShellGenerations.get(projectId) !== serviceGeneration
      )
        throw Error("Task owner changed");
      return result;
    },
    async replyTaskQuestion(projectId, serviceGeneration, params, commandId, connectionId) {
      const active = current && (await current);
      if (
        !active ||
        closed ||
        socket !== active.ws ||
        connectionId !== active.connectionId ||
        !authority?.capabilities.canAnswerTask ||
        !LOWERCASE_UUID_PATTERN.test(commandId) ||
        authoritativeShellGenerations.get(projectId) !== serviceGeneration
      )
        throw preDispatchError("Task reply unavailable");
      const result = await active.rpc<RemoteCommandResult>("task.question.reply", params, {
        commandId,
        context: {
          projectId,
          serviceGeneration,
          gatewayGeneration: active.generation,
          grantRevision: 0,
        },
      });
      if (
        closed ||
        socket !== active.ws ||
        authoritativeShellGenerations.get(projectId) !== serviceGeneration
      )
        throw Error("Task owner changed");
      return result;
    },
    async resolveTaskRunThread(
      params: { sourceProjectId: string; taskId: string; runId?: string },
      expectedConnectionId: string,
    ): Promise<HostThreadResolution> {
      const sourceProjectId = requireNonEmptyId(params.sourceProjectId, "sourceProjectId");
      const taskId = requireNonEmptyId(params.taskId, "taskId");
      const runId =
        params.runId !== undefined ? requireNonEmptyId(params.runId, "runId") : undefined;
      const active = current && (await current);
      if (
        !active ||
        closed ||
        socket !== active.ws ||
        active.connectionId !== expectedConnectionId ||
        !active.permitted("manage.read")
      ) {
        throw preDispatchError("Host manage.read unavailable");
      }
      // 复用与 Electron（useRunHistory.ts）一致的既有只读 manage.read(taskRun | task)，零壳专属 Host RPC。
      const raw = await active.rpc<Record<string, unknown>>(
        "manage.read",
        runId !== undefined
          ? { operation: "taskRun", projectId: sourceProjectId, taskId, runId }
          : { operation: "task", projectId: sourceProjectId, taskId },
      );
      if (closed || socket !== active.ws || active.connectionId !== expectedConnectionId) {
        throw Error("Host connection changed");
      }
      const run =
        runId !== undefined
          ? isPlainRecord(raw?.run)
            ? raw.run
            : isPlainRecord(raw)
              ? raw
              : undefined
          : Array.isArray(raw?.runs) && raw.runs.length > 0 && isPlainRecord(raw.runs[0])
            ? raw.runs[0]
            : undefined;
      const threadId =
        typeof run?.threadId === "string" && run.threadId.trim().length > 0 ? run.threadId : null;
      if (!threadId) {
        return { kind: "inspectorOnly", reason: "noCoreThread" };
      }
      const projectId =
        typeof run?.executionProjectId === "string" && run.executionProjectId.trim().length > 0
          ? run.executionProjectId
          : sourceProjectId;
      const serviceGeneration = authoritativeShellGenerations.get(projectId);
      if (!serviceGeneration) {
        return { kind: "inspectorOnly", reason: "noCoreThread" };
      }
      return { kind: "coreThread", projectId, serviceGeneration, threadId };
    },
    surfaceBootstrap: {
      mint(params: SurfaceMintParams, expectedConnectionId: string) {
        return surfaceRpc<SurfaceMintResult>(
          "web.mintSurfaceBootstrap",
          params,
          expectedConnectionId,
        );
      },
      redeem(params: SurfaceRedeemParams, expectedConnectionId: string) {
        return surfaceRpc<SurfaceRedeemResult>(
          "web.redeemSurfaceBootstrap",
          params,
          expectedConnectionId,
        );
      },
      revoke(params: SurfaceRevokeParams, expectedConnectionId: string) {
        return surfaceRpc<SurfaceRevokeResult>(
          "web.revokeSurfaceBootstrap",
          params,
          expectedConnectionId,
        );
      },
    },
    async readNativeReceipt(commandId,method,connectionId) {
      const active = current && await current;
      if (!active || closed || socket !== active.ws || active.connectionId!==connectionId ||
          !authority?.nativeDesktop || !active.scopes.includes("manage")) throw preDispatchError("Native receipt unavailable");
      requireLowerUuid(commandId, "commandId");
      let result: Fields | null;
      try {
        result = await active.native.read<Fields | null>("native.receipt", { commandId });
      } catch (error) {
        if (!closed && socket === active.ws && settledReceiptError(error, commandId))
          return { status: "rejected", code: error.code, message: error.rpcMessage ?? error.code };
        return { status: "stillUnknown" };
      }
      if (closed || socket!==active.ws || result?.commandId!==commandId || result.method!==method ||
          result.submissionUnknown!==false)return {status:"stillUnknown"};
      if(result.admissionState==="rejected")return {status:"rejected"};
      if(result.admissionState==="accepted"&&isPlainRecord(result.receipt))return {status:"accepted",receipt:result.receipt};
      return {status:"stillUnknown"};
    },
    openTerminalWindow(projectId){
      const identity=authority;
      const connection=current;
      if(!connection||!identity?.nativeDesktop||!identity.capabilities.canTerminal||!shell||!origin||closed)throw preDispatchError("Terminal access denied");
      return terminalWindow(projectId,{
        hostId:identity.hostId,generation:shell.gatewayGeneration,
        websocketUrl:"ws"+origin.slice(4)+"/host/socket",
        current:()=>!closed&&current===connection&&authority===identity,
        async localCall<T>(method:string,params:Fields){return (await connection).localCall<T>(method,params)}
      },openSocket);
    },
    async resolveWorkspace(projectId,threadId) {
      const active=await ready();
      const value=await active.native.read<{root:string;generation:string;projectId:string}>("workspace.resolve",{projectId,threadId});
      if(closed || socket!==active.ws || value.generation!==active.generation || value.projectId!==projectId) throw Error("Workspace changed");
      return value.root;
    },
    async setProjectlessDirectory(path: string, expectedConnectionId: string) {
      if (typeof path !== "string" || !path.startsWith("/") || path.length > 4096) {
        throw Error("Invalid task folder path");
      }
      const active = current && (await current);
      if (
        !active ||
        closed ||
        socket !== active.ws ||
        active.connectionId !== expectedConnectionId ||
        !active.scopes.includes("manage") ||
        !active.methods.includes("projectless.command")
      ) throw preDispatchError("Projectless directory unavailable");
      const result = await active.native.write("projectless.command", {operation:"directory",path},crypto.randomUUID());
      if (closed || socket !== active.ws || active.connectionId !== expectedConnectionId) {
        throw Error("Host connection changed");
      }
      return {
        directory: typeof result?.directory === "string" ? result.directory : path,
      };
    },
    async prepareProjectless(requestId: string) {
      const active = current && (await current);
      if (
        !active ||
        closed ||
        socket !== active.ws ||
        !active.scopes.includes("manage") ||
        !active.methods.includes("projectless.command")
      ) throw preDispatchError("Projectless workspace unavailable");
      const result = await active.native.write(
        "projectless.command",
        { operation: "prepare", requestId },
        requestId,
      );
      if (closed || socket !== active.ws) {
        throw Error("Host connection changed");
      }
      const projectId = typeof result?.projectId === "string" ? result.projectId : "";
      if (!projectId) throw Error("Invalid projectless prepare response");
      return { projectId };
    },
    async projectlessCatalog() {
      const active = current && (await current);
      if (
        !active ||
        closed ||
        socket !== active.ws ||
        !active.methods.includes("projectless.command")
      ) throw preDispatchError("Projectless catalog unavailable");
      const result = await active.native.read("projectless.command", { operation: "catalog" });
      if (closed || socket !== active.ws) {
        throw Error("Host connection changed");
      }
      if (!isPlainRecord(result) || !Array.isArray(result.models)) throw Error("Invalid projectless catalog");
      return result;
    },
    settingsLocalAvailable: !!options?.settingsLocalCall,
    async settingsRequest(target, call) {
      const route = settingsRoute(call);
      const { method, params, commandId } = call;
      const active = current && await current;
      const currentProject = () => !target.serviceGeneration || (!!target.projectId &&
        authoritativeShellGenerations.get(target.projectId) === target.serviceGeneration);
      const readMethod = (method === "browser.runtime.status" || method === "browser.profile.query" ||
        method === "diagnostics.healthSummary") && active?.methods.includes(method);
      if (!route || !active || closed || socket !== active.ws ||
          active.connectionId !== target.connectionId || active.generation !== target.generation ||
          authority?.hostId !== target.hostId || authority?.principal !== "local-desktop" ||
          authority.capabilities.scopedSettingsCapabilities ||
          isOlderManagementHost(authority.capabilities, route === "local" || readMethod ? null : method) ||
          !active.scopes.includes("manage") || !active.settingsAvailable ||
          (method === "desktop.command" && params.command === "configure" && !active.scopes.includes("submit")) ||
          !currentProject() || (params.sourceId !== undefined && params.sourceId !== target.sourceId) ||
          (commandId !== undefined && (!LOWERCASE_UUID_PATTERN.test(commandId) ||
            commandId === "00000000-0000-0000-0000-000000000000")))
        throw preDispatchError("Settings target unavailable");
      let result: unknown;
      if (route === "local") {
        // Unix 方法不能借用 WebSocket 权限。仅允许显式绑定的同代本地桥。
        if (!options?.settingsLocalCall ||
            (params.expectedGeneration !== undefined && params.expectedGeneration !== active.generation))
          throw preDispatchError("Local settings bridge unavailable");
        result = await options.settingsLocalCall(target, method as Parameters<LocalSettingsCall>[1], params);
      } else {
        if (!active.permitted(method) && !readMethod)
          throw preDispatchError("Settings method unavailable");
        const extra: Fields = commandId ? { commandId } : {};
        // loopback 运行时要求活动 Core，空项目和停机项目使用同一代本机父连接。
        // 桌面预取只由 loopback 授权，不得转换为用户安装请求。
        const localRuntime = route === "browser" && method.startsWith("browser.runtime.") &&
          !target.serviceGeneration;
        if (localRuntime) {
          if (!active.localRuntime || !options?.settingsLocalCall || params.trigger !== undefined ||
              params.expectedGeneration !== undefined || params.commandId !== undefined)
            throw preDispatchError("Local browser runtime unavailable");
          result = await options.settingsLocalCall(target, method as Extract<typeof method, `browser.runtime.${string}`>, {
            ...params, expectedGeneration: active.generation, ...(commandId && { commandId }),
          });
        } else if (route === "browser") {
          const { projectId, serviceGeneration } = target;
          if (!projectId || !serviceGeneration || (method.startsWith("browser.profile.") &&
              (params.projectId !== projectId || params.serviceGeneration !== serviceGeneration)))
            throw preDispatchError("Browser project unavailable");
          extra.context = { projectId, serviceGeneration, gatewayGeneration: active.generation, grantRevision: 0 };
          result = await active.rpc(method, params, extra);
        } else if (method === "worktree.project.add") {
          result = await active.native.write(method, params, requireLowerUuid(commandId,"commandId"));
        } else if (method === "desktop.command" && params.command === "resources") {
          result = await active.native.resources(params.request as Fields, commandId);
        } else {
          result = await active.rpc(method, params, extra);
        }
      }
      if (closed || socket !== active.ws || !currentProject()) throw Error("Settings target changed");
      return result;
    },
    async localSettings(method, params, connectionId) {
      const active = current && (await current);
      if (!active || closed || socket !== active.ws || connectionId !== active.connectionId ||
          authority?.principal !== "local-desktop" ||
          !active.scopes.includes("manage")) throw preDispatchError("Local settings unavailable");
      const value = await callLocalSettings(authority.hostId, active.generation, connectionId, method, params);
      if (closed || socket !== active.ws) throw Error("Host connection changed");
      return value;
    },
    // resources 没有 requestId，manage 的插件操作返回 Core 原始结果，不能套用普通写回执。
    // 命令与操作必须成对穷举校验，未知命令或错配组合一律在本地拒绝（notDispatched=true，零派发）。
    async settingsDesktop(sourceId, command, request, connectionId) {
      const active = current && (await current);
      if (!active || closed || socket !== active.ws || connectionId !== active.connectionId ||
          !active.scopes.includes("manage") || !active.permitted("desktop.command"))
        throw preDispatchError("Settings connection unavailable");
      let operations: readonly string[];
      if (command === "resources") {
        operations = ["skills", "skillRead", "skillToggle", "skillSave"];
      } else if (command === "manage") {
        operations = [
          "pluginArchiveImport", "pluginHooksConfigure", "pluginAuth", "pluginAuthCredential",
          "pluginConnection", "pluginComponentConfigure", "pluginUserConfigSave", "pluginSetup",
          "pluginDevelopmentLink", "pluginDevelopmentUnlink", "pluginReadiness", "pluginSubmission",
        ];
      } else {
        throw preDispatchError("Unexpected settings command");
      }
      if (!isPlainRecord(request) || !Object.hasOwn(request, "operation") ||
          typeof request.operation !== "string" || !operations.includes(request.operation))
        throw preDispatchError("Unexpected settings operation");
      const result = command === "resources" ? await active.native.resources(request)
        : request.operation === "pluginArchiveImport"
          ? await active.native.write("plugins.importArchive", request, requireLowerUuid(request.requestId,"requestId"))
          : await active.rpc<unknown>("desktop.command", { sourceId, command, request });
      if (closed || socket !== active.ws) throw Error("Host connection changed");
      return result;
    },
    async workbenchRead<T = Record<string, unknown>>(
      method: WorkbenchReadMethod,
      params: Record<string, unknown> = {},
      context?: { projectId?: string; serviceGeneration?: string },
    ): Promise<T> {
      const active = current && (await current);
      if (!active || closed || socket !== active.ws) {
        throw preDispatchError("Host unavailable");
      }
      const nav = Array.isArray(shell?.snapshot?.navigation)
        ? (shell.snapshot.navigation as Array<{ sourceId?: unknown; state?: unknown }>)
        : [];
      const activeSource = nav.find(
        (entry) => typeof entry?.sourceId === "string" && entry.state === "available",
      )?.sourceId as string | undefined;

      if (authority?.nativeDesktop && method === "desktop.command" && params.command === "workspace") {
        if (!isPlainRecord(params.request) || !["search","list"].includes(String(params.request.operation))) throw preDispatchError("Invalid workspace query");
        const result=await active.native.read<T>("workspace.command", params.request);
        if (closed || socket !== active.ws) throw Error("Host connection changed");
        return result;
      }
      if (method === "browser.provider.effective") {
        if (active.methods.includes("browser.provider.effective")) {
          return active.rpc<T>("browser.provider.effective", {});
        }
        const snap = isPlainRecord(shell?.snapshot) ? shell.snapshot : undefined;
        return ((snap?.browserProviderEffective ?? null) as unknown) as T;
      }
      if (method === "projectless.summary") {
        if(authority?.nativeDesktop)return active.localCall<T>("projectless.summary");
        throw preDispatchError("Projectless directory unavailable");
      }
      if (method === "browser.runtime.status") {
        if (!active.methods.includes("browser.runtime.status")) {
          throw preDispatchError("browser.runtime.status unavailable");
        }
        const projectId = context?.projectId ?? live?.projectId ?? selected?.projectId;
        const serviceGeneration = projectId && authoritativeShellGenerations.get(projectId);
        if (!projectId || !serviceGeneration) throw preDispatchError("NO_READY_PROJECT");
        if (context?.serviceGeneration && context.serviceGeneration !== serviceGeneration)
          throw preDispatchError("RESYNC_REQUIRED");
        const result = await active.rpc<T>(method, {}, {
          context: { projectId, serviceGeneration, gatewayGeneration: active.generation, grantRevision: 0 },
        });
        if (closed || socket !== active.ws || authoritativeShellGenerations.get(projectId) !== serviceGeneration ||
            (!context?.projectId && projectId !== (live?.projectId ?? selected?.projectId)))
          throw Error("RESYNC_REQUIRED");
        return result;
      }
      if (method === "project.models") {
        if (!active.permitted("project.models")) {
          throw preDispatchError("project.models unavailable");
        }
        const projectId = context?.projectId ?? (typeof params.projectId === "string" ? params.projectId : undefined);
        if (!projectId) throw preDispatchError("Missing projectId for project.models");
        return modelsFor<T>(active, projectId);
      }
      if (!active.permitted(method)) {
        throw preDispatchError(`${method} unavailable`);
      }
      const needsSource =
        method === "worktree.read" ||
        method === "providers.read" ||
        method === "manage.read" ||
        method === "tasks.read" ||
        method === "desktop.command";
      const wireParams: Record<string, unknown> = { ...params };
      if (needsSource && wireParams.sourceId === undefined && activeSource) {
        wireParams.sourceId = activeSource;
      }
      const result = await active.rpc<T>(method, wireParams);
      if (closed || socket !== active.ws) throw Error("Host connection changed");
      return result;
    },
    async workbenchWrite<T = Record<string, unknown>>(
      method: WorkbenchWriteMethod,
      params: Record<string, unknown>,
      writeOptions: { commandId: string; expectedConnectionId?: string },
    ): Promise<WorkbenchWriteResult<T>> {
      const { commandId, expectedConnectionId } = writeOptions;
      if (
        typeof commandId !== "string" ||
        commandId === "00000000-0000-0000-0000-000000000000" ||
        !LOWERCASE_UUID_PATTERN.test(commandId)
      ) {
        throw preDispatchError("Invalid commandId");
      }
      const active = current && (await current);
      if (
        !active ||
        closed ||
        socket !== active.ws ||
        (expectedConnectionId !== undefined && active.connectionId !== expectedConnectionId)
      ) {
        throw preDispatchError("Host connection unavailable");
      }
      if (!active.scopes.includes("manage") || !active.permitted(method)) {
        throw preDispatchError(`Permission required for ${method}`);
      }
      const nav = Array.isArray(shell?.snapshot?.navigation)
        ? (shell.snapshot.navigation as Array<{ sourceId?: unknown; state?: unknown }>)
        : [];
      const activeSource = nav.find(
        (entry) => typeof entry?.sourceId === "string" && entry.state === "available",
      )?.sourceId as string | undefined;
      const wireParams: Record<string, unknown> = { ...params };
      if (method !== "plugins.command" && wireParams.sourceId === undefined) {
        if (activeSource) {
          wireParams.sourceId = activeSource;
        } else if (method === "worktree.command") {
          wireParams.sourceId = "host";
        }
      }
      if (method === "desktop.command") {
        // desktop.command 在 Host 侧要求无外层 commandId，幂等键必须由适配器强制注入/核对为 request.requestId === commandId。
        const preparedParams = prepareDesktopCommandWriteParams(wireParams, commandId);
        try {
          const raw = await active.rpc<Record<string, unknown>>("desktop.command", preparedParams);
          if (closed || socket !== active.ws) {
            throw Object.assign(new Error("Host disconnected before confirmation"), {
              submissionUnknown: true,
              commandId,
              method,
            });
          }
          return interpretDesktopCommandWriteResponse<T>(raw, commandId, method, preparedParams);
        } catch (error) {
          const failure = error as {
            rpcError?: boolean;
            submissionUnknown?: boolean;
            notDispatched?: boolean;
            code?: string;
            reason?: string;
            rpcMessage?: string;
            message?: string;
          };
          if (failure?.notDispatched === true) throw error;
          if (failure?.rpcError === true && failure.submissionUnknown === false) {
            throw Object.assign(new Error(failure.rpcMessage || failure.code || "Command rejected"), {
              code: failure.code,
              ...(failure.reason !== undefined && { reason: failure.reason }),
              submissionUnknown: false,
              commandId,
              method,
            });
          }
          throw Object.assign(
            new Error(
              failure?.message ||
                "Desktop write command outcome unknown; verify receipt before retrying.",
            ),
            {
              submissionUnknown: true,
              commandId,
              method,
            },
          );
        }
      }
      try {
        const res = await active.rpc<Record<string, unknown>>(method, wireParams, { commandId });
        if (
          !closed &&
          socket === active.ws &&
          isPlainRecord(res) &&
          res.commandId === commandId &&
          res.method === method &&
          res.admissionState === "rejected" &&
          res.submissionUnknown === false
        ) {
          throw hostRpcError(method, res);
        }
        if (
          closed ||
          socket !== active.ws ||
          !isPlainRecord(res) ||
          res.commandId !== commandId ||
          res.admissionState !== "accepted" ||
          res.method !== method ||
          res.submissionUnknown !== false ||
          (method === "manage.command" &&
            (!Object.prototype.hasOwnProperty.call(res, "receipt") ||
              res.receipt === undefined ||
              res.receipt === null))
        ) {
          throw Object.assign(new Error("Write command outcome unknown; verify receipt before retrying."), {
            submissionUnknown: true,
            commandId,
            method,
          });
        }
        if(method==="providers.command" && authority?.nativeDesktop){
          try {
            const env=await active.localCall<{configurationError:boolean}>("native.refreshEnv");
            if(env.configurationError)options?.onNotice?.("Invalid Host configuration. Fix config.toml and reconnect.");
          }catch(error){options?.onNotice?.(String(error))}
        }
        return {
          commandId: res.commandId,
          method: res.method as WorkbenchWriteMethod,
          admissionState: "accepted",
          submissionUnknown: res.submissionUnknown,
          receipt: res.receipt as T | undefined,
        };
      } catch (error) {
        const failure = error as {
          rpcError?: boolean;
          submissionUnknown?: boolean;
          notDispatched?: boolean;
          code?: string;
          reason?: string;
          rpcMessage?: string;
          message?: string;
        };
        if (failure?.notDispatched === true) throw error;
        if (failure?.rpcError === true && failure.submissionUnknown === false) {
          throw Object.assign(new Error(failure.rpcMessage || failure.code || "Command rejected"), {
            code: failure.code,
            ...(failure.reason !== undefined && { reason: failure.reason }),
            submissionUnknown: false,
            commandId,
            method,
          });
        }
        throw Object.assign(
          new Error(failure?.message || "Write command outcome unknown; verify receipt before retrying."),
          {
            submissionUnknown: true,
            commandId,
            method,
          },
        );
      }
    },
    refreshShell() {
      if (refreshingShell) return refreshingShell;
      const run = (async () => {
        const active = current && (await current);
        if (!active || closed || socket !== active.ws || !shell) throw preDispatchError("Host unavailable");
        try {
          const fresh = await active.rpc<ShellFrame>("shell.subscribe", {});
          if (!active.adoptShell(fresh)) throw Error("RESYNC_REQUIRED");
        } catch (error) {
          if (!closed && socket === active.ws) {
            active.scheduleShellRecovery(shellRecoveryDelayMs);
          }
          throw error;
        }
      })().finally(() => {
        if (refreshingShell === run) refreshingShell = undefined;
      });
      refreshingShell = run;
      return run;
    },
    composerLive: (identity) => !closed && live === identity &&
      authoritativeShellGenerations.get(identity.projectId) === identity.serviceGeneration,
    async composerSend(identity, commandId, params) {
      const active = current && await current;
      if (!active?.writable || closed || socket !== active.ws || !live || live !== identity ||
          live.threadId !== params.threadId || !Number.isSafeInteger(params.expectedConfigRevision))
        throw preDispatchError("Session changed");
      return submitTurn(active, live, commandId, params);
    },
    composerControl: (identity, commandId, params) =>
      scoped(true, "session.control", { ...params, commandId }, identity),
    async composerConfigure(identity, selection, alias) {
      const active = current && await current;
      if (!active || closed || socket !== active.ws || live !== identity ||
          !active.permitted("desktop.command") || !active.scopes.includes("manage"))
        throw preDispatchError("Session changed");
      // 桌面 configure 不回显请求号，只在 submit_shared 完成后返回快照。调用方还须复读配置。
      const raw = await active.rpc<unknown>("desktop.command", {
        sourceId: alias?.sourceId,
        command: "configure",
        request: {
          projectId: alias?.projectId ?? identity.projectId,
          threadId: identity.threadId,
          requestId: crypto.randomUUID(),
          ...selection,
        },
      });
      if (live !== identity || closed || socket !== active.ws || !isPlainRecord(raw) ||
          !Array.isArray(raw.projects) || !isPlainRecord(raw.library))
        throw Error("Configuration unconfirmed");
    },
    async composerModels(projectId, serviceGeneration) {
      const active = current && await current;
      if (!active || closed || socket !== active.ws || !active.permitted("project.models"))
        throw preDispatchError("Catalog unavailable");
      // 首帧仅借用目录展示，不能凭模型列表给线程授予实时租约。
      if (!serviceGeneration && deferred) {
        const catalog = await active.rpc<RemoteProjectModelsResult>("project.models", {}, { context: { projectId } });
        if (closed || active.ws !== socket || catalog.projectId !== projectId ||
            catalog.gatewayGeneration !== active.generation || !Array.isArray(catalog.models)) throw Error("Catalog changed");
        return catalog.serviceGeneration ? catalog : { ...catalog, features: undefined };
      }
      resolveServiceGeneration(projectId, serviceGeneration);
      // 分页摘要只有能力位，完整目录才有强度列表、不可用原因和权限能力。
      const [full, summary] = await Promise.all([
        active.rpc<RemoteProjectModelsResult>("project.models", {}, { context: { projectId } }),
        pagedModels(active) ? modelsFor<RemoteProjectModelsPageResult>(active, projectId) : undefined,
      ]);
      const page = summary ?? full;
      resolveServiceGeneration(projectId, serviceGeneration);
      if (closed || active.ws !== socket || page.projectId !== projectId || full.projectId !== projectId ||
          full.gatewayGeneration !== active.generation ||
          (page.serviceGeneration && page.serviceGeneration !== serviceGeneration) ||
          (full.serviceGeneration && full.serviceGeneration !== serviceGeneration))
        throw Error("Catalog changed");
      if (!full.serviceGeneration) {
        // 持久目录的 available 描述模型本身。没有实时租约时不授予会话能力，选择后另验实时目录。
        if (!selected || live || selected.projectId !== projectId || selected.serviceGeneration !== serviceGeneration)
          throw Error("Catalog changed");
        return { ...full, features: undefined };
      }
      if (!("catalogRevision" in page)) return full;
      const flags = new Map(page.models.map(m => [JSON.stringify([m.provider, m.id]), m.supportedParams]));
      return {
        ...full,
        models: full.models.map(m => ({
          ...m,
          supportedParams: flags.get(JSON.stringify([m.providerId, m.modelId])),
        })),
      };
    },
    request: (method, params) => scoped(false, method, params),
    // 审批必须经过绑定当前订阅、审阅令牌及授权范围的 SessionActions。
    command: (method, params) =>
      method === "interaction.respond"
        ? Promise.reject(preDispatchError("Use session actions"))
        : scoped(true, method, params),
    actions: (identity) =>
      sessionActions(
        identity,
        (method, params) => scoped(false, method, params, identity),
        (method, params) => scoped(true, method, params, identity),
      ),
    deferred: () => closed ? undefined : deferred?.commands,
    authority: () => authority,
    swarm: () => swarm,
    async subscribeShell(listener) {
      shellListener = listener;
      await ready();
    },
    async openThread(projectId, threadId, expectedServiceGeneration) {
      const selectedSession = selectSession();
      const {
        rpc,
        writable,
        generation,
        connectionId,
        ws,
        permitted,
        methods,
        negotiatedCapabilities,
      } = await ready();
      if (!selectedSession()) throw Error("Session changed");
      const closeOpenedSubscription = (subId: string | undefined, svcGen: string | undefined) => {
        if (!closed && ws === socket && subId && svcGen) {
          void rpc(
            "subscription.close",
            { subscriptionId: subId },
            { context: { projectId, serviceGeneration: svcGen } },
          ).catch(() => {});
        }
      };
      if (expectedServiceGeneration !== undefined) {
        const currentLiveGen = authoritativeShellGenerations.get(projectId);
        if (!currentLiveGen || currentLiveGen !== expectedServiceGeneration) {
          throw Error("Project serviceGeneration mismatch");
        }
      }
      detach();
      const previous = selected;
      selected = live = undefined;
      if (previous) {
        await rpc(
          "subscription.close",
          { subscriptionId: previous.subscriptionId },
          {
            context: {
              projectId: previous.projectId,
              serviceGeneration: previous.serviceGeneration,
            },
          },
        );
        if (!selectedSession() || ws !== socket) throw Error("Session changed");
        if (expectedServiceGeneration !== undefined) {
          const currentLiveGen = authoritativeShellGenerations.get(projectId);
          if (!currentLiveGen || currentLiveGen !== expectedServiceGeneration) {
            throw Error("Project serviceGeneration mismatch");
          }
        }
      }
      const { snapshot, access, ...identity } = await rpc<OpenResult>(
        "session.open",
        { threadId, view: "conversation", mode: expectedServiceGeneration ? "live" : "auto" },
        {
          context: {
            projectId,
            ...(expectedServiceGeneration !== undefined
              ? { serviceGeneration: expectedServiceGeneration }
              : {}),
          },
        },
      ).catch((error) => {
        if (
          !negotiatedCapabilities.includes("persistedHistoryV1") &&
          error?.code === "CORE_UNAVAILABLE"
        )
          throw Error("PERSISTED_HISTORY_NOT_NEGOTIATED");
        throw error;
      });
      if (access?.kind === "persisted" && !negotiatedCapabilities.includes("persistedHistoryV1")) {
        closeOpenedSubscription(identity.subscriptionId, identity.serviceGeneration);
        throw Error("PERSISTED_HISTORY_NOT_NEGOTIATED");
      }
      // 响应返回后必须同时对比预期代际与最新 shell 权威代际表，防止在途换代/移除期间迟到响应覆盖或静默打开旧代会话。
      if (expectedServiceGeneration !== undefined) {
        const latestAuthGen = authoritativeShellGenerations.get(projectId);
        if (
          identity.serviceGeneration !== expectedServiceGeneration ||
          !latestAuthGen ||
          latestAuthGen !== expectedServiceGeneration
        ) {
          closeOpenedSubscription(identity.subscriptionId, identity.serviceGeneration);
          throw Error("Project serviceGeneration mismatch");
        }
      }
      if (
        closed ||
        ws !== socket ||
        !selectedSession() ||
        !identity.serviceGeneration ||
        !identity.subscriptionId ||
        (snapshot.thread as { id?: string })?.id !== threadId ||
        identity.connectionId !== connectionId ||
        identity.gatewayGeneration !== generation ||
        identity.projectId !== projectId ||
        identity.threadId !== threadId
      ) {
        closeOpenedSubscription(identity.subscriptionId, identity.serviceGeneration);
        throw Error("Foreign session snapshot");
      }
      const resume = disconnectedPage;
      disconnectedPage = undefined;
      selected = identity;
      live = access && access.kind !== "live" ? undefined : identity;
      if (
        live &&
        methods.includes("browser.session.subscribe") &&
        permitted("browser.session.open")
      ) {
        const context = { projectId, serviceGeneration: identity.serviceGeneration };
        const request: Request = async <T>(method: string, params: Fields, commandId?: string) => {
          const close = method === "subscription.close",
            receipt = method === "command.read";
          if (closed || socket !== ws || (!close && live !== identity))
            throw Error("Browser disconnected");
          const runtimeRead = method === "browser.runtime.status" && methods.includes(method);
          if (
            !close &&
            !runtimeRead &&
            method !== "browser.session.subscribe" &&
            !permitted(method)
          )
            throw Error("Permission required");
          const result = await rpc<T>(method, params, {
            commandId,
            context: close
              ? context
              : receipt
                ? { projectId }
                : { ...context, gatewayGeneration: generation, grantRevision: 0 },
          });
          if (!close && (closed || socket !== ws || live !== identity)) {
            if (method === "browser.session.subscribe" && ws === socket && !closed)
              await rpc(
                "subscription.close",
                { subscriptionId: (result as Fields).subscriptionId },
                { context },
              );
            throw Error("Browser disconnected");
          }
          return result;
        };
        browserKey = JSON.stringify([
          owner,
          generation,
          projectId,
          identity.serviceGeneration,
          threadId,
        ]);
        const browserInteractiveV1 = negotiatedCapabilities.includes("browserInteractiveV1");
        const hostSupportsRecoveryAction =
          browserInteractiveV1 ||
          authority?.nativeDesktop === true ||
          (isPlainRecord(shell?.snapshot) &&
            isPlainRecord(shell.snapshot.browserProviderEffective));
        const pendingCommand = pendingBrowserCommands.get(browserKey);
        browser = new Viewport(
          { ...context, threadId },
          request,
          undefined,
          pendingCommand ? { pages: [], pendingCommand } : undefined,
          methods.includes("browser.runtime.status"),
          browserInteractiveV1,
          { principal: owner, gatewayGeneration: generation, connectionId: identity.connectionId },
          hostSupportsRecoveryAction,
          resume?.key === browserKey ? resume.page : undefined,
        );
      }
      return {
        snapshot,
        writable: writable && (live !== undefined || permitted("project.activate") || !!deferred),
        access: access ?? { kind: "live" },
        identity,
      };
    },
    async sendTurn({
      requestId,
      connectionId,
      subscriptionId,
      projectId,
      threadId,
      text,
      attachments,
      expectedTurnId,
      expectedConfigRevision,
      serviceGeneration,
      gatewayGeneration,
    }) {
      const active = current && (await current);
      if (
        closed ||
        !active?.writable ||
        active.ws !== socket ||
        !live ||
        live.connectionId !== connectionId ||
        live.subscriptionId !== subscriptionId ||
        live.projectId !== projectId ||
        live.threadId !== threadId ||
        live.serviceGeneration !== serviceGeneration ||
        !Number.isSafeInteger(expectedConfigRevision) ||
        !serviceGeneration ||
        active.generation !== gatewayGeneration
      )
        return {
          outcome: "rejected",
          code: "RESYNC_REQUIRED",
          message: "Reopen the conversation",
          noMutation: true,
        };
      try {
        return receipt(
          await submitTurn(active, live, requestId, {
            threadId,
            text,
            expectedConfigRevision: expectedConfigRevision!,
            attachments,
            ...(expectedTurnId && { enqueue: true, expectedTurnId }),
          }),
          requestId,
          projectId,
          threadId,
        );
      } catch (error) {
        const failure = error as { code?: string; submissionUnknown?: boolean; commandId?: string };
        if (failure.code && failure.commandId === requestId && failure.submissionUnknown === false) {
          return {
            outcome: "rejected",
            code: failure.code,
            message: failure.code,
            noMutation: false,
          };
        }
        throw error;
      }
    },
    async checkCommandReceipt(requestId, projectId, threadId) {
      const active = await ready();
      // 查回执只要求当前选中同一线程，持久历史也必须能在激活前解除未决提交锁。
      const bound = live ?? selected;
      if (
        !authority?.capabilities.canCheckReceipt ||
        !bound ||
        bound.projectId !== projectId ||
        bound.threadId !== threadId
      )
        return { outcome: "stillUnknown" };
      const lookup = (projectId: string) => active.rpc<unknown>(
        "command.read", { commandId: requestId }, { context: { projectId } },
      );
      const logical = deferred ? logicalProjects.get(projectId) ?? projectId : projectId;
      let value = await lookup(logical);
      // 原账本只有命令号。延迟命令归逻辑项目，普通实时写仍按执行项目查账。
      if (logical !== projectId && isPlainRecord(value) && value.commandId === requestId &&
          value.admissionState === "notFound" && !("preparationPhase" in value))
        value = await lookup(projectId);
      if (deferred && isPlainRecord(value) && "preparationPhase" in value) {
        const r = parseReceipt(value);
        if (!r || r.commandId !== requestId || r.threadId !== threadId || r.executionProjectId !== projectId)
          return { outcome: "stillUnknown" };
        if (r.preparationPhase === "accepted")
          return "turnId" in r ? { outcome: "accepted", turnId: r.turnId } : { outcome: "accepted", queueItemId: r.queueItemId };
        if (r.preparationPhase === "rejected" || r.preparationPhase === "cancelled") {
          const code = r.preparationPhase === "rejected" ? r.error.code : "CANCELLED";
          return { outcome: "rejected", code, message: code, noMutation: false };
        }
        return { outcome: "stillUnknown" };
      }
      return receipt(value, requestId, projectId, threadId);
    },
    onDisconnect(listener) {
      disconnectListeners.add(listener);
      return () => {
        disconnectListeners.delete(listener);
      };
    },
    onSessionEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async watchThread(projectId, threadId, serviceGeneration) {
      const active = await ready();
      if (closed || socket !== active.ws) throw Error("Host unavailable");
      if (!active.methods.includes("session.watch") || !active.methods.includes("subscription.close")) {
        throw Error("session.watch unavailable");
      }
      const resolvedGeneration = resolveServiceGeneration(projectId, serviceGeneration);
      if (!resolvedGeneration) {
        throw Error("Service generation required for session.watch");
      }
      const watchKey = JSON.stringify([projectId, threadId]);
      const token = (watchGenerations.get(watchKey) ?? 0) + 1;
      watchGenerations.set(watchKey, token);
      const held = [...staged.values()].find(({ open, adopted }) => !adopted &&
        open.projectId === projectId && open.threadId === threadId && open.serviceGeneration === resolvedGeneration);
      if (held) held.adopted = true;
      // 同一目标重订前先释放旧 watch 槽，避免重复占用 Host MAX_WATCHED 配额。
      for (const [oldSubId, entry] of watched) {
        if (entry.projectId === projectId && entry.threadId === threadId && oldSubId !== held?.open.subscriptionId) {
          staged.delete(oldSubId);
          watched.delete(oldSubId);
          watchedListeners.delete(oldSubId);
          void active
            .rpc(
              "subscription.close",
              { subscriptionId: oldSubId },
              {
                context: {
                  projectId: entry.projectId,
                  serviceGeneration: entry.serviceGeneration,
                },
              },
            )
            .catch(() => {});
        }
      }
      const { snapshot, access, ...identity } = held?.open ?? await active.rpc<OpenResult>(
        "session.watch",
        { threadId, view: "conversation" },
        { context: { projectId, serviceGeneration: resolvedGeneration } },
      );
      const stale =
        closed ||
        active.ws !== socket ||
        watchGenerations.get(watchKey) !== token;
      const validIdentity =
        Boolean(identity.serviceGeneration) &&
        Boolean(identity.subscriptionId) &&
        (snapshot.thread as { id?: string } | undefined)?.id === threadId &&
        identity.connectionId === active.connectionId &&
        identity.gatewayGeneration === active.generation &&
        identity.projectId === projectId &&
        identity.threadId === threadId &&
        identity.subscriptionId !== live?.subscriptionId;
      if (stale || !validIdentity) {
        // 过期或非法响应若已在 Host 侧占槽，立即显式关闭，防止泄漏 MAX_WATCHED 名额。
        if (!closed && active.ws === socket && identity.subscriptionId && identity.subscriptionId !== live?.subscriptionId) {
          void active
            .rpc(
              "subscription.close",
              { subscriptionId: identity.subscriptionId },
              {
                context: {
                  projectId: identity.projectId || projectId,
                  serviceGeneration: identity.serviceGeneration || resolvedGeneration,
                },
              },
            )
            .catch(() => {});
        }
        throw Error(stale ? "Side session changed" : "Foreign watched session snapshot");
      }
      watched.set(identity.subscriptionId, identity);
      const observedPolicy = extractSnapshotSidePolicy(snapshot);
      if (observedPolicy) {
        watchedPolicyByThread.set(
          watchedPolicyKey(projectId, identity.serviceGeneration, threadId),
          observedPolicy,
        );
      } else {
        watchedPolicyByThread.delete(
          watchedPolicyKey(projectId, identity.serviceGeneration, threadId),
        );
      }
      return { snapshot, writable: active.writable, access: access ?? { kind: "live" }, identity };
    },
    async unwatchThread(target) {
      staged.delete(target.subscriptionId);
      const existing = watched.get(target.subscriptionId);
      watched.delete(target.subscriptionId);
      watchedListeners.delete(target.subscriptionId);
      if (existing) {
        const watchKey = JSON.stringify([existing.projectId, existing.threadId]);
        watchGenerations.set(watchKey, (watchGenerations.get(watchKey) ?? 0) + 1);
        watchedPolicyByThread.delete(
          watchedPolicyKey(existing.projectId, existing.serviceGeneration, existing.threadId),
        );
      }
      const active = current && (await current.catch(() => undefined));
      if (!active || closed || socket !== active.ws) return;
      await active
        .rpc(
          "subscription.close",
          { subscriptionId: target.subscriptionId },
          {
            context: {
              projectId: target.projectId,
              serviceGeneration: target.serviceGeneration,
            },
          },
        )
        .catch(() => {});
    },
    onWatchedSessionEvent(subscriptionId, listener) {
      let subs = watchedListeners.get(subscriptionId);
      if (!subs) {
        subs = new Set();
        watchedListeners.set(subscriptionId, subs);
      }
      subs.add(listener);
      const held = staged.get(subscriptionId);
      // 绑定退订句柄后再依序回放；期间到达的新事件仍入同一队列。
      if (held) void Promise.resolve().then(() => {
        if (staged.get(subscriptionId) !== held) return;
        staged.delete(subscriptionId);
        for (const event of held.events) {
          if (!watchedListeners.get(subscriptionId)?.has(listener)) break;
          listener(event);
        }
      });
      return () => {
        const currentSubs = watchedListeners.get(subscriptionId);
        if (!currentSubs) return;
        currentSubs.delete(listener);
        if (currentSubs.size === 0) watchedListeners.delete(subscriptionId);
      };
    },
    sideCapabilities(projectId, serviceGeneration) {
      return readSideCapabilities(projectId, serviceGeneration);
    },
    async sideCommand<T>(params: SideCommandParams, holdWatch?: (release: () => void) => void): Promise<T> {
      const active = await ready().catch((err) => {
        throw preDispatchError(err instanceof Error ? err.message : String(err));
      });
      if (closed || socket !== active.ws || !authority) {
        throw preDispatchError("Host unavailable");
      }
      const canManage = authority.capabilities.canSideRead === true;
      const canSubmit = active.scopes.includes("submit");
      const req: Record<string, unknown> | undefined = isPlainRecord(params?.request)
        ? (params.request as Record<string, unknown>)
        : undefined;
      const op = typeof req?.operation === "string" ? req.operation : "";
      const recoverMethod = typeof req?.method === "string" ? req.method : undefined;
      const target = (op === "create" ? executionProject(req) : undefined) ?? params?.projectId;
      const resolvedGen =
        typeof target === "string"
          ? resolveServiceGeneration(target, params.serviceGeneration)
          : undefined;
      const targetPolicy =
        op === "send" &&
        typeof params?.projectId === "string" &&
        resolvedGen &&
        typeof req?.threadId === "string"
          ? watchedPolicyByThread.get(watchedPolicyKey(params.projectId, resolvedGen, req.threadId))
          : undefined;
      const requiresExecutable =
        op === "create" ||
        op === "close" ||
        (op === "send" && targetPolicy === "sideExecutableV2") ||
        (op === "recover" &&
          (recoverMethod === "areal/side/create" || recoverMethod === "areal/side/close"));
      let sideExecutableV2 =
        typeof target === "string" && resolvedGen
          ? cachedSideExecutableV2(target, resolvedGen)
          : undefined;
      if (
        requiresExecutable &&
        sideExecutableV2 === undefined &&
        typeof target === "string"
      ) {
        const caps = await readSideCapabilities(target, resolvedGen);
        sideExecutableV2 = caps.sideExecutableV2;
      }
      const wireParams = validateSideDesktopCommand(params, {
        sideExecutableV2: sideExecutableV2 === true,
        canManage,
        canSubmit,
        targetPolicy,
      });
      if (closed || socket !== active.ws) {
        throw preDispatchError("Host disconnected");
      }
      const {operation, ...input} = wireParams.request;
      const watch = operation === "create" && holdWatch && resolvedGen &&
        active.negotiatedCapabilities.includes("sideCreateWatchV1") && active.methods.includes("subscription.close");
      const result = wireParams.command === "reconcile"
        ? await active.rpc<T>("desktop.command", wireParams)
        : await active.native.read<T>(`side.${operation}`, {...input,projectId:params.projectId,
          ...(watch ? { watch: true, serviceGeneration: resolvedGen } : {}) });
      if (closed || socket !== active.ws) throw Error("Host disconnected");
      if (watch && isPlainRecord(result) && isPlainRecord(result.watch)) {
        const id = String(result.watch.subscriptionId);
        holdWatch(() => {
          const entry = staged.get(id);
          if (!entry || entry.adopted || active.ws !== socket) return;
          staged.delete(id);
          watched.delete(id);
          void active.rpc("subscription.close", { subscriptionId: id },
            { context: { projectId: entry.open.projectId, serviceGeneration: entry.open.serviceGeneration } }).catch(() => {});
        });
      }
      if (
        wireParams.command === "reconcile" &&
        typeof req?.requestId === "string" &&
        typeof req?.threadId === "string"
      ) {
        return normalizeReconcileTurnStartOutcome(result, req.requestId, req.threadId) as T;
      }
      return result;
    },
    close() {
      if (closed) return;
      clearTimeout(eventsTimer);
      stopMonitor?.dispose();
      stopMonitor = undefined;
      detach();
      if (socket && shell) {
        const release = (method: string, subscriptionId: string, context?: Fields) =>
          void socket
            ?.write(
              JSON.stringify({
                version: 1,
                id: method,
                method,
                params: { subscriptionId },
                context,
              }),
            )
            .catch(() => {});
        for (const entry of watched.values()) {
          release("subscription.close", entry.subscriptionId, {
            projectId: entry.projectId,
            serviceGeneration: entry.serviceGeneration,
          });
        }
        if (live)
          release("subscription.close", live.subscriptionId, {
            projectId: live.projectId,
            serviceGeneration: live.serviceGeneration,
          });
        if(authority?.nativeDesktop && authority.capabilities.readMethods?.includes("side.closeOwned")){
          void socket.write(JSON.stringify({version:1,id:crypto.randomUUID(),method:"side.closeOwned",params:{expectedGeneration:shell.gatewayGeneration}})).catch(error=>options?.onNotice?.(String(error)));
        }
        release("shell.unsubscribe", shell.subscriptionId);
      }
      closed = true;
      origin = null;
      selected = undefined;
      swarm = undefined;
      domainTransport.notifyDisconnected();
      live = shell = authority = shellListener = undefined;
      staged.clear();
      watched.clear();
      watchedListeners.clear();
      watchGenerations.clear();
      watchedPolicyByThread.clear();
      manageProjectIds.clear();
      authoritativeShellGenerations.clear();
      latestSideGenerationByProject.clear();
      sideExecutableV2ByProject.clear();
      listeners.clear();
      if (deferred) for (const notify of disconnectListeners) notify();
      deferred = undefined;
      disconnectListeners.clear();
      releaseParent?.();
      void socket?.close().catch(() => {});
    },
    onHostStopState(listener) {
      stopListener = listener;
      return () => { if (stopListener === listener) stopListener = undefined; };
    },
    restartHostWhenIdle,
  };
}

/** 离线演示与 headless `nsh test` 使用的确定性本地适配器，可精准注入流式增量与响应丢失。 */
export function createDeterministicTestAdapter(options?: {
  dropFirstSend?: boolean;
}): ShellHostAdapter & {
  emitEvent(event: Record<string, unknown>): void;
  sendCount(): number;
} {
  const listeners = new Set<(eventJson: string) => void>();
  let sends = 0;
  let droppedOnce = false;

  return {
    async subscribeShell(listener) {
      listener({
        connectionId: "conn-demo",
        gatewayGeneration: "gw-1",
        subscriptionId: "shell",
        sequence: 0,
        snapshot: {
          projects: [
            {
              projectId: "proj-stage0",
              summaries: {
                items: [
                  { id: "thread-stage0" },
                  { id: "thread-stage0-alt", name: "Secondary Thread" },
                ],
              },
            },
          ],
          navigation: [],
        },
      });
    },
    close() {
      listeners.clear();
    },
    async openThread(projectId, threadId) {
      return {
        identity: {
          connectionId: "conn-stage0",
          gatewayGeneration: "gw-1",
          subscriptionId: "sub-stage0",
          projectId,
          serviceGeneration: "svc-1",
          threadId,
          sequence: 1,
        },
        access: { kind: "live" },
        snapshot: {
          thread: {
            id: threadId,
            updatedAt: 1,
            turns: [
              {
                id: "turn-0",
                status: "completed",
                items: [
                  { id: "item-0", type: "agentMessage", text: "Stage 0 Host history loaded" },
                ],
              },
            ],
          },
          history: { view: "own", complete: true },
        },
      };
    },
    async sendTurn() {
      sends += 1;
      if (options?.dropFirstSend && !droppedOnce) {
        droppedOnce = true;
        throw new Error("socket_eof_after_admission");
      }
      return { outcome: "accepted", turnId: `turn-${sends}` };
    },
    async checkCommandReceipt() {
      return { outcome: "accepted", turnId: "turn-recovered" };
    },
    onSessionEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emitEvent(event) {
      const payload = JSON.stringify(event);
      for (const listener of listeners) listener(payload);
    },
    sendCount() {
      return sends;
    },
  };
}

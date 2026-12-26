import { tr, uiLocale } from "../../shared/i18n";
import { platform } from "os";
import { Text, View, WebView, cleanup, colorScheme, signal, type WebViewRef } from "nsh";
import { TitleBar } from "nsh/base";
import { Window, isAvailable as desktopWindowsAvailable } from "nsh/desktop";
import { Icon } from "nsh-icon";
import { Folder, RefreshCw, X } from "nsh-icon-lucide";
import { Button } from "nsh-longbridge";
import { ModeAWindow, registerModeA, type ModeAPolicy, type ModeAWindowClass } from "../../ext/areal-nsh-native/modeA";
import type {
  SurfaceBootstrapClient,
  SurfaceMintParams,
  SurfaceRedeemResult,
  WorkbenchCommandMethod,
} from "../chat/types";
import {
  modeAEmbeddedUrl,
  parseLoopbackOrigin,
  type ManageSurface,
  type ManageSurfaceTarget,
} from "./launch";
import { SurfaceButton, StatusPill } from "../../ui-kit/SurfacePrimitives";
import { iconClassFor } from "../../ui-kit/design";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NIL_UUID = "00000000-0000-0000-0000-000000000000";
const APPEARANCE_HINT_PATTERN = /^hint:appearance:(light|dark|system):(1[2-8])$/;
const SCOPED_CONTROL_KEY_PATTERN =
  "(preventSleep|terminalFontFamily|terminalInheritSystemProfile|browserFullAddress|browserLinkTarget|browserLocalTarget|busyEnter|turnNotifications|notificationSound|permissionNotifications|questionNotifications|taskNotifications|branchPrefix|default|setEnabled|retry)";
const RECONCILE_HINT_PATTERN = new RegExp(
  `^hint:reconcileCommand:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(library|worktree|providers|trajectory)(?::${SCOPED_CONTROL_KEY_PATTERN})?$`,
);

export type ScopedAppearancePreference = {
  theme: "light" | "dark" | "system";
  uiFontSize: number;
};

export type ScopedReconcileDomain = "library" | "worktree" | "providers" | "trajectory";

export type ScopedReconcileControlKey =
  | "preventSleep"
  | "terminalFontFamily"
  | "terminalInheritSystemProfile"
  | "browserFullAddress"
  | "browserLinkTarget"
  | "browserLocalTarget"
  | "busyEnter"
  | "turnNotifications"
  | "notificationSound"
  | "permissionNotifications"
  | "questionNotifications"
  | "taskNotifications"
  | "branchPrefix"
  | "default"
  | "setEnabled"
  | "retry";

export type ScopedPendingUnknownRecord = {
  commandId: string;
  domain: ScopedReconcileDomain;
  controlKey?: ScopedReconcileControlKey;
};

export type ScopedReconcileHint = ScopedPendingUnknownRecord & {
  session: ManageWindowSession;
};

export type ScopedReconcileDelivery = ScopedPendingUnknownRecord & {
  status: "accepted" | "rejected" | "stillUnknown";
};

export type ModeAWindowRole = "main_slot" | "child_window";

export type ScopedOpenSourceHint =
  | {
      type: "hint:openSource";
      sourceSurface: "tasks";
      kind: "taskRun";
      sourceProjectId: string;
      taskId: string;
      runId?: string;
      routeEpoch: number;
    }
  | {
      type: "hint:openSource";
      sourceSurface: "bots";
      kind: "botWatch";
      botId: string;
      watchId: string;
      routeEpoch: number;
    };

const OPEN_SOURCE_FORBIDDEN_KEYS = new Set([
  "projectId",
  "serviceGeneration",
  "threadId",
  "executionProjectId",
  "sourceId",
  "commandId",
  "context",
  "target",
]);
const OPEN_SOURCE_TASK_KEYS = new Set([
  "type",
  "sourceSurface",
  "kind",
  "sourceProjectId",
  "taskId",
  "runId",
  "routeEpoch",
]);
const OPEN_SOURCE_BOT_KEYS = new Set([
  "type",
  "sourceSurface",
  "kind",
  "botId",
  "watchId",
  "routeEpoch",
]);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function isSafeHintId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= 256 &&
    !CONTROL_CHAR_RE.test(value)
  );
}

/**
 * 严格校验不可信页面源对象定位提示（B7 + U5）：
 * - 显式拒绝任何页面自带的目标三元组（projectId / serviceGeneration / threadId）或未白名单字段；
 * - 仅接受 Tasks（taskRun）与 Bots（botWatch）的源对象定位键及正整数 routeEpoch。
 */
export function parseOpenSourceHint(raw: string): ScopedOpenSourceHint | null {
  if (typeof raw !== "string" || !raw.startsWith("{") || raw.length > 2048) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.type !== "hint:openSource") return null;
  const keys = Object.keys(obj);
  for (const key of keys) {
    if (OPEN_SOURCE_FORBIDDEN_KEYS.has(key)) return null;
  }
  const routeEpoch = obj.routeEpoch;
  if (typeof routeEpoch !== "number" || !Number.isSafeInteger(routeEpoch) || routeEpoch < 1) {
    return null;
  }
  if (obj.sourceSurface === "tasks" && obj.kind === "taskRun") {
    for (const key of keys) {
      if (!OPEN_SOURCE_TASK_KEYS.has(key)) return null;
    }
    if (!isSafeHintId(obj.sourceProjectId) || !isSafeHintId(obj.taskId)) return null;
    if (obj.runId !== undefined) {
      if (!isSafeHintId(obj.runId)) return null;
      return {
        type: "hint:openSource",
        sourceSurface: "tasks",
        kind: "taskRun",
        sourceProjectId: obj.sourceProjectId,
        taskId: obj.taskId,
        runId: obj.runId,
        routeEpoch,
      };
    }
    return {
      type: "hint:openSource",
      sourceSurface: "tasks",
      kind: "taskRun",
      sourceProjectId: obj.sourceProjectId,
      taskId: obj.taskId,
      routeEpoch,
    };
  }
  if (obj.sourceSurface === "bots" && obj.kind === "botWatch") {
    for (const key of keys) {
      if (!OPEN_SOURCE_BOT_KEYS.has(key)) return null;
    }
    if (!isSafeHintId(obj.botId) || !isSafeHintId(obj.watchId)) return null;
    return {
      type: "hint:openSource",
      sourceSurface: "bots",
      kind: "botWatch",
      botId: obj.botId,
      watchId: obj.watchId,
      routeEpoch,
    };
  }
  return null;
}

const SCOPED_CONTROL_KEYS_BY_DOMAIN: Record<ScopedReconcileDomain, ReadonlySet<string>> = {
  library: new Set([
    "preventSleep",
    "terminalFontFamily",
    "terminalInheritSystemProfile",
    "browserFullAddress",
    "browserLinkTarget",
    "browserLocalTarget",
    "busyEnter",
    "turnNotifications",
    "notificationSound",
    "permissionNotifications",
    "questionNotifications",
    "taskNotifications",
  ]),
  worktree: new Set(["branchPrefix"]),
  providers: new Set(["default"]),
  trajectory: new Set(["setEnabled", "retry"]),
};

export function workbenchMethodForDomain(domain: ScopedReconcileDomain): WorkbenchCommandMethod {
  switch (domain) {
    case "library":
      return "library.command";
    case "worktree":
      return "worktree.command";
    case "providers":
      return "providers.command";
    case "trajectory":
      return "trajectory.command";
  }
}

/** 在受信任父连接上执行无项目任务目录选择：绑定窗口存活、文档已提交、加载纪元、父连接/代次与文档代次，任一变化即中止写入。 */
export async function runScopedTaskFolderPicker(params: {
  session: ManageWindowSession;
  pickFolder: () => Promise<string | null>;
  isDisposed: () => boolean;
  getIdentity: () => { connectionId: string; generation: string } | null;
  setProjectlessDirectory: (
    path: string,
    expectedConnectionId: string,
  ) => Promise<{ directory: string }>;
  refreshShell?: () => Promise<void>;
  notify: (message: string) => void;
}): Promise<"updated" | "cancelled" | "aborted" | "error"> {
  const { session } = params;
  if (
    session.isClosed() ||
    session.target.surface !== "settings" ||
    session.readOnly ||
    !session.isDocumentCommitted()
  ) {
    return "aborted";
  }
  const startDocGen = session.getCommittedDocumentGeneration();
  const startLoadEpoch = session.getLoadEpoch();
  try {
    const picked = await params.pickFolder();
    if (!picked) return "cancelled";
    const identity = params.getIdentity();
    if (
      params.isDisposed() ||
      session.isClosed() ||
      !session.isDocumentCommitted() ||
      session.getCommittedDocumentGeneration() !== startDocGen ||
      session.getLoadEpoch() !== startLoadEpoch ||
      !identity ||
      identity.connectionId !== session.parentConnectionId ||
      identity.generation !== session.parentGeneration
    ) {
      params.notify("Settings session expired; retry choosing task folder.");
      return "aborted";
    }
    await params.setProjectlessDirectory(picked, session.parentConnectionId);
    if (params.isDisposed() || session.isClosed()) return "updated";
    void params.refreshShell?.().catch(() => {});
    session.reload();
    params.notify("Task folder updated");
    return "updated";
  } catch (error) {
    params.notify(
      `Could not update task folder: ${error instanceof Error ? error.message : String(error)}`,
    );
    return "error";
  }
}

/** 在受信任父连接上核对限域设置丢回执写命令，仅在原会话、原连接、原加载纪元与原文档代次一致时回推权威状态。 */
export async function reconcileScopedSettingsCommand(params: {
  session: ManageWindowSession;
  commandId: string;
  domain: ScopedReconcileDomain;
  controlKey?: ScopedReconcileControlKey;
  isDisposed: () => boolean;
  getIdentity: () => { connectionId: string; generation: string } | null;
  canReconcile: () => boolean;
  readReceipt?: (
    commandId: string,
    expectedMethod: WorkbenchCommandMethod,
    expectedConnectionId: string,
  ) => Promise<{ status: "accepted" | "rejected" | "stillUnknown" }>;
  refreshShell?: () => Promise<void>;
  onSettled?: (status: "accepted" | "rejected" | "stillUnknown") => void;
}): Promise<"delivered" | "skipped"> {
  const { session, commandId, domain, controlKey } = params;
  if (
    params.isDisposed() ||
    session.isClosed() ||
    session.target.surface !== "settings" ||
    session.readOnly
  ) {
    return "skipped";
  }
  const startDocGen = session.getCommittedDocumentGeneration();
  const startLoadEpoch = session.getLoadEpoch();
  const identity = params.getIdentity();
  if (
    !identity ||
    identity.connectionId !== session.parentConnectionId ||
    identity.generation !== session.parentGeneration ||
    !params.canReconcile() ||
    !params.readReceipt
  ) {
    params.onSettled?.("stillUnknown");
    session.deliverReconcileResult({ commandId, domain, controlKey, status: "stillUnknown" });
    return "delivered";
  }
  const receipt = await params.readReceipt(
    commandId,
    workbenchMethodForDomain(domain),
    session.parentConnectionId,
  );
  params.onSettled?.(receipt.status);
  const afterIdentity = params.getIdentity();
  if (
    params.isDisposed() ||
    session.isClosed() ||
    !session.isDocumentCommitted() ||
    session.getCommittedDocumentGeneration() !== startDocGen ||
    session.getLoadEpoch() !== startLoadEpoch ||
    !afterIdentity ||
    afterIdentity.connectionId !== session.parentConnectionId ||
    afterIdentity.generation !== session.parentGeneration
  ) {
    return "skipped";
  }
  if (receipt.status === "accepted") {
    void params.refreshShell?.().catch(() => {});
  }
  session.deliverReconcileResult({ commandId, domain, controlKey, status: receipt.status });
  return "delivered";
}

/** 严格按枚举与字号范围校验限域外观同步提示，拒绝任意载荷。 */
export function parseAppearanceHint(raw: string): ScopedAppearancePreference | null {
  const match = APPEARANCE_HINT_PATTERN.exec(raw);
  if (!match) return null;
  const theme = match[1] as ScopedAppearancePreference["theme"];
  const uiFontSize = Number(match[2]);
  if (!Number.isInteger(uiFontSize) || uiFontSize < 12 || uiFontSize > 18) return null;
  return { theme, uiFontSize };
}

/** 严格按非零 UUID、写域白名单与可选受限控件名校验原命令核对提示，绝不信任任意载荷。 */
export function parseReconcileCommandHint(raw: string): ScopedPendingUnknownRecord | null {
  const match = RECONCILE_HINT_PATTERN.exec(raw);
  if (!match) return null;
  const commandId = match[1];
  if (commandId === NIL_UUID) return null;
  const domain = match[2] as ScopedReconcileDomain;
  const controlKey = match[3] as ScopedReconcileControlKey | undefined;
  if (controlKey && !SCOPED_CONTROL_KEYS_BY_DOMAIN[domain].has(controlKey)) {
    return null;
  }
  return controlKey ? { commandId, domain, controlKey } : { commandId, domain };
}

/** 仅注入顶层主帧，将同源受限提示转发给原生外壳，绝不透传任意载荷或凭据。 */
export const MODE_A_BRIDGE_SCRIPT = `(function () {
  if (window.top !== window) return;
  var APPEARANCE_RE = /^hint:appearance:(light|dark|system):(1[2-8])$/;
  var RECONCILE_RE = /^hint:reconcileCommand:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:(library|worktree|providers|trajectory)(?::(preventSleep|terminalFontFamily|terminalInheritSystemProfile|browserFullAddress|browserLinkTarget|browserLocalTarget|busyEnter|turnNotifications|notificationSound|permissionNotifications|questionNotifications|taskNotifications|branchPrefix|default|setEnabled|retry))?$/;
  var post = function (tag) {
    try {
      if (window.nsh && typeof window.nsh.postMessage === "function") {
        window.nsh.postMessage(tag);
      }
    } catch (_) {}
  };
  window.addEventListener("message", function (event) {
    if (event.source !== window || event.origin !== window.location.origin) return;
    if (
      event.data === "hint:refresh" ||
      event.data === "hint:ready" ||
      event.data === "hint:reconnect" ||
      (typeof event.data === "string" &&
        (APPEARANCE_RE.test(event.data) || RECONCILE_RE.test(event.data)))
    ) {
      post(event.data);
      return;
    }
    if (typeof event.data === "string" && event.data.charAt(0) === "{" && event.data.length <= 2048) {
      try {
        var parsed = JSON.parse(event.data);
        if (
          parsed &&
          typeof parsed === "object" &&
          !Array.isArray(parsed) &&
          parsed.type === "hint:openSource" &&
          !("projectId" in parsed) &&
          !("serviceGeneration" in parsed) &&
          !("threadId" in parsed)
        ) {
          post(event.data);
        }
      } catch (_) {}
    }
  });
  try {
    Object.defineProperty(window, "close", {
      configurable: true,
      value: function () {
        post("hint:close");
      },
    });
  } catch (_) {}
})();`;

export type ModeABinding = ReturnType<typeof registerModeA>;

export type ManageWebViewRef = Pick<WebViewRef, "injectJavaScript" | "reload">;

export type ParentConnectionState = {
  connectionId: string;
  generation: string;
  origin?: string | null;
};

export type ManageTerminateReason =
  | "window_close"
  | "button_close"
  | "page_close"
  | "surface_switch"
  | "webview_error"
  | "unexpected_url"
  | "parent_disconnect"
  | "parent_changed"
  | "device_revoked"
  | "unmount";

export type ManageSessionStatus = "loading" | "authenticating" | "ready" | "error" | "closed";

export type IsolatedStoreCheckDeps = {
  platform?: () => string;
  desktopAvailable?: () => boolean;
  webViewAvailable?: () => Promise<boolean>;
};

/** 仅当运行于具备独立非持久存储与 S2.0b 原生逐跳守卫的受支持桌面平台时返回 true。 */
export async function supportsIsolatedWebViewStore(
  deps: IsolatedStoreCheckDeps = {},
): Promise<boolean> {
  const currentPlatform = (deps.platform ?? platform)();
  if (currentPlatform !== "macos") return false;
  const desktop = deps.desktopAvailable ? deps.desktopAvailable() : desktopWindowsAvailable;
  if (!desktop) return false;
  try {
    return await (deps.webViewAvailable ?? (() => WebView.available()))();
  } catch {
    return false;
  }
}

export type ModeAGuardErrorReason = "invalid_input" | "guard_unavailable";

export class ModeAGuardError extends Error {
  readonly code = "MODE_A_GUARD_REGISTRATION_FAILED";
  readonly reason: ModeAGuardErrorReason;
  constructor(
    message: string,
    reason: ModeAGuardErrorReason = "guard_unavailable",
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "ModeAGuardError";
    this.reason = reason;
  }
}

export type PendingSurfaceRevocation = {
  parentConnectionId: string;
  windowInstanceId: string;
  maxDocumentGeneration: number;
};

export type RevocationOutcome =
  | { status: "confirmed_revoked"; maxDocumentGeneration: number }
  | { status: "parent_disconnected"; maxDocumentGeneration: number }
  | { status: "not_needed" }
  | {
      status: "unknown";
      parentConnectionId: string;
      windowInstanceId: string;
      maxDocumentGeneration: number;
      error: string;
    };

export type ManageWindowSessionOptions = {
  surfaceV2?: boolean;
  hostId?: string;
  target: ManageSurfaceTarget;
  origin: string;
  parentConnectionId: string;
  parentGeneration: string;
  windowRole?: ModeAWindowRole;
  routeEpoch?: number;
  readOnly?: boolean;
  getParentState: () => ParentConnectionState | null;
  bootstrap: SurfaceBootstrapClient;
  onRefreshHint: () => void | Promise<void>;
  onOpenSourceHint?: (hint: ScopedOpenSourceHint, session: ManageWindowSession) => void | Promise<void>;
  getAppearance?: () => (ScopedAppearancePreference & {
    resolvedScheme?: "light" | "dark";
    canChooseTaskFolder?: boolean;
  }) | null;
  onAppearanceHint?: (pref: ScopedAppearancePreference) => void;
  getPendingUnknowns?: () => ScopedPendingUnknownRecord[];
  onReconcileCommandHint?: (hint: ScopedReconcileHint) => void | Promise<void>;
  onClosed?: (reason: ManageTerminateReason) => void;
  onRevocationSettled?: (session: ManageWindowSession, outcome: RevocationOutcome) => void;
  onStatusChange?: (status: ManageSessionStatus, message?: string) => void;
  onNavigationBlocked?: (error: { message: string; code?: string }) => void;
  registerPolicy?: (policy: ModeAPolicy) => ModeABinding;
  generateUuid?: () => string;
  redeemViaHttp?: (
    origin: string,
    params: {
      windowInstanceId: string;
      committedDocumentGeneration: number;
      bootstrapGrant: string;
    },
  ) => Promise<SurfaceRedeemResult>;
  readyTimeoutMs?: number;
  readyPollIntervalMs?: number;
};

function surfaceTitle(target: ManageSurfaceTarget): string {
  switch (target.surface) {
    case "settings":
      return "AReaL " + tr("Settings");
    case "tasks":
      return "AReaL " + tr("Tasks");
    case "bots":
      return "AReaL Bots";
    case "trajectory":
      return "AReaL " + tr("Trajectory");
  }
}

function sameTarget(a: ManageSurfaceTarget, b: ManageSurfaceTarget): boolean {
  if (a.surface !== b.surface) return false;
  if (a.surface === "trajectory" && b.surface === "trajectory") {
    return a.projectId === b.projectId && a.threadId === b.threadId;
  }
  return true;
}

function validateUuid(candidate: string): string {
  if (
    !candidate ||
    candidate === "main" ||
    candidate === "manage" ||
    candidate === NIL_UUID ||
    !UUID_PATTERN.test(candidate)
  ) {
    throw new ModeAGuardError("Invalid Mode A windowInstanceId", "invalid_input");
  }
  return candidate;
}

export function validRedeemResult(
  result: SurfaceRedeemResult,
  expectedOrigin: string,
  boundPort: number,
  expectedGeneration: string,
  hostId?: string,
  pageOrigin?: string,
): boolean {
  return (
    !!result &&
    result.version === 1 &&
    (hostId === undefined || result.hostId === hostId) &&
    (pageOrigin !== undefined
      ? result.surfaceProtocol === "surface-v2" && result.pageOrigin === pageOrigin &&
        pageOrigin !== expectedOrigin && !!hostId
      : !("pageOrigin" in result) && (result.surfaceProtocol === undefined || result.surfaceProtocol === "surface-v1")) &&
    Object.keys(result).every(k => ["version","hostId","generation","origin","websocketUrl","scopedWsTicket","expiresAt","preferredSourceId","pageOrigin","surfaceProtocol"].includes(k)) &&
    result.expiresAt > Date.now() &&
    result.origin === expectedOrigin &&
    result.generation === expectedGeneration &&
    result.websocketUrl === `ws://127.0.0.1:${boundPort}/host/socket` &&
    typeof result.scopedWsTicket === "string" &&
    result.scopedWsTicket.length > 0 &&
    typeof result.hostId === "string" &&
    result.hostId.length > 0 &&
    Number.isSafeInteger(result.expiresAt)
  );
}

/**
 * 单个模式 A 管理窗的严格安全与生命周期状态机：
 * 1. 创建 WebView 前同步分配唯一 UUID 并注册 S2.0b G1 原生逐跳导航策略（失败即 fail-closed）；
 * 2. 仅在主帧提交到精确预期 URL 后申请并兑换内存态限域票，注入前四重复验；
 * 3. 仅把 `hint:refresh` 当作不可信刷新提示，由主壳经主 WS 复读权威态；
 * 4. 关闭、切页、崩溃、父断连或撤权时同步执行三元组撤销、G1 注销与 WebView 引用清零。
 */
export class ManageWindowSession {
  readonly windowInstanceId: string;
  readonly windowId: string;
  readonly windowRole: ModeAWindowRole;
  readonly routeEpoch: number;
  readonly target: ManageSurfaceTarget;
  readonly hostPort: number;
  readonly hostOrigin: string;
  readonly hostId?: string;
  readonly assetOrigin: string;
  readonly assetPort: number;
  readonly boundPort: number;
  readonly expectedOrigin: string;
  readonly expectedUrl: string;
  readonly title: string;
  readonly parentConnectionId: string;
  readonly parentGeneration: string;
  readonly readOnly: boolean;
  readonly webViewProps: ModeABinding["props"];

  private readonly getParentState: () => ParentConnectionState | null;
  private readonly bootstrap: SurfaceBootstrapClient;
  private readonly onRefreshHint: () => void | Promise<void>;
  private readonly onOpenSourceHint?: ManageWindowSessionOptions["onOpenSourceHint"];
  private readonly getAppearance?: ManageWindowSessionOptions["getAppearance"];
  private readonly onAppearanceHint?: ManageWindowSessionOptions["onAppearanceHint"];
  private readonly getPendingUnknowns?: ManageWindowSessionOptions["getPendingUnknowns"];
  private readonly onReconcileCommandHint?: ManageWindowSessionOptions["onReconcileCommandHint"];
  private readonly onClosed?: (reason: ManageTerminateReason) => void;
  private readonly onRevocationSettled?: (
    session: ManageWindowSession,
    outcome: RevocationOutcome,
  ) => void;
  private readonly onStatusChange?: (status: ManageSessionStatus, message?: string) => void;
  private readonly onNavigationBlocked?: (error: { message: string; code?: string }) => void;
  private readonly redeemViaHttp?: ManageWindowSessionOptions["redeemViaHttp"];
  private readonly readyTimeoutMs: number;
  private readonly readyPollIntervalMs: number;

  private policyBinding: ModeABinding | null;
  private webViewRef: ManageWebViewRef | null = null;
  private committedDocumentGeneration = 0;
  private loadEpoch = 0;
  private responseRejected = false;
  private pendingConnection?: { nonce: string; resolve: (connected: boolean) => void };

  private clearConnectionWait(connected = false): void {
    const pending = this.pendingConnection;
    this.pendingConnection = undefined;
    pending?.resolve(connected);
  }
  private committedUrl: string | null = null;
  private pageReady = false;
  private ticketDeliveredForLoad = false;
  private closed = false;
  private status: ManageSessionStatus = "loading";
  private readonly mintedGenerations = new Set<number>();
  private readonly statusListeners = new Set<(status: ManageSessionStatus, message?: string) => void>();
  private pendingRevocation: PendingSurfaceRevocation | null = null;
  private lastRevocationOutcome: RevocationOutcome | null = null;
  private readyWaiters = new Set<() => void>();
  private pendingAck: { nonce: string; resolve: (accepted: boolean) => void } | null = null;
  private exchangeChain: Promise<void> = Promise.resolve();
  private inflightRevocation: Promise<RevocationOutcome> | null = null;
  private inflightRevocationDocGen = 0;

  private constructor(
    options: ManageWindowSessionOptions,
    windowInstanceId: string,
    windowRole: ModeAWindowRole,
    routeEpoch: number,
    boundPort: number,
    expectedOrigin: string,
    expectedUrl: string,
    policyBinding: ModeABinding,
  ) {
    this.windowInstanceId = windowInstanceId;
    this.windowId = `mode-a-${windowInstanceId}`;
    this.windowRole = windowRole;
    this.routeEpoch = routeEpoch;
    this.target = options.target;
    this.hostOrigin = options.origin;
    this.hostId = options.hostId;
    this.hostPort = parseLoopbackOrigin(options.origin).boundPort;
    this.assetOrigin = expectedOrigin;
    this.assetPort = boundPort;
    this.boundPort = boundPort;
    this.expectedOrigin = expectedOrigin;
    this.expectedUrl = expectedUrl;
    this.title = surfaceTitle(options.target);
    this.parentConnectionId = options.parentConnectionId;
    this.parentGeneration = options.parentGeneration;
    this.readOnly = options.readOnly === true && options.target.surface === "settings";
    this.policyBinding = policyBinding;
    this.webViewProps = policyBinding.props;
    this.getParentState = options.getParentState;
    this.bootstrap = options.bootstrap;
    this.onRefreshHint = options.onRefreshHint;
    this.onOpenSourceHint = options.onOpenSourceHint;
    this.getAppearance = options.getAppearance;
    this.onAppearanceHint = options.onAppearanceHint;
    this.getPendingUnknowns = options.getPendingUnknowns;
    this.onReconcileCommandHint = options.onReconcileCommandHint;
    this.onClosed = options.onClosed;
    this.onRevocationSettled = options.onRevocationSettled;
    this.onStatusChange = options.onStatusChange;
    this.onNavigationBlocked = options.onNavigationBlocked;
    this.redeemViaHttp = options.surfaceV2 ? undefined : options.redeemViaHttp;
    this.readyTimeoutMs = options.readyTimeoutMs ?? 10_000;
    this.readyPollIntervalMs = options.readyPollIntervalMs ?? 25;
  }

  /** 先注册原生 G1 导航守卫，失败立即抛出 fail-closed，绝不创建无守卫 WebView。 */
  static create(
    options: ManageWindowSessionOptions,
    Window: ModeAWindowClass = ModeAWindow,
  ): ManageWindowSession {
    if (!options.parentConnectionId || !options.parentGeneration) {
      throw new ModeAGuardError("Missing authenticated parent Host connection", "invalid_input");
    }
    let assetPortAcquired = false;
    try {
      let expectedOrigin: string;
      let boundPort: number;
      let expectedUrl: string;
      try {
        ({ origin: expectedOrigin, boundPort } = parseLoopbackOrigin(options.origin));
        if (options.surfaceV2) {
          const parent = options.getParentState();
          if (!options.hostId || parent?.connectionId !== options.parentConnectionId ||
            parent.generation !== options.parentGeneration || parent.origin !== options.origin)
            throw Error("Stale surface parent");
          boundPort = Window.assetPort();
          assetPortAcquired = true;
          expectedOrigin = `http://127.0.0.1:${boundPort}`;
          if (expectedOrigin === options.origin || boundPort === 80) throw Error("Invalid asset port");
        }
        expectedUrl = modeAEmbeddedUrl(boundPort, options.target);
      } catch (cause) {
        throw new ModeAGuardError("Invalid Mode A target or origin", "invalid_input", { cause });
      }
      const windowRole: ModeAWindowRole = options.windowRole ?? "child_window";
      if (windowRole === "main_slot" && options.target.surface === "settings") {
        throw new ModeAGuardError("Settings surface is forbidden in main_slot", "invalid_input");
      }
      const routeEpoch = options.routeEpoch ?? 0;
      if (
        windowRole === "main_slot" &&
        (!Number.isSafeInteger(routeEpoch) || routeEpoch < 1)
      ) {
        throw new ModeAGuardError("Invalid main_slot routeEpoch", "invalid_input");
      }
      if (
        options.routeEpoch !== undefined &&
        (!Number.isSafeInteger(options.routeEpoch) || options.routeEpoch < 1)
      ) {
        throw new ModeAGuardError("Invalid routeEpoch", "invalid_input");
      }
      const windowInstanceId = validateUuid((options.generateUuid ?? (() => crypto.randomUUID()))());
      const policy: ModeAPolicy =
        options.target.surface === "trajectory"
          ? {
              windowInstanceId,
              boundPort,
              ...(options.windowRole ? { windowRole: options.windowRole } : {}),
              surface: "trajectory",
              projectId: options.target.projectId,
              threadId: options.target.threadId,
            }
          : options.target.surface === "settings"
            ? {
                windowInstanceId,
                boundPort,
                ...(options.windowRole ? { windowRole: "child_window" as const } : {}),
                surface: "settings",
              }
            : {
                windowInstanceId,
                boundPort,
                ...(options.windowRole ? { windowRole: options.windowRole } : {}),
                surface: options.target.surface,
              };

      let binding: ModeABinding;
      try {
        binding = options.surfaceV2
          ? registerModeA(policy, {
              connection: options.parentConnectionId,
              host: options.hostId!,
              generation: options.parentGeneration,
              origin: options.origin,
            }, Window)
          : (options.registerPolicy ?? registerModeA)(policy);
      } catch (cause) {
        throw new ModeAGuardError(
          "Failed to register Mode A navigation guard",
          "guard_unavailable",
          { cause },
        );
      }
      if (
        !binding?.props ||
        binding.props.incognito !== true ||
        !Array.isArray(binding.props.allowNavigation) ||
        binding.props.allowNavigation.length !== 1 ||
        typeof binding.revoke !== "function"
      ) {
        try {
          binding?.revoke?.();
        } catch {
          // 忽略无效绑定清理错误。
        }
        throw new ModeAGuardError("Invalid Mode A navigation guard binding", "guard_unavailable");
      }

      return new ManageWindowSession(
        options,
        windowInstanceId,
        windowRole,
        routeEpoch,
        boundPort,
        expectedOrigin,
        expectedUrl,
        binding,
      );
    } catch (error) {
      if (assetPortAcquired) {
        try {
          Window.releaseIdleAssets?.();
        } catch {
          // 忽略空闲监听清理异常，保留原始失败原因。
        }
      }
      throw error;
    }
  }

  isClosed(): boolean {
    return this.closed;
  }

  getStatus(): ManageSessionStatus {
    return this.status;
  }

  getCommittedDocumentGeneration(): number {
    return this.committedDocumentGeneration;
  }

  getLoadEpoch(): number {
    return this.loadEpoch;
  }

  isDocumentCommitted(): boolean {
    return (
      !this.closed &&
      this.committedUrl === this.expectedUrl &&
      this.committedDocumentGeneration > 0
    );
  }

  getCommittedUrl(): string | null {
    return this.committedUrl;
  }

  hasWebViewRef(): boolean {
    return this.webViewRef !== null;
  }

  hasActivePolicy(): boolean {
    return this.policyBinding !== null;
  }

  getPendingRevocation(): PendingSurfaceRevocation | null {
    return this.pendingRevocation ? { ...this.pendingRevocation } : null;
  }

  getLastRevocationOutcome(): RevocationOutcome | null {
    return this.lastRevocationOutcome;
  }

  /** 对仍处于 unknown 状态的待确认清理按原父连接和最大文档代次重试撤销。 */
  async retryPendingRevocation(): Promise<RevocationOutcome> {
    const outcome = await this.settlePendingRevocation();
    this.onRevocationSettled?.(this, outcome);
    return outcome;
  }

  matchesTarget(other: ManageSurfaceTarget): boolean {
    return sameTarget(this.target, other);
  }

  attachWebView(ref: ManageWebViewRef | null): void {
    // 关闭后即使延迟 ref 回调到达也绝不重新持有 WebView 引用（S2.0 G2 结论）。
    if (this.closed) {
      this.webViewRef = null;
      return;
    }
    this.webViewRef = ref;
  }

  reload(): void {
    if (this.closed || !this.webViewRef) return;
    this.webViewRef.reload();
  }

  // WebView 使用独立存储。沿用 GUI 偏好订阅，避免重载或改变限域票绑定的精确 URL。
  deliverLocale(): void {
    if (this.target.surface !== "bots" || this.closed || this.getStatus() !== "ready" ||
        !this.isParentCurrent() || this.committedUrl !== this.expectedUrl || !this.webViewRef) return;
    const script = `(function(){
      if(window.top!==window||window.location.href!==${JSON.stringify(this.expectedUrl)})return;
      const key="areal-gui:application-preferences";
      let prefs={};
      try{prefs=JSON.parse(localStorage.getItem(key)||"{}")}catch{}
      const newValue=JSON.stringify({...prefs,locale:${JSON.stringify(uiLocale())}});
      try{localStorage.setItem(key,newValue)}catch{}
      window.dispatchEvent(new StorageEvent("storage",{key,newValue}));
    })();`;
    try {
      this.webViewRef.injectJavaScript(script);
    } catch {
      // 导航中旧视图可能已释放。下一次文档就绪会重新发送当前语言。
    }
  }

  observeSettingsContent(): void {
    if (this.target.surface !== "settings" || this.getStatus() !== "ready") return;
    // WebKit 子树在原生辅助功能树中不透明。只报告已排版的设置根节点，不读取网页内容。
    this.webViewRef?.injectJavaScript(`(function(){
      if (window.top !== window || window.location.href !== ${JSON.stringify(this.expectedUrl)}) return;
      if (!window.__arealSettingsEscape) {
        window.__arealSettingsEscape = true;
        window.addEventListener("keydown", function(event) {
          if (!event.isTrusted || event.key !== "Escape" || event.isComposing || event.defaultPrevented) return;
          if (document.querySelector('[role="dialog"],[role="menu"],[role="listbox"],[aria-expanded="true"],dialog[open]')) return;
          const target = event.target;
          if (target instanceof HTMLInputElement && target.value && target.type === "search") return;
          window.nsh.postMessage("hint:close");
        });
      }
      let remaining = 100;
      function inspect(){
        const root = document.querySelector('[data-scoped-settings-shell] [data-scoped-settings-page]');
        if (root && root.offsetHeight && root.offsetWidth && root.innerText.trim()) {
          window.nsh.postMessage("hint:settingsRendered:${this.committedDocumentGeneration}");
        } else if (--remaining) setTimeout(inspect, 100);
      }
      inspect();
    })();`);
  }

  failEntry(message: string): void {
    if (!this.closed) this.setStatus("error", message);
  }

  onLoadStart(url?: string): void {
    if (this.closed) return;
    this.clearConnectionWait();
    this.responseRejected = false;
    // 加载开始即推进 loadEpoch 并清空 committedUrl，立即作废任何挂起的目录选择或核对上下文。
    this.loadEpoch += 1;
    this.committedUrl = null;
    this.pageReady = false;
    this.ticketDeliveredForLoad = false;
    this.cancelPendingAck();
    this.wakeReadyWaiters();
    if (url && url !== this.expectedUrl) {
      this.setStatus("error", "Unexpected navigation target");
      return;
    }
    this.setStatus("loading");
  }

  /** 仅在主帧提交到精确预期 URL 后才触发限域票申请与注入。 */
  onLoadCommit(url: string): Promise<boolean> {
    if (this.closed || this.responseRejected) return Promise.resolve(false);
    if (url !== this.expectedUrl) {
      void this.terminate("unexpected_url");
      return Promise.resolve(false);
    }
    if (!this.isParentCurrent()) {
      void this.terminate("parent_changed");
      return Promise.resolve(false);
    }
    this.clearConnectionWait();
    this.loadEpoch += 1;
    const docGen = ++this.committedDocumentGeneration;
    this.committedUrl = url;
    this.ticketDeliveredForLoad = false;
    this.setStatus("authenticating");
    return this.enqueueExchange(docGen, true);
  }

  /** 限域 WS 断线或重载请求时为新的 committedDocumentGeneration 重签限域票。 */
  requestReconnect(): Promise<boolean> {
    if (
      this.closed ||
      !this.webViewRef ||
      this.committedUrl !== this.expectedUrl ||
      !this.isParentCurrent()
    ) {
      return Promise.resolve(false);
    }
    this.clearConnectionWait();
    if (this.assetOrigin !== this.hostOrigin) this.ticketDeliveredForLoad = false;
    const docGen = ++this.committedDocumentGeneration;
    this.setStatus("authenticating");
    return this.enqueueExchange(docGen, false);
  }

  /** 严格按常量白名单、外观枚举白名单与原命令 UUID 核对白名单处理不可信 postMessage。 */
  handleMessage(raw: string): void {
    if (this.closed || typeof raw !== "string") return;
    if (this.pendingConnection && raw === `connected:${this.pendingConnection.nonce}`) {
      this.clearConnectionWait(true);
      return;
    }
    if (this.pendingAck) {
      const prefix = `ack:${this.pendingAck.nonce}:`;
      if (raw === `${prefix}true` || raw === `${prefix}false`) {
        const current = this.pendingAck;
        this.pendingAck = null;
        current.resolve(raw.endsWith(":true"));
        return;
      }
    }
    const appearance = parseAppearanceHint(raw);
    if (appearance) {
      if (this.target.surface === "settings" && this.isParentCurrent()) {
        this.onAppearanceHint?.(appearance);
      }
      return;
    }
    const reconcile = parseReconcileCommandHint(raw);
    if (reconcile) {
      if (this.target.surface === "settings" && !this.readOnly && this.isParentCurrent()) {
        void Promise.resolve(
          this.onReconcileCommandHint?.({
            ...reconcile,
            session: this,
          }),
        ).catch(() => {});
      }
      return;
    }
    const openSource = parseOpenSourceHint(raw);
    if (openSource) {
      // 同步核对活动表面、routeEpoch、会话未关及当前父连接，拒收一切伪造或迟到源对象提示。
      if (
        !this.closed &&
        this.routeEpoch > 0 &&
        openSource.sourceSurface === this.target.surface &&
        openSource.routeEpoch === this.routeEpoch &&
        this.isParentCurrent()
      ) {
        void Promise.resolve(this.onOpenSourceHint?.(openSource, this)).catch(() => {});
      }
      return;
    }
    switch (raw) {
      case "hint:refresh":
        if (this.isParentCurrent()) {
          void Promise.resolve(this.onRefreshHint()).catch(() => {});
        }
        return;
      case "hint:ready":
        this.pageReady = true;
        this.wakeReadyWaiters();
        return;
      case "hint:reconnect":
        if (this.ticketDeliveredForLoad && this.status !== "error") {
          void this.requestReconnect();
        }
        return;
      case "hint:close":
        void this.terminate("page_close");
        return;
      default:
        return;
    }
  }

  /** 将当前活跃槽位的单调 routeEpoch 下推到限域 Tasks/Bots 主帧，页面仅回传该纪元与源对象 ID。 */
  deliverRouteEpoch(): boolean {
    if (
      this.closed ||
      !this.webViewRef ||
      this.committedUrl !== this.expectedUrl ||
      !this.isParentCurrent() ||
      !Number.isSafeInteger(this.routeEpoch) ||
      this.routeEpoch < 1
    ) {
      return false;
    }
    const script = `(function(){try{if(window.top!==window||window.location.href!==${JSON.stringify(
      this.expectedUrl,
    )})return;var e=${this.routeEpoch};if(typeof window.arealApplyScopedRouteEpoch==="function"){window.arealApplyScopedRouteEpoch(e);}else{window.__arealPendingScopedRouteEpoch=e;}}catch(_){}})();`;
    try {
      this.webViewRef.injectJavaScript(script);
      return true;
    } catch {
      return false;
    }
  }

  /** 将原生持久化的外观偏好同步到限域窗口/主窗槽主帧（严格校验枚举，避免标题栏与正文割裂）。 */
  deliverAppearance(
    pref: ScopedAppearancePreference & {
      resolvedScheme?: "light" | "dark";
      canChooseTaskFolder?: boolean;
    },
  ): boolean {
    if (
      this.closed ||
      !this.webViewRef ||
      this.committedUrl !== this.expectedUrl ||
      !this.isParentCurrent()
    ) {
      return false;
    }
    if (
      (pref.theme !== "light" && pref.theme !== "dark" && pref.theme !== "system") ||
      !Number.isInteger(pref.uiFontSize) ||
      pref.uiFontSize < 12 ||
      pref.uiFontSize > 18
    ) {
      return false;
    }
    const payload = {
      theme: pref.theme,
      uiFontSize: pref.uiFontSize,
      ...(pref.resolvedScheme === "light" || pref.resolvedScheme === "dark"
        ? { resolvedScheme: pref.resolvedScheme }
        : {}),
      ...(this.target.surface === "settings" && typeof pref.canChooseTaskFolder === "boolean"
        ? { canChooseTaskFolder: pref.canChooseTaskFolder }
        : {}),
    };
    const script = `(function(){try{if(window.top!==window||window.location.href!==${JSON.stringify(
      this.expectedUrl,
    )})return;var p=${JSON.stringify(
      payload,
    )};if(typeof window.arealApplyScopedAppearance==="function"){window.arealApplyScopedAppearance(p);}else{window.__arealPendingScopedAppearance=p;}}catch(_){}})();`;
    try {
      this.webViewRef.injectJavaScript(script);
      return true;
    } catch {
      return false;
    }
  }

  /** 将受信任父壳保存的未决 UNKNOWN 命令锁下推到重新挂载或重载后的限域设置窗口。 */
  deliverPendingUnknowns(records: ScopedPendingUnknownRecord[]): boolean {
    if (
      this.closed ||
      this.target.surface !== "settings" ||
      this.readOnly ||
      !this.webViewRef ||
      this.committedUrl !== this.expectedUrl ||
      !this.isParentCurrent()
    ) {
      return false;
    }
    const valid = records.filter(
      (item) =>
        item &&
        item.commandId !== NIL_UUID &&
        UUID_PATTERN.test(item.commandId) &&
        ["library", "worktree", "providers", "trajectory"].includes(item.domain) &&
        (item.controlKey === undefined ||
          SCOPED_CONTROL_KEYS_BY_DOMAIN[item.domain].has(item.controlKey)),
    );
    if (valid.length === 0) return false;
    const payload = valid.map((item) => ({
      commandId: item.commandId,
      domain: item.domain,
      ...(item.controlKey ? { controlKey: item.controlKey } : {}),
    }));
    const script = `(function(){try{if(window.top!==window||window.location.href!==${JSON.stringify(
      this.expectedUrl,
    )})return;var p=${JSON.stringify(
      payload,
    )};if(typeof window.arealApplyScopedPendingUnknowns==="function"){window.arealApplyScopedPendingUnknowns(p);}else{window.__arealPendingScopedUnknowns=p;}}catch(_){}})();`;
    try {
      this.webViewRef.injectJavaScript(script);
      return true;
    } catch {
      return false;
    }
  }

  /** 将父连接经 command.read 核对后的权威状态推送回限域设置窗口主帧。 */
  deliverReconcileResult(result: ScopedReconcileDelivery): boolean {
    if (
      this.closed ||
      this.target.surface !== "settings" ||
      this.readOnly ||
      !this.webViewRef ||
      this.committedUrl !== this.expectedUrl ||
      !this.isParentCurrent()
    ) {
      return false;
    }
    if (
      result.commandId === NIL_UUID ||
      !UUID_PATTERN.test(result.commandId) ||
      !["library", "worktree", "providers", "trajectory"].includes(result.domain) ||
      !["accepted", "rejected", "stillUnknown"].includes(result.status)
    ) {
      return false;
    }
    const payload = {
      commandId: result.commandId,
      domain: result.domain,
      ...(result.controlKey ? { controlKey: result.controlKey } : {}),
      status: result.status,
    };
    const script = `(function(){try{if(window.top!==window||window.location.href!==${JSON.stringify(
      this.expectedUrl,
    )})return;if(typeof window.arealApplyScopedReconcile==="function"){window.arealApplyScopedReconcile(${JSON.stringify(
      payload,
    )});}}catch(_){}})();`;
    try {
      this.webViewRef.injectJavaScript(script);
      return true;
    } catch {
      return false;
    }
  }

  onWebViewError(error: { message: string; code?: string }): void {
    if (this.closed) return;
    if (error.code === "ERR_MODE_A_RESPONSE") {
      this.clearConnectionWait();
      this.responseRejected = true;
      this.loadEpoch += 1;
      this.committedUrl = null;
      this.cancelPendingAck();
      this.wakeReadyWaiters();
      this.failEntry(this.assetOrigin === this.hostOrigin
        ? "Management UI unavailable. Restart Host when idle or reopen the app that owns it."
        : "Management resources unavailable. Reopen this window.");
      return;
    }
    // G1 取消非 200 响应后，WebKit 还会报告不带错误码的导航失败。保留原窗恢复卡，
    // 直到下一次 onLoadStart。带错误码的策略拒绝和进程终止仍按原路径处理。
    if (this.responseRejected && !error.code) return;
    if (error.code === "ERR_ACCESS_DENIED") {
      this.onNavigationBlocked?.(error);
      if (this.committedUrl === null) {
        this.setStatus("error", "Navigation blocked");
        void this.terminate("webview_error");
      }
      return;
    }
    if (error.code === "ERR_NSH_WEBVIEW_TERMINATED" || this.committedUrl === null) {
      this.setStatus("error", error.message || "Management view crashed");
      void this.terminate("webview_error");
    }
  }

  /**
   * 立即执行本地 G1 注销与 WebView 引用清零，再向 Host 确认三元组撤销。
   * 绝不在收到 Host 确认（或确认父连接已断）前丢弃待清理代次；若父连接仍在线但撤销失败，
   * 保留 pendingRevocation 并返回 `unknown`，允许后续重试结算。
   */
  async terminate(reason: ManageTerminateReason): Promise<RevocationOutcome> {
    const firstClose = !this.closed;
    if (firstClose) {
      this.closed = true;
      this.clearConnectionWait();
      this.loadEpoch += 1;
      this.committedUrl = null;
      this.pageReady = false;
      this.ticketDeliveredForLoad = false;
      this.cancelPendingAck();
      this.wakeReadyWaiters();

      // S2.0 G2：显式清空持有的 WebView 引用，不依赖组件卸载自动释放。
      this.webViewRef = null;

      // 同步注销 G1 原生逐跳导航策略。
      const binding = this.policyBinding;
      this.policyBinding = null;
      try {
        binding?.revoke();
      } catch {
        // 忽略已失效句柄的注销异常。
      }

      this.setStatus("closed");
      this.recordPendingDocGen(this.maxTrackedDocGen());
      this.onClosed?.(reason);
    } else {
      this.recordPendingDocGen(this.maxTrackedDocGen());
    }

    const outcome = await this.settlePendingRevocation();
    this.onRevocationSettled?.(this, outcome);
    return outcome;
  }

  private maxTrackedDocGen(): number {
    let maxDocGen = this.pendingRevocation?.maxDocumentGeneration ?? 0;
    if (this.committedDocumentGeneration > maxDocGen) {
      maxDocGen = this.committedDocumentGeneration;
    }
    for (const docGen of this.mintedGenerations) {
      if (docGen > maxDocGen) maxDocGen = docGen;
    }
    return maxDocGen;
  }

  private recordPendingDocGen(docGen: number): void {
    if (docGen < 1) return;
    const prev = this.pendingRevocation?.maxDocumentGeneration ?? 0;
    this.pendingRevocation = {
      parentConnectionId: this.parentConnectionId,
      windowInstanceId: this.windowInstanceId,
      maxDocumentGeneration: Math.max(prev, docGen),
    };
  }

  private async settlePendingRevocation(): Promise<RevocationOutcome> {
    if (this.inflightRevocation) {
      const targetDocGen = this.pendingRevocation?.maxDocumentGeneration ?? 0;
      if (targetDocGen <= this.inflightRevocationDocGen) {
        return this.inflightRevocation;
      }
      await this.inflightRevocation;
    }
    const pending = this.pendingRevocation;
    if (!pending || pending.maxDocumentGeneration < 1) {
      const outcome: RevocationOutcome = { status: "not_needed" };
      this.lastRevocationOutcome = outcome;
      return outcome;
    }
    const docGen = pending.maxDocumentGeneration;
    this.inflightRevocationDocGen = docGen;
    const run = (async (): Promise<RevocationOutcome> => {
      const outcome = await this.revokeUpTo(docGen);
      if (outcome.status === "confirmed_revoked" || outcome.status === "parent_disconnected") {
        // 仅在 Host 确认撤销或原父连接已断开时，清理不大于本次已确认代次的记录。
        for (const gen of Array.from(this.mintedGenerations)) {
          if (gen <= docGen) {
            this.mintedGenerations.delete(gen);
          }
        }
        if (
          this.pendingRevocation &&
          this.pendingRevocation.maxDocumentGeneration <= docGen
        ) {
          this.pendingRevocation = null;
        }
      }
      this.lastRevocationOutcome = outcome;
      return outcome;
    })().finally(() => {
      if (this.inflightRevocation === run) {
        this.inflightRevocation = null;
        this.inflightRevocationDocGen = 0;
      }
    });
    this.inflightRevocation = run;
    return run;
  }

  subscribeStatus(listener: (status: ManageSessionStatus, message?: string) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  private setStatus(status: ManageSessionStatus, message?: string): void {
    this.status = status;
    this.onStatusChange?.(status, message);
    for (const listener of this.statusListeners) listener(status, message);
  }

  private isParentCurrent(): boolean {
    const current = this.getParentState();
    return (
      !!current &&
      current.connectionId === this.parentConnectionId &&
      current.generation === this.parentGeneration &&
      (current.origin === undefined || current.origin === this.hostOrigin)
    );
  }

  private isGenerationCurrent(docGen: number): boolean {
    return (
      !this.closed &&
      this.webViewRef !== null &&
      this.committedDocumentGeneration === docGen &&
      this.committedUrl === this.expectedUrl &&
      this.isParentCurrent()
    );
  }

  private cancelPendingAck(): void {
    const current = this.pendingAck;
    this.pendingAck = null;
    current?.resolve(false);
  }

  private wakeReadyWaiters(): void {
    for (const wake of this.readyWaiters) wake();
    this.readyWaiters.clear();
  }

  /** 使用免受页面严格 CSP（无 unsafe-eval）拦截的原生 injectJavaScript 探测主帧钩子就绪。 */
  private waitForReadyHook(docGen: number): Promise<boolean> {
    return (async () => {
      if (this.pageReady && this.isGenerationCurrent(docGen)) return true;
      const deadline = Date.now() + this.readyTimeoutMs;
      const probeScript = `(function(){try{if(window.top===window&&window.location.href===${JSON.stringify(
        this.expectedUrl,
      )}&&typeof window.arealAcceptSurfaceTicket==="function"&&window.nsh&&typeof window.nsh.postMessage==="function"){window.nsh.postMessage("hint:ready");}}catch(_){}})();`;
      while (this.isGenerationCurrent(docGen)) {
        if (this.pageReady) return true;
        const ref = this.webViewRef;
        if (!ref) return false;
        try {
          ref.injectJavaScript(probeScript);
        } catch {
          if (!this.isGenerationCurrent(docGen)) return false;
        }
        if (this.pageReady) return true;
        const remaining = deadline - Date.now();
        if (remaining <= 0) return false;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            this.readyWaiters.delete(done);
            resolve();
          }, Math.min(this.readyPollIntervalMs, remaining));
          const done = () => {
            clearTimeout(timer);
            this.readyWaiters.delete(done);
            resolve();
          };
          this.readyWaiters.add(done);
        });
      }
      return false;
    })();
  }

  private enqueueExchange(docGen: number, waitForReady: boolean): Promise<boolean> {
    let result = false;
    const step = this.exchangeChain.then(async () => {
      result = await this.exchangeAndInject(docGen, waitForReady);
    });
    this.exchangeChain = step.catch(() => {});
    return step.then(() => result, () => false).then((ok) => {
      if (!ok && !this.closed && this.committedDocumentGeneration === docGen &&
        this.committedUrl === this.expectedUrl && this.status === "authenticating")
        this.failEntry("Management connection failed. Reload to reconnect.");
      return ok;
    });
  }

  private handleBootstrapFailure(error: unknown, docGen: number): void {
    const forbidden = (error as { code?: string } | null)?.code === "FORBIDDEN";
    // v2 仅允许本机父连接，握手熔断也会返回 FORBIDDEN，保留重载入口。
    if (forbidden && this.assetOrigin === this.hostOrigin) {
      void this.terminate("device_revoked");
    } else if (!this.isParentCurrent()) {
      void this.terminate("parent_disconnect");
    } else if (!this.closed && this.committedDocumentGeneration === docGen) {
      this.failEntry(forbidden ? "Management connection unavailable. Reload to reconnect." : String(error));
    }
  }

  private async exchangeAndInject(docGen: number, waitForReady: boolean): Promise<boolean> {
    if (!this.isGenerationCurrent(docGen)) {
      if (this.committedDocumentGeneration === docGen && this.committedUrl === this.expectedUrl)
        this.failEntry("Management connection changed. Reload to reconnect.");
      return false;
    }
    if (waitForReady || !this.pageReady) {
      const hookReady = await this.waitForReadyHook(docGen);
      if (!hookReady || !this.isGenerationCurrent(docGen)) {
        if (!this.closed && this.committedDocumentGeneration === docGen) {
          this.setStatus("error", "Surface bootstrap hook unavailable");
        }
        return false;
      }
    }

    const mintParams: SurfaceMintParams =
      this.target.surface === "trajectory"
        ? {
            windowInstanceId: this.windowInstanceId,
            committedDocumentGeneration: docGen,
            surface: "trajectory",
            projectId: this.target.projectId,
            threadId: this.target.threadId,
          }
        : {
            windowInstanceId: this.windowInstanceId,
            committedDocumentGeneration: docGen,
            surface: this.target.surface,
            ...(this.target.surface === "settings" && this.readOnly ? { readOnly: true } : {}),
          };

    if (this.assetOrigin !== this.hostOrigin) mintParams.pageOrigin = this.assetOrigin;
    let grant: { bootstrapGrant: string; expiresAt: number };
    try {
      grant = await this.bootstrap.mint(mintParams, this.parentConnectionId);
      this.mintedGenerations.add(docGen);
    } catch (error) {
      this.handleBootstrapFailure(error, docGen);
      return false;
    }

    if (!this.isGenerationCurrent(docGen)) {
      await this.revokeGeneration(docGen);
      return false;
    }

    const redeemParams = {
      windowInstanceId: this.windowInstanceId,
      committedDocumentGeneration: docGen,
      bootstrapGrant: grant.bootstrapGrant,
    };

    let redeemed: SurfaceRedeemResult;
    try {
      redeemed = this.redeemViaHttp
        ? await this.redeemViaHttp(this.expectedOrigin, redeemParams)
        : await this.bootstrap.redeem(redeemParams, this.parentConnectionId);
    } catch (error) {
      await this.revokeGeneration(docGen);
      this.handleBootstrapFailure(error, docGen);
      return false;
    }

    // 注入前立即复验：父主 WS 连接、窗口实例未关、文档代次一致、精确 URL 与兑换结果一致。
    if (
      !validRedeemResult(redeemed, this.hostOrigin, this.hostPort, this.parentGeneration, this.hostId, mintParams.pageOrigin) ||
      !this.isGenerationCurrent(docGen)
    ) {
      await this.revokeGeneration(docGen);
      return false;
    }

    const ref = this.webViewRef;
    if (!ref) {
      await this.revokeGeneration(docGen);
      return false;
    }

    const deliveryNonce = crypto.randomUUID();
    const ackPrefix = `ack:${deliveryNonce}:`;
    this.clearConnectionWait();
    const observeConnection = this.assetOrigin !== this.hostOrigin;
    // 首次加载和重连均须收到本次票据对应的就绪事件。先挂监听，允许事件早于脚本 ACK。
    const connected = observeConnection
      ? new Promise<boolean>((resolve) => {
          this.pendingConnection = { nonce: deliveryNonce, resolve };
        })
      : undefined;
    // 直接通过 WebKit 原生 injectJavaScript 在主帧调用 arealAcceptSurfaceTicket，
    // 不依赖 (0, eval)，与 Host 严格 CSP（script-src 'self'，零 unsafe-eval）完全兼容。
    const injectScript = `(function(){var ok=false;try{if(${observeConnection})window.addEventListener("areal-scoped-connected",function(){window.nsh.postMessage("connected:${deliveryNonce}")},{once:true});ok=window.top===window&&window.location.href===${JSON.stringify(
      this.expectedUrl,
    )}&&typeof window.arealAcceptSurfaceTicket==="function"&&window.arealAcceptSurfaceTicket(${JSON.stringify(
      redeemed,
    )})===true;}catch(_){ok=false;}try{if(window.nsh&&typeof window.nsh.postMessage==="function"){window.nsh.postMessage(${JSON.stringify(
      ackPrefix,
    )}+(ok?"true":"false"));}}catch(_){}})();`;

    try {
      const accepted = await new Promise<boolean>((resolve) => {
        this.cancelPendingAck();
        const timer = setTimeout(() => {
          if (this.pendingAck?.nonce === deliveryNonce) {
            this.pendingAck = null;
          }
          resolve(false);
        }, 5_000);
        this.pendingAck = {
          nonce: deliveryNonce,
          resolve: (value) => {
            clearTimeout(timer);
            resolve(value);
          },
        };
        try {
          ref.injectJavaScript(injectScript);
        } catch {
          if (this.pendingAck?.nonce === deliveryNonce) {
            this.pendingAck = null;
          }
          clearTimeout(timer);
          resolve(false);
        }
      });
      if (!accepted || !this.isGenerationCurrent(docGen)) {
        await this.revokeGeneration(docGen);
        if (!this.closed && this.committedDocumentGeneration === docGen) {
          this.setStatus("error", "Surface rejected scoped ticket");
        }
        return false;
      }
      if (connected) {
        const timer = setTimeout(() => {
          if (this.pendingConnection?.nonce === deliveryNonce) this.clearConnectionWait();
        }, this.readyTimeoutMs);
        const confirmed = await connected;
        clearTimeout(timer);
        if (!confirmed || !this.isGenerationCurrent(docGen)) {
          if (this.isGenerationCurrent(docGen)) {
            this.failEntry("Management page did not connect. Reload to reconnect.");
          }
          await this.revokeGeneration(docGen);
          return false;
        }
      }
      this.ticketDeliveredForLoad = true;
      this.setStatus("ready");
      this.deliverLocale();
      if (this.routeEpoch > 0 && (this.target.surface === "tasks" || this.target.surface === "bots")) {
        this.deliverRouteEpoch();
      }
      const pref = this.getAppearance?.();
      if (pref) this.deliverAppearance(pref);
      if (this.target.surface === "settings") {
        if (!this.readOnly && this.getPendingUnknowns) {
          const pending = this.getPendingUnknowns();
          if (pending.length > 0) this.deliverPendingUnknowns(pending);
        }
      }
      return true;
    } catch (error) {
      await this.revokeGeneration(docGen);
      if (!this.closed && this.committedDocumentGeneration === docGen) {
        this.setStatus("error", String(error));
      }
      return false;
    } finally {
      if (this.pendingConnection?.nonce === deliveryNonce) this.clearConnectionWait();
    }
  }

  private async revokeGeneration(docGen: number): Promise<RevocationOutcome> {
    if (docGen < 1) return { status: "not_needed" };
    const outcome = await this.revokeUpTo(docGen);
    if (outcome.status === "unknown") {
      this.recordPendingDocGen(docGen);
    } else {
      for (const gen of Array.from(this.mintedGenerations)) {
        if (gen <= docGen) this.mintedGenerations.delete(gen);
      }
    }
    this.lastRevocationOutcome = outcome;
    if (outcome.status === "unknown") {
      this.onRevocationSettled?.(this, outcome);
    }
    return outcome;
  }

  private async revokeUpTo(maxDocumentGeneration: number): Promise<RevocationOutcome> {
    if (!this.isParentCurrent()) {
      return { status: "parent_disconnected", maxDocumentGeneration };
    }
    try {
      const result = await this.bootstrap.revoke(
        {
          windowInstanceId: this.windowInstanceId,
          committedDocumentGeneration: maxDocumentGeneration,
        },
        this.parentConnectionId,
      );
      if (result?.revoked === true) {
        return { status: "confirmed_revoked", maxDocumentGeneration };
      }
      if (!this.isParentCurrent()) {
        return { status: "parent_disconnected", maxDocumentGeneration };
      }
      return {
        status: "unknown",
        parentConnectionId: this.parentConnectionId,
        windowInstanceId: this.windowInstanceId,
        maxDocumentGeneration,
        error: "Host did not confirm surface revocation",
      };
    } catch (error) {
      if (!this.isParentCurrent()) {
        return { status: "parent_disconnected", maxDocumentGeneration };
      }
      return {
        status: "unknown",
        parentConnectionId: this.parentConnectionId,
        windowInstanceId: this.windowInstanceId,
        maxDocumentGeneration,
        error: String(error),
      };
    }
  }
}

export type ManageWindowObserver = {
  onWebViewAttach?: (ref: WebViewRef | null, windowInstanceId?: string) => void;
  onWebViewMessage?: (data: string) => boolean;
  onWebViewError?: (error: { message: string; code?: string }) => void;
};

// 仅请求构造器已验证的公开静态入口。导航回调的 URL 和限域票绝不进入探测。
export async function probeManagementEntry(url: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    parseLoopbackOrigin(url.match(/^(http:\/\/[^/]+)\//)?.[1] ?? "");
    const response = await fetch(url, {
      credentials: "omit", redirect: "error", cache: "no-store", signal: controller.signal,
    });
    return response.status === 200 &&
      /^text\/html(?:;|$)/i.test(response.headers.get("content-type") ?? "") &&
      /<html[\s>]/i.test(await response.text());
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function managementEntry(session: ManageWindowSession) {
  const visible = signal(false);
  let attempt = 0;
  const check = async (url?: string) => {
    const current = ++attempt;
    if (url !== undefined && url !== session.expectedUrl) {
      await session.onLoadCommit(url);
      return;
    }
    const epoch = session.getLoadEpoch();
    // v2 只允许 WebKit 带 Fetch Metadata 加载，禁止用普通 HTTP 预检。
    const ok = session.assetOrigin !== session.hostOrigin ||
      (await probeManagementEntry(session.expectedUrl));
    if (session.isClosed() || current !== attempt || epoch !== session.getLoadEpoch()) return;
    if (!ok) {
      session.failEntry("The running Host cannot serve the updated management UI. Restart Host when idle, or reopen the app that owns it.");
      return;
    }
    if (url === undefined) {
      visible.set(true);
      return;
    }
    const pending = session.onLoadCommit(url);
    const committed = session.getLoadEpoch();
    const accepted = await pending;
    if (session.isClosed() || current !== attempt || committed !== session.getLoadEpoch()) return;
    if (accepted) session.observeSettingsContent();
    else if (session.getStatus() !== "error") {
      session.failEntry("Management connection changed. Reload to reconnect.");
    }
  };
  const run = (url?: string) => {
    const pending = check(url);
    const current = attempt;
    return pending.catch(() => {
      if (current === attempt) session.failEntry("Management connection failed. Reload to reconnect.");
    });
  };
  const initial = run();
  return { visible, initial, load: run, reload: () => visible() ? session.reload() : run() };
}

export type ManageWindowProps = {
  session: ManageWindowSession;
  canTrajectory: boolean;
  onSwitchSurface: (surface: ManageSurface) => void;
  onRequestClose: (reason: ManageTerminateReason) => void;
  onChooseProjectlessDirectory?: (session: ManageWindowSession) => Promise<void> | void;
  observer?: ManageWindowObserver;
};

/** 独立非持久模式 A 管理窗：与主窗口同属一个应用/Dock，仅在应用内受限 WebView 呈现，绝不外跳系统浏览器。 */
export function ManageWindow(props: ManageWindowProps) {
  const { session } = props;
  const isSettings = session.target.surface === "settings";
  const status = signal<ManageSessionStatus>(session.getStatus());
  const errorText = signal("");
  const entry = managementEntry(session);
  const choosingFolder = signal(false);
  const settingsRendered = signal(false);
  let windowRef: ReturnType<typeof Window.get> = null;
  const stopStatus = session.subscribeStatus((next, message) => {
    if (next !== "ready") settingsRendered.set(false);
    status.set(next);
    if (next === "ready" || next === "loading" || next === "authenticating") {
      errorText.set("");
    } else if (next === "error" && message) {
      errorText.set(message);
    }
  });

  cleanup(() => {
    stopStatus();
    windowRef = null;
    props.observer?.onWebViewAttach?.(null);
    if (!session.isClosed()) {
      void session.terminate("unmount");
    }
  });

  const palette = () => surfacePalette(colorScheme());
  const transientStatusLabel = () => {
    switch (status()) {
      case "loading":
        return tr("Loading…");
      case "authenticating":
        return tr("Connecting…");
      default:
        return "";
    }
  };
  const chooseTaskFolder = async () => {
    if (!props.onChooseProjectlessDirectory || choosingFolder()) return;
    choosingFolder.set(true);
    try {
      await props.onChooseProjectlessDirectory(session);
    } finally {
      choosingFolder.set(false);
    }
  };

  return (
    <Window
      id={session.windowId}
      title={session.title}
      titleBar={
        isSettings
          ? { style: "hidden", height: 46, controlsOffset: { x: 14, y: 15 } }
          : undefined
      }
      defaultSize={isSettings ? { width: 1020, height: 780 } : { width: 980, height: 700 }}
      defaultPosition="center"
      minSize={{ width: 680, height: 480 }}
      open={true}
      closeOnPress={true}
      ref={(node) => {
        windowRef = node;
      }}
      onOpenChange={(event) => {
        if (!event.open) {
          windowRef = null;
          props.onRequestClose("window_close");
        }
      }}
    >
      <View style={{ flex: 1, backgroundColor: palette().bg }}>
        {isSettings ? (
          <TitleBar
            testID="manage.settings.titlebar"
            style={{
              height: 46,
              paddingLeft: 78,
              paddingRight: tokens.spacing.md,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              gap: tokens.spacing.sm,
              borderBottomWidth: 1,
              borderBottomColor: palette().border,
              backgroundColor: palette().sidebarBg,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.xs }}>
              <Text
                style={{
                  fontSize: 13,
                  fontWeight: "600",
                  color: palette().text,
                }}
              >
                {session.title}
              </Text>
              {session.readOnly && <StatusPill label={tr("Read-only")} />}
              {() => {
                const label = transientStatusLabel();
                return label ? <StatusPill label={label} /> : null;
              }}
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.xs }}>
              {props.onChooseProjectlessDirectory && !session.readOnly && (
                <Button
                  variant="ghost"
                  size="sm"
                  testID="manage.settings.taskFolder"
                  disabled={choosingFolder()}
                  onPress={() => void chooseTaskFolder()}
                >
                  <Icon icon={Folder} size={14} class={iconClassFor(colorScheme(), "muted")} />
                  <Text style={{ fontSize: 12, color: palette().text }}>
                    {() => (choosingFolder() ? tr("Saving…") : tr("Task folder…"))}
                  </Text>
                </Button>
              )}
              <Button
                variant="ghost"
                size="sm"
                testID="manage.reload"
                accessibilityLabel={settingsRendered() ? tr("Reload settings page") : tr("Reload settings")}
                onPress={entry.reload}
              >
                <Icon icon={RefreshCw} size={14} class={iconClassFor(colorScheme(), "muted")} />
              </Button>
              <Button
                variant="ghost"
                size="sm"
                testID="manage.close"
                aria-label={tr("Close settings")}
                onPress={() => {
                  windowRef?.close();
                  props.onRequestClose("button_close");
                }}
              >
                <Icon icon={X} size={14} class={iconClassFor(colorScheme(), "muted")} />
              </Button>
            </View>
          </TitleBar>
        ) : (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingHorizontal: tokens.spacing.md,
              paddingVertical: tokens.spacing.sm,
              gap: tokens.spacing.sm,
              borderBottomWidth: 1,
              borderBottomColor: palette().border,
              backgroundColor: palette().sidebarBg,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.xs }}>
              <SurfaceButton
                label={tr("Settings")}
                testID="manage.switch.settings"
                active={false}
                onPress={() => props.onSwitchSurface("settings")}
              />
              <SurfaceButton
                label={tr("Tasks")}
                testID="manage.switch.tasks"
                active={session.target.surface === "tasks"}
                onPress={() => props.onSwitchSurface("tasks")}
              />
              <SurfaceButton
                label="Bots"
                testID="manage.switch.bots"
                active={session.target.surface === "bots"}
                onPress={() => props.onSwitchSurface("bots")}
              />
              {props.canTrajectory && (
                <SurfaceButton
                  label={tr("Trajectory")}
                  testID="manage.switch.trajectory"
                  active={session.target.surface === "trajectory"}
                  onPress={() => props.onSwitchSurface("trajectory")}
                />
              )}
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.xs }}>
              {() => {
                const label = transientStatusLabel();
                return label ? <StatusPill label={label} /> : null;
              }}
              <SurfaceButton
                label={tr("Reload")}
                testID="manage.reload"
                variant="ghost"
                onPress={entry.reload}
              />
              <SurfaceButton
                label={tr("Close")}
                testID="manage.close"
                variant="ghost"
                onPress={() => {
                  windowRef?.close();
                  props.onRequestClose("button_close");
                }}
              />
            </View>
          </View>
        )}
        <View style={{ flex: 1, position: "relative" }}>
          {() => entry.visible() ? (
            <WebView
              {...session.webViewProps}
              testID="manage.webview"
              style={{ flex: 1 }}
              src={session.expectedUrl}
              injectedJavaScriptBeforeContentLoaded={MODE_A_BRIDGE_SCRIPT}
              ref={(node) => {
                session.attachWebView(node);
                props.observer?.onWebViewAttach?.(node);
              }}
              onLoadStart={(e) => {
                errorText.set("");
                status.set("loading");
                session.onLoadStart(e.url);
              }}
              onLoad={(e) => {
                if (!session.isClosed() && session.getStatus() !== "error") return entry.load(e.url);
              }}
              onError={(e) => {
                props.observer?.onWebViewError?.(e);
                session.onWebViewError(e);
                if (!session.isClosed()) {
                  status.set(session.getStatus());
                  if (e.code === "ERR_ACCESS_DENIED") {
                    errorText.set("Blocked navigation outside this management surface.");
                  }
                }
              }}
              onMessage={(e) => {
                if (props.observer?.onWebViewMessage?.(e.data)) return;
                if (isSettings && status() === "ready" && e.data === "hint:settingsRendered:" + session.getCommittedDocumentGeneration()) {
                  settingsRendered.set(true);
                  return;
                }
                session.handleMessage(e.data);
              }}
            />
          ) : null}
          {() =>
            errorText() ? (
              <ManageUnavailableCard
                surface={session.target.surface}
                testID="manage.error"
                onRetry={entry.reload}
                onDismiss={() => {
                  windowRef?.close();
                  props.onRequestClose("button_close");
                }}
              />
            ) : null
          }
        </View>
      </View>
    </Window>
  );
}

export type ManageUnavailableReason =
  | "unsupported_platform"
  | "missing_capability"
  | "guard_unavailable"
  | "invalid_input"
  | "error";

export type ManageUnavailableInfo = {
  surface: ManageSurface;
  reason: ManageUnavailableReason;
};

// 入口校验、页面加载和窗口加载共用同一条提示，不向页面传递内部诊断或生命周期操作。
export function ManageUnavailableCard(props: {
  surface: ManageSurface;
  testID: "manage.unavailable" | "manage.error" | "slot.error";
  onRetry: () => void;
  onDismiss: () => void;
}) {
  const title: Record<ManageSurface, string> = {
    settings: tr("Settings unavailable"),
    tasks: tr("Tasks unavailable"),
    bots: tr("Bots unavailable"),
    trajectory: tr("Trajectory unavailable"),
  };
  const palette = surfacePalette(colorScheme());
  const initial = props.testID === "manage.unavailable";
  return (
    <View
      testID={props.testID}
      style={{
        position: "absolute", top: 0, right: 0, bottom: 0, left: 0,
        alignItems: "center", justifyContent: "center", gap: tokens.spacing.sm,
        backgroundColor: palette.bg,
      }}
    >
      <Text style={{ color: palette.muted }}>{title[props.surface]}</Text>
      <View style={{ flexDirection: "row", gap: tokens.spacing.xs }}>
        <Button
          variant="outline"
          size="sm"
          testID={props.testID + (initial ? ".retry" : ".reload")}
          onPress={props.onRetry}
        >
          {tr("Retry")}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          testID={props.testID + (props.testID === "slot.error" ? ".back" : ".close")}
          onPress={props.onDismiss}
        >
          {tr("Go back")}
        </Button>
      </View>
    </View>
  );
}

export type OpenModeAOutcome =
  | { kind: "embedded"; session: ManageWindowSession }
  | {
      kind: "unavailable";
      reason: "unsupported_platform" | "missing_capability" | "guard_unavailable";
    }
  | { kind: "rejected"; reason: "invalid_input" | "error"; error: Error };

/**
 * 统一的模式 A 应用内打开决策（四项管理页严禁自动或手动外跳系统浏览器）：
 * - 平台无独立非持久仓、Host 缺限域引导能力、或原生 G1 守卫不可用时，绝不装载无守卫 WebView，
 *   也绝不降级调用系统浏览器，只提供应用内重试和返回；
 * - 非法输入（如坏 UUID/坏路由）严格 fail-closed。
 */
export async function openModeAInApp(options: {
  supportsIsolatedStore: () => Promise<boolean>;
  hasSurfaceBootstrap: boolean;
  createSession: () => ManageWindowSession;
}): Promise<OpenModeAOutcome> {
  if (!(await options.supportsIsolatedStore())) {
    return {
      kind: "unavailable",
      reason: "unsupported_platform",
    };
  }
  if (!options.hasSurfaceBootstrap) {
    return {
      kind: "unavailable",
      reason: "missing_capability",
    };
  }
  try {
    return { kind: "embedded", session: options.createSession() };
  } catch (error) {
    if (error instanceof ModeAGuardError && error.reason === "guard_unavailable") {
      return {
        kind: "unavailable",
        reason: "guard_unavailable",
      };
    }
    if (error instanceof ModeAGuardError && error.reason === "invalid_input") {
      return { kind: "rejected", reason: "invalid_input", error };
    }
    return {
      kind: "rejected",
      reason: "error",
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

/**
 * 主壳统一维护所有终止路径（主动关窗、切页、页面自关 hint:close、WebView 崩溃、父断连）的待确认撤销表。
 * 任一路径产生 `unknown` 撤销回执都会保留至下一次打开或父断连时重试结算，绝不因会话已从 UI 移除而丢失。
 */
export class PendingSurfaceRevocationTracker {
  private readonly pending = new Map<string, ManageWindowSession>();

  recordOutcome(session: ManageWindowSession, outcome: RevocationOutcome): boolean {
    if (outcome.status === "unknown") {
      const newlyRecorded = !this.pending.has(session.windowInstanceId);
      this.pending.set(session.windowInstanceId, session);
      return newlyRecorded;
    }
    this.pending.delete(session.windowInstanceId);
    return false;
  }

  size(): number {
    return this.pending.size;
  }

  has(windowInstanceId: string): boolean {
    return this.pending.has(windowInstanceId);
  }

  async retryAll(): Promise<Array<{ windowInstanceId: string; outcome: RevocationOutcome }>> {
    const results: Array<{ windowInstanceId: string; outcome: RevocationOutcome }> = [];
    for (const [id, stale] of Array.from(this.pending.entries())) {
      const outcome = await stale.retryPendingRevocation();
      if (outcome.status !== "unknown") {
        this.pending.delete(id);
      }
      results.push({ windowInstanceId: id, outcome });
    }
    return results;
  }
}

/**
 * 协调管理窗关闭后的主窗口原生回焦：
 * 绑定打开序号、当前管理窗状态与应用激活状态，防止慢撤销的旧关窗操作抢走新管理窗或其他应用的焦点。
 */
export class ManageCloseFocusCoordinator {
  private sequence = 0;

  nextSequence(): number {
    this.sequence += 1;
    return this.sequence;
  }

  currentSequence(): number {
    return this.sequence;
  }

  restoreMainIfCurrent(params: {
    closeSequence: number;
    disposed: boolean;
    hasOpenManageWindow: boolean;
    isAppActive: boolean;
    mainWindow: { state(): { focused: boolean } | null; focus(): void } | null;
    scheduleOnMainFocus: (callback: () => void) => void;
    restoreComposer: () => void;
  }): "restored" | "scheduled" | "skipped" {
    if (
      params.disposed ||
      params.closeSequence !== this.sequence ||
      params.hasOpenManageWindow ||
      !params.isAppActive
    ) {
      return "skipped";
    }
    if (params.mainWindow && !params.mainWindow.state()?.focused) {
      params.scheduleOnMainFocus(() => {
        if (
          params.disposed ||
          params.closeSequence !== this.sequence ||
          params.hasOpenManageWindow ||
          !params.isAppActive
        ) {
          return;
        }
        params.restoreComposer();
      });
      params.mainWindow.focus();
      return "scheduled";
    }
    params.restoreComposer();
    return "restored";
  }
}

import type { PreviewRequest } from "./desktop-contract/types/preview.js";
export type * from "./desktop-contract/types/preview.js";
import * as conversation from "@areal/workbench/desktop-contract/conversation";
import * as desktopControl from "@areal/workbench/desktop-contract/desktop-control";
import * as provider from "@areal/workbench/desktop-contract/provider";
import * as resourceContract from "@areal/workbench/desktop-contract/resource";
import * as catalog from "@areal/workbench/desktop-contract/catalog";
import * as trajectory from "@areal/workbench/desktop-contract/trajectory";
import * as feedback from "@areal/workbench/desktop-contract/feedback";
import * as management from "@areal/workbench/desktop-contract/management";
import * as cloud from "@areal/workbench/desktop-contract/cloud";
import * as workspace from "@areal/workbench/desktop-contract/workspace";
import * as libraryMedia from "@areal/workbench/desktop-contract/library-media";
import {
  commandDefinitions,
  commandSemantics,
  desktopError,
  commandResponseError,
  record,
  identifier,
  invalid,
} from "@areal/workbench/desktop-contract/transport";
import { validateResponse as validateConversationResponse } from "@areal/workbench/desktop-contract/conversation";
import { validateResponse as validateDesktopControlResponse } from "@areal/workbench/desktop-contract/desktop-control";

/** Raw Electron payloads have no precision until the receiving owner validates them. */
export type DesktopInvokeArguments = {
  "areal-core:choose-project-directory": [];
  "areal-core:bug-report": [request: unknown];
  "areal-core:browser-data": [request: unknown];
  "areal-core:export-diagnostics": [request: unknown];
  "areal-core:reveal-provider-key": [request: unknown];
  "areal-core:terminal-process": [
    request: import("./shell-ipc.js").ShellRequests["terminalProcess"],
  ];
  "areal-core:host-lifecycle": [request: import("./shell-ipc.js").ShellRequests["hostLifecycle"]];
  "areal-core:host-installation": [
    request: import("./shell-ipc.js").ShellRequests["hostInstallation"],
  ];
  "areal-core:host-update": [request: import("./shell-ipc.js").ShellRequests["hostUpdate"]];
  "areal-core:plugin-archive": [request: unknown];
  "areal-core:choose-projectless-directory": [];
  "areal-core:choose-task-directory": [];
  "areal-core:file-open": [request: unknown];
  "areal-core:open-external": [url: unknown];
  "areal-core:install-command-line-tools": [];
  "areal-core:notification-consumed": [id: unknown];
  "areal-core:notification-target": [];
  "areal-core:present-ready": [];
  "areal-core:preview": [request: unknown];
  "areal-core:retry-network-policy": [];
  "areal-core:native-state": [];
  "areal-core:snap-shot-state": [];
  "areal-core:snap-shot-permissions": [includeAccessibility: unknown];
  "areal-core:snap-shot-setup": [action: unknown];
  "areal-core:snap-shot-capture": [];
  "areal-core:snap-shot-shortcut-check": [shortcut: unknown];
  "areal-core:snap-shot-shortcut-suppressed": [suppressed: unknown];
  "areal-core:snap-shot-pending": [];
  "areal-core:snap-shot-read": [id: unknown];
  "areal-core:snap-shot-destination": [destination: unknown];
  "areal-core:snap-shot-dismiss": [id: unknown];
  "areal-core:snap-shot-acknowledge": [id: unknown];
  "areal-core:theme": [id?: unknown];
  "areal-core:update-download": [];
  "areal-core:update-recover-resources": [];
  "areal-core:update-state": [];
};
export type DesktopSendArguments = {
  "areal-core:interface-locale": [locale: unknown];
  "areal-core:renderer-diagnostic": [record: unknown];
  "areal-core:window-close-decision": [decision: unknown];
  "areal-core:quit-decision": [decision: unknown];
};
export type DesktopEventArguments = {
  "areal-core:notification-open": [];
  "areal-core:preview-event": [event: unknown];
  "areal-core:snap-shot-event": [event: unknown];
  "areal-core:native-state-changed": [state: unknown];
  "areal-core:quit-progress": [progress: unknown];
  "areal-core:quit-request": [id: unknown];
  "areal-core:window-closing": [id: unknown];
  "areal-core:window-opened": [];
  "areal-core:theme-changed": [theme: unknown];
  "areal-core:update-changed": [state: unknown];
};
export type DesktopInvoke = <N extends keyof DesktopInvokeArguments>(
  channel: N,
  ...args: DesktopInvokeArguments[N]
) => Promise<unknown>;
export type DesktopSend = <N extends keyof DesktopSendArguments>(
  channel: N,
  ...args: DesktopSendArguments[N]
) => void;

export type QuitProgress =
  | { state: "idle" }
  | { state: "quitting"; phase: "checking" | "stopping" | "finishing" };
export type NotificationTarget = { projectId: string } & (
  | { threadId: string; taskId?: never }
  | { taskId: string; runId?: string; questionId?: string }
);

export type BridgeInvoke<N extends keyof DesktopInvokeArguments> = (
  ...args: DesktopInvokeArguments[N]
) => Promise<unknown>;
/** The preload transport stays opaque; the renderer adapter owns response decoding. */
export type DesktopBridge = {
  droppedFilePath?: (file: File) => string;
  getSnapShotState?: BridgeInvoke<"areal-core:snap-shot-state">;
  requestSnapShotPermissions?: BridgeInvoke<"areal-core:snap-shot-permissions">;
  setupSnapShot?: BridgeInvoke<"areal-core:snap-shot-setup">;
  captureSnapShot?: BridgeInvoke<"areal-core:snap-shot-capture">;
  checkSnapShotShortcut?: BridgeInvoke<"areal-core:snap-shot-shortcut-check">;
  setSnapShotShortcutSuppressed?: BridgeInvoke<"areal-core:snap-shot-shortcut-suppressed">;
  listPendingSnapShots?: BridgeInvoke<"areal-core:snap-shot-pending">;
  readSnapShot?: BridgeInvoke<"areal-core:snap-shot-read">;
  setSnapShotAnimationDestination?: BridgeInvoke<"areal-core:snap-shot-destination">;
  dismissSnapShotAnimation?: BridgeInvoke<"areal-core:snap-shot-dismiss">;
  acknowledgeSnapShot?: BridgeInvoke<"areal-core:snap-shot-acknowledge">;
  onSnapShotEvent?: (listener: (event: unknown) => void) => () => void;
  presentReady: BridgeInvoke<"areal-core:present-ready">;
  installCommandLineTools: BridgeInvoke<"areal-core:install-command-line-tools">;
  getHostTicket?: () => Promise<unknown>;
  chooseProjectDirectory: BridgeInvoke<"areal-core:choose-project-directory">;
  chooseTaskDirectory: BridgeInvoke<"areal-core:choose-task-directory">;
  chooseProjectlessDirectory: BridgeInvoke<"areal-core:choose-projectless-directory">;
  fileOpen: BridgeInvoke<"areal-core:file-open">;
  openExternal?: BridgeInvoke<"areal-core:open-external">;
  theme: BridgeInvoke<"areal-core:theme">;
  preview: BridgeInvoke<"areal-core:preview">;
  retryNetworkPolicy?: BridgeInvoke<"areal-core:retry-network-policy">;
  updateState: BridgeInvoke<"areal-core:update-state">;
  downloadUpdate: BridgeInvoke<"areal-core:update-download">;
  recoverUpdateResources: BridgeInvoke<"areal-core:update-recover-resources">;
  setInterfaceLocale: (locale: unknown) => void;
  reportRendererDiagnostic?: (record: unknown) => void;
  nativeState: BridgeInvoke<"areal-core:native-state">;
  onNativeState: (listener: (value: unknown) => void) => () => void;
  onPreviewEvent: (listener: (value: unknown) => void) => () => void;
  onTheme: (listener: (value: unknown) => void) => () => void;
  onUpdate: (listener: (value: unknown) => void) => () => void;
  onQuitProgress: (listener: (value: QuitProgress) => void) => () => void;
  onQuitRequested: (listener: () => boolean | Promise<boolean>) => () => void;
  onWindowClosing: (listener: () => boolean | Promise<boolean>) => () => void;
  onWindowOpened: (listener: () => void) => () => void;
  onNotificationOpen: (listener: (value: NotificationTarget) => void) => () => void;
} & import("./shell-ipc.js").ShellBridge;

export type DesktopError = {
  message: string;
  code?: string | number;
  reason?: string;
  submissionUnknown?: boolean;
  requestId?: string;
  delivery?: "resultUnavailable";
  outcome?: import("../../runtime-client/core.js").FailureOutcome;
  recovery?: import("../../runtime-client/core.js").Recovery;
};
export type DesktopResult<T> = { ok: true; value: T } | { ok: false; error: DesktopError };
export type ResourceRef = import("./desktop-contract/conversation.js").ResourceRef;
export type PrepareCreatorRequest =
  import("./desktop-contract/conversation.js").Request<"prepareCreator">;
export type WorktreeSpec = import("./desktop-contract/conversation.js").WorktreeSpec;
export type ConfigureRequest = import("./desktop-contract/conversation.js").ConfigureRequest;
export type SideRequest = import("./desktop-contract/conversation.js").SideRequest;
export type ContinueRequest = import("./desktop-contract/conversation.js").Request<"continue">;
export type ForkRequest = import("./desktop-contract/conversation.js").ForkRequest;
export type HistoryRequest = import("./desktop-contract/conversation.js").HistoryRequest;
export type TrajectoryRequest =
  import("@areal/workbench/desktop-contract/trajectory").TrajectoryRequest;
export type TrajectoryRecord =
  import("@areal/workbench/desktop-contract/trajectory").TrajectoryRecord;
export type TrajectoryModelCallSummary =
  import("@areal/workbench/desktop-contract/trajectory").TrajectoryModelCallSummary;
export type TrajectoryStatus =
  import("@areal/workbench/desktop-contract/trajectory").TrajectoryStatus;

export type CommandEffect = import("./desktop-contract/transport.js").CommandEffect;
export type ActionName = keyof Requests;
export type CommandName = keyof typeof commandDefinitions;
export type Requests = import("./desktop-contract/conversation.js").Requests &
  import("./desktop-contract/desktop-control.js").Requests & {
    recovery:
      | ({
          operation: "importProvider";
        } & import("../../remote-client/generated/host-protocol.js").RecoveryProviderImportParams)
      | { operation: "inspect"; spaceId?: string }
      | { operation: "openWorkspace"; spaceId?: string }
      | ({
          operation: "history";
        } & import("../../remote-client/generated/host-protocol.js").RecoveryHistoryParams);
    providers: import("@areal/workbench/desktop-contract/provider").Request<"providers">;
    chatgpt: import("@areal/workbench/desktop-contract/provider").Request<"chatgpt">;
    resources: import("@areal/workbench/desktop-contract/resource").Request<"resources">;
    analytics: import("@areal/workbench/desktop-contract/catalog").Request<"analytics">;
    projectless: import("@areal/workbench/desktop-contract/catalog").Request<"projectless">;
    tasks: import("@areal/workbench/desktop-contract/catalog").Request<"tasks">;
    trajectory: TrajectoryRequest;
    feedback: import("@areal/workbench/desktop-contract/feedback").Request<"feedback">;
    manage: import("./desktop-contract/management.js").ManagementRequest;
    workspace: import("@areal/workbench/desktop-contract/workspace").WorkspaceRequest;
    library: import("@areal/workbench/desktop-contract/library-media").LibraryRequest;
    cloud: import("@areal/workbench/desktop-contract/cloud").SettingsRequest;
    cloudSession: import("@areal/workbench/desktop-contract/cloud").SessionRequest;
    media: import("@areal/workbench/desktop-contract/library-media").MediaRequest;
  };
export type CommandParams<N extends ActionName> = Requests[N];
export type CommandInvocation = {
  [N in CommandName]: { name: N; request: CommandParams<N> };
}[CommandName];
function readCommandInvocation(
  name: string,
  request: unknown,
  options: { serviceOnly?: boolean } = { serviceOnly: true },
): CommandInvocation {
  const invocation = { name, request };
  if (!isCommandInvocation(invocation, options)) invalid();
  return invocation;
}
function isCommandInvocation(
  invocation: { name: string; request: unknown },
  options: { serviceOnly?: boolean },
): invocation is CommandInvocation {
  validateCommand(invocation.name, invocation.request, options);
  return true;
}
export type PrepareCreatorResponse =
  import("./desktop-contract/conversation.js").PrepareCreatorResponse;
export type ContinueResponse = import("./desktop-contract/conversation.js").TurnAdmission;
export type ForkResponse = import("./desktop-contract/conversation.js").Created;
export type SideResponse<P extends SideRequest> =
  import("./desktop-contract/conversation.js").SideResponse<P>;
export type CommandResponse<
  N extends ActionName,
  P extends CommandParams<N> = CommandParams<N>,
> = N extends import("./desktop-contract/conversation.js").Name
  ? import("./desktop-contract/conversation.js").Response<N, P>
  : N extends import("./desktop-contract/desktop-control.js").Name
    ? import("./desktop-contract/desktop-control.js").Response<N, P>
    : N extends "providers" | "chatgpt"
      ? import("@areal/workbench/desktop-contract/provider").Response<N, P>
      : N extends "recovery"
        ? P extends { operation: "importProvider" }
          ? import("../../remote-client/generated/host-protocol.js").RecoveryProviderImportResult
          : P extends { operation: "openWorkspace" }
            ? { projectId: string }
            : P extends { operation: "history" }
              ? import("../../remote-client/generated/host-protocol.js").RecoveryHistoryResult
              : import("../../remote-client/generated/host-protocol.js").RecoveryInspectResult
        : N extends "resources"
          ? import("@areal/workbench/desktop-contract/resource").Response<N, P>
          : N extends "analytics" | "projectless" | "tasks"
            ? import("@areal/workbench/desktop-contract/catalog").Response<N, P>
            : N extends "trajectory"
              ? import("@areal/workbench/desktop-contract/trajectory").Response<N, P>
              : N extends "feedback"
                ? import("@areal/workbench/desktop-contract/feedback").Response<N, P>
                : N extends "manage"
                  ? import("./desktop-contract/management.js").ManagementResponse<
                      Extract<P, Requests["manage"]>
                    >
                  : N extends "workspace"
                    ? import("@areal/workbench/desktop-contract/workspace").WorkspaceResponse<
                        Extract<P, Requests["workspace"]>
                      >
                    : N extends "library"
                      ? import("@areal/workbench/desktop-contract/library-media").LibraryState
                      : N extends "cloud"
                        ? import("@areal/workbench/desktop-contract/cloud").SettingsResponse
                        : N extends "cloudSession"
                          ? import("@areal/workbench/desktop-contract/cloud").SessionResponse<
                              Extract<P, Requests["cloudSession"]>
                            >
                          : N extends "media"
                            ? import("@areal/workbench/desktop-contract/library-media").MediaResponse<
                                Extract<P, Requests["media"]>
                              >
                            : never;
function validateCommand<N extends string>(
  name: N,
  params: unknown,
  options?: { serviceOnly?: boolean },
): asserts params is CommandParams<Extract<N, ActionName>>;
function validateCommand(
  name: string,
  params: unknown,
  { serviceOnly = false }: { serviceOnly?: boolean } = {},
) {
  if (!Object.hasOwn(commandDefinitions, name) || !record(params)) invalid();
  const [layer, scope] = commandDefinitions[name as CommandName];
  if (serviceOnly && layer !== "service") invalid();
  if (
    scope !== "app" &&
    !(
      name === "manage" &&
      // 直接添加的 MCP 是用户级插件，不属于某个项目。
      ["pluginStoreSnapshot", "pluginStoreDoctor", "mcp", "mcpSave", "mcpRemove"].includes(
        String(params.operation),
      )
    ) &&
    !(
      name === "workspace" &&
      ["worktreeList", "worktreeSettings"].includes(String(params.operation))
    ) &&
    !identifier(params.projectId)
  )
    invalid();
  if (scope === "thread" && !identifier(params.threadId)) invalid();
  switch (name) {
    case "recovery":
      if (params.operation === "importProvider") {
        if (
          ![params.requestId, params.providerId, params.templateDigest].every(identifier) ||
          (params.spaceId !== undefined && !identifier(params.spaceId)) ||
          Object.keys(params).some(
            (key) =>
              !["operation", "requestId", "providerId", "templateDigest", "spaceId"].includes(key),
          )
        )
          invalid();
        return;
      }
      if (params.operation === "history") {
        if (
          !identifier(params.projectId) ||
          !identifier(params.threadId) ||
          ["spaceId", "snapshotId", "cursor"].some(
            (key) => params[key] !== undefined && !identifier(params[key]),
          ) ||
          (params.cursor !== undefined && params.snapshotId === undefined) ||
          Object.keys(params).some(
            (key) =>
              !["operation", "spaceId", "projectId", "threadId", "snapshotId", "cursor"].includes(
                key,
              ),
          )
        )
          invalid();
        return;
      }
      if (
        !["inspect", "openWorkspace"].includes(String(params.operation)) ||
        (params.spaceId !== undefined && !identifier(params.spaceId)) ||
        Object.keys(params).some((key) => !["operation", "spaceId"].includes(key))
      )
        invalid();
      return;
    case "cloud":
    case "cloudSession":
      cloud.validateRequest(name, params);
      return;
    case "connect":
    case "list":
    case "open":
    case "history":
    case "create":
    case "prepareCreator":
    case "fork":
    case "side":
    case "prediction":
    case "send":
    case "editMessage":
    case "continue":
    case "stop":
    case "respond":
    case "reconcile":
    case "configure":
    case "queue":
    case "queueEdit":
    case "steer":
    case "dismissRecovery":
      if (!conversation.isRequest(name, params)) invalid();
      return;
    case "remoteControl":
      if (!desktopControl.isRequest(name, params)) invalid();
      return;
    case "resources":
      if (!resourceContract.isRequest(name, params)) invalid();
      return;
    case "analytics":
    case "projectless":
    case "tasks":
      if (!catalog.isRequest(name, params)) invalid();
      return;
    case "trajectory":
      if (!trajectory.isRequest(name, params)) invalid();
      return;
    case "feedback":
      if (!feedback.isRequest(name, params)) invalid();
      return;
    case "providers":
    case "chatgpt":
      if (params.operation === "revealKey") invalid();
      provider.readRequest(name, params);
      return;
    case "manage":
      if (
        ["pluginArchivePick", "pluginArchiveImport"].includes(String(params.operation)) ||
        !management.isManagementRequest(params)
      )
        invalid();
      return;
    case "workspace":
      if (!workspace.isWorkspaceRequest(params)) invalid();
      return;
    case "library":
      if (!libraryMedia.isLibraryRequest(params)) invalid();
      return;
    case "media":
      if (!libraryMedia.isMediaRequest(params)) invalid();
      return;
    default:
      invalid();
  }
}

const validatePreview: (request: unknown) => asserts request is PreviewRequest = (request) => {
  if (!record(request) || typeof request.operation !== "string") invalid();
  if (request.operation === "hide") {
    if (
      request.captureId !== undefined &&
      (!identifier(request.captureId) ||
        !identifier(request.projectId) ||
        !identifier(request.threadId) ||
        !identifier(request.pageId))
    )
      invalid();
    return;
  }
  if (
    ![
      "setViewport",
      "show",
      "navigate",
      "back",
      "forward",
      "reload",
      "stop",
      "state",
      "external",
      "devtools",
      "openLink",
      "release",
      "claim",
      "takeover",
      "captureRegion",
      "captureElement",
      "selectElement",
      "cancelElementSelection",
      "checkElement",
      "endRegion",
      "beginStyleTrial",
      "applyStyleTrial",
      "undoStyleTrial",
      "redoStyleTrial",
      "styleTrialState",
      "captureStyleTrialAfter",
      "clearStyleTrial",
      "newPage",
      "selectPage",
      "subscribe",
      "unsubscribe",
      "allowNextDownload",
      "cancelFileHandoff",
      "cancelDownload",
      "authorizeFrameOrigin",
      "reloadFrameOrigin",
      "revokeFrameOrigin",
    ].includes(String(request.operation)) ||
    !identifier(request.projectId) ||
    !identifier(request.threadId)
  )
    invalid();
  if (
    ["authorizeFrameOrigin", "reloadFrameOrigin", "revokeFrameOrigin"].includes(
      String(request.operation),
    ) &&
    (!identifier(request.pageId) ||
      request.userIntent !== true ||
      Object.keys(request).some(
        (key) => !["operation", "projectId", "threadId", "pageId", "userIntent"].includes(key),
      ))
  )
    invalid();
  if (request.operation === "setViewport") {
    const value = request.viewport;
    if (!identifier(request.pageId) || !record(value)) invalid();
    if (value.mode === "auto") {
      if (Object.keys(value).some((key) => key !== "mode")) invalid();
    } else if (value.mode === "device") {
      if (
        Object.keys(value).some((key) => !["mode", "width", "height"].includes(key)) ||
        ![value.width, value.height].every(
          (size) =>
            typeof size === "number" && Number.isSafeInteger(size) && size >= 240 && size <= 2560,
        )
      )
        invalid();
    } else invalid();
  }
  if (request.url !== undefined && typeof request.url !== "string") invalid();
  if (request.pageId !== undefined && !identifier(request.pageId)) invalid();
  if (request.captureId !== undefined && !identifier(request.captureId)) invalid();
  if (request.downloadId !== undefined && !identifier(request.downloadId)) invalid();
  if (
    ["allowNextDownload", "cancelFileHandoff", "cancelDownload"].includes(
      String(request.operation),
    ) &&
    Object.keys(request).some(
      (key) =>
        !["operation", "projectId", "threadId", "pageId", "downloadId", "userIntent"].includes(key),
    )
  )
    invalid();
  if (
    ["allowNextDownload", "cancelFileHandoff", "cancelDownload"].includes(
      String(request.operation),
    ) &&
    !identifier(request.pageId)
  )
    invalid();
  if (request.operation === "cancelDownload" && !identifier(request.downloadId)) invalid();
  if (
    ["allowNextDownload", "cancelDownload"].includes(String(request.operation)) &&
    request.userIntent !== true
  )
    invalid();
  if (
    request.operation === "endRegion" &&
    (!identifier(request.pageId) || !identifier(request.captureId))
  )
    invalid();
  if (
    request.operation === "checkElement" &&
    (!identifier(request.pageId) || !identifier(request.captureId))
  )
    invalid();
  if (request.operation === "checkElement" && !identifier(request.elementId)) invalid();
  if (
    request.operation === "selectElement" &&
    (!identifier(request.pageId) ||
      !identifier(request.captureId) ||
      ![request.x, request.y].every(
        (value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
      ))
  )
    invalid();
  if (
    request.operation === "beginStyleTrial" &&
    (!identifier(request.pageId) ||
      !identifier(request.captureId) ||
      !identifier(request.elementId))
  )
    invalid();
  if (
    [
      "applyStyleTrial",
      "undoStyleTrial",
      "redoStyleTrial",
      "styleTrialState",
      "captureStyleTrialAfter",
      "clearStyleTrial",
    ].includes(String(request.operation)) &&
    (!identifier(request.pageId) || !identifier(request.trialId))
  )
    invalid();
  if (
    request.operation === "applyStyleTrial" &&
    (typeof request.property !== "string" ||
      typeof request.value !== "string" ||
      request.property.length > 40 ||
      request.value.length > 500)
  )
    invalid();
  if (request.userIntent !== undefined && typeof request.userIntent !== "boolean") invalid();
  if (request.operation === "release" && request.userIntent !== true) invalid();
  if (request.operation === "selectPage" && !identifier(request.pageId)) invalid();
  if (
    ["navigate", "openLink"].includes(String(request.operation)) &&
    typeof request.url !== "string"
  )
    invalid();
  if (request.visible !== undefined && typeof request.visible !== "boolean") invalid();
  const bounds = request.bounds;
  if (
    bounds !== undefined &&
    (!record(bounds) ||
      !["x", "y", "width", "height"].every(
        (key) => typeof bounds[key] === "number" && Number.isFinite(bounds[key]),
      ))
  )
    invalid();
};

function validateCommandResponse<N extends ActionName, P extends CommandParams<N>>(
  name: N,
  params: P,
  value: unknown,
): asserts value is CommandResponse<N, P>;
function validateCommandResponse(name: string, params: unknown, value: unknown) {
  const invocation = readCommandInvocation(name, params, { serviceOnly: false });
  switch (invocation.name) {
    case "recovery": {
      if (invocation.request.operation === "importProvider") {
        if (
          !record(value) ||
          ![value.requestId, value.providerId, value.templateDigest].every(identifier) ||
          !["completed", "admissionUnknown"].includes(String(value.state))
        )
          invalid();
        return;
      }
      if (invocation.request.operation === "history") {
        if (
          !record(value) ||
          ![value.projectId, value.threadId, value.snapshotId, value.serviceGeneration].every(
            identifier,
            invalid,
          ) ||
          typeof value.capturedAt !== "number" ||
          value.readOnly !== true ||
          value.attachments !== "unavailable" ||
          !record(value.page)
        )
          invalid();
        return;
      }
      if (invocation.request.operation === "openWorkspace") {
        if (!record(value) || !identifier(value.projectId)) invalid();
        return;
      }
      if (record(value) && value.kind === "none" && Object.keys(value).length === 1) return;
      if (!record(value) || value.kind !== "space") invalid();
      const nullable = (item: unknown) => item === null || typeof item === "string";
      if (
        !record(value) ||
        !identifier(value.spaceId) ||
        !identifier(value.manifestDigest) ||
        typeof value.workspace !== "string" ||
        typeof value.hasExistingData !== "boolean" ||
        !["available", "partial", "unavailable"].includes(String(value.providerCatalogState)) ||
        !Array.isArray(value.scheduledTasks) ||
        !value.scheduledTasks.every(
          (row) =>
            record(row) &&
            [row.projectId, row.taskId, row.title].every((item) => typeof item === "string") &&
            row.imported === false &&
            (row.schedule === null || record(row.schedule)) &&
            (row.scheduleV2 === null || record(row.scheduleV2)),
        ) ||
        !Array.isArray(value.taskCatalogUnavailable) ||
        !value.taskCatalogUnavailable.every((item) => typeof item === "string") ||
        typeof value.tasksTruncated !== "boolean" ||
        typeof value.historyTruncated !== "boolean" ||
        !Array.isArray(value.history) ||
        !value.history.every(
          (row) =>
            record(row) &&
            [row.projectId, row.threadId, row.title].every((item) => typeof item === "string"),
        ) ||
        value.tasks !== "notImported" ||
        !record(value.previousHost) ||
        ![
          value.previousHost.hostId,
          value.previousHost.generation,
          value.previousHost.stopState,
        ].every(nullable) ||
        !Array.isArray(value.projects) ||
        !value.projects.every(
          (item) =>
            record(item) &&
            nullable(item.id) &&
            typeof item.name === "string" &&
            typeof item.root === "string" &&
            item.execution === "unverified",
        ) ||
        !Array.isArray(value.providers) ||
        !value.providers.every(
          (item) =>
            record(item) &&
            nullable(item.id) &&
            nullable(item.name) &&
            item.credentials === "notImported" &&
            Array.isArray(item.models) &&
            item.models.every((model) => typeof model === "string"),
        )
      )
        invalid();
      return;
    }
    case "connect":
    case "list":
    case "open":
    case "history":
    case "create":
    case "prepareCreator":
    case "fork":
    case "side":
    case "prediction":
    case "send":
    case "editMessage":
    case "continue":
    case "stop":
    case "respond":
    case "reconcile":
    case "configure":
    case "queue":
    case "queueEdit":
    case "steer":
    case "dismissRecovery":
      validateConversationResponse(invocation.name, invocation.request, value);
      return;
    case "remoteControl":
      validateDesktopControlResponse(invocation.name, invocation.request, value);
      return;
    case "providers":
    case "chatgpt":
      if (provider.isResponse(invocation.name, invocation.request, value)) return;
      break;
    case "resources":
      if (resourceContract.isResponse(invocation.name, invocation.request, value)) return;
      break;
    case "analytics":
    case "projectless":
    case "tasks":
      if (catalog.isResponse(invocation.name, invocation.request, value)) return;
      break;
    case "trajectory":
      if (trajectory.isResponse(invocation.name, invocation.request, value)) return;
      break;
    case "feedback":
      if (feedback.isResponse(invocation.name, invocation.request, value)) return;
      break;
    case "manage":
      management.validateManagementResponse(invocation.request, value);
      return;
    case "workspace":
      workspace.validateWorkspaceResponse(invocation.request, value);
      return;
    case "cloud":
    case "cloudSession":
      if (cloud.isResponse(invocation.name, invocation.request, value)) return;
      break;
    case "library":
      if (libraryMedia.isLibraryState(value)) return;
      break;
    case "media":
      libraryMedia.validateMediaResponse(invocation.request, value);
      return;
  }
  throw Object.assign(new Error("Invalid Desktop command response"), {
    code: "DESKTOP_RESPONSE_INVALID",
  });
}
export {
  commandDefinitions,
  commandSemantics,
  validateCommand,
  readCommandInvocation,
  validateCommandResponse,
  commandResponseError,
  validatePreview,
  desktopError,
};

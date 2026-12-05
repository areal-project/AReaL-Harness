// @ts-check
"use strict";
/** @type {typeof import("./desktop-contract/conversation.cjs")} */
const conversation = require("./desktop-contract/conversation.cjs");
/** @type {typeof import("./desktop-contract/desktop-control.cjs")} */
const desktopControl = require("./desktop-contract/desktop-control.cjs");
/** @type {typeof import("./desktop-contract/conversation.cjs").validateResponse} */
const validateConversationResponse = conversation.validateResponse;
/** @type {typeof import("./desktop-contract/desktop-control.cjs").validateResponse} */
const validateDesktopControlResponse = desktopControl.validateResponse;
const provider = require("@areal/workbench/desktop-contract/provider");
const resourceContract = require("@areal/workbench/desktop-contract/resource");
const catalog = require("@areal/workbench/desktop-contract/catalog");
const trajectory = require("@areal/workbench/desktop-contract/trajectory");
const feedback = require("@areal/workbench/desktop-contract/feedback");
const management = require("./desktop-contract/management.cjs");
const cloud = require("@areal/workbench/desktop-contract/cloud");
const workspace = require("@areal/workbench/desktop-contract/workspace");
const libraryMedia = require("@areal/workbench/desktop-contract/library-media");
const {
  commandDefinitions,
  commandSemantics,
  desktopError,
  commandResponseError,
  record,
  identifier,
} = require("./desktop-contract/transport.cjs");
/** @type {typeof import("./desktop-contract/transport.cjs").invalid} */
const invalid = require("./desktop-contract/transport.cjs").invalid;

/** Raw Electron payloads have no precision until the receiving owner validates them.
 * @typedef {{
 * "areal-core:choose-project-directory":[],
 * "areal-core:bug-report":[request:unknown],
 * "areal-core:browser-data":[request:unknown],
 * "areal-core:export-diagnostics":[request:unknown],
 * "areal-core:reveal-provider-key":[request:unknown],
 * "areal-core:terminal-process":[request:import("./shell-ipc.js").ShellRequests["terminalProcess"]],
 * "areal-core:host-lifecycle":[request:import("./shell-ipc.js").ShellRequests["hostLifecycle"]],
 * "areal-core:host-installation":[request:import("./shell-ipc.js").ShellRequests["hostInstallation"]],
 * "areal-core:host-update":[request:import("./shell-ipc.js").ShellRequests["hostUpdate"]],
 * "areal-core:plugin-archive":[request:unknown],
 * "areal-core:choose-projectless-directory":[],
 * "areal-core:choose-task-directory":[],
 * "areal-core:file-open":[request:unknown],
 * "areal-core:open-external":[url:unknown],
 * "areal-core:install-command-line-tools":[],
 * "areal-core:notification-consumed":[id:unknown],
 * "areal-core:notification-target":[],
 * "areal-core:present-ready":[],
 * "areal-core:preview":[request:unknown],
 * "areal-core:retry-network-policy":[],
 * "areal-core:native-state":[],
 * "areal-core:snap-shot-state":[],
 * "areal-core:snap-shot-permissions":[includeAccessibility:unknown],
 * "areal-core:snap-shot-setup":[action:unknown],
 * "areal-core:snap-shot-capture":[],
 * "areal-core:snap-shot-shortcut-check":[shortcut:unknown],
 * "areal-core:snap-shot-shortcut-suppressed":[suppressed:unknown],
 * "areal-core:snap-shot-pending":[],
 * "areal-core:snap-shot-read":[id:unknown],
 * "areal-core:snap-shot-destination":[destination:unknown],
 * "areal-core:snap-shot-dismiss":[id:unknown],
 * "areal-core:snap-shot-acknowledge":[id:unknown],
 * "areal-core:theme":[id?:unknown],
 * "areal-core:update-download":[],
 * "areal-core:update-recover-resources":[],
 * "areal-core:update-state":[]
 * }} DesktopInvokeArguments */
/** @typedef {{
 * "areal-core:interface-locale":[locale:unknown],
 * "areal-core:renderer-diagnostic":[record:unknown],
 * "areal-core:window-close-decision":[decision:unknown],
 * "areal-core:quit-decision":[decision:unknown]
 * }} DesktopSendArguments */
/** @typedef {{
 * "areal-core:notification-open":[],
 * "areal-core:preview-event":[event:unknown],
 * "areal-core:snap-shot-event":[event:unknown],
 * "areal-core:native-state-changed":[state:unknown],
 * "areal-core:quit-progress":[progress:unknown],
 * "areal-core:quit-request":[id:unknown],
 * "areal-core:window-closing":[id:unknown],
 * "areal-core:window-opened":[],
 * "areal-core:theme-changed":[theme:unknown],
 * "areal-core:update-changed":[state:unknown]
 * }} DesktopEventArguments */
/** @typedef {<N extends keyof DesktopInvokeArguments>(channel:N,...args:DesktopInvokeArguments[N])=>Promise<unknown>} DesktopInvoke */
/** @typedef {<N extends keyof DesktopSendArguments>(channel:N,...args:DesktopSendArguments[N])=>void} DesktopSend */

/** @typedef {{state:'idle'}|{state:'quitting',phase:'checking'|'stopping'|'finishing'}} QuitProgress */
/** @typedef {{projectId:string}&({threadId:string,taskId?:never}|{taskId:string,runId?:string,questionId?:string})} NotificationTarget */

/** @template {keyof DesktopInvokeArguments} N @typedef {(...args:DesktopInvokeArguments[N])=>Promise<unknown>} BridgeInvoke */
/** The preload transport stays opaque; the renderer adapter owns response decoding. */
/** @typedef {{
 * droppedFilePath?:(file:File)=>string,
 * getSnapShotState?:BridgeInvoke<'areal-core:snap-shot-state'>,
 * requestSnapShotPermissions?:BridgeInvoke<'areal-core:snap-shot-permissions'>,
 * setupSnapShot?:BridgeInvoke<'areal-core:snap-shot-setup'>,
 * captureSnapShot?:BridgeInvoke<'areal-core:snap-shot-capture'>,
 * checkSnapShotShortcut?:BridgeInvoke<'areal-core:snap-shot-shortcut-check'>,
 * setSnapShotShortcutSuppressed?:BridgeInvoke<'areal-core:snap-shot-shortcut-suppressed'>,
 * listPendingSnapShots?:BridgeInvoke<'areal-core:snap-shot-pending'>,
 * readSnapShot?:BridgeInvoke<'areal-core:snap-shot-read'>,
 * setSnapShotAnimationDestination?:BridgeInvoke<'areal-core:snap-shot-destination'>,
 * dismissSnapShotAnimation?:BridgeInvoke<'areal-core:snap-shot-dismiss'>,
 * acknowledgeSnapShot?:BridgeInvoke<'areal-core:snap-shot-acknowledge'>,
 * onSnapShotEvent?:(listener:(event:unknown)=>void)=>()=>void,
 * presentReady:BridgeInvoke<'areal-core:present-ready'>,installCommandLineTools:BridgeInvoke<'areal-core:install-command-line-tools'>,
 * getHostTicket?:()=>Promise<unknown>,
 * chooseProjectDirectory:BridgeInvoke<'areal-core:choose-project-directory'>,chooseTaskDirectory:BridgeInvoke<'areal-core:choose-task-directory'>,
 * chooseProjectlessDirectory:BridgeInvoke<'areal-core:choose-projectless-directory'>,fileOpen:BridgeInvoke<'areal-core:file-open'>,
 * openExternal?:BridgeInvoke<'areal-core:open-external'>,
 * theme:BridgeInvoke<'areal-core:theme'>,preview:BridgeInvoke<'areal-core:preview'>,
 * retryNetworkPolicy?:BridgeInvoke<'areal-core:retry-network-policy'>,
 * updateState:BridgeInvoke<'areal-core:update-state'>,downloadUpdate:BridgeInvoke<'areal-core:update-download'>,
 * recoverUpdateResources:BridgeInvoke<'areal-core:update-recover-resources'>,
 * setInterfaceLocale:(locale:unknown)=>void,reportRendererDiagnostic?:(record:unknown)=>void,nativeState:BridgeInvoke<'areal-core:native-state'>,
 * onNativeState:(listener:(value:unknown)=>void)=>()=>void,
 * onPreviewEvent:(listener:(value:unknown)=>void)=>()=>void,onTheme:(listener:(value:unknown)=>void)=>()=>void,
 * onUpdate:(listener:(value:unknown)=>void)=>()=>void,
 * onQuitProgress:(listener:(value:QuitProgress)=>void)=>()=>void,
 * onQuitRequested:(listener:()=>boolean|Promise<boolean>)=>()=>void,
 * onWindowClosing:(listener:()=>boolean|Promise<boolean>)=>()=>void,
 * onWindowOpened:(listener:()=>void)=>()=>void,
 * onNotificationOpen:(listener:(value:NotificationTarget)=>void)=>()=>void
 * } & import("./shell-ipc.js").ShellBridge} DesktopBridge */

/** @typedef {{message:string, code?:string|number, reason?:string, submissionUnknown?:boolean, requestId?:string, delivery?:'resultUnavailable', outcome?:import('../../runtime-client/core.js').FailureOutcome, recovery?:import('../../runtime-client/core.js').Recovery}} DesktopError */
/** @template T @typedef {{ok:true,value:T}|{ok:false,error:DesktopError}} DesktopResult */
/** @typedef {import('./desktop-contract/conversation.cjs').ResourceRef} ResourceRef */
/** @typedef {import('./desktop-contract/conversation.cjs').Request<'prepareCreator'>} PrepareCreatorRequest */
/** @typedef {import('./desktop-contract/conversation.cjs').WorktreeSpec} WorktreeSpec */
/** @typedef {import('./desktop-contract/conversation.cjs').ConfigureRequest} ConfigureRequest */
/** @typedef {import('./desktop-contract/conversation.cjs').SideRequest} SideRequest */
/** @typedef {import('./desktop-contract/conversation.cjs').Request<'continue'>} ContinueRequest */
/** @typedef {import('./desktop-contract/conversation.cjs').ForkRequest} ForkRequest */
/** @typedef {import('./desktop-contract/conversation.cjs').HistoryRequest} HistoryRequest */
/** @typedef {import('@areal/workbench/desktop-contract/trajectory').TrajectoryRequest} TrajectoryRequest */
/** @typedef {import('@areal/workbench/desktop-contract/trajectory').TrajectoryRecord} TrajectoryRecord */
/** @typedef {import('@areal/workbench/desktop-contract/trajectory').TrajectoryModelCallSummary} TrajectoryModelCallSummary */
/** @typedef {import('@areal/workbench/desktop-contract/trajectory').TrajectoryStatus} TrajectoryStatus */

/** @typedef {import("./desktop-contract/transport.cjs").CommandEffect} CommandEffect */
/** @typedef {keyof Requests} ActionName */
/** @typedef {keyof typeof commandDefinitions} CommandName */
/** @typedef {import('./desktop-contract/conversation.cjs').Requests & import('./desktop-contract/desktop-control.cjs').Requests & {
 * recovery:({operation:"importProvider"}&import("../../remote-client/generated/host-protocol").RecoveryProviderImportParams)|{operation:"inspect",spaceId?:string}|{operation:"openWorkspace",spaceId?:string}|({operation:"history"}&import("../../remote-client/generated/host-protocol").RecoveryHistoryParams),
 * providers:import('@areal/workbench/desktop-contract/provider').Request<'providers'>,
 * chatgpt:import('@areal/workbench/desktop-contract/provider').Request<'chatgpt'>,
 * resources:import('@areal/workbench/desktop-contract/resource').Request<'resources'>,
 * analytics:import('@areal/workbench/desktop-contract/catalog').Request<'analytics'>,
 * projectless:import('@areal/workbench/desktop-contract/catalog').Request<'projectless'>,
 * tasks:import('@areal/workbench/desktop-contract/catalog').Request<'tasks'>,
 * trajectory:TrajectoryRequest,feedback:import('@areal/workbench/desktop-contract/feedback').Request<'feedback'>,
 * manage:import('./desktop-contract/management.cjs').ManagementRequest,
 * workspace:import('@areal/workbench/desktop-contract/workspace').WorkspaceRequest,
 * library:import('@areal/workbench/desktop-contract/library-media').LibraryRequest,
 * cloud:import('@areal/workbench/desktop-contract/cloud').SettingsRequest,
 * cloudSession:import('@areal/workbench/desktop-contract/cloud').SessionRequest,
 * media:import('@areal/workbench/desktop-contract/library-media').MediaRequest
 * }} Requests */
/** @template {string} N @typedef {N extends keyof Requests ? Requests[N] : never} CommandParams */
/** @typedef {{[N in CommandName]:{name:N,request:CommandParams<N>}}[CommandName]} CommandInvocation */
/** @param {string} name @param {unknown} request @param {{serviceOnly?:boolean}} [options] @returns {CommandInvocation} */
function readCommandInvocation(name, request, options = { serviceOnly: true }) {
  const invocation = { name, request };
  if (!isCommandInvocation(invocation, options)) invalid();
  return invocation;
}
/** @param {{name:string,request:unknown}} invocation @param {{serviceOnly?:boolean}} options @returns {invocation is CommandInvocation} */
function isCommandInvocation(invocation, options) {
  validateCommand(invocation.name, invocation.request, options);
  return true;
}
/** @typedef {import('./desktop-contract/conversation.cjs').PrepareCreatorResponse} PrepareCreatorResponse */
/** @typedef {import('./desktop-contract/conversation.cjs').TurnAdmission} ContinueResponse */
/** @typedef {import('./desktop-contract/conversation.cjs').Created} ForkResponse */
/** @template {SideRequest} P @typedef {import('./desktop-contract/conversation.cjs').SideResponse<P>} SideResponse */
/** @template {ActionName} N @template {CommandParams<N>} [P=CommandParams<N>]
 * @typedef {N extends import('./desktop-contract/conversation.cjs').Name ? import('./desktop-contract/conversation.cjs').Response<N,P>
 * : N extends import('./desktop-contract/desktop-control.cjs').Name ? import('./desktop-contract/desktop-control.cjs').Response<N,P>
 * : N extends 'providers'|'chatgpt' ? import('@areal/workbench/desktop-contract/provider').Response<N,P>
 * : N extends 'recovery' ? P extends {operation:'importProvider'} ? import('../../remote-client/generated/host-protocol').RecoveryProviderImportResult : P extends {operation:'openWorkspace'} ? {projectId:string} : P extends {operation:'history'} ? import('../../remote-client/generated/host-protocol').RecoveryHistoryResult : import('../../remote-client/generated/host-protocol').RecoveryInspectResult
 * : N extends 'resources' ? import('@areal/workbench/desktop-contract/resource').Response<N,P>
 * : N extends 'analytics'|'projectless'|'tasks' ? import('@areal/workbench/desktop-contract/catalog').Response<N,P>
 * : N extends 'trajectory' ? import('@areal/workbench/desktop-contract/trajectory').Response<N,P>
 * : N extends 'feedback' ? import('@areal/workbench/desktop-contract/feedback').Response<N,P>
 * : N extends 'manage' ? import('./desktop-contract/management.cjs').ManagementResponse<Extract<P,Requests['manage']>>
 * : N extends 'workspace' ? import('@areal/workbench/desktop-contract/workspace').WorkspaceResponse<Extract<P,Requests['workspace']>>
 * : N extends 'library' ? import('@areal/workbench/desktop-contract/library-media').LibraryState
 * : N extends 'cloud' ? import('@areal/workbench/desktop-contract/cloud').SettingsResponse
 * : N extends 'cloudSession' ? import('@areal/workbench/desktop-contract/cloud').SessionResponse<Extract<P,Requests['cloudSession']>>
 * : N extends 'media' ? import('@areal/workbench/desktop-contract/library-media').MediaResponse<Extract<P,Requests['media']>> : never} CommandResponse */
/** @typedef {{mode:'auto'}|{mode:'device',width:number,height:number}} PreviewViewport */
/** @typedef {'setViewport'|'show'|'navigate'|'back'|'forward'|'reload'|'stop'|'state'|'external'|'devtools'|'openLink'|'release'|'claim'|'takeover'|'captureRegion'|'captureElement'|'selectElement'|'cancelElementSelection'|'checkElement'|'endRegion'|'beginStyleTrial'|'applyStyleTrial'|'undoStyleTrial'|'redoStyleTrial'|'styleTrialState'|'captureStyleTrialAfter'|'clearStyleTrial'|'newPage'|'selectPage'|'subscribe'|'unsubscribe'|'allowNextDownload'|'cancelFileHandoff'|'cancelDownload'|'authorizeFrameOrigin'|'reloadFrameOrigin'|'revokeFrameOrigin'} OwnedPreviewOperation */
/** @typedef {{projectId:string,threadId:string,pageId?:string,captureId?:string,downloadId?:string,url?:string,userIntent?:boolean,visible?:boolean,bounds?:{x:number,y:number,width:number,height:number},[key:string]:unknown}} PreviewOwner */
/** @typedef {PreviewOwner & (
 * {operation:'show'|'back'|'forward'|'reload'|'stop'|'state'|'external'|'devtools'|'claim'|'takeover'|'captureRegion'|'captureElement'|'cancelElementSelection'|'newPage'|'subscribe'|'unsubscribe'}
 * | {operation:'setViewport',pageId:string,viewport:PreviewViewport}
 * | {operation:'navigate'|'openLink',url:string}
 * | {operation:'release',userIntent:true}
 * | {operation:'selectPage'|'cancelFileHandoff',pageId:string}
 * | {operation:'authorizeFrameOrigin'|'reloadFrameOrigin'|'revokeFrameOrigin'|'allowNextDownload',pageId:string,userIntent:true}
 * | {operation:'cancelDownload',pageId:string,downloadId:string,userIntent:true}
 * | {operation:'endRegion',pageId:string,captureId:string}
 * | {operation:'checkElement'|'beginStyleTrial',pageId:string,captureId:string,elementId:string}
 * | {operation:'selectElement',pageId:string,captureId:string,x:number,y:number}
 * | {operation:'applyStyleTrial',pageId:string,trialId:string,property:string,value:string}
 * | {operation:'undoStyleTrial'|'redoStyleTrial'|'styleTrialState'|'captureStyleTrialAfter'|'clearStyleTrial',pageId:string,trialId:string}
 * )} OwnedPreviewRequest */
/** Hide without a capture deliberately allows unscoped owner fields; Main decides global hiding.
 * @typedef {OwnedPreviewRequest | {operation:'hide',captureId:string,projectId:string,threadId:string,pageId:string,[key:string]:unknown}
 * | {operation:'hide',captureId?:undefined,projectId?:unknown,threadId?:unknown,pageId?:unknown,[key:string]:unknown}} PreviewRequest */
/** @template {string} N @overload @param {N} name @param {unknown} params @param {{serviceOnly?:boolean}} [options] @returns {asserts params is CommandParams<N>} */
/** @param {string} name @param {unknown} params @param {{serviceOnly?:boolean}} [options] */
function validateCommand(name, params, { serviceOnly = false } = {}) {
  if (!Object.hasOwn(commandDefinitions, name) || !record(params)) invalid();
  const [layer, scope] = commandDefinitions[/** @type {CommandName} */ (name)];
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

/** @type {(request:unknown)=>asserts request is PreviewRequest} */
const validatePreview = (request) => {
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

/** @template {ActionName} N @template {CommandParams<N>} P @overload
 * @param {N} name @param {P} params @param {unknown} value @returns {asserts value is CommandResponse<N,P>} */
/** @param {string} name @param {unknown} params @param {unknown} value */
function validateCommandResponse(name, params, value) {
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
      const nullable = (/** @type {unknown} */ item) => item === null || typeof item === "string";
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
module.exports = {
  commandDefinitions,
  commandSemantics,
  validateCommand,
  readCommandInvocation,
  validateCommandResponse,
  commandResponseError,
  /** @type {(request:unknown)=>asserts request is PreviewRequest} */
  validatePreview: validatePreview,
  desktopError,
};

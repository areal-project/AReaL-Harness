import type {
  Configuration,
  Inspection,
  Admission,
  SubmissionOutcome,
  RemoteAssociation,
  ReceiptError,
  Receipt,
  CreationAdmissionResult,
  LifecycleKind,
  LifecycleReceipt,
  LifecycleViewTarget,
  LifecycleViewOperation,
  RecoveryView,
  LifecycleProjection,
  AgentProfile,
  ServiceThread,
  ProjectCapabilities,
  DesktopConnection,
  ServiceProject,
  DesktopSnapshot,
  ClientOptions,
  Queue,
  SubmissionParams,
  PendingSubmission,
} from "./types/shared.js";
export type * from "./types/shared.js";
import {
  modelRecord,
  isCoreQueue,
  isCoreThread,
  isCoreTurn,
  isCoreInteractions,
} from "@areal/workbench/core-model-contract";
import * as provider from "@areal/workbench/desktop-contract/provider";
import * as capabilities from "../../../runtime-client/capabilities.js";
import * as libraryMedia from "@areal/workbench/desktop-contract/library-media";
function isConfiguration(value: unknown): value is Configuration {
  return (
    modelRecord(value) &&
    (value.revision === undefined ||
      (typeof value.revision === "number" && Number.isSafeInteger(value.revision))) &&
    (value.model == null ||
      (modelRecord(value.model) &&
        typeof value.model.providerId === "string" &&
        typeof value.model.modelId === "string")) &&
    (value.options === undefined || configurationOptions(value.options)) &&
    (value.modelName == null || typeof value.modelName === "string") &&
    (value.defaultModelRevision == null || typeof value.defaultModelRevision === "string") &&
    (value.provider == null ||
      (modelRecord(value.provider) &&
        (value.provider.endpoint === undefined || typeof value.provider.endpoint === "string"))) &&
    (value.parameters === undefined || provider.parameters(value.parameters))
  );
}
function configurationOptions(
  value: unknown,
): value is ClientOptions & { automaticSessionName?: boolean | null } {
  if (!modelRecord(value)) return false;
  const { automaticSessionName, ...options } = value;
  return (
    (automaticSessionName == null || typeof automaticSessionName === "boolean") &&
    clientOptions(options)
  );
}
function readInspection(value: unknown): Inspection {
  if (!isInspection(value))
    throw Object.assign(new Error("Core 未返回有效的会话配置，请重新打开任务"), {
      code: "THREAD_CONFIGURATION_INVALID",
    });
  return value;
}
function isInspection(value: unknown): value is Inspection {
  return (
    modelRecord(value) &&
    isConfiguration(value.configuration) &&
    typeof value.configuration.revision === "number" &&
    (value.activeTurnId == null || typeof value.activeTurnId === "string") &&
    (value.modelName == null || typeof value.modelName === "string") &&
    (value.resolvedParameters == null || provider.parameters(value.resolvedParameters))
  );
}
function readConfigured(value: unknown): Configuration & { revision: number } {
  if (!isConfiguration(value) || typeof value.revision !== "number")
    throw Object.assign(new Error("会话配置受理结果无效，请查询原请求"), {
      code: "THREAD_CONFIGURATION_INVALID",
      submissionUnknown: true,
      outcome: { kind: "unconfirmed" },
      recovery: { kind: "queryOriginal" },
    });
  return { ...value, revision: value.revision };
}
function readAdmission(
  value: unknown,
  expected?: { requestId?: string; threadId?: string },
): Admission {
  if (
    !admission(value) ||
    (expected?.requestId !== undefined && value.requestId !== expected.requestId) ||
    (expected?.threadId !== undefined && (value.threadId ?? value.thread?.id) !== expected.threadId)
  )
    throw Object.assign(new Error("Core 受理结果不完整，请查询原请求"), {
      code: "ADMISSION_RESULT_INVALID",
      submissionUnknown: true,
      outcome: { kind: "unconfirmed" },
      recovery: { kind: "queryOriginal" },
    });
  return value;
}
function readThreadAdmission(
  value: unknown,
): Admission & { thread: Record<string, unknown> & { id: string } } {
  const result = readAdmission(value);
  if (!result.thread)
    throw Object.assign(new Error("Core 未返回已创建的会话，请查询原请求"), {
      code: "ADMISSION_RESULT_INVALID",
      submissionUnknown: true,
      outcome: { kind: "unconfirmed" },
      recovery: { kind: "queryOriginal" },
    });
  return { ...result, thread: result.thread };
}
function admission(value: unknown): value is Admission {
  return (
    modelRecord(value) &&
    ["threadId", "turnId", "requestId"].every(
      (key) => value[key] === undefined || typeof value[key] === "string",
    ) &&
    (value.queueItemId == null || typeof value.queueItemId === "string") &&
    (value.thread === undefined || isCoreThread(value.thread)) &&
    (value.turn == null || isCoreTurn(value.turn)) &&
    ["queueRevision", "configRevision"].every(
      (key) => value[key] === undefined || count(value[key]),
    ) &&
    ["accepted", "cleanupConfirmed"].every(
      (key) => value[key] === undefined || typeof value[key] === "boolean",
    )
  );
}

function readQueueAdmission(value: unknown): Queue {
  if (!isQueue(value))
    throw Object.assign(new Error("队列受理结果不完整，请查询原请求"), {
      code: "ADMISSION_RESULT_INVALID",
      submissionUnknown: true,
      outcome: { kind: "unconfirmed" },
      recovery: { kind: "queryOriginal" },
    });
  return value;
}

function isSubmissionOutcomes(value: unknown): value is Record<string, SubmissionOutcome> {
  return modelRecord(value) && Object.values(value).every(isSubmissionOutcome);
}

function isSubmissionOutcome(value: unknown): value is SubmissionOutcome {
  return (
    modelRecord(value) &&
    [
      "method",
      "status",
      "operationId",
      "threadId",
      "turnId",
      "taskId",
      "parentThreadId",
      "sourceThreadId",
      "workgroupId",
      "draftThreadId",
      "taskDraftMessage",
      "taskDraftError",
      "message",
      "admissionState",
    ].every((key) => value[key] === undefined || typeof value[key] === "string") &&
    (value.accepted === undefined || typeof value.accepted === "boolean") &&
    (value.cleanupConfirmed === undefined || typeof value.cleanupConfirmed === "boolean") &&
    (value.operation === undefined || isOperationRef(value.operation)) &&
    (value.remote === undefined ||
      (isRemoteAssociation(value.remote) &&
        typeof value.operationId === "string" &&
        typeof value.method === "string"))
  );
}

function isOperationRef(
  value: unknown,
): value is import("../../../runtime-client/core.js").OperationRef {
  if (
    !modelRecord(value) ||
    typeof value.method !== "string" ||
    (value.requestId !== undefined && typeof value.requestId !== "string") ||
    !modelRecord(value.target)
  )
    return false;
  return (
    value.target.kind === "project" ||
    (value.target.kind === "thread" && typeof value.target.threadId === "string") ||
    (value.target.kind === "task" && typeof value.target.taskId === "string")
  );
}

function isRemoteAssociation(value: unknown): value is RemoteAssociation {
  return (
    modelRecord(value) &&
    typeof value.method === "string" &&
    typeof value.capability === "string" &&
    typeof value.semanticDigest === "string" &&
    modelRecord(value.target)
  );
}
function readReceipts(value: unknown): {
  data: Receipt[];
  creationAdmission?: CreationAdmissionResult;
} {
  if (!modelRecord(value) || !Array.isArray(value.data) || !value.data.every(isReceipt))
    throw Object.assign(new Error("Core 原始回执结构无效，受理结果仍未确认"), {
      code: "RECEIPT_INVALID",
    });
  const admission = value.creationAdmission;
  if (admission !== undefined && !isCreationAdmissionResult(admission))
    throw Object.assign(new Error("Invalid creation admission result"), {
      code: "RECEIPT_INVALID",
    });
  return {
    data: value.data,
    ...(admission !== undefined ? { creationAdmission: admission } : {}),
  };
}

function isCreationAdmissionResult(value: unknown): value is CreationAdmissionResult {
  return (
    modelRecord(value) &&
    ["admitted", "unconfirmed", "notAdmitted"].includes(String(value.status)) &&
    value.method === "areal/thread/start" &&
    typeof value.requestId === "string" &&
    capabilities.isCreationAdmission(value)
  );
}

function isReceipt(value: unknown): value is Receipt {
  return (
    modelRecord(value) &&
    ["requestId", "method"].every(
      (key) => value[key] === undefined || typeof value[key] === "string",
    ) &&
    ["threadId", "taskId", "status", "state"].every(
      (key) => value[key] == null || typeof value[key] === "string",
    ) &&
    (value.operation === undefined || isOperationRef(value.operation)) &&
    (value.error == null || receiptError(value.error)) &&
    (value.response == null ||
      (modelRecord(value.response) &&
        (value.response.error == null || receiptError(value.response.error))))
  );
}

function receiptError(value: unknown): value is ReceiptError {
  return modelRecord(value) && (value.message === undefined || typeof value.message === "string");
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function parseSubmissionOutcomes(value: unknown): Record<string, SubmissionOutcome> {
  if (!isSubmissionOutcomes(value)) throw new Error("Invalid submission outcome journal");
  return value;
}
const KINDS: readonly LifecycleKind[] = Object.freeze([
  "stopProject",
  "updateProject",
  "interruptTurn",
]);
function isLifecycleReceipt(value: unknown): value is LifecycleReceipt {
  return isLifecycleReceiptBody(value) && KINDS.some((kind) => value.kind === kind);
}
function isLifecycleReceiptBody(
  value: unknown,
): value is Omit<LifecycleReceipt, "kind"> & { kind: string } {
  return (
    modelRecord(value) &&
    value.version === 1 &&
    typeof value.requestId === "string" &&
    typeof value.desktopGeneration === "string" &&
    typeof value.kind === "string" &&
    (value.mode === "ifIdle" || value.mode === "cancel") &&
    [
      "acceptedPending",
      "blocked",
      "admissionUnconfirmed",
      "settlementIncomplete",
      "completed",
      "partial",
    ].some((phase) => value.phase === phase) &&
    (value.desktopExit === "notRequested" || value.desktopExit === "requested") &&
    ["threadId", "turnId", "message", "logicalProjectId", "harnessHome"].every(
      (key) => value[key] === undefined || typeof value[key] === "string",
    ) &&
    Array.isArray(value.targets) &&
    value.targets.every(
      (target) =>
        modelRecord(target) &&
        ["projectId", "serviceId", "generation"].every((key) => typeof target[key] === "string") &&
        (target.requestId === undefined || typeof target.requestId === "string") &&
        (target.scheduleActivationSuppressed === undefined ||
          typeof target.scheduleActivationSuppressed === "boolean") &&
        [
          "notAttempted",
          "acceptedPending",
          "blocked",
          "admissionUnconfirmed",
          "settlementIncomplete",
          "completed",
        ].some((phase) => target.phase === phase),
    ) &&
    (value.phase !== "completed" ||
      value.targets.every((target) => target.phase === "completed")) &&
    (value.kind !== "interruptTurn" ||
      (typeof value.threadId === "string" && typeof value.turnId === "string"))
  );
}
function readLifecycleReceipt(value: unknown): LifecycleReceipt {
  if (!isLifecycleReceipt(value))
    throw Object.assign(new Error("后台回执结构无效，请核对原请求"), {
      code: "LIFECYCLE_RECEIPT_INVALID",
      submissionUnknown: true,
      outcome: { kind: "unconfirmed" },
      recovery: { kind: "queryOriginal" },
    });
  return value;
}
function lifecycleViewTarget(value: unknown): value is LifecycleViewTarget {
  return (
    modelRecord(value) &&
    typeof value.projectId === "string" &&
    typeof value.phase === "string" &&
    (value.message === undefined || typeof value.message === "string")
  );
}
function lifecycleViewOperation(value: unknown): value is LifecycleViewOperation {
  return (
    modelRecord(value) &&
    typeof value.requestId === "string" &&
    (value.kind === "stopHost" ||
      value.kind === "originalRequest" ||
      KINDS.some((kind) => value.kind === kind)) &&
    typeof value.phase === "string" &&
    ["threadId", "turnId", "message"].every(
      (key) => value[key] === undefined || typeof value[key] === "string",
    ) &&
    (value.desktopExit === undefined ||
      value.desktopExit === "requested" ||
      value.desktopExit === "notRequested") &&
    Array.isArray(value.targets) &&
    value.targets.every(lifecycleViewTarget)
  );
}
function isRecoveryView(value: unknown): value is RecoveryView {
  return (
    modelRecord(value) &&
    typeof value.canRecover === "boolean" &&
    typeof value.message === "string" &&
    (value.requestId === undefined || typeof value.requestId === "string") &&
    Array.isArray(value.projects) &&
    value.projects.every(
      (project) =>
        modelRecord(project) &&
        ["projectId", "root", "state", "message"].every((key) => typeof project[key] === "string"),
    )
  );
}
function isLifecycleProjection(value: unknown): value is LifecycleProjection {
  return (
    modelRecord(value) &&
    typeof value.supported === "boolean" &&
    Array.isArray(value.operations) &&
    value.operations.every(lifecycleViewOperation) &&
    ["phase", "message", "error", "requestId"].every(
      (key) => value[key] === undefined || typeof value[key] === "string",
    ) &&
    (value.kind === undefined ||
      value.kind === "stopHost" ||
      value.kind === "originalRequest" ||
      KINDS.some((kind) => value.kind === kind)) &&
    (value.desktopExit === undefined ||
      value.desktopExit === "requested" ||
      value.desktopExit === "notRequested") &&
    (value.targets === undefined ||
      (Array.isArray(value.targets) && value.targets.every(lifecycleViewTarget))) &&
    (value.recovery === undefined || isRecoveryView(value.recovery))
  );
}
function agentProfile(value: unknown): value is AgentProfile {
  return (
    modelRecord(value) &&
    resourceRef(value) &&
    typeof value.displayName === "string" &&
    typeof value.instructions === "string" &&
    Array.isArray(value.skills) &&
    value.skills.every(resourceRef) &&
    (value.toolAllowlist === null || provider.strings(value.toolAllowlist)) &&
    (value.model === null || provider.modelRef(value.model)) &&
    provider.strings(value.requiredModalities) &&
    typeof value.readOnly === "boolean" &&
    provider.strings(value.approvalTools) &&
    typeof value.allowThreadProcesses === "boolean" &&
    (value.allowConnectionProcesses === undefined ||
      typeof value.allowConnectionProcesses === "boolean") &&
    (value.workflow === null || resourceRef(value.workflow)) &&
    (value.allowPluginSkills === undefined || typeof value.allowPluginSkills === "boolean")
  );
}
function serviceThread(value: unknown): value is ServiceThread {
  return (
    isCoreThread(value) &&
    (value.executionCore == null ||
      (modelRecord(value.executionCore) &&
        (value.executionCore.instanceId === null ||
          typeof value.executionCore.instanceId === "string")))
  );
}
function projectCapabilities(value: unknown): value is ProjectCapabilities {
  return (
    modelRecord(value) &&
    typeof value.binary === "string" &&
    ["apiVersion", "runtimeEpoch", "instanceId"].every(
      (key) => value[key] === null || typeof value[key] === "string",
    ) &&
    (value.runtimeAvailable === null || typeof value.runtimeAvailable === "boolean") &&
    count(value.connectionGeneration) &&
    (value.serviceGeneration === undefined ||
      value.serviceGeneration === null ||
      typeof value.serviceGeneration === "string") &&
    (value.features === null ||
      (modelRecord(value.features) &&
        Object.values(value.features).every((flag) => typeof flag === "boolean")))
  );
}
function isServiceProject(value: unknown): value is ServiceProject {
  if (!modelRecord(value) || typeof value.id !== "string" || typeof value.root !== "string")
    return false;
  const state = value.state;
  if (
    state !== null &&
    (!modelRecord(state) ||
      !modelRecord(state.threads) ||
      !Object.values(state.threads).every(serviceThread) ||
      (state.connected !== undefined && typeof state.connected !== "boolean") ||
      (state.error != null && typeof state.error !== "string") ||
      (state.queues !== undefined &&
        (!modelRecord(state.queues) || !Object.values(state.queues).every(isQueue))) ||
      (state.interactions !== undefined &&
        (!modelRecord(state.interactions) ||
          !Object.values(state.interactions).every(isCoreInteractions))))
  )
    return false;
  return (
    ["logicalProjectId", "worktreeRequestId", "worktreeResources", "projectlessRequestId"].every(
      (key) => value[key] === undefined || typeof value[key] === "string",
    ) &&
    ["projectless", "hasTaskHistory", "summariesLoaded"].every(
      (key) => value[key] === undefined || typeof value[key] === "boolean",
    ) &&
    (value.backend === undefined || value.backend === "areal") &&
    (value.core === undefined || projectCapabilities(value.core)) &&
    (value.pending === undefined ||
      (Array.isArray(value.pending) &&
        value.pending.every(
          (entry) => isPendingSubmission(entry) && typeof entry.awaitingResponse === "boolean",
        ))) &&
    (value.outcomes === undefined || isSubmissionOutcomes(value.outcomes)) &&
    (value.models === undefined ||
      (Array.isArray(value.models) && value.models.every(provider.modelEntry))) &&
    (value.profiles === undefined ||
      (Array.isArray(value.profiles) && value.profiles.every(agentProfile))) &&
    (value.lastAcceptedModel == null || provider.isAcceptedModel(value.lastAcceptedModel)) &&
    (value.defaultProfile == null || resourceRef(value.defaultProfile)) &&
    (value.configurations === undefined ||
      (modelRecord(value.configurations) &&
        Object.values(value.configurations).every(
          (config) => config === undefined || isConfiguration(config),
        ))) &&
    (value.summaries === undefined ||
      (Array.isArray(value.summaries) && value.summaries.every(isCoreThread))) &&
    (value.observationErrors === undefined ||
      (modelRecord(value.observationErrors) &&
        Object.values(value.observationErrors).every(
          (error) =>
            modelRecord(error) &&
            typeof error.message === "string" &&
            typeof error.retryable === "boolean" &&
            ["threadId", "projectId"].every(
              (key) => error[key] === undefined || typeof error[key] === "string",
            ) &&
            (error.connectionGeneration === undefined || count(error.connectionGeneration)) &&
            "code" in error,
        ))) &&
    (value.refreshErrors === undefined ||
      (modelRecord(value.refreshErrors) &&
        Object.values(value.refreshErrors).every(
          (error) =>
            modelRecord(error) &&
            typeof error.id === "string" &&
            typeof error.projectId === "string" &&
            typeof error.message === "string" &&
            typeof error.refreshPending === "boolean" &&
            (error.threadId === undefined || typeof error.threadId === "string"),
        ))) &&
    (value.error == null || typeof value.error === "string") &&
    (value.desktopCapabilities === undefined ||
      (modelRecord(value.desktopCapabilities) &&
        typeof value.desktopCapabilities.currentCommands === "boolean"))
  );
}
function resourceRef(
  value: unknown,
): value is { id: string; revision: string; [key: string]: unknown } {
  return modelRecord(value) && typeof value.id === "string" && typeof value.revision === "string";
}
function desktopConnection(value: unknown): value is DesktopConnection {
  return (
    modelRecord(value) &&
    ["connecting", "ready", "unavailable"].some((state) => value.state === state) &&
    (value.message === undefined || typeof value.message === "string") &&
    (value.recovery === undefined ||
      value.recovery === "check" ||
      value.recovery === "reconnect") &&
    (value.prerequisite === undefined ||
      (modelRecord(value.prerequisite) &&
        value.prerequisite.kind === "macos-command-line-tools" &&
        ["developer-tools-unavailable", "python-unavailable"].some(
          (reason) => modelRecord(value.prerequisite) && value.prerequisite.reason === reason,
        ) &&
        ["title", "detail", "installLabel", "retryLabel", "requestedMessage"].every(
          (key) => modelRecord(value.prerequisite) && typeof value.prerequisite[key] === "string",
        )))
  );
}
function isDesktopSnapshot(value: unknown): value is DesktopSnapshot {
  if (
    !modelRecord(value) ||
    !Array.isArray(value.projects) ||
    !value.projects.every(isServiceProject) ||
    !libraryMedia.isLibraryState(value.library)
  )
    return false;
  return (
    (value.subscription === undefined ||
      provider.isResponse("chatgpt", { operation: "status" }, value.subscription)) &&
    (value.projectless === undefined ||
      (modelRecord(value.projectless) && typeof value.projectless.directory === "string")) &&
    (value.power == null ||
      (modelRecord(value.power) &&
        typeof value.power.enabled === "boolean" &&
        typeof value.power.active === "boolean" &&
        (value.power.error === null || typeof value.power.error === "string"))) &&
    (value.menuBar == null ||
      (modelRecord(value.menuBar) &&
        typeof value.menuBar.supported === "boolean" &&
        typeof value.menuBar.active === "boolean" &&
        (value.menuBar.error === null || typeof value.menuBar.error === "string"))) &&
    (value.revision === undefined || count(value.revision)) &&
    (value.desktopCapabilities === undefined ||
      (modelRecord(value.desktopCapabilities) &&
        typeof value.desktopCapabilities.currentCommands === "boolean")) &&
    (value.verifiedDesktopHost === undefined ||
      (modelRecord(value.verifiedDesktopHost) &&
        typeof value.verifiedDesktopHost.hostId === "string" &&
        typeof value.verifiedDesktopHost.generation === "string")) &&
    (value.serviceSummary === undefined ||
      (modelRecord(value.serviceSummary) &&
        typeof value.serviceSummary.busy === "boolean" &&
        ["running", "stopped", "unknown"].some(
          (state) => modelRecord(value.serviceSummary) && value.serviceSummary.state === state,
        ))) &&
    (value.connection === undefined || desktopConnection(value.connection)) &&
    (value.backendUpdate === undefined ||
      (modelRecord(value.backendUpdate) &&
        ["applying", "pending", "failed"].some(
          (state) => modelRecord(value.backendUpdate) && value.backendUpdate.state === state,
        ) &&
        (value.backendUpdate.kind === undefined ||
          value.backendUpdate.kind === "busy" ||
          value.backendUpdate.kind === "unresolved") &&
        (value.backendUpdate.hostManaged === undefined ||
          typeof value.backendUpdate.hostManaged === "boolean") &&
        (value.backendUpdate.targetDigest === undefined ||
          typeof value.backendUpdate.targetDigest === "string") &&
        (value.backendUpdate.message === undefined ||
          typeof value.backendUpdate.message === "string"))) &&
    (value.lifecycle === undefined || isLifecycleProjection(value.lifecycle))
  );
}
function readDesktopSnapshot(value: unknown): DesktopSnapshot {
  if (!isDesktopSnapshot(value)) throw new Error("Invalid Desktop snapshot envelope");
  return value;
}
function clientOptions(value: unknown): value is ClientOptions {
  return (
    modelRecord(value) &&
    Object.keys(value).every((key) =>
      [
        "permissionPreset",
        "interactionMode",
        "readOnly",
        "systemPrompt",
        "appendInstructions",
        "toolAllowlist",
        "approvalTools",
        "preapprovedTools",
        "maxModelRounds",
      ].includes(key),
    ) &&
    ["readOnly"].every((key) => value[key] === undefined || typeof value[key] === "boolean") &&
    (value.permissionPreset == null ||
      ["ask", "autoReview", "fullAccess"].some((entry) => value.permissionPreset === entry)) &&
    (value.interactionMode === undefined ||
      ["interactive", "asynchronous", "headless"].some(
        (entry) => value.interactionMode === entry,
      )) &&
    (value.systemPrompt == null || typeof value.systemPrompt === "string") &&
    (value.appendInstructions === undefined || typeof value.appendInstructions === "string") &&
    (value.toolAllowlist == null || provider.strings(value.toolAllowlist)) &&
    ["approvalTools", "preapprovedTools"].every(
      (key) => value[key] === undefined || provider.strings(value[key]),
    ) &&
    (value.maxModelRounds == null || count(value.maxModelRounds))
  );
}
function isQueue(value: unknown): value is Queue {
  return (
    isCoreQueue(value) &&
    typeof value.paused === "boolean" &&
    (value.pauseReason === null || typeof value.pauseReason === "string") &&
    value.items.every(
      (item) =>
        typeof item.id === "string" &&
        typeof item.status === "string" &&
        Array.isArray(item.input) &&
        isConfiguration(item.configuration) &&
        typeof item.submittedBy === "string" &&
        (item.turnId === null || typeof item.turnId === "string"),
    )
  );
}
function isPendingSubmission(value: unknown): value is PendingSubmission {
  return (
    modelRecord(value) &&
    typeof value.method === "string" &&
    isSubmissionParams(value.params) &&
    (value.createdAt === undefined || typeof value.createdAt === "string") &&
    (value.operation === undefined || isOperationRef(value.operation)) &&
    (value.operationId === undefined || typeof value.operationId === "string") &&
    (value.remote === undefined ||
      (isRemoteAssociation(value.remote) &&
        typeof value.operationId === "string" &&
        typeof value.method === "string"))
  );
}
function isSubmissionParams(value: unknown): value is SubmissionParams {
  return (
    modelRecord(value) &&
    (value.creationAdmission === undefined ||
      capabilities.isCreationAdmission(value.creationAdmission)) &&
    [
      "requestId",
      "threadId",
      "taskId",
      "sourceThreadId",
      "parentThreadId",
      "turnId",
      "expectedTurnId",
    ].every((key) => value[key] === undefined || typeof value[key] === "string") &&
    (value.expectedRevision === undefined || typeof value.expectedRevision === "number") &&
    (value.previousItems === undefined || Array.isArray(value.previousItems)) &&
    (value.input === undefined || Array.isArray(value.input))
  );
}

export {
  isQueue,
  isPendingSubmission,
  isSubmissionParams,
  clientOptions,
  modelRecord,
  count,
  resourceRef,
  isConfiguration,
  readInspection,
  readConfigured,
  readAdmission,
  readThreadAdmission,
  readQueueAdmission,
  admission,
  isSubmissionOutcomes,
  isOperationRef,
  isRemoteAssociation,
  parseSubmissionOutcomes,
  readReceipts,
  isReceipt,
  KINDS,
  isLifecycleReceipt,
  isLifecycleReceiptBody,
  lifecycleViewOperation,
  readLifecycleReceipt,
  isLifecycleProjection,
  isRecoveryView,
  isServiceProject,
  isDesktopSnapshot,
  readDesktopSnapshot,
};

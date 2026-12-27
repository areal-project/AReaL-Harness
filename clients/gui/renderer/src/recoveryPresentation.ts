import { LOWERCASE_UUID_PATTERN } from "@areal/client-ts";
import { currentTranslate } from "./errors/currentErrorText.js";
import type { DesktopError } from "./services.js";
import type { Data } from "./services.js";
import {
  ERROR_CODES,
  errorCode,
  errorText,
  rawText,
  safeDiagnostic,
  technicalCode,
} from "./errors/errorCopy.js";
import { UiMessageError, type Translate } from "./i18n/uiMessage.js";

export type RecoveryFailure = DesktopError & {
  activationState?: "pending" | "blocked";
  activationReason?: string;
  activationId?: string;
  causeCode?: string;
  activationIntent?: "connect" | "submit";
  stage?: string;
  detail?: string;
  diagnosticId?: string;
  retryable?: boolean;
  coreError?: { data?: { reason?: string; restartCursor?: string } };
};
export type RecoveryOperation = Extract<
  NonNullable<DesktopError["outcome"]>,
  { operation: unknown }
>["operation"];
export type RecoveryOwner = { projectId: string; threadId: string; connectionGeneration: number };
export type RestorationOwner = RecoveryOwner & { hostGeneration?: string; connectionId?: string };
export type RecoveryNotice = RecoveryOwner & {
  id: string;
  viewProjectId?: string;
  message: string;
  kind: "error" | "unconfirmed";
  requestId?: string;
  operation?: RecoveryOperation;
  settings?: "providers" | "session" | "Cloud";
  detail?: string;
};
type PendingOperation = {
  method?: string;
  params?: { requestId?: string; threadId?: string; taskId?: string };
  operation?: RecoveryOperation;
};
export function isIndependentCreation(
  entry: PendingOperation,
  ownRequestIds: readonly (string | null | undefined)[],
) {
  const requestId = entry.params?.requestId;
  return (
    entry.method === "areal/thread/start" &&
    typeof requestId === "string" &&
    LOWERCASE_UUID_PATTERN.test(requestId) &&
    !ownRequestIds.includes(requestId) &&
    !entry.params?.threadId &&
    !entry.params?.taskId &&
    (!entry.operation ||
      (entry.operation.requestId === requestId &&
        entry.operation.method === entry.method &&
        entry.operation.target?.kind === "project"))
  );
}
export function sameRecoveryOwner(left: RecoveryOwner | undefined, right: RecoveryOwner) {
  return (
    left?.projectId === right.projectId &&
    left.threadId === right.threadId &&
    left.connectionGeneration === right.connectionGeneration
  );
}
export function sameRestorationOwner(left: RestorationOwner | undefined, right: RestorationOwner) {
  return (
    sameRecoveryOwner(left, right) &&
    left?.hostGeneration === right.hostGeneration &&
    left?.connectionId === right.connectionId
  );
}
export function sameRecoveryOperation(left: RecoveryOperation, right: RecoveryOperation) {
  return (
    left.requestId === right.requestId &&
    left.method === right.method &&
    left.target.kind === right.target.kind &&
    (left.target.kind !== "thread" ||
      (right.target.kind === "thread" && left.target.threadId === right.target.threadId)) &&
    (left.target.kind !== "task" ||
      (right.target.kind === "task" && left.target.taskId === right.target.taskId))
  );
}
export function recoveredOutcome(
  project: Data,
  requestId: string,
  threadId: string,
  operation?: RecoveryOperation,
): Data | undefined {
  if (!operation || operation.requestId !== requestId) return;
  const outcome = project.outcomes?.[requestId];
  if (!outcome || (outcome.status && !["completed", "failed"].includes(outcome.status))) return;
  if (outcome.operation && outcome.operation.requestId !== requestId) return;
  const target = outcome.operation?.target;
  const method = operation?.method ?? outcome.operation?.method;
  const createsThread =
    (method === "areal/thread/start" && !threadId) ||
    (["areal/thread/fork", "areal/side/start", "areal/side/create"].includes(method ?? "") &&
      !!threadId &&
      outcome.sourceThreadId === threadId);
  const bindsCreatedTarget =
    operation?.target.kind === "project" &&
    outcome.operation?.method === operation.method &&
    outcome.operation.requestId === operation.requestId &&
    ((createsThread && target?.kind === "thread") ||
      (method === "areal/task/create" && !threadId && target?.kind === "task"));
  // 建会管线化的首条/追发 session.send 在 UNKNOWN 时尚未获知 threadId，先以 project 目标持久化；
  // 核对拿到已绑定当前 threadId 的 turn/start 回执时，按原 requestId 与精确 threadId 结算。
  const bindsBoundTurnStart =
    operation?.target.kind === "project" &&
    (operation.method === "turn/start" || operation.method === "areal/turn/start") &&
    !!threadId &&
    outcome.operation?.requestId === operation.requestId &&
    (outcome.operation?.method === operation.method ||
      (outcome.operation?.method === "turn/start" && operation.method === "areal/turn/start") ||
      (outcome.operation?.method === "areal/turn/start" && operation.method === "turn/start")) &&
    target?.kind === "thread" &&
    target.threadId === threadId;
  if (
    operation &&
    !bindsCreatedTarget &&
    !bindsBoundTurnStart &&
    (!outcome.operation || !sameRecoveryOperation(operation, outcome.operation))
  )
    return;
  if (bindsCreatedTarget) {
    if (!outcome.status && typeof outcome.accepted !== "boolean") return;
    return outcome;
  }
  if (
    threadId &&
    ((target?.kind === "thread" && target.threadId !== threadId) ||
      (outcome.threadId && outcome.threadId !== threadId))
  )
    return;
  if (!outcome.status && typeof outcome.accepted !== "boolean") return;
  return outcome;
}
// 经 Host 命令通道回来的失败只剩错误码和原文；Core 的拒绝原文以“原因码:”开头，从这里取回原因。
function reasonAndCode(failure: RecoveryFailure) {
  const reason = failure.reason ?? rawText(failure)?.match(/^([A-Z][A-Z_]+):/)?.[1] ?? "";
  return `${reason} ${failure.code ?? ""}`;
}
export function blockedActivationMessage(
  causeCode: unknown,
  intent: "connect" | "submit",
  t: Translate = currentTranslate,
) {
  switch (causeCode) {
    case "storageMissing":
      return t("settings.modelSettings.storedCredentialMissing");
    case "workspaceMissing":
      return t("recovery.workspaceMissing");
    case "credentialHostRestartRequired":
    case "storageLocked":
    case "storageAuthorizationRequired":
    case "migrationBlocked":
      return errorText(t, { code: causeCode });
    default:
      return t(
        intent === "submit" ? "errors.activationBlockedSubmit" : "errors.activationBlockedConnect",
      );
  }
}
/** 传入 t 时，已登记的错误码用错误文案表，未知错误不再原样显示后台文字。 */
export function recoveryMessage(
  failure: RecoveryFailure,
  context: "operation" | "view" = "operation",
  t?: Translate,
) {
  const translate = t ?? currentTranslate;
  if (
    (context === "operation" ||
      failure.code === "ACTIVATION_BLOCKED" ||
      failure.code === "ACTIVATION_PENDING") &&
    (failure.submissionUnknown ||
      failure.recovery?.kind === "queryOriginal" ||
      failure.outcome?.kind === "admitted" ||
      failure.outcome?.kind === "unconfirmed")
  )
    return translate("recovery.operationUnconfirmed");
  if (["migrationBlocked", "MIGRATION_PENDING"].includes(String(failure.code)))
    return translate("errors.previousRun");
  if (
    failure.code === "CORE_BINARY_UPDATE_REQUIRED" ||
    (rawText(failure) ?? "").startsWith("service configuration conflict (binaries)")
  )
    return translate("errors.updateRequired");
  if (failure.code === "LIFECYCLE_INCOMPLETE") return translate("errors.restoring");
  if (failure.code === "workspaceMissing") return translate("recovery.workspaceMissing");
  if (
    failure.code === "ACTIVATION_BLOCKED" &&
    !failure.causeCode &&
    failure.activationReason === "activationIncomplete"
  )
    return translate("errors.activationIncomplete");
  if (failure.code === "ACTIVATION_BLOCKED")
    return blockedActivationMessage(failure.causeCode, "connect", t);
  if (failure.code === "ACTIVATION_PENDING")
    return context === "view"
      ? translate("errors.projectStarting")
      : translate("errors.draftWaiting");
  if (failure instanceof UiMessageError) return errorText(translate, failure);
  const rawCode = errorCode(failure);
  const coreReason =
    failure.coreError &&
    typeof failure.coreError === "object" &&
    failure.coreError.data &&
    typeof failure.coreError.data === "object" &&
    typeof failure.coreError.data.reason === "string"
      ? failure.coreError.data.reason
      : undefined;
  // 兼容旧版 Host 将确定性历史预算错误包成 CORE_UNAVAILABLE 的情况，优先按结构化原因码展示。
  const structuredReadCode = [
    "HISTORY_BUDGET_TOO_SMALL",
    "RESPONSE_TOO_LARGE",
    "HISTORY_ITEM_CHANGED",
    "HISTORY_CURSOR_STALE",
  ].includes(String(rawCode))
    ? rawCode
    : rawCode === "CORE_UNAVAILABLE" &&
        [
          "HISTORY_BUDGET_TOO_SMALL",
          "RESPONSE_TOO_LARGE",
          "HISTORY_ITEM_CHANGED",
          "HISTORY_CURSOR_STALE",
        ].includes(String(coreReason))
      ? coreReason
      : undefined;
  if (structuredReadCode) {
    if (t) return errorText(t, { ...failure, code: structuredReadCode });
    if (
      structuredReadCode === "HISTORY_BUDGET_TOO_SMALL" ||
      structuredReadCode === "RESPONSE_TOO_LARGE"
    )
      return translate("errors.historyRange");
    if (structuredReadCode === "HISTORY_ITEM_CHANGED")
      return translate("errors.HISTORY_ITEM_CHANGED");
    return translate("errors.HISTORY_CURSOR_STALE");
  }
  const code = rawCode;
  if (t && code === "stopInProgress") return errorText(t, failure);
  if (
    t &&
    context === "view" &&
    code &&
    code !== "CORE_UNAVAILABLE" &&
    Object.hasOwn(ERROR_CODES, code) &&
    (code.startsWith("CLOUD_") ||
      [
        "CORE_CONNECTION_TIMEOUT",
        "CORE_EXPLICITLY_STOPPED",
        "CORE_INCOMPATIBLE",
        "PERSISTED_HISTORY_UNAVAILABLE",
        "RESOURCE_UNAVAILABLE",
        "LIMIT_EXCEEDED",
        "FORBIDDEN",
      ].includes(code))
  )
    return errorText(t, failure);
  // COMMAND_FAILED 是通用命令包装码，继续按下方 reasonAndCode 识别凭据/权限/配置原因，无具体原因时再落到 errors.generic。
  if (
    t &&
    context === "operation" &&
    code &&
    code !== "COMMAND_FAILED" &&
    Object.hasOwn(ERROR_CODES, code)
  )
    return errorText(t, failure);
  if (/auth|credential|api.?key|unauthorized|鉴权|凭据/i.test(reasonAndCode(failure)))
    return translate("errors.checkCredentials");
  if (failure.code === -32003 || /permission|forbidden|权限|denied/i.test(reasonAndCode(failure)))
    return translate("errors.checkPermissions");
  if (/config|配置/i.test(reasonAndCode(failure))) return translate("errors.checkConfiguration");
  if (
    context === "view" &&
    (failure.recovery?.kind === "retryRead" ||
      /disconnect|timeout|connection|transport|RESPONSE_UNKNOWN/i.test(
        `${rawText(failure)} ${failure.code ?? ""}`,
      ))
  )
    return translate("errors.reloadConnected");
  if (failure.recovery?.kind === "needsUser")
    return context === "view" ? translate("errors.loadSettings") : translate("errors.checkResult");
  if (context === "view") return translate("errors.loadDetails");
  if (
    context === "operation" &&
    /disconnect|timeout|connection|transport|RESPONSE_UNKNOWN/i.test(
      `${rawText(failure)} ${failure.code ?? ""}`,
    )
  )
    return failure.outcome?.kind === "rejected" || failure.outcome?.kind === "noMutation"
      ? translate("errors.inputSaved")
      : translate("errors.originalResult");
  if (t) return code === "COMMAND_FAILED" ? errorText(t, failure) : t("errors.generic");
  // 已确认的结构化回执保留经检查的说明，普通异常不能把底层原文带到界面。
  if (failure instanceof Error) return errorText(translate, failure);
  const message = rawText(failure);
  return !code && message && !isTechnicalErrorMessage(message) && safeDiagnostic(message)
    ? message
    : errorText(currentTranslate, failure);
}

export function recoverySettings(failure: RecoveryFailure): RecoveryNotice["settings"] {
  if (
    failure.code === "ACTIVATION_BLOCKED" &&
    ([
      "storageMissing",
      "storageLocked",
      "storageAuthorizationRequired",
      "credentialHostRestartRequired",
    ].includes(String(failure.causeCode)) ||
      (!failure.causeCode && failure.activationReason === "activationIncomplete"))
  )
    return "providers";
  const code = errorCode(failure);
  if (
    code === "CLOUD_NOT_CONFIGURED" ||
    code === "CLOUD_AUTH_REJECTED" ||
    code === "CLOUD_ACCOUNT_UNRESOLVED"
  )
    return "Cloud";
  const reason = reasonAndCode(failure);
  if (/auth|credential|api.?key|unauthorized|鉴权|凭据/i.test(reason)) return "providers";
  if (failure.code === -32003 || /permission|forbidden|权限|denied|config|配置/i.test(reason))
    return "session";
}

export function isTechnicalErrorMessage(message: string) {
  return (
    !!technicalCode(message) ||
    /Error invoking remote method|\bIPC\b|\b(?:ENOENT|ECONNREFUSED|ECONNRESET|EACCES)\b|control\.sock|service socket path|service requires explicit lifecycle restart|Host disconnected|Project Core unavailable|\n\s*at /i.test(
      message,
    )
  );
}

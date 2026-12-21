import type { MessageId } from "../i18n/messages.js";
import { UiMessageError, type Translate } from "../i18n/uiMessage.js";

export type ErrorAction = "retry" | "refresh" | "reconnect" | "openSettings" | "none";
type Entry = {
  /** 用户文案；省略时用 errors.<码>。 */
  message?: MessageId;
  action: ErrorAction;
  /** 自动重试不会造成重复执行。 */
  retryable: boolean;
};

// R-RECOVERY-004 R-RECOVERY-005 后台错误码 → 用户文案的唯一登记处。Host 源码里出现的码必须在这里登记，
// scripts/ui-honesty-lint.mjs 会对照 core/host/src 检查。
export const ERROR_CODES = {
  FORBIDDEN: { action: "openSettings", retryable: false },
  CAPTURE_BLOCKED: { action: "none", retryable: false },
  CONTROL_BUSY: { action: "refresh", retryable: false },
  ID_CONFLICT: { message: "errors.INVALID_PARAMS", action: "refresh", retryable: false },
  PROVIDER_LOST: { action: "refresh", retryable: false },
  STALE_EPOCH: { message: "errors.RESYNC_REQUIRED", action: "refresh", retryable: false },
  STALE_GENERATION: { message: "errors.SOURCE_CHANGED", action: "refresh", retryable: false },
  GRANT_CHANGED: { action: "refresh", retryable: false },
  CAPABILITY_UNAVAILABLE: { action: "retry", retryable: true },
  CORE_UNAVAILABLE: { action: "retry", retryable: true },
  CORE_CONNECTION_TIMEOUT: { action: "retry", retryable: true },
  CORE_EXPLICITLY_STOPPED: { action: "reconnect", retryable: false },
  CORE_STOPPED: {
    message: "errors.CORE_EXPLICITLY_STOPPED",
    action: "reconnect",
    retryable: false,
  },
  CORE_INCOMPATIBLE: { action: "none", retryable: false },
  CLOUD_NOT_CONFIGURED: { action: "openSettings", retryable: false },
  CLOUD_AUTH_REJECTED: { action: "openSettings", retryable: false },
  CLOUD_SANDBOX_EXPIRED: { action: "none", retryable: false },
  CLOUD_GATEWAY_UNAVAILABLE: { action: "retry", retryable: true },
  CLOUD_HANDSHAKE_TIMEOUT: { action: "retry", retryable: true },
  CLOUD_DISCONNECTED: { action: "reconnect", retryable: true },
  CLOUD_CONNECTION_CLOSED: { action: "reconnect", retryable: true },
  CLOUD_UNSUPPORTED_SESSION: { action: "none", retryable: false },
  CLOUD_ACCOUNT_UNRESOLVED: { action: "openSettings", retryable: false },
  SOURCE_CHANGED: { action: "refresh", retryable: false },
  CONFLICT: { action: "none", retryable: false },
  RESYNC_REQUIRED: { action: "refresh", retryable: false },
  INVALID_PARAMS: { action: "refresh", retryable: false },
  ATTACHMENT_UNSUPPORTED: { action: "none", retryable: false },
  PROVIDER_CREDENTIAL_REQUIRED: { action: "none", retryable: false },
  PROVIDER_CREDENTIAL_UNAVAILABLE: { action: "none", retryable: false },
  PROVIDER_TIMEOUT: { action: "retry", retryable: true },
  PROVIDER_CONNECTION_FAILED: { action: "retry", retryable: true },
  PROVIDER_REDIRECT: { action: "none", retryable: false },
  PROVIDER_AUTH_FAILED: { action: "none", retryable: false },
  PROVIDER_HTTP_ERROR: { action: "retry", retryable: true },
  PROVIDER_STREAM_INVALID: { action: "none", retryable: false },
  PROVIDER_DISCOVERY_INVALID: { action: "none", retryable: false },
  EXECUTION_CONFIGURATION_UNAVAILABLE: { action: "openSettings", retryable: false },
  ENVIRONMENT_PROFILE_REQUIRED: { action: "openSettings", retryable: false },
  COMMAND_FAILED: { message: "errors.originalResult", action: "refresh", retryable: false },
  INVALID_RESPONSE: { action: "retry", retryable: true },
  LIMIT_EXCEEDED: { action: "none", retryable: false },
  INPUT_LIMIT_EXCEEDED: { action: "none", retryable: false },
  MODEL_REASONING_EFFORT_UNSUPPORTED: { action: "none", retryable: false },
  CAPACITY_EXCEEDED: { action: "retry", retryable: true },
  COMMAND_CONFLICT: { action: "retry", retryable: false },
  RESOURCE_UNAVAILABLE: { action: "refresh", retryable: false },
  RESOURCE_OBSERVATION_INVALID: {
    message: "errors.INVALID_RESPONSE",
    action: "refresh",
    retryable: false,
  },
  RESOURCE_BUSY: { action: "retry", retryable: true },
  // 后台连接恢复期间命令直接回流，没有发出；等恢复完成再试即可。
  RECONNECTING: { action: "retry", retryable: true },
  stopInProgress: { action: "retry", retryable: true },
  NOT_FOUND: { action: "refresh", retryable: false },
  PROJECT_NOT_FOUND: { message: "errors.NOT_FOUND", action: "refresh", retryable: false },
  TARGET_CHANGED: { action: "refresh", retryable: false },
  TURN_BUSY: { action: "none", retryable: false },
  SUBMISSION_UNKNOWN: { action: "refresh", retryable: false },
  SUBMISSION_PENDING: { action: "refresh", retryable: false },
  ARENA_NOT_CONFIGURED: { action: "openSettings", retryable: false },
  BOT_MODEL_AUTH_REQUIRED: { action: "none", retryable: false },
  REMOTE_CREDENTIAL_UNSUPPORTED: { action: "none", retryable: false },
  PROVIDER_MANAGED: { action: "none", retryable: false },
  REVIEW_INCOMPLETE: { action: "none", retryable: false },
  CONFIRMATION_STALE: { action: "refresh", retryable: false },
  TASK_CONTROL_REQUIRED: { action: "none", retryable: false },
  CREATION_REJECTED: { action: "retry", retryable: false },
  TASK_REJECTED: { action: "none", retryable: false },
  TASK_WORKSPACE_UNAVAILABLE: { action: "none", retryable: false },
  TASK_CATALOG_READ_FAILED: { action: "retry", retryable: true },
  PERSISTED_HISTORY_UNAVAILABLE: { action: "retry", retryable: true },
  HISTORY_BUDGET_TOO_SMALL: { action: "none", retryable: false },
  HISTORY_ITEM_CHANGED: { action: "retry", retryable: true },
  HISTORY_CURSOR_STALE: { action: "refresh", retryable: false },
  RESPONSE_TOO_LARGE: { action: "none", retryable: false },
  MIGRATION_PENDING: { action: "none", retryable: false },
  migrationPending: { message: "errors.migrationPending", action: "none", retryable: false },
  migrationBlocked: { message: "errors.MIGRATION_PENDING", action: "none", retryable: false },
  UNSUPPORTED_PROFILE: { action: "openSettings", retryable: false },
  PROFILE_NOT_SUPPORTED: { action: "openSettings", retryable: false },
  PAIRING_EXPIRED: { action: "none", retryable: false },
  PAIRING_USED: { action: "none", retryable: false },
  PAIRING_CANCELLED: { action: "none", retryable: false },
  PROTOCOL_UNSUPPORTED: { action: "none", retryable: false },
  storageAuthorizationRequired: { action: "none", retryable: false },
  storageMissing: { action: "none", retryable: false },
  storageLocked: { action: "retry", retryable: true },
  storageTimeout: { action: "retry", retryable: true },
  envelopeCorrupted: { action: "none", retryable: false },
  credentialHostRestartRequired: { action: "none", retryable: false },
  remoteCredentialUnreadable: { action: "none", retryable: false },
  remoteStateUnavailable: { action: "retry", retryable: true },
  localRelayUnavailable: { action: "none", retryable: false },
  localRelayAddressUnavailable: { action: "retry", retryable: false },
  localRelayStartFailed: { action: "retry", retryable: false },
  DESKTOP_RESPONSE_INVALID: { action: "refresh", retryable: false },
  // 只用于诊断的码：用户看到通用说明，原码进详情。
  GUI_SOURCE_PENDING: {
    message: "errors.CAPABILITY_UNAVAILABLE",
    action: "retry",
    retryable: true,
  },
  LIFECYCLE_INVALID_REQUEST: { message: "errors.lifecycle", action: "retry", retryable: false },
  LIFECYCLE_RECEIPT_INVALID: { message: "errors.lifecycle", action: "retry", retryable: false },
  LIFECYCLE_BLOCKED: { message: "errors.lifecycle", action: "retry", retryable: false },
  LIFECYCLE_INCOMPLETE: { message: "errors.lifecycle", action: "retry", retryable: false },
  LIFECYCLE_RECEIPT_WRITE_FAILED: {
    message: "errors.lifecycle",
    action: "retry",
    retryable: false,
  },
  LIFECYCLE_REQUEST_CONFLICT: {
    message: "errors.COMMAND_CONFLICT",
    action: "retry",
    retryable: false,
  },
  DESKTOP_HANDOFF_CAPABILITY: { action: "none", retryable: false },
  DESKTOP_HANDOFF_DEADLINE: { action: "refresh", retryable: false },
  DESKTOP_HANDOFF_DOWNGRADE: { action: "none", retryable: false },
  DESKTOP_HANDOFF_LOCKED: { action: "refresh", retryable: false },
  DESKTOP_HANDOFF_START_FAILED: { action: "refresh", retryable: false },
  DESKTOP_HANDOFF_PRECONDITION: { action: "refresh", retryable: false },
  HOST_IDENTITY_CHANGED: { action: "refresh", retryable: false },
  HOST_STOP_UNSETTLED: { action: "refresh", retryable: false },
  HOST_STOP_IN_PROGRESS: { action: "refresh", retryable: false },
  DESKTOP_HANDOFF_CHANGED: { message: "errors.lifecycle", action: "refresh", retryable: false },
  DESKTOP_HANDOFF_HOST_ALIVE: { message: "errors.lifecycle", action: "refresh", retryable: false },
  DESKTOP_HANDOFF_UNCONFIRMED_OFFLINE: {
    message: "errors.lifecycle",
    action: "retry",
    retryable: false,
  },
  // 客户端自己产生的码（连接断开、超时）。
  DISCONNECTED: { action: "reconnect", retryable: true },
  TIMEOUT: { action: "retry", retryable: true },
} as const satisfies Record<string, Entry>;
export type ErrorCode = keyof typeof ERROR_CODES;

export type PresentedError = {
  message: string;
  action: ErrorAction;
  retryable: boolean;
  /** 原始文字和错误码，只放在“查看详情”里。 */
  detail?: string;
  code?: string;
};

function field(value: unknown, key: string): unknown {
  return value && typeof value === "object" && key in value
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function receiptErrorCode(cause: unknown, commandKind?: unknown) {
  if (commandKind === "unknown") return "SUBMISSION_UNKNOWN";
  for (const candidate of [cause, field(cause, "error")]) {
    const kind = field(field(candidate, "outcome"), "kind");
    if (
      field(candidate, "submissionUnknown") === true ||
      field(candidate, "code") === "outcomeUnknown" ||
      kind === "unconfirmed" ||
      kind === "admitted"
    )
      return "SUBMISSION_UNKNOWN";
  }
}

export function errorCode(cause: unknown): string | undefined {
  for (const candidate of [cause, field(cause, "error")]) {
    const code = field(candidate, "code") ?? field(candidate, "clientCode");
    if (typeof code === "string" && code) return code;
  }
  return receiptErrorCode(cause);
}

function registered(code: string | undefined): Entry | undefined {
  return code && Object.hasOwn(ERROR_CODES, code)
    ? (ERROR_CODES as Record<string, Entry>)[code]
    : undefined;
}

/** 后台原文，只用于详情、诊断和匹配，不直接显示给用户。 */
export function rawText(cause: unknown) {
  const message = field(cause, "message") ?? field(field(cause, "error"), "message");
  if (typeof message === "string") return message;
  if (typeof cause === "string") return cause;
}

// 不尝试截取凭据值，带认证材料的整段内容都不可进入展示或剪贴板。
export function safeDiagnostic(text: string) {
  if (
    /(?:bearer|basic)\s+\S+|(?:authorization|cookie|password|passwd|secret|token|api[-_ ]?key|access[-_ ]?key|session[-_ ]?id|signature|[?&]sig|credential|ticket|密码|令牌|密钥)["']?\s*[:=]\s*\S|[a-z]+:\/\/[^\s/]+@|\b(?:sk-|gh[pousr]_|xox[baprs]-|eyJ)[\w.-]{6,}|-----BEGIN [^\n]*PRIVATE KEY/i.test(
      text,
    ) ||
    /\b(?:auth\.json|vault-sealed|vault-master\.lock|id_rsa|id_ed25519)\b|\.(?:pem|key|netrc)\b|[?&](?:key|auth)=/i.test(
      text,
    ) ||
    /(?:AIza|AKIA)[\w-]+/.test(text)
  )
    return undefined;
  return text;
}

export function technicalCode(text: string) {
  const trimmed = text.trim();
  if (registered(trimmed)) return trimmed;
  // 普通指引中也可能有环境变量。未知枚举只在独立或明确标为错误码时识别。
  const known = trimmed
    .match(/\b[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+\b/g)
    ?.find((code) => registered(code));
  return (
    known ??
    trimmed.match(
      /^(?:(?:Host|Core|Error|Code|错误码)[:：]\s*)?([A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+)$/,
    )?.[1]
  );
}

/** 混合了界面提示和后台响应的已有文字，只允许安全的人话直接显示。 */
export function noticeText(t: Translate, text: string) {
  const code = technicalCode(text);
  if (code) return presentError(t, { code }).message;
  return safeDiagnostic(text) ?? t("errors.redacted");
}

/** 面向“查看详情”的结构化诊断文本：保留错误码、阶段、脱敏详情与诊断编号。 */
export function diagnosticDetail(cause: unknown): string | undefined {
  const explicitDetail = field(cause, "detail") ?? field(field(cause, "error"), "detail");
  const code = errorCode(cause);
  const causeCode = field(cause, "causeCode") ?? field(field(cause, "error"), "causeCode");
  const activationReason =
    field(cause, "activationReason") ?? field(field(cause, "error"), "activationReason");
  const activationId = field(cause, "activationId") ?? field(field(cause, "error"), "activationId");
  const stage = field(cause, "stage") ?? field(field(cause, "error"), "stage");
  const diagnosticId = field(cause, "diagnosticId") ?? field(field(cause, "error"), "diagnosticId");
  const raw = safeDiagnostic(rawText(cause)?.trim() ?? "");
  if (
    typeof explicitDetail === "string" &&
    explicitDetail.trim() &&
    safeDiagnostic(explicitDetail)
  ) {
    const parts = [explicitDetail.trim()];
    for (const extra of [causeCode, activationReason, activationId])
      if (typeof extra === "string" && extra.trim() && !explicitDetail.includes(extra.trim()))
        parts.push(extra.trim());
    if (typeof diagnosticId === "string" && diagnosticId && !explicitDetail.includes(diagnosticId))
      parts.push(`#${diagnosticId}`);
    return safeDiagnostic([...new Set(parts)].join(" · "));
  }
  const parts = [
    raw,
    code,
    typeof causeCode === "string" ? causeCode.trim() : undefined,
    typeof activationReason === "string" ? activationReason.trim() : undefined,
    typeof activationId === "string" ? activationId.trim() : undefined,
    typeof stage === "string" ? stage.trim() : undefined,
    typeof diagnosticId === "string" && diagnosticId ? `#${diagnosticId}` : undefined,
  ].filter((part): part is string => typeof part === "string" && part.length > 0);
  return parts.length ? safeDiagnostic([...new Set(parts)].join(" · ")) : undefined;
}

/** 把任意错误变成用户能懂的一句话、一个动作和收起的详情。界面只从这里取错误文字。 */
export function presentError(t: Translate, cause: unknown): PresentedError {
  if (cause instanceof UiMessageError)
    return {
      message: t(cause.descriptor.id, cause.descriptor.values),
      ...(cause.detailMessage && {
        detail: safeDiagnostic(t(cause.detailMessage.id, cause.detailMessage.values)),
      }),
      action: "none",
      retryable: false,
    };
  const raw = safeDiagnostic(rawText(cause)?.trim() ?? "");
  const original = errorCode(cause) ?? technicalCode(raw ?? "");
  const code = receiptErrorCode(cause) ?? original;
  const entry = registered(code);
  const structured = [
    "diagnosticId",
    "stage",
    "causeCode",
    "activationId",
    "activationReason",
    "detail",
  ].some((key) => field(cause, key) || field(field(cause, "error"), key));
  const detail = structured
    ? diagnosticDetail(cause)
    : safeDiagnostic([...new Set([original, raw].filter(Boolean))].join(": ")) || undefined;
  return {
    message: t(entry ? (entry.message ?? (`errors.${code}` as MessageId)) : "errors.generic"),
    action: entry?.action ?? "refresh",
    retryable: entry?.retryable ?? false,
    detail,
    code,
  };
}

export function presentBrowserError(t: Translate, cause: unknown): PresentedError {
  if (cause instanceof UiMessageError) return presentError(t, cause);
  // 清理未确认时，内部的 PROVIDER_LOST 只作诊断，不能把未知结果说成已经关闭。
  const code = receiptErrorCode(cause, field(cause, "kind")) ?? errorCode(cause);
  const shown = presentError(
    t,
    code === "STALE_GENERATION" || code === "STALE_EPOCH"
      ? { code: "PROVIDER_LOST" }
      : code
        ? { code }
        : cause,
  );
  return { ...shown, detail: diagnosticDetail(cause) };
}

/** 只能放一行字的地方用：用户句子在前，详情不显示。 */
export function errorText(t: Translate, cause: unknown) {
  return presentError(t, cause).message;
}

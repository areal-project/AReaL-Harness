// 诊断只保留公开标识和短语。服务端可能在 message 中夹带请求正文、路径或凭据。
export function hostRpcError(method: string, input: unknown) {
  const failure = isPlainRecord(input) ? input : {};
  const identifier = (value: unknown) =>
    typeof value === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(value) ? value : undefined;
  const code = identifier(failure.code) ?? "RPC_ERROR";
  const data = isPlainRecord(failure.data) ? failure.data : {};
  const core = isPlainRecord(failure.coreError) ? failure.coreError : {};
  const reason = identifier(failure.reason ?? data.reason ?? (isPlainRecord(core.data) ? core.data.reason : undefined));
  const raw = failure.message;
  const rpcMessage = typeof raw === "string" &&
    (raw === code || raw === reason || /^(?:stale|invalid|missing|conflicting) (?:revision|generation|request|parameters)$/i.test(raw) || /^(?:request|response|input|output|payload|message|catalog) (?:too large|exceeds (?:the )?(?:size )?limit|limit exceeded)\.?$/i.test(raw))
    ? raw : undefined;
  return Object.assign(Error(code), {
    rpcError: true, method, code, reason, rpcMessage,
    commandId: failure.commandId, submissionUnknown: failure.submissionUnknown,
  });
}

export * from "./transport.ts";

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

const settledRejectionCodes = new Set([
  "FORBIDDEN", "CONFLICT", "REVISION_CONFLICT", "TARGET_CHANGED", "RESOURCE_UNAVAILABLE",
  "COMMAND_FAILED", "INVALID_PARAMS", "NOT_FOUND", "PROFILE_NOT_SUPPORTED", "UNSUPPORTED_PROFILE",
  "INPUT_LIMIT_EXCEEDED", "PROVIDER_CREDENTIAL_REQUIRED", "MODEL_CREDENTIAL_UNAVAILABLE",
  "CREDENTIAL_UNAVAILABLE", "VALIDATION_ERROR", "LIMIT_EXCEEDED", "INVALID_STATE",
]);

export const isSettledRejectionCode = (code: string) => settledRejectionCodes.has(code);

export function settledReceiptError(error: unknown, commandId: string): error is ReturnType<typeof hostRpcError> {
  const failure = error as Partial<ReturnType<typeof hostRpcError>> | undefined;
  return failure?.rpcError === true && failure.submissionUnknown !== true &&
    (failure.commandId === undefined || failure.commandId === commandId) &&
    typeof failure.code === "string" && isSettledRejectionCode(failure.code);
}

export function field(value: unknown, key: string): unknown {
  return value && typeof value === "object" && key in value
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

export function receiptErrorCode(cause: unknown, commandKind?: unknown) {
  if (commandKind === "unknown") return "SUBMISSION_UNKNOWN";
  for (const candidate of [cause, field(cause, "error")]) {
    const kind = field(field(candidate, "outcome"), "kind");
    if (field(candidate, "submissionUnknown") === true || field(candidate, "code") === "outcomeUnknown" ||
        kind === "admitted" || kind === "unconfirmed") return "SUBMISSION_UNKNOWN";
  }
}

export function errorCode(cause: unknown): string | undefined {
  for (const candidate of [cause, field(cause, "error")]) {
    const code = field(candidate, "code") ?? field(candidate, "clientCode");
    if (typeof code === "string" && code) return code;
  }
  return receiptErrorCode(cause);
}

// 不尝试截取凭据值，带认证材料的整段内容都不可进入展示或剪贴板。
export function safeDiagnostic(text: string) {
  if (
    /(?:bearer|basic)\s+\S+|(?:authorization|cookie|password|passwd|secret|token|api[-_ ]?key|access[-_ ]?key|session[-_ ]?id|signature|[?&]sig|credential|ticket|密码|令牌|密钥)["']?\s*[:=]\s*\S|[a-z]+:\/\/[^\s/]+@|\b(?:sk-|gh[pousr]_|xox[baprs]-|eyJ)[\w.-]{6,}|-----BEGIN [^\n]*PRIVATE KEY/i.test(text) ||
    /\b(?:auth\.json|vault-sealed|vault-master\.lock|id_rsa|id_ed25519)\b|\.(?:pem|key|netrc)\b|[?&](?:key|auth)=/i.test(text) ||
    /(?:AIza|AKIA)[\w-]+/.test(text)
  )
    return undefined;
  return text;
}

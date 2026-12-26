export type PreDispatchRejectionError = Error & { notDispatched: true };

// 诊断只保留公开标识和短语。服务端可能在 message 中夹带请求正文、路径或凭据。
export function hostRpcError(method: string, failure: Record<string, unknown>) {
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
  const detail = reason && reason !== code ? " · " + reason : "";
  const message = code === "LIMIT_EXCEEDED"
    ? method + "/" + code + detail + (method === "project.models"
      ? " · Reduce the model or profile catalog and reopen the picker."
      : " · Check request size and the original receipt before retrying.")
    : code;
  return Object.assign(Error(message), {
    rpcError: true, method, code, reason, rpcMessage,
    commandId: failure.commandId, submissionUnknown: failure.submissionUnknown,
  });
}

/** 标记在报文写入 socket 之前就被本地确定性拒绝的错误（绝不能让调用方进入永久 UNKNOWN）。 */
export function preDispatchError(message: string): PreDispatchRejectionError {
  return Object.assign(new Error(message), { notDispatched: true as const });
}

export function isNotDispatchedError(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      (error as { notDispatched?: unknown }).notDispatched === true,
  );
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

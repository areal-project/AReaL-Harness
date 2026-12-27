export type PreDispatchRejectionError = Error & { notDispatched: true };

/** 标记在报文写入 socket 之前就被本地确定性拒绝的错误（绝不能让调用方进入永久 UNKNOWN）。 */
export function preDispatchError(message: string): PreDispatchRejectionError {
  return Object.assign(new Error(message), { notDispatched: true as const });
}

export function isNotDispatchedError(error: unknown): boolean {
  return !!error && typeof error === "object" && "notDispatched" in error && error.notDispatched === true;
}

// 回执查询也携带原命令号。查询超时不代表客户端再次提交了写入。
export function sentPhase(method: string, params: unknown, commandId?: unknown) {
  if (method.endsWith(".read") || method.endsWith(".receipt") ||
      method === "host.operation" || method === "side.recover") return "read";
  if (commandId || (params && typeof params === "object" &&
      (("commandId" in params && params.commandId) || ("requestId" in params && params.requestId))))
    return "sent";
  return "read";
}

// 客户端传输失败不设置 code，调用方会把它当作 Host 已明确拒绝的证据。
export type TransportCode = "HOST_CONNECTION_CLOSED" | "HOST_REQUEST_TIMEOUT";
export function transportError(transportCode: TransportCode, message: string, phase: "sent" | "read" | "beforeSend") {
  return Object.assign(phase === "beforeSend" ? preDispatchError(message) : Error(message), {
    transportCode,
    clientCode: transportCode === "HOST_REQUEST_TIMEOUT" ? "TIMEOUT" : "DISCONNECTED",
    ...(phase === "sent" && { submissionUnknown: true }),
  });
}

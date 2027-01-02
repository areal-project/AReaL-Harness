type Submission = {
  projectId: string;
  commandId: string;
  method: string;
  threadId?: string;
  operation?: string;
  revision?: number;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype);
}

function ownProp<T = unknown>(obj: Record<string, unknown>, key: string): T | undefined {
  return Object.hasOwn(obj, key) ? (obj[key] as T) : undefined;
}

/** Log only fixed categories. Neither RPC payloads nor exception strings are safe. */
export function submissionFailureCode(error: unknown, received: boolean) {
  if (received) return "UNCONFIRMED_RECEIPT";
  if (error && typeof error === "object") {
    if ("clientCode" in error && (error.clientCode === "TIMEOUT" || error.clientCode === "DISCONNECTED"))
      return error.clientCode;
    if ("rpcError" in error && error.rpcError === true) return "HOST_ERROR";
  }
  return "WRITE_FAILED";
}

export function isConfirmedDefiniteRejection(error: unknown, commandId: string): boolean {
  if (!error || typeof error !== "object") return false;
  const obj = error as Record<PropertyKey, unknown>;
  if (Object.hasOwn(obj, "notDispatched") && obj.notDispatched === true) return true;
  return (
    Object.hasOwn(obj, "rpcError") &&
    obj.rpcError === true &&
    Object.hasOwn(obj, "submissionUnknown") &&
    obj.submissionUnknown === false &&
    Object.hasOwn(obj, "commandId") &&
    obj.commandId === commandId
  );
}

export function messageReceipt(result: Record<string, unknown>) {
  const receipt = ownProp(result, "receipt");
  const nested = isPlainObject(receipt) ? ownProp(receipt, "result") : undefined;
  const id = (name: string) => {
    for (const source of [result, nested, receipt]) {
      if (!isPlainObject(source)) continue;
      const value = ownProp(source, name);
      if (typeof value === "string" && value.trim()) return value;
    }
  };
  return { turnId: id("turnId"), queueItemId: id("queueItemId"), messageId: id("messageId") };
}

// 回执只结算原提交。投影、通知和解除当前锁由调用方处理。
export function composerReceipt(p: Submission, r: unknown) {
  if (
    !isPlainObject(r) ||
    !["commandId", "method", "submissionUnknown", "admissionState"].every((k) =>
      Object.hasOwn(r, k),
    ) ||
    r.commandId !== p.commandId ||
    r.method !== p.method ||
    r.submissionUnknown !== false
  )
    return;
  const rawTarget = ownProp(r, "target");
  const target = rawTarget === undefined || rawTarget === null ? undefined : rawTarget;
  if (target !== undefined && !isPlainObject(target)) return;

  const targetProjectId = target ? ownProp(target, "projectId") : undefined;
  if (targetProjectId !== undefined && targetProjectId !== p.projectId) return;

  if (p.method === "session.send") {
    if (!target || ownProp(target, "expectedConfigRevision") !== p.revision) return;
  }
  if (p.method === "session.create") {
    if (!target || ownProp(target, "requestId") !== p.commandId) return;
  }
  if (p.threadId) {
    if (!target || ownProp(target, "threadId") !== p.threadId) return;
    const topThreadId = ownProp(r, "threadId");
    if (topThreadId !== undefined && topThreadId !== p.threadId) return;
  }
  if (p.operation) {
    if (
      !target ||
      ownProp(target, "operation") !== p.operation ||
      ownProp(target, "expectedRevision") !== p.revision
    )
      return;
  }
  if (r.admissionState === "rejected") return "rejected";
  const createdThreadId = ownProp(r, "threadId");
  if (
    r.admissionState !== "accepted" ||
    (p.method === "session.create" && (typeof createdThreadId !== "string" || !createdThreadId))
  )
    return;
  if (p.method === "session.send") {
    const { turnId, queueItemId } = messageReceipt(r);
    if (!turnId && !queueItemId) return;
  }
  return "accepted";
}

// Core 的 continue 直接返回 TurnAdmission。请求身份由 RPC 绑定，回显字段若存在必须一致。
export function continuedTurnId(receipt: unknown, commandId: string, threadId: string, expectedTurnId: string) {
  if (!isPlainObject(receipt) || Object.hasOwn(receipt, "receipt")) return;
  const turn = ownProp(receipt, "turn");
  if (!isPlainObject(turn)) return;
  const id = ownProp(turn, "id");
  if (typeof id !== "string" || !id.trim()) return;
  const matches = (obj: Record<string, unknown>, key: string, expected: unknown) =>
    !Object.hasOwn(obj, key) || obj[key] === expected;
  if (matches(receipt, "requestId", commandId) && matches(receipt, "commandId", commandId) &&
      matches(receipt, "threadId", threadId) && matches(receipt, "turnId", id) &&
      matches(receipt, "accepted", true) && matches(receipt, "admissionState", "accepted") &&
      matches(receipt, "submissionUnknown", false) && matches(turn, "continuedFromTurnId", expectedTurnId)) return id;
}

// command.read 未找到日志只说明读取时尚未准入。同一连接的原请求仍可能在等待 Host 刷新。
export function creationMissing(receipt: unknown, commandId: string, original?: string, current?: string) {
  return Boolean(original && current && original !== current && isPlainObject(receipt) &&
    ownProp(receipt, "commandId") === commandId && ownProp(receipt, "admissionState") === "notFound" &&
    typeof ownProp(receipt, "submissionUnknown") === "boolean" &&
    Object.keys(receipt).every(key => ["commandId", "admissionState", "submissionUnknown"].includes(key)));
}

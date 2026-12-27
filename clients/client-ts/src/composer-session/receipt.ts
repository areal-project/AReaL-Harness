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
  return "accepted";
}

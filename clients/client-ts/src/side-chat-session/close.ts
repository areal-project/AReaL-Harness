type CloseIdentity = {
  requestId?: string;
  commandId?: string;
  sourceThreadId?: string;
  threadId?: string;
};

type CloseSettlement = {
  originalRequest: string;
  parentTarget: string;
  childTarget: string;
  currentRecord?: CloseIdentity & { method: string };
  receipt?: CloseIdentity;
  definiteRejection: boolean;
  cleanupConfirmed?: boolean;
};

// 直接响应可省略回显字段。回执携带的任一身份与原请求冲突时，不能用它释放原请求。
export function settleSideClose({
  originalRequest,
  parentTarget,
  childTarget,
  currentRecord,
  receipt,
  definiteRejection,
  cleanupConfirmed,
}: CloseSettlement): "keep" | "fail" | "remove" {
  if (
    !originalRequest ||
    !parentTarget ||
    !childTarget ||
    currentRecord?.method !== "areal/side/close" ||
    currentRecord.requestId !== originalRequest ||
    currentRecord.sourceThreadId !== parentTarget ||
    currentRecord.threadId !== childTarget ||
    (receipt?.requestId !== undefined && receipt.requestId !== originalRequest) ||
    (receipt?.commandId !== undefined && receipt.commandId !== originalRequest) ||
    (receipt?.sourceThreadId !== undefined && receipt.sourceThreadId !== parentTarget) ||
    (receipt?.threadId !== undefined && receipt.threadId !== childTarget)
  )
    return "keep";
  if (definiteRejection) return "fail";
  return cleanupConfirmed === true ? "remove" : "keep";
}

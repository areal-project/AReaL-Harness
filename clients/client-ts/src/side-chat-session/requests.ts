import {
  getWatchableChildId,
  onCreateResolved,
  type SideOwner,
  type SideSlot,
} from "./side-chat-session.ts";
type SideRecoverMethod =
  "areal/side/start" | "areal/side/create" | "areal/side/close" | "areal/turn/start";
type SideSelectionState = { mode: "thread"; sideId: string } | { mode: "new" };
type Receipt = {
  requestId?: string;
  commandId?: string;
  sourceThreadId?: string;
  threadId?: string;
  confirmed?: boolean;
  status?: string;
  accepted?: boolean;
  message?: string;
};
export const SIDE_START = "new:start";
export const SIDE_CREATE = "v2:create";
export const sideKeyForSend = (threadId: string) => `send:${threadId}`;
export const sideKeyForClose = (threadId: string) => `close:${threadId}`;

export type PendingSideRequest = {
  requestId: string;
  method: SideRecoverMethod;
  sourceThreadId: string;
  threadId?: string;
  key: string;
  /** 发送时关联的草稿目标键与持久化草稿版本号。 */
  draftTargetKey: string;
  draftRevision: number;
  /** 发起创建/启动时的选择身份，避免跨面板自动恢复抢走用户后来切换的讨论焦点。 */
  originSelection?: SideSelectionState;
  createdAt: number;
};
export function resolveExecutableCreate(
  owner: SideOwner,
  slot: SideSlot | undefined,
  receipt: Receipt | undefined,
) {
  if (!slot || !receipt?.requestId || ("confirmed" in receipt && receipt.confirmed !== true))
    return;
  const failed =
    "confirmed" in receipt && (receipt.status === "failed" || receipt.accepted === false);
  const [next] = onCreateResolved(
    [slot],
    owner,
    receipt.requestId,
    failed
      ? { kind: "failed", error: receipt.message ?? "" }
      : { kind: "success", childId: typeof receipt.threadId === "string" ? receipt.threadId : "" },
  ).state;
  if (next === slot) return;
  if (next?.status === "failed") return { kind: "failed" } as const;
  const childId = next && getWatchableChildId(next);
  if (childId) return { kind: "watching", childId } as const;
}

// Only the running client needs these request IDs. Never infer acceptance from side.list.
export function recoverSideRequest(entry: PendingSideRequest, receipt: Receipt | undefined) {
  if (
    receipt?.confirmed !== true ||
    receipt.requestId !== entry.requestId ||
    (receipt.commandId !== undefined && receipt.commandId !== entry.requestId) ||
    (receipt.sourceThreadId !== undefined && receipt.sourceThreadId !== entry.sourceThreadId) ||
    (entry.threadId && receipt.threadId !== undefined && receipt.threadId !== entry.threadId)
  )
    return "unknown";
  if (receipt.status === "failed" || receipt.accepted === false) return "failed";
  if (entry.method !== "areal/turn/start" && !receipt.threadId) return "unknown";
  return "accepted";
}
export function sideRequests() {
  const parents = new Map<string, Map<string, PendingSideRequest>>();
  return (projectId: string, parent: string) => {
    const key = JSON.stringify([projectId, parent]);
    let requests = parents.get(key);
    if (!requests) parents.set(key, (requests = new Map()));
    return requests;
  };
}
export function pendingFor(requests: Map<string, PendingSideRequest>, activeSideId: string) {
  const keys = activeSideId
    ? [sideKeyForSend(activeSideId), sideKeyForClose(activeSideId), SIDE_CREATE]
    : [SIDE_START, SIDE_CREATE];
  const rank = (e: PendingSideRequest) => {
    const i = keys.indexOf(e.key);
    return i < 0 ? keys.length : i;
  };
  const all = [...requests.values()].sort(
    (a, b) => rank(a) - rank(b) || a.createdAt - b.createdAt || a.key.localeCompare(b.key),
  );
  return { primary: all[0] ?? null, all };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
export function normalizeReconcileTurnStartOutcome(
  raw: unknown,
  requestId: string,
  expectedThreadId: string,
): Receipt {
  if (!isPlainRecord(raw) || !isPlainRecord(raw.outcomes)) {
    return { confirmed: false };
  }
  const outcome = raw.outcomes[requestId];
  if (
    !isPlainRecord(outcome) ||
    (outcome.requestId !== undefined && outcome.requestId !== requestId)
  ) {
    return { confirmed: false };
  }
  const method = typeof outcome.method === "string" ? outcome.method : undefined;
  if (method && method !== "areal/turn/start" && method !== "turn/start") {
    return { confirmed: false };
  }
  const threadId = typeof outcome.threadId === "string" ? outcome.threadId : undefined;
  if (threadId && threadId !== expectedThreadId) {
    return { confirmed: false };
  }
  const status = typeof outcome.status === "string" ? outcome.status : undefined;
  const accepted = typeof outcome.accepted === "boolean" ? outcome.accepted : undefined;
  if (status !== "failed" && status !== "completed" && accepted === undefined) {
    return { confirmed: false };
  }
  const turnId = typeof outcome.turnId === "string" ? outcome.turnId : undefined;
  const message = typeof outcome.message === "string" ? outcome.message : undefined;
  if (status === "failed" || accepted === false) {
    return {
      confirmed: true,
      requestId,
      status: "failed",
      accepted: false,
      ...(threadId ? { threadId } : { threadId: expectedThreadId }),
      ...(message ? { message } : {}),
    };
  }
  return {
    confirmed: true,
    requestId,
    status: status ?? "completed",
    accepted: true,
    threadId: threadId ?? expectedThreadId,
    ...(turnId ? { turnId } : {}),
  };
}

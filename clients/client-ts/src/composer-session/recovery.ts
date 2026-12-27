type RecoveryOperation = {
  requestId?: string;
  method: string;
  target: { kind: string; threadId?: string; taskId?: string };
};
type Outcome = {
  operation?: RecoveryOperation;
  message?: string;
  status?: string;
  sourceThreadId?: string;
  threadId?: string;
  accepted?: boolean;
  turnId?: string;
};
type Project = { outcomes?: Record<string, Outcome> };

export function recoveredComposerOutcome(
  raw: string | null,
  project: Project,
  requestId: string,
  threadId: string,
) {
  let operation: RecoveryOperation | undefined;
  try {
    operation = JSON.parse(raw ?? "null") ?? undefined;
  } catch {}
  operation ??= project.outcomes?.[requestId]?.operation;
  return recoveredOutcome(project, requestId, threadId, operation);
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
  project: Project,
  requestId: string,
  threadId: string,
  operation?: RecoveryOperation,
): Outcome | undefined {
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

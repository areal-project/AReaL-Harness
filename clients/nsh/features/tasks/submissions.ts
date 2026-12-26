import { scheduleApi, scheduleOutcome, submitSchedule } from "./hostSchedules";
import { isOlderManagementHost } from "../../shared/managementHost";
import type {
  RemoteTaskQuestionReadParams,
  RemoteTaskQuestionReadResult,
  WorkbenchManageCommandParams,
} from "../../../gui/packages/client/generated/host-protocol";
import type { ShellHostAdapter } from "../chat/types";
import {
  resolvePendingTaskCreateHostKey,
  type NativeTaskRecord,
  type NativeTaskRunItem,
} from "./tasksController";
import { taskTarget } from "./schedule";

type Control = "taskResumeRun" | "taskStopRun";
type Target = { projectId: string; taskId: string };
type QuestionTarget = RemoteTaskQuestionReadParams & {
  projectId: string;
  serviceGeneration: string;
};
export type TaskQuestion = RemoteTaskQuestionReadResult;
export type TaskSubmission = {
  commandId: string;
  runId: string;
  operation: Control | "task.question.reply";
  questionId?: string;
  projectId: string;
  taskId: string;
  expectedRevision?: number;
  schedule?: boolean;
  phase: "sending" | "unknown" | "checking";
};
export type TaskSubmissionResult =
  | { status: "accepted" | "unknown"; commandId: string }
  | { status: "rejected" | "blocked"; error: string };
const locks = new Map<string, TaskSubmission>();
const listeners = new Set<() => void>();
function notify() {
  for (const fn of [...listeners]) {
    try {
      fn();
    } catch {
      // 单个订阅方异常不影响其他视图接收回执广播
    }
  }
}
export function subscribeTaskSubmissions(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
const key = (host: ShellHostAdapter, t: Target, questionId?: string) =>
  JSON.stringify([resolvePendingTaskCreateHostKey(host), t.projectId, t.taskId, questionId]);
export function pendingTaskAction(host: ShellHostAdapter, t: Target, questionId?: string) {
  const item = locks.get(key(host, t, questionId));
  return item ? { ...item } : undefined;
}
export function pendingTaskActionsForTask(host: ShellHostAdapter, t: Target): TaskSubmission[] {
  const hostKey = resolvePendingTaskCreateHostKey(host);
  const out: TaskSubmission[] = [];
  for (const [k, item] of locks.entries()) {
    try {
      const parsed = JSON.parse(k) as [string, string, string, string?];
      if (parsed[0] === hostKey && parsed[1] === t.projectId && parsed[2] === t.taskId) {
        out.push({ ...item });
      }
    } catch {
      // ignore malformed key
    }
  }
  return out;
}
const blocked = (error: string): TaskSubmissionResult => ({ status: "blocked", error });
const record = (value: unknown): value is Record<string, unknown> =>
  !!value &&
  typeof value === "object" &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
function matchesTaskRunControlReceipt(receipt: unknown, item: TaskSubmission): boolean {
  if (!record(receipt)) return false;
  if (receipt.id !== item.taskId) return false;
  // Core 仅操作末次运行且在生成回执前恰好递增一次 revision（core/engine/src/task_mode/mod.rs:878-884,907-913,1033-1042）
  if (
    typeof item.expectedRevision !== "number" ||
    !Number.isSafeInteger(item.expectedRevision) ||
    typeof receipt.revision !== "number" ||
    !Number.isSafeInteger(receipt.revision) ||
    receipt.revision !== item.expectedRevision + 1
  ) {
    return false;
  }
  if (!Array.isArray(receipt.runs) || receipt.runs.length === 0) return false;
  const latest = receipt.runs[receipt.runs.length - 1];
  return record(latest) && latest.id === item.runId;
}
function replyStatus(value: unknown, item: TaskSubmission): TaskSubmissionResult {
  const { commandId, taskId, runId, questionId } = item;
  const unknown = { status: "unknown" as const, commandId };
  if (
    !record(value) ||
    value.commandId !== commandId ||
    value.method !== "task.question.reply" ||
    value.submissionUnknown !== false
  )
    return unknown;
  const target = value.target;
  if (
    !record(target) ||
    target.taskId !== taskId ||
    target.runId !== runId ||
    target.questionId !== questionId
  )
    return unknown;
  if (value.admissionState === "rejected")
    return { status: "rejected", error: "Task reply rejected" };
  const r = value.receipt;
  if (
    value.admissionState === "accepted" &&
    record(r) &&
    r.accepted === true &&
    r.taskId === taskId &&
    r.runId === runId &&
    typeof r.messageId === "string" &&
    r.messageId &&
    Number.isSafeInteger(r.channelSequence) &&
    Number(r.channelSequence) > 0
  )
    return { status: "accepted", commandId };
  return unknown;
}
async function submit(
  host: ShellHostAdapter,
  item: TaskSubmission,
  send: (connectionId: string) => Promise<TaskSubmissionResult>,
): Promise<TaskSubmissionResult> {
  const k = key(host, item, item.questionId),
    connection = host.connectionIdentity?.()?.connectionId;
  if (!connection || locks.has(k)) return blocked("Check the previous submission first");
  locks.set(k, item);
  notify();
  let result: TaskSubmissionResult;
  try {
    result = await send(connection);
  } catch (e) {
    const failure = e as { notDispatched?: boolean; submissionUnknown?: boolean; code?: string };
    result =
      failure?.notDispatched ||
      (failure?.submissionUnknown === false && failure.code !== "CORE_UNAVAILABLE")
        ? { status: "rejected", error: e instanceof Error ? e.message : String(e) }
        : { status: "unknown", commandId: item.commandId };
  }
  if (
    host.connectionIdentity?.()?.connectionId !== connection ||
    key(host, item, item.questionId) !== k
  )
    result = { status: "unknown", commandId: item.commandId };
  if (result.status === "unknown") item.phase = "unknown";
  else locks.delete(k);
  notify();
  return result;
}

export async function checkTaskAction(
  host: ShellHostAdapter,
  target: Target,
  questionId?: string,
): Promise<TaskSubmissionResult> {
  const k = key(host, target, questionId),
    item = locks.get(k),
    connection = host.connectionIdentity?.()?.connectionId;
  if (!connection || item?.phase !== "unknown") return blocked("No unresolved submission");
  item.phase = "checking";
  notify();
  const commandId = item.commandId,
    unknown = { status: "unknown" as const, commandId };
  try {
    let result: TaskSubmissionResult = unknown;
    if (item.operation === "task.question.reply")
      result = replyStatus(await host.readFrozenReceipt?.(item.projectId, commandId), item);
    else if (item.schedule) {
      const reply = scheduleOutcome(await scheduleApi(host).call("schedules.receipt", {
        method: "stop", requestId: commandId,
      }), item.taskId);
      if (reply.status === "accepted") result = { status: "accepted", commandId };
      if (reply.status === "rejected") result = reply;
    } else {
      const receipt = await host.readWorkbenchCommandReceipt?.(
        commandId,
        "manage.command",
        connection,
      );
      if (
        record(receipt) &&
        receipt.status === "accepted" &&
        matchesTaskRunControlReceipt(receipt.receipt, item)
      )
        result = { status: "accepted", commandId };
      if (record(receipt) && receipt.status === "rejected")
        result = { status: "rejected", error: receipt.message ?? "Run control rejected" };
    }
    if (
      locks.get(k) !== item ||
      key(host, target, questionId) !== k ||
      host.connectionIdentity?.()?.connectionId !== connection
    )
      return unknown;
    if (result.status !== "unknown") locks.delete(k);
    return result;
  } finally {
    item.phase = "unknown";
    notify();
  }
}

export function controlTaskRun(
  host: ShellHostAdapter,
  task: NativeTaskRecord,
  run: NativeTaskRunItem,
  operation: Control,
  readOnly = false,
): Promise<TaskSubmissionResult> {
  const caps = host.authority?.()?.capabilities;
  const live = task.runs?.at(-1) ?? task.activeRun ?? task.latestRun;
  if (
    readOnly ||
    !caps?.canManage ||
    (task.scheduleTitle === undefined && isOlderManagementHost(caps)) ||
    caps.scopedSettingsCapabilities ||
    (task.scheduleTitle === undefined ? !host.workbenchWrite : !host.schedules) ||
    !["taskStopRun", "taskResumeRun"].includes(operation) ||
    !run.id ||
    live?.id !== run.id ||
    task.cancelled ||
    ["completed", "failed", "cancelled"].includes(live.status) ||
    live.reason === "stopRequested" ||
    (operation === "taskStopRun"
      ? task.scheduleTitle === undefined && !(caps.canStopTaskRun ?? caps.canInterrupt)
      : !caps.canSend ||
        !["blocked", "paused"].includes(live.status) ||
        live.reason === "resumeRequested")
  )
    return Promise.resolve(blocked("Run control unavailable"));
  const commandId = crypto.randomUUID(),
    t = taskTarget(task);
  const params: WorkbenchManageCommandParams = {
    ...t,
    operation,
    taskId: task.id,
    expectedRevision: task.revision,
    expectedRunId: run.id,
    requestId: commandId,
  };
  const item: TaskSubmission = {
    projectId: t.projectId,
    taskId: task.id,
    runId: run.id,
    expectedRevision: task.revision,
    commandId,
    operation,
    phase: "sending",
  };
  if (task.scheduleTitle !== undefined) {
    if (operation !== "taskStopRun" || !caps.writeMethods?.includes("schedules.stop"))
      return Promise.resolve(blocked("Run control unavailable"));
    item.schedule = true;
    return submit(host, item, async () => {
      const outcome = await submitSchedule(host, "stop", commandId, api => api.call("schedules.stop", {
        taskId: task.id, requestId: commandId, expectedRevision: task.revision, expectedRunId: run.id,
      }), task.id);
      return outcome.status === "accepted" ? { status: "accepted", commandId } : outcome;
    });
  }
  return submit(
    host,
    item,
    async (connection) => {
      const r = await host.workbenchWrite!("manage.command", params, {
        commandId,
        expectedConnectionId: connection,
      });
      return {
        status:
          record(r) &&
          r.commandId === commandId &&
          r.method === "manage.command" &&
          r.admissionState === "accepted" &&
          r.submissionUnknown === false &&
          matchesTaskRunControlReceipt(r.receipt, item)
            ? "accepted"
            : "unknown",
        commandId,
      };
    },
  );
}

const identity = (value: string) =>
  typeof value === "string" && value.length > 0 && new TextEncoder().encode(value).length <= 128;
export async function readTaskQuestion(
  host: ShellHostAdapter,
  t: QuestionTarget,
): Promise<TaskQuestion> {
  if (!host.readTaskQuestion || ![t.taskId, t.runId, t.questionId].every(identity))
    throw Error("Task question unavailable");
  const { projectId, serviceGeneration, taskId, runId, questionId } = t;
  const q = await host.readTaskQuestion(projectId, serviceGeneration, {
    taskId,
    runId,
    questionId,
  });
  if (
    !record(q) ||
    q.kind !== "asyncQuestion" ||
    q.projectId !== projectId ||
    q.serviceGeneration !== serviceGeneration ||
    q.taskId !== taskId ||
    q.runId !== runId ||
    q.questionId !== questionId ||
    !Array.isArray(q.questions)
  )
    throw Error("Task question changed");
  return q;
}
export function validTaskAnswers(
  q: TaskQuestion,
  answers: Record<string, string>,
  now = Date.now() / 1000,
) {
  if (
    !record(q) ||
    ![q.taskId, q.runId, q.questionId].every(identity) ||
    !record(answers) ||
    q.complete !== true ||
    q.taskCancelled !== false ||
    q.status !== "pending" ||
    q.kind !== "asyncQuestion" ||
    (q.expiresAt !== null && (!Number.isFinite(q.expiresAt) || q.expiresAt <= now)) ||
    !["queued", "running", "waitingForInput", "waitingForAgents", "blocked", "paused"].includes(
      q.runStatus,
    ) ||
    !Array.isArray(q.questions) ||
    q.questions.some((i) => !record(i)) ||
    !q.questions.length ||
    q.questions.length > 8 ||
    q.questions.length !== Object.keys(answers).length ||
    new Set(q.questions.map((i) => i.id)).size !== q.questions.length
  )
    return false;
  const bytes = (s: string) => new TextEncoder().encode(s).length;
  return q.questions.every(
    (i) =>
      record(i) &&
      typeof i.id === "string" &&
      i.id &&
      bytes(i.id) <= 128 &&
      Object.hasOwn(answers, i.id) &&
      typeof answers[i.id] === "string" &&
      answers[i.id].trim() &&
      bytes(answers[i.id]) <= 4096 &&
      (i.allowFreeText === true || (Array.isArray(i.options) && i.options.includes(answers[i.id]))),
  );
}
export function replyTaskQuestion(
  host: ShellHostAdapter,
  q: TaskQuestion,
  answers: Record<string, string>,
  readOnly = false,
): Promise<TaskSubmissionResult> {
  const caps = host.authority?.()?.capabilities;
  if (
    readOnly ||
    !caps?.canAnswerTask ||
    isOlderManagementHost(caps) ||
    caps.scopedSettingsCapabilities ||
    !host.replyTaskQuestion ||
    !validTaskAnswers(q, answers)
  )
    return Promise.resolve(blocked("Question unavailable or incomplete"));
  const { projectId, serviceGeneration, taskId, runId, questionId } = q;
  const item: TaskSubmission = {
    projectId,
    taskId,
    runId,
    questionId,
    commandId: crypto.randomUUID(),
    operation: "task.question.reply",
    phase: "sending",
  };
  const safeAnswers: Record<string, string> = Object.create(null);
  for (const questionItem of q.questions) {
    safeAnswers[questionItem.id] = answers[questionItem.id];
  }
  return submit(host, item, async (connection) =>
    replyStatus(
      await host.replyTaskQuestion!(
        projectId,
        serviceGeneration,
        { taskId, runId, questionId, answers: safeAnswers },
        item.commandId,
        connection,
      ),
      item,
    ),
  );
}

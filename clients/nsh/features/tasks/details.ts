import { readSchedule } from "./hostSchedules";
import type {
  WorkbenchManagedTask,
  WorkbenchManagedTaskRunsResult,
  WorkbenchManagedChannelMessage,
} from "../../../gui/packages/client/generated/host-protocol";
import type { TaskChannelResponse } from "../../../gui/packages/workbench/client/desktop-contract/generated/management-tasks-protocol";
import type { ShellHostAdapter } from "../chat/types";
import { taskReader, taskTarget } from "./schedule";
import {
  normalizeTaskRow,
  normalizeRunRow,
  type NativeTaskRecord,
  type NativeTaskRunItem,
} from "./tasksController";

export async function taskDetail(host: ShellHostAdapter, task: NativeTaskRecord) {
  if (task.scheduleTitle !== undefined) return readSchedule(host, task);
  const raw = await taskReader(host)<WorkbenchManagedTask>("manage.read", {
    ...taskTarget(task),
    operation: "task",
    taskId: task.id,
  });
  if (
    raw.id !== task.id ||
    typeof raw.objective !== "string" ||
    !Array.isArray(raw.runs) ||
    raw.revision < task.revision
  )
    throw Error("Stale task details");
  return {
    ...normalizeTaskRow(raw, task.projectId, task.projectName),
    scope: task.scope,
    sourceId: task.sourceId,
    executionProjectId: task.executionProjectId,
  };
}
export async function taskRunsPage(
  host: ShellHostAdapter,
  task: NativeTaskRecord,
  cursor?: string,
  limit = 30,
) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw Error("Invalid page size");
  if (task.scheduleTitle !== undefined) {
    const data = (await readSchedule(host, task)).runs ?? [];
    return { data: data.reverse(), runCount: data.length, hasMore: false, nextCursor: null };
  }
  const page = await taskReader(host)<WorkbenchManagedTaskRunsResult>("manage.read", {
    ...taskTarget(task),
    taskId: task.id,
    operation: "taskRuns",
    limit,
    ...(cursor ? { cursor } : {}),
  });
  if (
    !Array.isArray(page.data) ||
    !Number.isSafeInteger(page.runCount) ||
    page.runCount < 0 ||
    typeof page.hasMore !== "boolean" ||
    (page.hasMore
      ? typeof page.nextCursor !== "string" ||
        !page.nextCursor ||
        page.nextCursor === cursor ||
        !page.data.length
      : page.nextCursor !== null) ||
    page.data.some((r) => !r.id)
  )
    throw Error("Invalid task run page");
  return { ...page, data: page.data.map(normalizeRunRow) };
}
export class TaskRunHistory {
  private epoch = 0;
  private seen = new Set<string>();
  private cursor?: string;
  private rows = new Map<string, NativeTaskRunItem>();
  loading = false;
  runCount = 0;
  constructor(
    private host: ShellHostAdapter,
    private task: NativeTaskRecord,
    private limit = 30,
  ) {}
  get data() {
    return [...this.rows.values()];
  }
  get hasMore() {
    return !!this.cursor;
  }
  invalidate() {
    this.epoch++;
    this.loading = false;
    this.cursor = undefined;
    this.rows.clear();
    this.seen.clear();
    this.runCount = 0;
  }
  refresh() {
    this.invalidate();
    return this.read();
  }
  more() {
    return this.cursor && !this.loading ? this.read(this.cursor) : Promise.resolve();
  }
  private async read(cursor?: string) {
    const epoch = ++this.epoch,
      id = this.host.connectionIdentity?.()?.connectionId;
    this.loading = true;
    try {
      const page = await taskRunsPage(this.host, this.task, cursor, this.limit);
      if (epoch !== this.epoch) return;
      if (this.host.connectionIdentity?.()?.connectionId !== id) throw Error("Host changed");
      if (page.nextCursor && this.seen.has(page.nextCursor)) throw Error("Repeated run cursor");
      if (page.nextCursor) this.seen.add(page.nextCursor);
      this.cursor = page.nextCursor ?? undefined;
      this.runCount = page.runCount;
      for (const row of page.data) if (!this.rows.has(row.id)) this.rows.set(row.id, row);
    } finally {
      if (epoch === this.epoch) this.loading = false;
    }
  }
}

export async function taskChannel(
  host: ShellHostAdapter,
  task: NativeTaskRecord,
  current = () => true,
) {
  const messages: WorkbenchManagedChannelMessage[] = [];
  let afterSequence = 0;
  const id = host.connectionIdentity?.()?.connectionId;
  while (current()) {
    const page = await taskReader(host)<TaskChannelResponse>("desktop.command", {
      command: "manage",
      sourceId: task.sourceId,
      request: {
        projectId: taskTarget(task).projectId,
        operation: "taskChannel",
        taskId: task.id,
        afterSequence,
        limit: 100,
      },
    });
    if (!current() || host.connectionIdentity?.()?.connectionId !== id) break;
    if (page.taskId !== task.id || !Array.isArray(page.data) || typeof page.hasMore !== "boolean")
      throw Error("Invalid task channel");
    messages.push(...page.data);
    if (!page.hasMore) return messages;
    if (!Number.isSafeInteger(page.nextSequence) || page.nextSequence <= afterSequence)
      throw Error("Channel cursor did not advance");
    afterSequence = page.nextSequence;
  }
  throw Error("Task channel changed");
}
const reasonsZh = new Map([
  ["goalMissingOrReplaced", "执行目标已被替换或移除，请检查执行会话。"],
  ["threadMissing", "找不到本次运行的执行会话。"],
  ["threadArchived", "执行会话已归档，请先恢复会话。"],
  ["supersededBySchedule", "新的调度已替代原目标。"],
  ["progressUnreported", "尚未收到进度报告。"],
  ["user", "用户已暂停运行。"],
  [
    "host prepare failed before execution; dispatch is not_sent",
    "执行准备失败，本次运行尚未开始。",
  ],
  ["task token budget exhausted", "任务总 Token 预算已用完。如需更多预算，请创建新任务。"],
  ["approvalExpired", "审批已过期。继续本次运行将重新检查并申请批准。"],
  ["hostUnavailable", "桌面应用曾断开连接，请手动继续本次运行。"],
  ["stopRequested", "正在停止这次运行。"],
  ["resumeRequested", "正在准备继续本次运行。"],
  ["usageUnknown", "用量尚未确认，运行已暂停。"],
  ["goalBudget", "已达到运行预算，请在执行会话中调整目标后恢复。"],
  ["serverRestarted", "应用重新启动过，请手动继续本次运行。"],
  ["GOAL_TOKEN_BUDGET", "周期任务剩余 Token 预算不足。如需更多额度，请新建任务。"],
  ["GOAL_TIME_BUDGET", "已达到目标活动时间上限，请调整停止条件后恢复。"],
]);
const reasonsEn = new Map([
  [
    "goalMissingOrReplaced",
    "The execution goal was replaced or removed. Open the run conversation to inspect it.",
  ],
  ["threadMissing", "The execution conversation for this run could not be found."],
  ["threadArchived", "The execution conversation is archived. Restore it before resuming."],
  ["supersededBySchedule", "A newer scheduled run superseded the previous goal."],
  ["progressUnreported", "No progress report has been received yet."],
  ["user", "Paused by user."],
  [
    "host prepare failed before execution; dispatch is not_sent",
    "Execution preparation failed before the run could start.",
  ],
  [
    "task token budget exhausted",
    "The task token budget is exhausted. Create a new task for additional budget.",
  ],
  [
    "approvalExpired",
    "Approval expired. Resuming this run will re-check and request approval again.",
  ],
  [
    "hostUnavailable",
    "The desktop host disconnected. Resume this run manually when ready.",
  ],
  ["stopRequested", "Stopping this run."],
  ["resumeRequested", "Preparing to resume this run."],
  ["usageUnknown", "Usage could not be confirmed, so the run was paused."],
  [
    "goalBudget",
    "The run budget was reached. Adjust limits in the execution conversation to resume.",
  ],
  ["serverRestarted", "The host restarted. Resume this run manually to continue."],
  [
    "GOAL_TOKEN_BUDGET",
    "Remaining token budget for this scheduled task is insufficient. Create a new task for more quota.",
  ],
  [
    "GOAL_TIME_BUDGET",
    "The active time limit was reached. Adjust stop limits before resuming.",
  ],
]);
export function taskRunReason(reason?: string | null, locale: "en" | "zh-CN" = "zh-CN") {
  if (!reason) return "";
  const map = locale === "en" ? reasonsEn : reasonsZh;
  const fallback =
    locale === "en"
      ? "Open the execution conversation to inspect the exact reason."
      : "请打开执行会话查看具体原因。";
  return map.get(reason) ?? (/^[\w.:-]+$/.test(reason) ? fallback : reason);
}
const kindsZh = new Map([
  ["question", "问题"],
  ["reply", "回答"],
  ["report", "运行报告"],
  ["workerReport", "子任务报告"],
]);
const kindsEn = new Map([
  ["question", "Question"],
  ["reply", "Reply"],
  ["report", "Run report"],
  ["workerReport", "Worker report"],
]);
const statesZh = new Map([
  ["pending", "待回答"],
  ["answered", "已回答"],
  ["expired", "已过期"],
  ["cancelled", "已取消"],
  ["published", "已发布"],
]);
const statesEn = new Map([
  ["pending", "Pending"],
  ["answered", "Answered"],
  ["expired", "Expired"],
  ["cancelled", "Cancelled"],
  ["published", "Published"],
]);
export function taskRunSummary(
  task: NativeTaskRecord,
  run: NativeTaskRunItem,
  messages: readonly WorkbenchManagedChannelMessage[] = [],
  locale: "en" | "zh-CN" = "zh-CN",
) {
  const kinds = locale === "en" ? kindsEn : kindsZh;
  const states = locale === "en" ? statesEn : statesZh;
  const channel = messages
    .filter((m) => m.runId === run.id)
    .map((m) => ({
      ...m,
      kindLabel: kinds.get(m.kind) ?? (locale === "en" ? "Run message" : "运行消息"),
      statusLabel: states.get(m.status) ?? (locale === "en" ? "Unknown" : "状态未知"),
    }));
  const participants = (run.workers ?? []).map((worker) => {
    const report = channel
      .filter((m) => m.kind === "workerReport" && m.author === worker.threadId)
      .sort((a, b) => b.sequence - a.sequence)[0];
    const settling =
      task.cancelled || run.reason === "stopRequested" || run.reason === "hostUnavailable";
    const label =
      locale === "en"
        ? !worker.settled
          ? settling
            ? "Settling"
            : "Running"
          : worker.status === "failed"
            ? "Failed"
            : worker.status === "cancelled"
              ? "Cancelled"
              : worker.status === "completed"
                ? "Completed"
                : "Settled"
        : !worker.settled
          ? settling
            ? "结算中"
            : "运行中"
          : worker.status === "failed"
            ? "失败"
            : worker.status === "cancelled"
              ? "已取消"
              : worker.status === "completed"
                ? "成功"
                : "已结算";
    return { worker, label, report: report?.text };
  });
  return {
    reason: taskRunReason(run.reason, locale),
    usage: run.usage,
    participants,
    channel,
    reports: channel.filter((m) => m.kind === "report").map((m) => m.text),
  };
}

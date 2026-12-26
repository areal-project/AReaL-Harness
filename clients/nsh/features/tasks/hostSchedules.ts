import type { ScheduleRecord, SchedulesCreateResult } from "../../../gui/packages/client/generated/host-protocol";
import type { ScheduleApi, ShellHostAdapter } from "../chat/types";
import { normalizeTaskRow, type NativeTaskProjectRef, type NativeTaskRecord } from "./tasksController";

export function hasSchedules(host: ShellHostAdapter) {
  return host.authority?.()?.capabilities.writeMethods?.includes("schedules.list") === true;
}

export function scheduleApi(host: ShellHostAdapter) {
  const caps = host.authority?.()?.capabilities;
  if (!host.schedules || !caps?.canManage || caps.scopedSettingsCapabilities || !hasSchedules(host))
    throw Error("Schedule operation unavailable");
  return host.schedules;
}

export function scheduleRow(row: ScheduleRecord, projects: readonly NativeTaskProjectRef[]) {
  const global = row.scopeKind === "global_internal";
  if (!row.taskId || !Number.isSafeInteger(row.revision) || !Array.isArray(row.runs) ||
      (global ? row.projectId !== null : row.scopeKind !== "project" || !row.projectId))
    throw Error("Invalid schedule");
  const project = projects.find(p => p.projectId === row.projectId);
  // Host 目录只带最近一次运行，详情按新到旧返回。原生记录以末项为最新。
  const runs = row.runs.map(run => ({
    ...run,
    id: run.runId,
    status: ["held", "pending", "dispatching"].includes(run.status) ? "queued" :
      run.status === "missed" ? "failed" : run.status,
    reason: run.cancelRequested ? "stopRequested" : null,
  })).reverse();
  const latest = runs.at(-1);
  const task = normalizeTaskRow({
    ...row,
    id: row.taskId,
    mode: "scheduled",
    scope: global ? "independent" : "project",
    scheduleV2: row.schedule,
    cancelled: row.deleteRequested,
    activeRun: latest && latest.completedAt == null ? latest : null,
    runs,
  }, row.projectId ?? "__independent__", project?.name);
  return {
    ...task,
    scheduleTitle: row.title,
    tokensUsed: row.tokensUsed,
    tokenBudget: row.tokenBudget,
    remainingBudget: row.remainingBudget,
    importBlocked: row.importBlocked,
    deleteRequested: row.deleteRequested,
  };
}

export async function readSchedule(host: ShellHostAdapter, task: NativeTaskRecord) {
  const { task: row } = await scheduleApi(host).call("schedules.read", { taskId: task.id });
  const next = scheduleRow(row, [{ projectId: task.projectId, name: task.projectName ?? "" }]);
  if (next.id !== task.id || next.projectId !== task.projectId || next.revision < task.revision)
    throw Error("Stale task details");
  return next;
}

export function scheduleTitle(objective: string) {
  return Array.from(objective.trim().split("\n")[0]).slice(0, 80).join("");
}

export function scheduleOutcome(reply: SchedulesCreateResult, taskId?: string) {
  if (reply?.status === "rejected")
    return { status: "rejected" as const, error: reply.error || "Task rejected" };
  if (reply?.status === "completed" && reply.taskId && (!taskId || reply.taskId === taskId))
    return { status: "accepted" as const, taskId: reply.taskId, receipt: reply };
  return { status: "stillUnknown" as const };
}

// 只在原连接核对原单。断连、回执缺失均保留未知，禁止重发写请求。
export async function submitSchedule(
  host: ShellHostAdapter,
  method: "create" | "edit" | "pause" | "resume" | "runNow" | "delete" | "stop",
  commandId: string,
  send: (api: ScheduleApi) => Promise<SchedulesCreateResult>,
  taskId?: string,
) {
  const api = scheduleApi(host);
  const connection = host.connectionIdentity?.()?.connectionId;
  const unknown = { status: "unknown" as const, commandId };
  const current = () => connection === host.connectionIdentity?.()?.connectionId;
  let result;
  try {
    result = scheduleOutcome(await send(api), taskId);
  } catch (error) {
    if ((error as { notDispatched?: boolean })?.notDispatched)
      return { status: "rejected" as const, error: String(error) };
    if (!current()) return unknown;
    try {
      result = scheduleOutcome(await api.call("schedules.receipt", { method, requestId: commandId }), taskId);
    } catch {
      return unknown;
    }
  }
  return current() && result.status !== "stillUnknown" ? result : unknown;
}

export function watchSchedules(host: ShellHostAdapter, changed: () => void, failed: (error: unknown) => void) {
  const api = scheduleApi(host);
  const connection = host.connectionIdentity?.()?.connectionId;
  const current = () => connection === host.connectionIdentity?.()?.connectionId;
  let live = true;
  let id: string | undefined;
  let epoch: string;
  let seq: number;
  const close = () => {
    if (id && current()) void api.call("schedules.unsubscribe", { subscriptionId: id }).catch(() => {});
    id = undefined;
  };
  async function subscribe() {
    close();
    try {
      const value = await api.call("schedules.subscribe", {});
      if (!current()) return;
      id = value.subscriptionId;
      epoch = value.viewEpoch;
      seq = value.streamSeq;
      if (!live) close();
      else changed();
    } catch (error) {
      if (live && current()) failed(error);
    }
  }
  const off = api.listen(event => {
    if (!id || event.subscriptionId !== id || !current()) return;
    if (event.viewEpoch !== epoch || event.prevStreamSeq !== seq || event.streamSeq !== seq + 1) {
      void subscribe();
      return;
    }
    seq = event.streamSeq;
    changed();
  });
  void subscribe();
  return () => { live = false; off(); close(); };
}

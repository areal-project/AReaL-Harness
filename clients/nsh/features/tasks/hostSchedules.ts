import type { ScheduleRecord, SchedulesCreateResult } from "../../../client-ts/generated/host-protocol";
import {
  scheduleRow as normalizeScheduleRecord,
  scheduleTitle as normalizeScheduleTitle,
} from "../../../client-ts/src/schedules/index.ts";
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
  const normalized = normalizeScheduleRecord(
    row,
    projects.map((p) => ({
      id: p.projectId,
      hostProjectId: p.alias?.projectId ?? p.projectId,
      name: p.name,
      projectless: p.projectless,
      scheduling: { suppressed: p.scheduleActivationSuppressed },
    })),
  );
  const global = normalized.scopeKind === "global_internal";
  const task = normalizeTaskRow(
    {
      ...row,
      id: normalized.id,
      mode: "scheduled",
      scope: global ? "independent" : "project",
      scheduleV2: normalized.scheduleV2,
      cancelled: normalized.deleteRequested,
      activeRun: normalized.activeRun ?? null,
      runs: normalized.runs,
    },
    global ? "__independent__" : normalized.projectId,
    normalized.projectName,
  );
  return {
    ...task,
    scheduleTitle: normalized.title,
    tokensUsed: normalized.tokensUsed,
    tokenBudget: normalized.tokenBudget,
    remainingBudget: normalized.remainingBudget,
    importBlocked: normalized.importBlocked,
    deleteRequested: normalized.deleteRequested,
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
  return normalizeScheduleTitle(undefined, objective);
}

export function scheduleOutcome(reply: SchedulesCreateResult, taskId?: string) {
  if (reply?.status === "rejected")
    return { status: "rejected" as const, error: reply.error || "Task rejected" };
  if (reply?.status === "completed" && reply.taskId && (!taskId || reply.taskId === taskId))
    return { status: "accepted" as const, taskId: reply.taskId, receipt: reply };
  return { status: "stillUnknown" as const };
}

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
      result = scheduleOutcome(
        await api.call("schedules.receipt", { method, requestId: commandId }),
        taskId,
      );
    } catch {
      return unknown;
    }
  }
  return current() && result.status !== "stillUnknown" ? result : unknown;
}

export function watchSchedules(
  host: ShellHostAdapter,
  changed: () => void,
  failed: (error: unknown) => void,
) {
  const api = scheduleApi(host);
  const connection = host.connectionIdentity?.()?.connectionId;
  const current = () => connection === host.connectionIdentity?.()?.connectionId;
  let live = true;
  let id: string | undefined;
  let epoch: string;
  let seq: number;
  const close = () => {
    if (id && current())
      void api.call("schedules.unsubscribe", { subscriptionId: id }).catch(() => {});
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
  const off = api.listen((event) => {
    if (!id || event.subscriptionId !== id || !current()) return;
    if (event.viewEpoch !== epoch || event.prevStreamSeq !== seq || event.streamSeq !== seq + 1) {
      void subscribe();
      return;
    }
    seq = event.streamSeq;
    changed();
  });
  void subscribe();
  return () => {
    live = false;
    off();
    close();
  };
}

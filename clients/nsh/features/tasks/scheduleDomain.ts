import {
  SCHEDULES_DOMAIN as domain, SCHEDULES_METHODS as methods,
  type ScheduleControl, type ScheduleDetail, type ScheduleList, type SchedulePostbacks,
  type ScheduleReceipt, type ScheduleTask, type ScheduleVersion,
} from "../../generated/domains/schedules";
import { scheduleRow, type NormalizedScheduleTask, type ScheduleProjectRef } from "../../../client-ts/src/schedules/index.ts";
import type { DomainScope, DomainSubscriptionHandle, DomainTransport } from "../../shared/domainTransport";
import type { ShellHostAdapter } from "../chat/types";

export function unsupportedScheduleMethod(cause: unknown) {
  const error = cause as { code?: string; reason?: string; message?: string } | undefined;
  return [error?.code, error?.reason, error?.message, cause].some(value =>
    typeof value === "string" && /\bmethod_?not_?found\b/i.test(value));
}

export function scheduleDomain(host: ShellHostAdapter) {
  const transport = host.domainTransport;
  if (!transport) return;
  const state = transport.getConnectionState();
  const domains = "negotiatedDomains" in state ? state.negotiatedDomains : undefined;
  return (Array.isArray(domains) ? domains.includes("schedules") : state.domainsV1Negotiated) ? transport : undefined;
}

function scheduleScope(transport: DomainTransport, projectId?: string | null): DomainScope | undefined {
  if (projectId && projectId !== "global_internal") return { kind: "project", projectId };
  return transport.getConnectionState().nativeParent ? { kind: "host" } : undefined;
}

export function taskProjectId(transport: DomainTransport, task: NormalizedScheduleTask, projects?: readonly ScheduleProjectRef[]) {
  if (transport.getConnectionState().nativeParent &&
      (task.healthState === "orphan" || (projects && !projects.some(p => p.id === task.projectId)))) return undefined;
  return task.projectId;
}

function normalize(row: ScheduleTask, projects: readonly ScheduleProjectRef[]) {
  // Both versions share the task/run envelope. Keep tracking fields and the
  // extended rule intact when projecting shared presentation fields.
  const task = scheduleRow(row as unknown as Parameters<typeof scheduleRow>[0], projects);
  return { ...task, createdRevision: row.createdRevision, claimedRunCount: row.claimedRunCount,
    progressSeq: row.progressSeq, readProgressSeq: row.readProgressSeq, lastProgressAtMs: row.lastProgressAtMs,
    latestFinding: row.latestFinding, updatedAtMs: row.updatedAtMs, completionState: row.completionState, completionSummary: row.completionSummary,
    workspacePreference: row.workspacePreference, workspaceBaseRef: row.workspaceBaseRef };
}

export async function listSchedules(transport: DomainTransport, projects: readonly ScheduleProjectRef[], projectId?: string) {
  const scope = scheduleScope(transport, projectId);
  if (!scope) return [];
  const method = scope.kind === "host" ? methods.hostOverview.method : methods.list.method;
  const result = await transport.call<{}, ScheduleList>({ kind: "query", domain, method, scope, params: {} });
  return result.tasks.map(row => normalize(row, projects));
}

export async function getSchedule(transport: DomainTransport, task: NormalizedScheduleTask, projects: readonly ScheduleProjectRef[]) {
  const scope = scheduleScope(transport, taskProjectId(transport, task, projects));
  if (!scope) throw new Error("Schedule project unavailable");
  const method = scope.kind === "host" ? methods.globalGet.method : methods.get.method;
  const result = await transport.call<{taskId:string}, ScheduleDetail>({
    kind: "query", domain, method, scope, params: { taskId: task.id },
  });
  return normalize(result.task, projects);
}

export async function threadFindings(transport: DomainTransport, projectId: string, threadId: string) {
  const result = await transport.call<{threadId:string}, SchedulePostbacks>({
    kind: "query", domain, method: methods.threadPostbacks.method,
    scope: { kind: "project", projectId }, params: { threadId },
  });
  return result.postbacks;
}

export function watchScheduleDomain(transport: DomainTransport, refresh: () => void, fail: (cause: unknown) => void, projectId?: string) {
  if (!scheduleScope(transport, projectId)) {
    refresh();
    return () => {};
  }
  let subscription: DomainSubscriptionHandle | undefined;
  let generation = 0;
  let disposed = false;
  async function connect() {
    const epoch = ++generation;
    const current = () => !disposed && generation === epoch;
    void subscription?.dispose();
    if (transport.getConnectionState().phase !== "connected") return;
    const scope = scheduleScope(transport, projectId);
    if (!scope) return refresh();
    const method = scope.kind === "host" ? methods.hostWatch.method : methods.watch.method;
    try {
      const next = await transport.watch<{}, ScheduleVersion>({
        domain, method, scope, params: {},
        onDelta: () => { if (current()) refresh(); },
        onInvalidate: event => {
          if (!current()) return;
          if (event.reason === "SEQ_GAP" || event.reason === "STALE_GENERATION") void connect();
          else fail(new Error(event.reason));
        },
      });
      if (!current()) return void next.dispose();
      subscription = next;
      refresh();
    } catch (error) { if (current()) fail(error); }
  }
  const stop = transport.onConnectionStateChange(() => void connect());
  void connect();
  return () => { disposed = true; stop(); void subscription?.dispose(); };
}

type PendingWrite = { commandId: string; method: string; scope: DomainScope; taskId?: string };
const pending = new WeakMap<DomainTransport, Map<string, PendingWrite>>();

export async function writeSchedule(
  transport: DomainTransport, scope: DomainScope | undefined, operation: "create" | "update" | "control" | "markRead",
  params: Record<string, unknown>,
) {
  if (!scope) throw new Error("Schedule project unavailable");
  const method = scope.kind === "project" ? methods[operation].method
    : operation === "create" ? methods.globalCreate.method
    : operation === "update" ? methods.globalUpdate.method
    : operation === "markRead" ? methods.globalMarkRead.method : methods.globalControl.method;
  const taskId = typeof params.taskId === "string" ? params.taskId : undefined;
  const state = transport.getConnectionState();
  const key = JSON.stringify([state.hostId, scope, taskId, operation === "markRead"]);
  const unresolved = pending.get(transport) ?? new Map<string, PendingWrite>();
  pending.set(transport, unresolved);
  const prior = unresolved.get(key);
  const commandId = prior?.commandId ?? crypto.randomUUID().toLowerCase();
  const binding = prior ?? { scope, method, commandId, taskId };
  let reply: ScheduleReceipt | undefined;
  if (!prior) {
    try {
      reply = await transport.mutate<typeof params, ScheduleReceipt>({ domain, method, scope, commandId, params });
    } catch (cause) {
      const failure = cause as {notDispatched?:boolean; submissionUnknown?:boolean};
      if (unsupportedScheduleMethod(cause) || failure?.notDispatched || failure?.submissionUnknown === false) throw cause;
      unresolved.set(key, binding);
    }
  }
  if (!reply && transport.getConnectionState().hostId === state.hostId) {
    const receipt = await transport.receipt<ScheduleReceipt>({
      scope: binding.scope, commandId, expectedDomain: domain, expectedMethod: binding.method,
      ...(taskId ? { expectedTarget: "schedule:" + taskId } : {}),
    }).catch(() => undefined);
    if (receipt?.commandId === commandId && !receipt.submissionUnknown) {
      if (receipt.admissionState === "accepted") reply = receipt.result;
      if (receipt.admissionState === "rejected" && receipt.error?.noMutation) {
        unresolved.delete(key);
        throw new Error(receipt.error.message);
      }
    }
  }
  if (!reply || (taskId && reply.taskId !== taskId)) {
    unresolved.set(key, binding);
    throw new Error("Schedule submission unknown");
  }
  unresolved.delete(key);
  if (reply.status !== "completed") throw new Error(reply.error ?? "Schedule rejected");
  if (prior) throw new Error("Previous schedule command confirmed. Refresh before continuing.");
  return reply;
}

export function controlSchedule(transport: DomainTransport, task: NormalizedScheduleTask,
  action: string, expectedRunId?: string, safeUndo = false, projects?: readonly ScheduleProjectRef[]) {
  return writeSchedule(transport, scheduleScope(transport, taskProjectId(transport, task, projects)), "control", {
    taskId: task.id, expectedRevision: task.revision, action, expectedRunId: expectedRunId ?? null, safeUndo,
  } satisfies ScheduleControl);
}

export function markScheduleRead(transport: DomainTransport, projectId: string | undefined, taskId: string, upToProgressSeq: number) {
  return writeSchedule(transport, scheduleScope(transport, projectId), "markRead", { taskId, upToProgressSeq });
}

export function saveSchedule(transport: DomainTransport,
  values: import("./ScheduledTaskModal").ScheduledTaskSubmitValues, base?: NormalizedScheduleTask) {
  const scope = scheduleScope(transport, base?.projectId ?? values.projectId);
  const { title, objective, schedule, workspacePreference, workspaceBaseRef } = values;
  return writeSchedule(transport, scope, base ? "update" : "create", {
    title, objective, schedule: schedule ?? null, workspacePreference, workspaceBaseRef,
    ...(base ? { taskId: base.id, expectedRevision: base.revision } : {}),
  });
}

import { effectiveTaskStatus as resolveEffectiveTaskStatus, normalizeTaskRunStatus, sortTasksByRecentActivity } from "../../../client-ts/src/task-center-filter/index.ts";
import { hasSchedules, scheduleApi, scheduleOutcome, scheduleRow, scheduleTitle, submitSchedule } from "./hostSchedules";
export { watchSchedules } from "./hostSchedules";
import { isOlderManagementHost } from "../../shared/managementHost";
import { taskRunsPage } from "./details";
import type {
  ScheduleRunRecord,
  WorkbenchManagedTask,
  WorkbenchManagedTaskRun,
} from "../../../client-ts/generated/host-protocol";
import {
  buildScheduleV2FromForm,
  taskBinding,
  rememberTaskBinding,
  taskUpdateFields,
  type TaskBinding,
  type TaskScheduleFields,
} from "./schedule";
import type { SettingsLocale, TaskRunStatus } from "../../components/settings-kit/types";
import type { HostThreadResolution, ShellHostAdapter } from "../chat/types";

export type NativeTaskRunItem = Pick<
  WorkbenchManagedTaskRun,
  "objective" | "workers" | "goalId" | "acceptedSchedule"
> & {
  usage?: WorkbenchManagedTaskRun["usage"];
  id: string;
  status: TaskRunStatus;
  scheduledAt: number;
  startedAt?: number | null;
  completedAt?: number | null;
  threadId?: string | null;
  reason?: string | null;
  trigger?: "schedule" | "manual";
  turnsStarted?: number;
  tokensUsed?: number;
};

export type NativeTaskScheduleV2 = {
  version: number;
  overlap: "skip";
  misfire: { kind: "coalesce" } | { kind: "skip"; maxLatenessSeconds: number };
  rule:
    | { kind: "once"; at: number }
    | { kind: "interval"; anchorAt: number; intervalSeconds: number }
    | {
        kind: "calendar";
        frequency: "daily" | "weekly" | "monthly";
        interval: number;
        localTime: string;
        timeZone: string;
        weekdays?: number[];
        monthDays?: (number | "last")[];
        anchorDate?: string | null;
      };
};

export type NativeTaskRecord = Pick<
  WorkbenchManagedTask,
  "model" | "parameters" | "threadId" | "sourceThreadId" | "lastTriggerDecision"
> & {
  sourceId?: string;
  scheduleTitle?: string;
  tokensUsed?: number;
  tokenBudget?: number;
  remainingBudget?: number;
  importBlocked?: boolean;
  deleteRequested?: boolean;
  objectiveTruncated?: boolean;
  mode?: WorkbenchManagedTask["mode"];
  hasUnsettledWork?: boolean;
  pendingQuestions?: number;
  channelSequence?: number;

  id: string;
  projectId: string;
  executionProjectId?: string;
  projectName?: string;
  scope: "independent" | "project";
  objective: string;
  paused: boolean;
  enabled: boolean;
  cancelled: boolean;
  revision: number;
  runCount: number;
  delivery?: "thread" | "newThread";
  nextRunAt?: number | null;
  scheduleV2?: NativeTaskScheduleV2 | null;
  latestRun?: NativeTaskRunItem | null;
  activeRun?: NativeTaskRunItem | null;
  runs?: NativeTaskRunItem[];
};

export type NativeTaskProjectRef = {
  alias?: { projectId: string; sourceId: string };
  projectId: string;
  name: string;
  projectless?: boolean;
  scheduleActivationSuppressed?: boolean;
};

export type TaskFormValues = TaskScheduleFields &
  TaskBinding & {
    objective: string;

    projectId: string;
    cwd: string;
    delivery: "thread" | "newThread";
  };

export type NativeTaskRunJumpOutcome =
  | {
      outcome: "navigated";
      projectId: string;
      serviceGeneration: string;
      threadId: string;
    }
  | { outcome: "inspector_only"; reason: string; run?: NativeTaskRunItem }
  | { outcome: "rejected_stale"; reason: string }
  | { outcome: "rpc_error"; error: string };

export function normalizeRunStatus(raw: unknown): TaskRunStatus {
  return normalizeTaskRunStatus(raw);
}

export function effectiveTaskStatus(task: NativeTaskRecord): TaskRunStatus {
  return resolveEffectiveTaskStatus(task);
}

export function formatScheduleSummary(
  task: Pick<NativeTaskRecord, "scheduleV2" | "nextRunAt">,
  locale: SettingsLocale,
): string {
  const zh = locale === "zh-CN";
  const rule = task.scheduleV2?.rule;
  if (!rule) {
    return zh ? "按需执行" : "On demand";
  }
  if (rule.kind === "calendar") {
    const unit = { daily: "天", weekly: "周", monthly: "月" }[rule.frequency];
    const period = zh
      ? `每${rule.interval > 1 ? rule.interval : ""}${unit}`
      : rule.interval > 1
        ? `Every ${rule.interval} ${{ daily: "days", weekly: "weeks", monthly: "months" }[rule.frequency]}`
        : { daily: "Daily", weekly: "Weekly", monthly: "Monthly" }[rule.frequency];
    const days =
      rule.frequency === "weekly"
        ? rule.weekdays?.map(
            (day) =>
              (zh
                ? ["一", "二", "三", "四", "五", "六", "日"]
                : ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"])[day - 1],
          )
        : rule.monthDays?.map((day) => (day === "last" && zh ? "月末" : day));
    const when = days?.length ? ` (${days.join(", ")})` : "";
    return `${period}${when}${zh ? " " : " at "}${rule.localTime} · ${rule.timeZone}`;
  }
  if (rule.kind === "interval") {
    const mins = Math.max(1, Math.round(rule.intervalSeconds / 60));
    return zh ? `每 ${mins} 分钟` : `Every ${mins} min`;
  }
  const date = new Date(rule.at * 1000);
  const label = Number.isFinite(date.getTime()) ? date.toLocaleString() : String(rule.at);
  return zh ? `单次 · ${label}` : `Once · ${label}`;
}

export function formatTimestampShort(
  seconds: number | null | undefined,
  locale: SettingsLocale,
): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    return locale === "zh-CN" ? "—" : "—";
  }
  const d = new Date(seconds * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function normalizeRunRow(raw: Record<string, unknown>): NativeTaskRunItem {
  const usage =
    raw.usage && typeof raw.usage === "object"
      ? (raw.usage as { turnsStarted?: unknown; tokensUsed?: unknown })
      : undefined;
  return {
    id: String(raw.id ?? ""),
    status: normalizeRunStatus(raw.status),
    usage: usage as NativeTaskRunItem["usage"],
    workers: Array.isArray(raw.workers) ? raw.workers : undefined,
    goalId: typeof raw.goalId === "string" ? raw.goalId : null,
    objective: typeof raw.objective === "string" ? raw.objective : null,
    acceptedSchedule: raw.acceptedSchedule as NativeTaskRunItem["acceptedSchedule"],
    scheduledAt: typeof raw.scheduledAt === "number" ? raw.scheduledAt : 0,
    startedAt: typeof raw.startedAt === "number" ? raw.startedAt : null,
    completedAt: typeof raw.completedAt === "number" ? raw.completedAt : null,
    threadId: typeof raw.threadId === "string" ? raw.threadId : null,
    reason:
      typeof raw.reason === "string"
        ? raw.reason
        : typeof raw.reasonPreview === "string"
          ? raw.reasonPreview
          : null,
    trigger: raw.trigger === "manual" ? "manual" : "schedule",
    turnsStarted: typeof usage?.turnsStarted === "number" ? usage.turnsStarted : undefined,
    tokensUsed: typeof usage?.tokensUsed === "number" ? usage.tokensUsed : undefined,
  };
}

export function normalizeTaskRow(
  raw: Record<string, unknown>,
  fallbackProjectId: string,
  fallbackProjectName?: string,
): NativeTaskRecord {
  const projectId = typeof raw.projectId === "string" ? raw.projectId : fallbackProjectId;
  const objective =
    typeof raw.objective === "string"
      ? raw.objective
      : typeof raw.objectivePreview === "string"
        ? raw.objectivePreview
        : String(raw.id ?? "");
  const paused = raw.paused === true;
  const enabled = raw.enabled === undefined ? !paused : raw.enabled === true;
  const latestRunRaw =
    raw.latestRun && typeof raw.latestRun === "object"
      ? normalizeRunRow(raw.latestRun as Record<string, unknown>)
      : null;
  const activeRunRaw =
    raw.activeRun && typeof raw.activeRun === "object"
      ? normalizeRunRow(raw.activeRun as Record<string, unknown>)
      : null;
  const runsRaw = Array.isArray(raw.runs)
    ? raw.runs
        .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object"))
        .map(normalizeRunRow)
    : undefined;
  return {
    id: String(raw.id ?? ""),
    projectId,
    mode: raw.mode as NativeTaskRecord["mode"],
    model: raw.model as NativeTaskRecord["model"],
    parameters: raw.parameters as NativeTaskRecord["parameters"],
    threadId: typeof raw.threadId === "string" ? raw.threadId : null,
    sourceThreadId: typeof raw.sourceThreadId === "string" ? raw.sourceThreadId : null,
    objectiveTruncated: raw.objectiveTruncated === true,
    lastTriggerDecision: raw.lastTriggerDecision as NativeTaskRecord["lastTriggerDecision"],
    hasUnsettledWork: typeof raw.hasUnsettledWork === "boolean" ? raw.hasUnsettledWork : undefined,
    pendingQuestions: typeof raw.pendingQuestions === "number" ? raw.pendingQuestions : undefined,
    channelSequence: typeof raw.channelSequence === "number" ? raw.channelSequence : undefined,
    executionProjectId:
      typeof raw.executionProjectId === "string" ? raw.executionProjectId : undefined,
    projectName: typeof raw.projectName === "string" ? raw.projectName : fallbackProjectName,
    scope: raw.scope === "independent" ? "independent" : "project",
    objective,
    paused,
    enabled,
    cancelled: raw.cancelled === true,
    revision: typeof raw.revision === "number" ? raw.revision : 0,
    runCount: typeof raw.runCount === "number" ? raw.runCount : (runsRaw?.length ?? 0),
    delivery: raw.delivery === "newThread" ? "newThread" : "thread",
    nextRunAt: typeof raw.nextRunAt === "number" ? raw.nextRunAt : null,
    scheduleV2:
      raw.scheduleV2 && typeof raw.scheduleV2 === "object"
        ? (raw.scheduleV2 as NativeTaskScheduleV2)
        : null,
    latestRun: latestRunRaw ?? runsRaw?.at(-1) ?? null,
    activeRun: activeRunRaw,
    runs: runsRaw,
  };
}

export async function loadNativeTasksCatalog(params: {
  host: ShellHostAdapter;
  projects: readonly NativeTaskProjectRef[];
  viewEpoch: number;
  explicit?: boolean;
  limit?: number;
}): Promise<{ tasks: NativeTaskRecord[]; errors: string[]; partial: boolean; hasMore: boolean }> {
  if (hasSchedules(params.host)) {
    const result = await scheduleApi(params.host).call("schedules.list", {});
    return {
      tasks: result.tasks.map(row => scheduleRow(row, params.projects)),
      errors: result.warnings.map(w => w.projectId + " · " + w.reason),
      partial: result.warnings.length > 0,
      hasMore: false,
    };
  }
  const workbenchRead = params.host.workbenchRead;
  if (!workbenchRead) {
    return { tasks: [], errors: ["Host read unavailable"], partial: true, hasMore: false };
  }
  const byKey = new Map<string, NativeTaskRecord>();
  let partial = false,
    hasMore = false;
  const errors: string[] = [];
  const operation = params.explicit ? "list" : "observe";

  const targets = params.projects.length > 0 ? params.projects : [{ projectId: "", name: "" }];

  const reads = await Promise.allSettled(
    targets.map(async (project) => {
      const requestId = crypto.randomUUID();
      const res = await workbenchRead<{
        data?: Array<Record<string, unknown>>;
        errors?: Array<{ message?: string; projectName?: string }>;
        hasMore?: boolean;
        owners?: Array<{ status?: string; coverage?: { kind?: string } }>;
      }>("tasks.read", {
        operation,
        ...(project.projectId
          ? {
              projectId: project.alias?.projectId ?? project.projectId,
              sourceId: project.alias?.sourceId,
            }
          : {}),
        limit: params.limit ?? 100,
        requestId,
        viewEpoch: params.viewEpoch,
      });
      const result = res as typeof res & { requestId?: string; viewEpoch?: number };
      if (
        !Array.isArray(result?.data) ||
        (result.requestId !== undefined && result.requestId !== requestId) ||
        (result.viewEpoch !== undefined && result.viewEpoch !== params.viewEpoch)
      )
        throw Error("Invalid task catalog response");
      return { project, res };
    }),
  );

  for (const settled of reads) {
    if (settled.status === "rejected") {
      errors.push(
        settled.reason instanceof Error ? settled.reason.message : String(settled.reason),
      );
      continue;
    }
    const { project, res } = settled.value;
    hasMore ||= res.hasMore === true;
    if (
      res?.hasMore ||
      res?.owners?.some((owner) => owner.status !== "ready" || owner.coverage?.kind !== "complete")
    )
      partial = true;
    if (Array.isArray(res?.errors)) {
      for (const err of res.errors) {
        if (err?.message) {
          errors.push(err.projectName ? `${err.projectName}: ${err.message}` : err.message);
        }
      }
    }
    if (Array.isArray(res?.data)) {
      for (const raw of res.data) {
        if (!raw || typeof raw !== "object" || typeof raw.id !== "string") continue;
        const normalized = normalizeTaskRow(raw, project.projectId, project.name);
        normalized.sourceId = project.alias?.sourceId;
        byKey.set(
          JSON.stringify([
            normalized.sourceId,
            normalized.executionProjectId ?? normalized.projectId,
            normalized.id,
          ]),
          normalized,
        );
      }
    }
  }

  return {
    tasks: sortTasksByRecentActivity(Array.from(byKey.values())),
    errors,
    hasMore,
    partial: partial || errors.length > 0,
  };
}

export async function loadNativeTaskRuns(params: {
  host: ShellHostAdapter;
  task: NativeTaskRecord;
}): Promise<NativeTaskRunItem[]> {
  if (!params.host.workbenchRead) {
    return params.task.runs ?? (params.task.latestRun ? [params.task.latestRun] : []);
  }
  return (await taskRunsPage(params.host, params.task)).data;
}

export type NativeTaskWriteOperation =
  "taskCreate" | "taskUpdate" | "taskPause" | "taskResume" | "taskRunNow" | "taskDelete";

export type ResolvedNativeTaskWriteCapabilities = {
  canCreate: boolean;
  canUpdate: boolean;
  canPause: boolean;
  canResume: boolean;
  canRunNow: boolean;
  canDelete: boolean;
  canWriteAny: boolean;
};

export type PendingTaskCreateSubmission = {
  hostKey: string;
  schedule?: boolean;
  projectId: string;
  requestId: string;
  objective: string;
  checking: boolean;
  stillPending: boolean;
  noticeDismissed: boolean;
  checkSeq: number;
};

const creating = new Set<string>();
const pendingTaskCreatesByHost = new Map<string, PendingTaskCreateSubmission>();
const pendingTaskCreateListeners = new Set<() => void>();

function notifyPendingTaskCreateListeners(): void {
  for (const listener of pendingTaskCreateListeners) {
    try {
      listener();
    } catch {
      // 单个观察者异常不得阻断其他订阅方同步锁态。
    }
  }
}

/**
 * 按 Host ID + 主体（principal）计算跨页面与重连稳定的未决提交锁归属键：
 * - 往返 Tasks <-> Chat 或同一 Host 重连均保留原单锁；
 * - 切换到不同 Host 或不同主体时自动隔离。
 */
export function resolvePendingTaskCreateHostKey(host: ShellHostAdapter): string {
  const auth = host.authority?.();
  return `${auth?.hostId || "unknown-host"}\0${auth?.principal || "unknown-principal"}`;
}

export function getPendingTaskCreate(host: ShellHostAdapter): PendingTaskCreateSubmission | null {
  return pendingTaskCreatesByHost.get(resolvePendingTaskCreateHostKey(host)) ?? null;
}

type CreateEntry = Pick<PendingTaskCreateSubmission, "projectId" | "requestId" | "objective" | "schedule">;

export function setPendingTaskCreate(host: ShellHostAdapter, entry: CreateEntry) {
  return rememberPendingCreate(resolvePendingTaskCreateHostKey(host), entry);
}

// Capture ownership before dispatch. The view or connection may change before the reply.
export function beginScheduleCreate(host: ShellHostAdapter, entry: CreateEntry) {
  const owner = resolvePendingTaskCreateHostKey(host);
  if (creating.has(owner) || pendingTaskCreatesByHost.has(owner)) {
    throw Error("Check the pending creation receipt before creating another task");
  }
  creating.add(owner);
  return (unknown: boolean) => {
    if (unknown) rememberPendingCreate(owner, { ...entry, schedule: true });
    creating.delete(owner);
  };
}

function rememberPendingCreate(hostKey: string, entry: CreateEntry): PendingTaskCreateSubmission {
  const next: PendingTaskCreateSubmission = {
    hostKey,
    ...(entry.schedule ? { schedule: true } : {}),
    projectId: entry.projectId,
    requestId: entry.requestId,
    objective: entry.objective,
    checking: false,
    stillPending: false,
    noticeDismissed: false,
    checkSeq: 0,
  };
  pendingTaskCreatesByHost.set(hostKey, next);
  notifyPendingTaskCreateListeners();
  return next;
}

/**
 * “隐藏提示”仅隐藏界面横幅，绝不解除底层 `(projectId, requestId)` 未决提交锁。
 */
export function dismissPendingTaskCreateNotice(host: ShellHostAdapter): void {
  const hostKey = resolvePendingTaskCreateHostKey(host);
  const current = pendingTaskCreatesByHost.get(hostKey);
  if (!current || current.noticeDismissed) return;
  pendingTaskCreatesByHost.set(hostKey, { ...current, noticeDismissed: true });
  notifyPendingTaskCreateListeners();
}

export function reopenPendingTaskCreateNotice(host: ShellHostAdapter): void {
  const hostKey = resolvePendingTaskCreateHostKey(host);
  const current = pendingTaskCreatesByHost.get(hostKey);
  if (!current || !current.noticeDismissed) return;
  pendingTaskCreatesByHost.set(hostKey, { ...current, noticeDismissed: false });
  notifyPendingTaskCreateListeners();
}

export function subscribePendingTaskCreate(listener: () => void): () => void {
  pendingTaskCreateListeners.add(listener);
  return () => {
    pendingTaskCreateListeners.delete(listener);
  };
}

/** 仅限单元测试隔离清理使用，UI 路径绝不调用。 */
export function resetPendingTaskCreateStoreForTests(host?: ShellHostAdapter): void {
  if (host) {
    pendingTaskCreatesByHost.delete(resolvePendingTaskCreateHostKey(host));
  } else {
    pendingTaskCreatesByHost.clear();
  }
  notifyPendingTaskCreateListeners();
}

/**
 * 按 Host 真实权限边界解析 Tasks 写能力（fail-closed）：
 * - 普通父连接（无 scopedSettingsCapabilities）：要求 manage 能力及对应 wire 方法；
 *   其中 taskCreate 同时要求 desktop.command 与 manage.command，taskRunNow 按 Host 契约另需 submit（canSend）；
 * - 显式限域表（scopedSettingsCapabilities 存在）：当前 Host 限域 Settings 表不含任何任务写项，
 *   除显式授权 manage.command.<op> 外一律收敛为只读（不接受虚构别名 desktop.command.manage.taskCreate）。
 */
export function resolveNativeTaskWriteCapabilities(
  host: ShellHostAdapter,
  readOnly?: boolean,
): ResolvedNativeTaskWriteCapabilities {
  const denied: ResolvedNativeTaskWriteCapabilities = {
    canCreate: false,
    canUpdate: false,
    canPause: false,
    canResume: false,
    canRunNow: false,
    canDelete: false,
    canWriteAny: false,
  };
  if (readOnly) return denied;
  const caps = host.authority?.()?.capabilities;
  if (!caps) return denied;
  if (caps.canManage === false && caps.canManageSurface === false) return denied;
  if (hasSchedules(host)) {
    if (!caps.canManage || caps.scopedSettingsCapabilities || !host.schedules) return denied;
    const allowed = (op: string) => caps.writeMethods!.includes("schedules." + op);
    const ops = {
      canCreate: allowed("create"),
      canUpdate: allowed("edit"),
      canPause: allowed("pause"),
      canResume: allowed("resume"),
      canRunNow: allowed("runNow") && caps.canSend,
      canDelete: allowed("delete"),
    };
    return { ...ops, canWriteAny: Object.values(ops).some(Boolean) };
  }
  if (isOlderManagementHost(caps)) return denied;

  const writeMethods = caps.writeMethods ? new Set(caps.writeMethods) : null;
  const hasMethod = (method: string) => (writeMethods ? writeMethods.has(method) : true);
  const scopedOps = caps.scopedSettingsCapabilities
    ? new Set(caps.scopedSettingsCapabilities.writableOps)
    : null;

  const canManageOp = (op: Exclude<NativeTaskWriteOperation, "taskCreate">) =>
    hasMethod("manage.command") && (!scopedOps || scopedOps.has(`manage.command.${op}`));
  const canCreate =
    hasMethod("desktop.command") &&
    hasMethod("manage.command") &&
    (!scopedOps || scopedOps.has("manage.command.taskCreate"));
  const canUpdate = canManageOp("taskUpdate");
  const canPause = canManageOp("taskPause");
  const canResume = canManageOp("taskResume");
  // core/host/src/workbench_route.rs:34-65 & gateway/session.rs:1652-1657: taskRunNow 除 manage 外另需 submit。
  const canRunNow = canManageOp("taskRunNow") && caps.canSend === true;
  const canDelete = canManageOp("taskDelete");

  return {
    canCreate,
    canUpdate,
    canPause,
    canResume,
    canRunNow,
    canDelete,
    canWriteAny: canCreate || canUpdate || canPause || canResume || canRunNow || canDelete,
  };
}

export function canWriteNativeTasks(
  host: ShellHostAdapter,
  readOnly?: boolean,
  operation?: NativeTaskWriteOperation,
): boolean {
  const caps = resolveNativeTaskWriteCapabilities(host, readOnly);
  if (!operation) return caps.canWriteAny;
  switch (operation) {
    case "taskCreate":
      return caps.canCreate;
    case "taskUpdate":
      return caps.canUpdate;
    case "taskPause":
      return caps.canPause;
    case "taskResume":
      return caps.canResume;
    case "taskRunNow":
      return caps.canRunNow;
    case "taskDelete":
      return caps.canDelete;
  }
}

export async function createNativeTask(params: {
  alias?: NativeTaskProjectRef["alias"];
  host: ShellHostAdapter;
  values: TaskFormValues;
  readOnly?: boolean;
  pendingLock?: PendingTaskCreateSubmission | null;
  generateUuid?: () => string;
}): Promise<
  | { status: "accepted"; taskId?: string; projectId: string }
  | { status: "unknown"; commandId: string; projectId: string }
  | { status: "rejected"; error: string }
  | { status: "blocked"; reason: string }
> {
  const owner = resolvePendingTaskCreateHostKey(params.host);
  if (creating.has(owner) || params.pendingLock || getPendingTaskCreate(params.host)) {
    return {
      status: "blocked",
      reason: "Pending unconfirmed task creation; check receipt before creating another task",
    };
  }
  if (!canWriteNativeTasks(params.host, params.readOnly, "taskCreate")) {
    return { status: "blocked", reason: "Read-only session or taskCreate unavailable" };
  }
  if (!hasSchedules(params.host) && !params.host.workbenchWrite) {
    return { status: "blocked", reason: "Host write unavailable" };
  }
  const commandId = (params.generateUuid ?? (() => crypto.randomUUID()))();
  const identity = params.host.connectionIdentity?.();

  let targetProjectId = params.alias?.projectId ?? params.values.projectId;
  let cwd = params.values.cwd.trim();

  creating.add(owner);
  try {
    if (!params.values.objective.trim()) throw Error("Missing objective");
    const scheduleV2 = buildScheduleV2FromForm(params.values);
    if (hasSchedules(params.host)) {
      const objective = params.values.objective.trim();
      const projectId = params.values.projectId;
      const global = projectId === "__independent__";
      if (!projectId) throw Error("Missing project");
      const result = await submitSchedule(params.host, "create", commandId, api =>
        api.call("schedules.create", {
          requestId: commandId, expectedRevision: 0, objective,
          title: scheduleTitle(objective), schedule: scheduleV2,
          ...(global ? { scopeKind: "global_internal" } : { scopeKind: "project", projectId }),
        }));
      if (result.status === "unknown")
        setPendingTaskCreate(params.host, { projectId, requestId: commandId, objective, schedule: true });
      return result.status === "rejected" ? result : { ...result, projectId };
    }
    const binding = taskBinding(params.values);
    if (!targetProjectId || targetProjectId === "__independent__") {
      if (params.host.workbenchRead) {
        const scratch = await params.host.workbenchRead<{ projectId?: string; cwd?: string }>(
          "desktop.command",
          {
            command: "projectless",
            request: { operation: "scratch" },
          },
        );
        if (scratch?.projectId) targetProjectId = scratch.projectId;
        if (!cwd && scratch?.cwd) {
          cwd = `${scratch.cwd}/task-${commandId.slice(0, 8)}`;
        }
      }
    }
    if (!targetProjectId || targetProjectId === "__independent__") {
      return { status: "rejected", error: "No target workspace available for scheduled task" };
    }
    const res = await params.host.workbenchWrite!<{ id?: string }>(
      "desktop.command",
      {
        command: "manage",
        ...(params.alias ? { sourceId: params.alias.sourceId } : {}),
        request: {
          projectId: targetProjectId,
          operation: "taskCreate",
          requestId: commandId,
          mode: "scheduled",
          objective: params.values.objective.trim(),
          scheduleV2,
          ...binding,
          interactionMode: "interactive",
          delivery: params.values.delivery,
          ...(cwd ? { cwd } : {}),
        },
      },
      { commandId, expectedConnectionId: identity?.connectionId },
    );
    if (res.submissionUnknown) {
      setPendingTaskCreate(params.host, {
        projectId: targetProjectId,
        requestId: commandId,
        objective: params.values.objective.trim(),
      });
      return { status: "unknown", commandId, projectId: targetProjectId };
    }
    if (identity?.connectionId === params.host.connectionIdentity?.()?.connectionId)
      rememberTaskBinding(params.host, params.values);
    return { status: "accepted", taskId: res.receipt?.id, projectId: targetProjectId };
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      (error as { submissionUnknown?: unknown }).submissionUnknown === true
    ) {
      setPendingTaskCreate(params.host, {
        projectId: targetProjectId,
        requestId: commandId,
        objective: params.values.objective.trim(),
      });
      return { status: "unknown", commandId, projectId: targetProjectId };
    }
    return {
      status: "rejected",
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    creating.delete(owner);
  }
}

/**
 * 对跨页面持久锁执行带 `(hostKey, projectId, requestId, checkSeq)` 身份守卫的回执核对：
 * - 迟到或归属不匹配的响应绝不清除或覆盖当前锁；
 * - 仅匹配原单的权威终态（accepted / rejected）才释放锁；
 * - stillUnknown 时保留原单锁。
 */
export async function checkPendingTaskCreateReceipt(
  host: ShellHostAdapter,
): Promise<
  | { status: "accepted"; taskId: string }
  | { status: "rejected"; error: string }
  | { status: "stillUnknown" }
  | { status: "stale" }
  | { status: "noop" }
> {
  const hostKey = resolvePendingTaskCreateHostKey(host);
  const current = pendingTaskCreatesByHost.get(hostKey);
  if (!current || current.checking) return { status: "noop" };

  const expectedProjectId = current.projectId;
  const expectedRequestId = current.requestId;
  const expectedCheckSeq = current.checkSeq + 1;
  pendingTaskCreatesByHost.set(hostKey, {
    ...current,
    checking: true,
    checkSeq: expectedCheckSeq,
  });
  notifyPendingTaskCreateListeners();

  const connection = host.connectionIdentity?.()?.connectionId;
  const result = await reconcilePendingTaskCreate({
    host,
    pending: current,
  });

  const live = pendingTaskCreatesByHost.get(hostKey);
  if (
    !live ||
    live.hostKey !== hostKey ||
    live.projectId !== expectedProjectId ||
    live.requestId !== expectedRequestId ||
    live.checkSeq !== expectedCheckSeq
  ) {
    return { status: "stale" };
  }

  const sameOwner = resolvePendingTaskCreateHostKey(host) === hostKey &&
    connection === host.connectionIdentity?.()?.connectionId;
  if (sameOwner && (result.status === "accepted" || result.status === "rejected")) {
    pendingTaskCreatesByHost.delete(hostKey);
    notifyPendingTaskCreateListeners();
    return result;
  }
  pendingTaskCreatesByHost.set(hostKey, {
    ...live,
    checking: false,
    stillPending: true,
  });
  notifyPendingTaskCreateListeners();
  return { status: "stillUnknown" };
}

/**
 * 经 `tasks.read` (`operation: "receipt"`) 核对未确认的 `taskCreate` 原单回执
 *（对齐 `schemas/areal-host-protocol-v1.json:37375-37407` 与 `core/host/src/task_catalog.rs:1126-1145`）。
 */
export async function reconcilePendingTaskCreate(params: {
  host: ShellHostAdapter;
  pending: Pick<PendingTaskCreateSubmission, "projectId" | "requestId" | "schedule">;
}): Promise<
  | { status: "accepted"; taskId: string }
  | { status: "rejected"; error: string }
  | { status: "stillUnknown" }
> {
  if (params.pending.schedule) {
    try {
      return scheduleOutcome(await scheduleApi(params.host).call("schedules.receipt", {
        method: "create", requestId: params.pending.requestId,
      }));
    } catch {
      return { status: "stillUnknown" };
    }
  }
  if (!params.host.workbenchRead) return { status: "stillUnknown" };
  try {
    const res = await params.host.workbenchRead<{
      requestId?: unknown;
      submissionUnknown?: unknown;
      receipt?: Record<string, unknown>;
    }>("tasks.read", {
      operation: "receipt",
      projectId: params.pending.projectId,
      requestId: params.pending.requestId,
    });
    if (!res || res.requestId !== params.pending.requestId) {
      return { status: "stillUnknown" };
    }
    if (res.submissionUnknown === false) {
      const id = typeof res.receipt?.id === "string" ? res.receipt.id.trim() : "";
      if (id) return { status: "accepted", taskId: id };
      return { status: "stillUnknown" };
    }
    return { status: "stillUnknown" };
  } catch (error) {
    const failure = error as {
      rpcError?: boolean;
      submissionUnknown?: boolean;
      rpcMessage?: string;
      message?: string;
    };
    if (failure?.rpcError === true && failure.submissionUnknown === false) {
      return {
        status: "rejected",
        error: failure.rpcMessage || failure.message || "Task creation rejected by Host",
      };
    }
    return { status: "stillUnknown" };
  }
}

export async function mutateNativeTask(params: {
  host: ShellHostAdapter;
  task: NativeTaskRecord;
  operation: "taskPause" | "taskResume" | "taskRunNow" | "taskDelete" | "taskUpdate";
  patch?: Partial<TaskFormValues>;
  readOnly?: boolean;
  generateUuid?: () => string;
}): Promise<
  | { status: "accepted"; receipt?: Record<string, unknown> }
  | { status: "unknown"; commandId: string }
  | { status: "rejected"; error: string }
  | { status: "blocked"; reason: string }
> {
  if (!canWriteNativeTasks(params.host, params.readOnly, params.operation)) {
    return { status: "blocked", reason: `Read-only session or ${params.operation} unavailable` };
  }
  if (!hasSchedules(params.host) && !params.host.workbenchWrite) {
    return { status: "blocked", reason: "Host write unavailable" };
  }
  const commandId = (params.generateUuid ?? (() => crypto.randomUUID()))();
  const identity = params.host.connectionIdentity?.();

  if (params.task.scheduleTitle !== undefined || hasSchedules(params.host)) {
    const { task, host } = params;
    if (task.scheduleTitle === undefined || !hasSchedules(host))
      return { status: "blocked", reason: "Refresh tasks" };
    const target = { requestId: commandId, taskId: task.id, expectedRevision: task.revision };
    if (params.operation === "taskUpdate") {
      let changes;
      try {
        changes = taskUpdateFields(task, params.patch ?? {});
      } catch (error) {
        return { status: "blocked", reason: String(error) };
      }
      if (!changes.objective && !changes.scheduleV2) return { status: "blocked", reason: "No changes" };
      const objective = changes.objective ?? task.objective;
      const title = task.scheduleTitle === scheduleTitle(task.objective) ? scheduleTitle(objective) : task.scheduleTitle;
      return submitSchedule(host, "edit", commandId, api => api.call("schedules.edit", {
        ...target, title, objective, ...(changes.scheduleV2 ? { schedule: changes.scheduleV2 } : {}),
      }), task.id);
    }
    const method = { taskPause: "pause", taskResume: "resume", taskDelete: "delete", taskRunNow: "runNow" } as const;
    const op = method[params.operation];
    return submitSchedule(host, op, commandId, api => api.call(`schedules.${op}`, target), task.id);
  }
  const payload: Record<string, unknown> = {
    operation: params.operation,
    projectId: params.task.executionProjectId || params.task.projectId,
    taskId: params.task.id,
    expectedRevision: params.task.revision,
    requestId: commandId,
  };
  let changedBinding: TaskBinding | undefined;
  if (params.task.sourceId) payload.sourceId = params.task.sourceId;
  if (params.operation === "taskUpdate") {
    if (params.task.objectiveTruncated)
      return { status: "blocked", reason: "Load the full task before editing" };
    try {
      const changes = taskUpdateFields(params.task, params.patch ?? {});
      if (!Object.keys(changes).length) return { status: "blocked", reason: "No changes" };
      Object.assign(payload, changes);
      if (changes.model)
        changedBinding = {
          model: changes.model,
          reasoningEffort: changes.parameters?.reasoningEffort,
        };
    } catch (error) {
      return { status: "blocked", reason: error instanceof Error ? error.message : String(error) };
    }
  }

  try {
    const res = await params.host.workbenchWrite!<Record<string, unknown>>(
      "manage.command",
      payload,
      { commandId, expectedConnectionId: identity?.connectionId },
    );
    if (res.submissionUnknown) return { status: "unknown", commandId };
    if (
      changedBinding &&
      identity?.connectionId === params.host.connectionIdentity?.()?.connectionId
    )
      rememberTaskBinding(params.host, changedBinding);
    return { status: "accepted", receipt: res.receipt };
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      (error as { submissionUnknown?: unknown }).submissionUnknown === true
    ) {
      return { status: "unknown", commandId };
    }
    return {
      status: "rejected",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

// Host schedules bind a project and a thread directly. Only legacy runs need a Core lookup.
export async function resolveNativeTaskRunJump(params: {
  host: ShellHostAdapter;
  sourceProjectId: string;
  taskId: string;
  run?: NativeTaskRunItem;
  scheduleRun?: Pick<ScheduleRunRecord, "runId" | "threadId">;
  allocateNavEpoch: () => number;
  getCurrentNavEpoch: () => number;
  isDisposed: () => boolean;
  getLiveServiceGeneration: (projectId: string) => string | null;
  openResolvedThread: (target: {
    projectId: string;
    serviceGeneration: string;
    threadId: string;
    expectedNavEpoch: number;
  }) => Promise<boolean>;
}): Promise<NativeTaskRunJumpOutcome> {
  const startIdentity = params.host.connectionIdentity?.();
  if (params.isDisposed() || !startIdentity) {
    return { outcome: "rpc_error", error: "resolveTaskRunThread unavailable" };
  }
  const expectedNavEpoch = params.allocateNavEpoch();

  let resolution: HostThreadResolution;
  if (params.scheduleRun?.threadId) {
    const serviceGeneration = params.getLiveServiceGeneration(params.sourceProjectId);
    if (!serviceGeneration) return { outcome: "rejected_stale", reason: "service_generation_mismatch" };
    resolution = {
      kind: "coreThread",
      projectId: params.sourceProjectId,
      threadId: params.scheduleRun.threadId,
      serviceGeneration,
    };
  } else {
    if (!params.host.resolveTaskRunThread) {
      return { outcome: "rpc_error", error: "resolveTaskRunThread unavailable" };
    }
    const runId = params.scheduleRun?.runId ?? params.run?.id;
    try {
      resolution = await params.host.resolveTaskRunThread(
        { sourceProjectId: params.sourceProjectId, taskId: params.taskId, ...(runId ? { runId } : {}) },
        startIdentity.connectionId,
      );
    } catch (error) {
      return { outcome: "rpc_error", error: error instanceof Error ? error.message : String(error) };
    }
  }

  const afterIdentity = params.host.connectionIdentity?.();
  if (
    params.isDisposed() ||
    params.getCurrentNavEpoch() !== expectedNavEpoch ||
    !afterIdentity ||
    afterIdentity.connectionId !== startIdentity.connectionId ||
    afterIdentity.generation !== startIdentity.generation
  ) {
    return { outcome: "rejected_stale", reason: "post_await_nav_mismatch" };
  }

  if (resolution.kind === "inspectorOnly") {
    return { outcome: "inspector_only", reason: resolution.reason, run: params.run };
  }

  const liveGen = params.getLiveServiceGeneration(resolution.projectId);
  if (!liveGen || liveGen !== resolution.serviceGeneration) {
    return { outcome: "rejected_stale", reason: "service_generation_mismatch" };
  }

  const committed = await params.openResolvedThread({
    projectId: resolution.projectId,
    serviceGeneration: resolution.serviceGeneration,
    threadId: resolution.threadId,
    expectedNavEpoch,
  });
  if (!committed) {
    return { outcome: "rejected_stale", reason: "aborted_before_commit" };
  }

  return {
    outcome: "navigated",
    projectId: resolution.projectId,
    serviceGeneration: resolution.serviceGeneration,
    threadId: resolution.threadId,
  };
}
export * from "./schedule";
export * from "./details";
export * from "./catalog";
export * from "./submissions";
export * from "./conversation";
export * from "./draft";

import { getSchedule, listSchedules, scheduleDomain, unsupportedScheduleMethod, watchScheduleDomain } from "./scheduleDomain";
import { Storage, signal } from "nsh";
import type {
  ScheduleRecord,
  SchedulesCreateResult,
  SchedulesListResult,
} from "../../../client-ts/generated/host-protocol";
import {
  scheduleRow,
  type NormalizedScheduleTask,
  type ScheduleProjectRef,
  type SchedulesRecoveryNotice,
  type ScheduleWarningRecord,
} from "../../../client-ts/src/schedules/index.ts";
import type { ScheduleApi, ShellHostAdapter } from "../chat/types";
import {
  type NativeTaskProjectRef,
  beginScheduleCreate,
  checkPendingTaskCreateReceipt,
  getPendingTaskCreate,
  resolvePendingTaskCreateHostKey,
  subscribePendingTaskCreate,
} from "./tasksController";
import { connectProjectScheduling } from "./catalog";
import { schedulesCopy } from "./schedulesCopy";

export const RECOVERY_DISMISSAL_STORAGE_KEY = "areal-dismissed-schedules-recovery";

export type ScheduleMutationMethod =
  | "create"
  | "edit"
  | "pause"
  | "resume"
  | "runNow"
  | "delete"
  | "stop";

export type ScheduleMutationOutcome =
  | { status: "completed"; taskId: string; revision?: number; runId?: string }
  | { status: "rejected"; error: string }
  | { status: "unknown"; requestId: string; error: string };

function missingScheduleDomain(host: ShellHostAdapter) {
  const state = host.domainTransport?.getConnectionState();
  if (!state || state.phase !== "connected" || scheduleDomain(host)) return false;
  if ("negotiatedDomains" in state && Array.isArray(state.negotiatedDomains)) return true;
  const caps = host.authority?.()?.capabilities;
  return !host.schedules || !(caps?.writeMethods?.includes("schedules.list") || caps?.readMethods?.includes("schedules.list"));
}

export function hasHostSchedules(host: ShellHostAdapter): boolean {
  if (missingScheduleDomain(host)) return false;
  if (scheduleDomain(host)) return true;
  const caps = host.authority?.()?.capabilities;
  return Boolean(
    host.schedules &&
      (caps?.writeMethods?.includes("schedules.list") ||
        caps?.readMethods?.includes("schedules.list") ||
        caps?.canManage),
  );
}

export function canWriteHostSchedules(host: ShellHostAdapter, readOnly?: boolean): boolean {
  if (readOnly || missingScheduleDomain(host)) return false;
  const state = scheduleDomain(host)?.getConnectionState();
  if (state) return state.nativeParent && !state.readOnly;
  const caps = host.authority?.()?.capabilities;
  if (!host.schedules || !caps?.canManage || caps.scopedSettingsCapabilities) return false;
  if (caps.writeMethods && !caps.writeMethods.includes("schedules.create")) return false;
  return true;
}

export function requireScheduleApi(host: ShellHostAdapter): ScheduleApi {
  if (!host.schedules) {
    throw new Error("Scheduled tasks RPC unavailable on this Host connection");
  }
  return host.schedules;
}

function interpretMutationReply(
  reply: SchedulesCreateResult | undefined,
  expectedTaskId?: string,
): ScheduleMutationOutcome | null {
  if (!reply || typeof reply !== "object") return null;
  if (reply.status === "completed" && typeof reply.taskId === "string" && reply.taskId) {
    if (expectedTaskId && reply.taskId !== expectedTaskId) return null;
    return {
      status: "completed",
      taskId: reply.taskId,
      revision: reply.revision,
      runId: reply.runId,
    };
  }
  if (reply.status === "rejected" || reply.error) {
    return {
      status: "rejected",
      error: reply.error || "Task mutation rejected",
    };
  }
  return null;
}

const upgradeRequired = schedulesCopy("en").upgradeHost;

function errorMessageOf(cause: unknown): string {
  if (unsupportedScheduleMethod(cause)) return upgradeRequired;
  if (cause instanceof Error && cause.message) return cause.message;
  if (typeof cause === "string" && cause) return cause;
  return "Schedule request failed";
}

/**
 * 写操作失效闭环：响应丢失时仅在原连接通过 `schedules.receipt` 查原回执，绝不重发写请求。
 */
export async function submitHostSchedule(
  host: ShellHostAdapter,
  method: ScheduleMutationMethod,
  requestId: string,
  send: (api: ScheduleApi) => Promise<SchedulesCreateResult>,
  expectedTaskId?: string,
): Promise<ScheduleMutationOutcome> {
  const api = requireScheduleApi(host);
  const connectionId = host.connectionIdentity?.()?.connectionId;
  const owner = resolvePendingTaskCreateHostKey(host);
  const sameConnection = () => connectionId === host.connectionIdentity?.()?.connectionId &&
    owner === resolvePendingTaskCreateHostKey(host);

  let reply: SchedulesCreateResult | undefined;
  let primaryError: unknown;
  try {
    reply = await send(api);
  } catch (cause) {
    primaryError = cause;
    if ((cause as { notDispatched?: boolean } | null)?.notDispatched) {
      return { status: "rejected", error: errorMessageOf(cause) };
    }
    if (!sameConnection()) {
      return { status: "unknown", requestId, error: errorMessageOf(cause) };
    }
    try {
      reply = await api.call("schedules.receipt", { method, requestId });
    } catch {
      return { status: "unknown", requestId, error: errorMessageOf(cause) };
    }
  }

  if (!sameConnection()) {
    return { status: "unknown", requestId, error: errorMessageOf(primaryError) };
  }
  const parsed = interpretMutationReply(reply, expectedTaskId);
  if (parsed) return parsed;
  return {
    status: "unknown",
    requestId,
    error: errorMessageOf(primaryError),
  };
}

export function recoveryNoticeKey(notice: SchedulesRecoveryNotice | undefined): string {
  if (!notice) return "";
  return JSON.stringify([notice.backupPath, notice.recoveredAt]);
}

export type SchedulesStoreOptions = {
  host: ShellHostAdapter;
  getProjects: () => readonly ScheduleProjectRef[];
  getNativeProject: (id: string) => NativeTaskProjectRef | undefined;
  initialSelectedTaskId?: string | null;
  currentProjectId?: string;
  staticSnapshot?: {
    tasks: readonly ScheduleRecord[];
    warnings?: readonly ScheduleWarningRecord[];
    recovery?: SchedulesRecoveryNotice;
  };
};

export function createSchedulesStore(options: SchedulesStoreOptions) {
  const domain = options.staticSnapshot ? undefined : scheduleDomain(options.host);
  const projectScope = () => domain?.getConnectionState().nativeParent ? undefined
    : options.currentProjectId ?? options.getProjects()[0]?.id;
  const tasks = signal<NormalizedScheduleTask[]>([]);
  const detail = signal<NormalizedScheduleTask | undefined>(undefined);
  const selectedTaskId = signal<string>(options.initialSelectedTaskId ?? "");
  const warnings = signal<ScheduleWarningRecord[]>([]);
  const recovery = signal<SchedulesRecoveryNotice | undefined>(undefined);
  const dismissedRecoveryKey = signal<string>("");
  const loading = signal<boolean>(!options.staticSnapshot);
  const loaded = signal<boolean>(Boolean(options.staticSnapshot));
  const detailLoading = signal<boolean>(false);
  const failure = signal<string>("");
  const busyTaskId = signal<string>("");
  const resumingProjectId = signal<string>("");
  const pendingCreate = signal(getPendingTaskCreate(options.host));
  const unsubscribeCreate = subscribePendingTaskCreate(() => {
    pendingCreate.set(getPendingTaskCreate(options.host));
  });

  let disposed = false;
  let unsubscribeEvents: (() => void) | undefined;
  let activeSub: { subscriptionId: string; viewEpoch: string; streamSeq: number } | undefined;
  let activeConnectionId: string | undefined;
  let snapshotSeq = 0;
  let detailSeq = 0;
  let earlyEventBeforeSub = false;

  const normalizeAll = (records: readonly ScheduleRecord[]): NormalizedScheduleTask[] => {
    const projects = options.getProjects();
    return records.map((record) => scheduleRow(record, projects));
  };

  const applySnapshot = (payload: Pick<SchedulesListResult, "tasks" | "warnings" | "schedulesRecovery">) => {
    if (!Array.isArray(payload.tasks) || !Array.isArray(payload.warnings)) {
      throw new Error("Invalid schedules snapshot payload");
    }
    const normalized = normalizeAll(payload.tasks);
    tasks.set(normalized);
    warnings.set(payload.warnings.map((w) => ({ projectId: w.projectId, reason: w.reason })));
    const notice = payload.schedulesRecovery;
    recovery.set(
      notice && typeof notice.backupPath === "string" && typeof notice.recoveredAt === "number"
        ? { backupPath: notice.backupPath, recoveredAt: notice.recoveredAt }
        : undefined,
    );
    loaded.set(true);
    loading.set(false);
    failure.set("");
  };

  const loadSelectedDetail = async (taskId: string) => {
    if (!taskId) {
      detail.set(undefined);
      detailLoading.set(false);
      return;
    }
    const currentList = tasks();
    const listMatch = currentList.find((row) => row.id === taskId);
    if (options.staticSnapshot) {
      detail.set(listMatch);
      detailLoading.set(false);
      return;
    }
    const api = options.host.schedules;
    if ((!api && !domain) || (domain && !listMatch)) {
      detail.set(listMatch);
      detailLoading.set(false);
      return;
    }
    const req = ++detailSeq;
    detailLoading.set(true);
    try {
      const next = domain && listMatch
        ? await getSchedule(domain, listMatch, options.getProjects())
        : scheduleRow((await requireScheduleApi(options.host).call("schedules.read", { taskId })).task, options.getProjects());
      if (disposed || req !== detailSeq || selectedTaskId() !== taskId) return;
      detail.set(next);
    } catch (cause) {
      if (disposed || req !== detailSeq) return;
      failure.set(errorMessageOf(cause));
    } finally {
      if (!disposed && req === detailSeq) {
        detailLoading.set(false);
      }
    }
  };

  const refreshListAndDetail = async (initialSnapshot?: SchedulesListResult) => {
    if (options.staticSnapshot) {
      applySnapshot({
        tasks: [...options.staticSnapshot.tasks],
        warnings: [...(options.staticSnapshot.warnings ?? [])],
        schedulesRecovery: options.staticSnapshot.recovery,
      });
      await loadSelectedDetail(selectedTaskId());
      return;
    }
    const api = options.host.schedules;
    if (missingScheduleDomain(options.host)) {
      failure.set(upgradeRequired);
      loading.set(false);
      return;
    }
    if (!api && !domain) {
      loading.set(false);
      return;
    }
    const req = ++snapshotSeq;
    try {
      if (domain) {
        const rows = await listSchedules(domain, options.getProjects(), projectScope());
        if (disposed || req !== snapshotSeq) return;
        tasks.set(rows);
        loading.set(false);
        loaded.set(true);
        failure.set("");
      } else {
        const list = initialSnapshot ?? (await requireScheduleApi(options.host).call("schedules.list", {}));
        if (disposed || req !== snapshotSeq) return;
        applySnapshot(list);
      }
      const currentSelected = selectedTaskId();
      if (currentSelected && tasks().some((t) => t.id === currentSelected)) {
        await loadSelectedDetail(currentSelected);
      } else if (currentSelected) {
        detail.set(undefined);
      }
    } catch (cause) {
      if (disposed || req !== snapshotSeq) return;
      loading.set(false);
      failure.set(errorMessageOf(cause));
    }
  };

  const closeSubscription = () => {
    const sub = activeSub;
    activeSub = undefined;
    const api = options.host.schedules;
    if (
      sub &&
      api &&
      activeConnectionId === options.host.connectionIdentity?.()?.connectionId
    ) {
      void api.call("schedules.unsubscribe", { subscriptionId: sub.subscriptionId }).catch((err) => {
        console.warn("schedules.unsubscribe failed", err);
      });
    }
  };

  const subscribe = async () => {
    if (options.staticSnapshot) {
      await refreshListAndDetail();
      return;
    }
    const api = options.host.schedules;
    if (!api) {
      loading.set(false);
      return;
    }
    closeSubscription();
    earlyEventBeforeSub = false;
    activeConnectionId = options.host.connectionIdentity?.()?.connectionId;
    try {
      const snapshot = await api.call("schedules.subscribe", {});
      if (disposed) {
        void api
          .call("schedules.unsubscribe", { subscriptionId: snapshot.subscriptionId })
          .catch((err) => console.warn("schedules.unsubscribe failed", err));
        return;
      }
      activeSub = {
        subscriptionId: snapshot.subscriptionId,
        viewEpoch: snapshot.viewEpoch,
        streamSeq: snapshot.streamSeq,
      };
      // 直接消费 schedules.subscribe 初始快照，绝不额外发一次冗余 schedules.list。
      await refreshListAndDetail(earlyEventBeforeSub ? undefined : snapshot);
    } catch (cause) {
      if (disposed) return;
      loading.set(false);
      failure.set(errorMessageOf(cause));
    }
  };

  const start = () => {
    void Storage.getItem(RECOVERY_DISMISSAL_STORAGE_KEY)
      .then((saved) => {
        if (!disposed && typeof saved === "string") {
          dismissedRecoveryKey.set(saved);
        }
      })
      .catch((err) => console.warn("Read recovery dismissal failed", err));

    if (options.staticSnapshot) {
      void refreshListAndDetail();
      return;
    }
    if (missingScheduleDomain(options.host)) return void refreshListAndDetail();
    if (domain) {
      unsubscribeEvents = watchScheduleDomain(domain, () => void refreshListAndDetail(), (cause) => {
        loading.set(false);
        failure.set(errorMessageOf(cause));
      }, projectScope());
      return;
    }
    const api = options.host.schedules;
    if (!api) {
      loading.set(false);
      return;
    }
    unsubscribeEvents = api.listen((event) => {
      if (disposed) return;
      if (!activeSub) {
        earlyEventBeforeSub = true;
        return;
      }
      if (event.subscriptionId !== activeSub.subscriptionId) return;
      if (
        event.viewEpoch !== activeSub.viewEpoch ||
        event.prevStreamSeq !== activeSub.streamSeq ||
        event.streamSeq !== activeSub.streamSeq + 1
      ) {
        void subscribe();
        return;
      }
      activeSub.streamSeq = event.streamSeq;
      void refreshListAndDetail();
    });
    void subscribe();
  };

  const dispose = () => {
    disposed = true;
    unsubscribeCreate();
    unsubscribeEvents?.();
    unsubscribeEvents = undefined;
    closeSubscription();
  };

  const selectTask = (taskId: string) => {
    selectedTaskId.set(taskId);
    if (!taskId) {
      detail.set(undefined);
      detailLoading.set(false);
      return;
    }
    // 立即先用列表行做瞬时占位，同时异步读取 schedules.read 完整详情（含最多 200 条运行记录）。
    const listed = tasks().find((row) => row.id === taskId);
    if (listed) detail.set(listed);
    void loadSelectedDetail(taskId);
  };

  const dismissRecovery = () => {
    const key = recoveryNoticeKey(recovery());
    if (!key) return;
    dismissedRecoveryKey.set(key);
    void Storage.setItem(RECOVERY_DISMISSAL_STORAGE_KEY, key).catch((err) => {
      console.warn("Persist recovery dismissal failed", err);
    });
  };

  const mutate = async (
    method: ScheduleMutationMethod,
    send: (api: ScheduleApi, requestId: string) => Promise<SchedulesCreateResult>,
    base?: NormalizedScheduleTask,
    creation?: { projectId: string; objective: string },
  ): Promise<ScheduleMutationOutcome> => {
    if (busyTaskId()) {
      throw new Error("Another schedule mutation is in progress");
    }
    const requestId = crypto.randomUUID();
    if (method === "create" && !creation) throw Error("Missing creation details");
    const finish = creation ? beginScheduleCreate(options.host, { ...creation, requestId }) : undefined;
    let unknown = false;
    busyTaskId.set(base?.id ?? "__create__");
    failure.set("");
    try {
      const outcome = await submitHostSchedule(
        options.host,
        method,
        requestId,
        (api) => send(api, requestId),
        base?.id,
      );
      unknown = outcome.status === "unknown";
      if (!disposed && outcome.status === "completed") {
        if (method === "create") {
          selectedTaskId.set(outcome.taskId);
        } else if (method === "delete" && selectedTaskId() === base?.id) {
          selectedTaskId.set("");
          detail.set(undefined);
        }
        await refreshListAndDetail();
      }
      return outcome;
    } finally {
      finish?.(unknown);
      if (!disposed) busyTaskId.set("");
    }
  };

  const domainMutation = async (operation: () => Promise<{taskId: string}>, base?: NormalizedScheduleTask, deleting = false) => {
    if (busyTaskId()) throw new Error("Another schedule mutation is in progress");
    busyTaskId.set(base?.id ?? "__create__");
    try {
      const receipt = await operation();
      if (disposed) return;
      if (deleting) selectTask("");
      else if (!base) selectedTaskId.set(receipt.taskId);
      await refreshListAndDetail();
    } catch (cause) {
      if (errorMessageOf(cause) !== upgradeRequired) throw cause;
      if (!disposed) failure.set(upgradeRequired);
      throw Error(upgradeRequired);
    } finally {
      if (!disposed) busyTaskId.set("");
    }
  };

  const checkCreate = async () => {
    const result = await checkPendingTaskCreateReceipt(options.host);
    if (disposed) return;
    if (result.status === "accepted") {
      selectedTaskId.set(result.taskId);
      await refreshListAndDetail();
    } else if (result.status === "rejected") {
      failure.set(errorMessageOf(result.error));
    }
  };

  const readLatestTask = async (taskId: string): Promise<NormalizedScheduleTask> => {
    const current = tasks().find(row => row.id === taskId);
    if (domain && current) return getSchedule(domain, current, options.getProjects());
    const api = requireScheduleApi(options.host);
    const result = await api.call("schedules.read", { taskId });
    const next = scheduleRow(result.task, options.getProjects());
    if (!disposed && selectedTaskId() === taskId) {
      detail.set(next);
    }
    return next;
  };

  const resumeProjectScheduling = async (projectId: string): Promise<void> => {
    if (resumingProjectId()) return;
    resumingProjectId.set(projectId);
    failure.set("");
    try {
      const project = options.getNativeProject(projectId);
      if (!project) throw Error("Project unavailable");
      const response = await connectProjectScheduling(options.host, project);
      if (disposed) return;
      if (response.state !== "ready") {
        throw Error(response.reason || response.state);
      }
      await options.host.refreshShell?.();
      if (!disposed) await refreshListAndDetail();
    } catch (cause) {
      if (!disposed) failure.set(errorMessageOf(cause));
    } finally {
      if (!disposed) resumingProjectId.set("");
    }
  };

  const readInternalRunHistory = async (taskId: string, runId: string): Promise<string[]> => {
    const api = requireScheduleApi(options.host);
    const res = await api.call("schedules.runHistory", { taskId, runId });
    return Array.isArray(res.messages) ? res.messages : [];
  };

  return {
    tasks,
    detail,
    selectedTaskId,
    warnings,
    recovery,
    dismissedRecoveryKey,
    loading,
    loaded,
    detailLoading,
    failure,
    needsUpgrade: () => failure() === upgradeRequired,
    busyTaskId,
    pendingCreate,
    checkCreate,
    resumingProjectId,
    start,
    dispose,
    selectTask,
    dismissRecovery,
    refresh: () => refreshListAndDetail(),
    mutate,
    domainMutation,
    readLatestTask,
    resumeProjectScheduling,
    readInternalRunHistory,
    setFailure: (msg: string) => failure.set(errorMessageOf(msg)),
    clearFailure: () => failure.set(""),
  };
}

export type SchedulesStore = ReturnType<typeof createSchedulesStore>;

import { isOlderManagementHost } from "../../shared/managementHost";
import type {
  WorkbenchManagedTask,
  WorkbenchManagedTaskSchedulePreviewResult,
  WorkbenchManageInputScheduleDefinition,
} from "../../../gui/packages/client/generated/host-protocol";
import type { ShellHostAdapter } from "../chat/types";
import { sha256Hex } from "../settings/crud/session";
import { taskReader, taskBinding, type TaskTarget, type TaskBinding } from "./schedule";
import { resolvePendingTaskCreateHostKey } from "./tasksController";

// desktop.command 仅声明 JSON，以下投影取自 desktop-contract/management-tasks.ts 的 LocalTaskResponseMap。
export type TaskDraftMessage = { id: string; role: "user" | "assistant"; text: string };
export type TaskDraftView = {
  threadId: string;
  turnId: string | null;
  running: boolean;
  messages: TaskDraftMessage[];
  proposal: {
    objective?: string;
    scheduleV2?: WorkbenchManageInputScheduleDefinition;
    action?: "pause" | "resume" | "cancel";
    taskId?: string;
    expectedRevision?: number;
  } | null;
  digest: string | null;
  timeZone: string;
  error: string;
  preview?: WorkbenchManagedTaskSchedulePreviewResult;
  task?: WorkbenchManagedTask;
  thread: { cwd: string };
};
type Start = {
  threadId: string;
  requestId: string;
  modelNotice?: "effort-unsupported" | "model-unavailable";
};
type Sent = { threadId: string; turnId?: string };
type PendingDraft = {
  requestId: string;
  operation: "taskDraftStart" | "taskDraftSend" | "taskDraftConfirm";
  threadId?: string;
  sending: boolean;
};
const pending = new Map<string, PendingDraft>();
const draftListeners = new Set<() => void>();
function notifyDraft() {
  for (const fn of [...draftListeners]) {
    try {
      fn();
    } catch {
      // 忽略单个监听异常，保证其他挂载视图收到锁变化
    }
  }
}
export function subscribeTaskDrafts(listener: () => void): () => void {
  draftListeners.add(listener);
  return () => {
    draftListeners.delete(listener);
  };
}
export type PreparedIndependentDraft = {
  projectId: string;
  cwd: string;
  sourceId?: string;
  prepareRequestId: string;
};
type IndependentDraftRecord = {
  prepareRequestId: string;
  projectId?: string;
  cwd?: string;
  sourceId?: string;
};
const independentSessions = new Map<string, IndependentDraftRecord>();
function independentScopeKey(host: ShellHostAdapter, sourceId?: string): string {
  return JSON.stringify([resolvePendingTaskCreateHostKey(host), sourceId ?? ""]);
}
function draftPendingKey(host: ShellHostAdapter, target: TaskTarget): string {
  return JSON.stringify([resolvePendingTaskCreateHostKey(host), target.sourceId, target.projectId]);
}
/**
 * 查询当前 Host + 主体 + 来源下是否存在未结算的独立草稿 owner 与原 prepare ID，
 * 用于切换工作区或重挂载时直接恢复原单核对锁，严禁分配新 scratch 目录绕开锁。
 */
export function pendingIndependentDraft(
  host: ShellHostAdapter,
  sourceId?: string,
): PreparedIndependentDraft | undefined {
  const scopeKey = independentScopeKey(host, sourceId);
  const existing = independentSessions.get(scopeKey);
  if (!existing?.projectId || !existing.cwd) return undefined;
  const target: TaskTarget = { projectId: existing.projectId, sourceId: existing.sourceId };
  if (!pending.has(draftPendingKey(host, target))) return undefined;
  return {
    projectId: existing.projectId,
    cwd: existing.cwd,
    sourceId: existing.sourceId,
    prepareRequestId: existing.prepareRequestId,
  };
}
function clearIndependentSessionIfMatched(
  host: ShellHostAdapter,
  target: TaskTarget,
): void {
  const scopeKey = independentScopeKey(host, target.sourceId);
  const existing = independentSessions.get(scopeKey);
  if (existing && existing.projectId === target.projectId) {
    independentSessions.delete(scopeKey);
  }
}
export async function prepareIndependentDraft(
  host: ShellHostAdapter,
  options: { sourceId?: string; directory?: string; requestId?: string } = {},
): Promise<PreparedIndependentDraft> {
  const unresolved = pendingIndependentDraft(host, options.sourceId);
  if (unresolved) return unresolved;
  const scopeKey = independentScopeKey(host, options.sourceId);
  const prior = independentSessions.get(scopeKey);
  const requestId = options.requestId ?? prior?.prepareRequestId ?? crypto.randomUUID();
  independentSessions.set(scopeKey, {
    prepareRequestId: requestId,
    ...(options.sourceId ? { sourceId: options.sourceId } : {}),
  });
  let res: { projectId?: unknown; cwd?: unknown };
  try {
    res = await taskReader(host)<{ projectId?: unknown; cwd?: unknown }>("desktop.command", {
      command: "projectless",
      ...(options.sourceId ? { sourceId: options.sourceId } : {}),
      request: {
        operation: "prepare",
        requestId,
        ...(options.directory?.trim() ? { directory: options.directory.trim() } : {}),
      },
    });
  } catch (error) {
    const e = error as { notDispatched?: boolean; submissionUnknown?: boolean; code?: string };
    if (
      e?.notDispatched ||
      e?.code === "TASK_REJECTED" ||
      (e?.submissionUnknown === false && e.code !== "CORE_UNAVAILABLE")
    ) {
      if (independentSessions.get(scopeKey)?.prepareRequestId === requestId) {
        independentSessions.delete(scopeKey);
      }
    }
    throw error;
  }
  if (
    !res ||
    typeof res !== "object" ||
    typeof res.projectId !== "string" ||
    !res.projectId.trim() ||
    res.projectId === "__independent__" ||
    typeof res.cwd !== "string" ||
    !res.cwd.trim()
  ) {
    if (independentSessions.get(scopeKey)?.prepareRequestId === requestId) {
      independentSessions.delete(scopeKey);
    }
    throw Error("Failed to prepare independent draft workspace");
  }
  const prepared: PreparedIndependentDraft = {
    projectId: res.projectId,
    cwd: res.cwd,
    ...(options.sourceId ? { sourceId: options.sourceId } : {}),
    prepareRequestId: requestId,
  };
  independentSessions.set(scopeKey, prepared);
  notifyDraft();
  return prepared;
}
// 与 Host task_catalog.rs 的原单 ID 计算一致。确认请求本身不能附加自选 UUID。
function confirmation(thread: string, turn: string) {
  const h = sha256Hex("AREAL_TASK_DRAFT_V1:" + thread + ":draft-confirm:" + turn);
  return [
    h.slice(0, 8),
    h.slice(8, 12),
    "4" + h.slice(13, 16),
    "a" + h.slice(17, 20),
    h.slice(20, 32),
  ].join("-");
}
function nonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function isValidManagedTask(row: Record<string, unknown>): boolean {
  return (
    typeof row.id === "string" &&
    row.id.trim().length > 0 &&
    nonNegInt(row.revision) &&
    nonNegInt(row.channelSequence) &&
    typeof row.owner === "string" &&
    row.owner.trim().length > 0 &&
    (row.mode === "foreground" || row.mode === "scheduled" || row.mode === "background") &&
    (row.interactionMode === "interactive" ||
      row.interactionMode === "asynchronous" ||
      row.interactionMode === "headless") &&
    typeof row.objective === "string" &&
    typeof row.paused === "boolean" &&
    typeof row.cancelled === "boolean" &&
    Array.isArray(row.runs) &&
    nonNegInt(row.runCount) &&
    nonNegInt(row.archivedRunCount) &&
    typeof row.runsComplete === "boolean" &&
    nonNegInt(row.pendingQuestions)
  );
}
function matches(p: PendingDraft, r: unknown) {
  if (!r || typeof r !== "object" || Object.getPrototypeOf(r) !== Object.prototype) return false;
  const row = r as Record<string, unknown>;
  if (p.operation === "taskDraftConfirm") return isValidManagedTask(row);
  return (
    !!row.threadId &&
    typeof row.threadId === "string" &&
    (p.operation === "taskDraftStart" ? row.requestId === p.requestId : row.threadId === p.threadId)
  );
}
export class TaskDraft {
  constructor(
    private host: ShellHostAdapter,
    private target: TaskTarget,
    private readOnly = false,
  ) {}
  private key() {
    return JSON.stringify([
      resolvePendingTaskCreateHostKey(this.host),
      this.target.sourceId,
      this.target.projectId,
    ]);
  }
  get pending() {
    const p = pending.get(this.key());
    return p ? { ...p } : undefined;
  }
  private call<T>(request: Record<string, unknown>) {
    return taskReader(this.host)<T>("desktop.command", {
      command: "manage",
      sourceId: this.target.sourceId,
      request: { ...request, projectId: this.target.projectId },
    });
  }
  private async write<T>(
    operation: PendingDraft["operation"],
    requestId: string,
    params: Record<string, unknown>,
    threadId?: string,
  ) {
    const key = this.key(),
      caps = this.host.authority?.()?.capabilities;
    if (!this.target.projectId?.trim() || this.target.projectId === "__independent__") {
      throw Error("Independent workspace must be prepared before starting draft");
    }
    if (
      this.readOnly ||
      !caps?.canManage ||
      isOlderManagementHost(caps) ||
      caps.scopedSettingsCapabilities ||
      (caps.writeMethods && !caps.writeMethods.includes("desktop.command")) ||
      (operation === "taskDraftSend" && !caps.canSend)
    )
      throw Error("Draft write unavailable");
    if (pending.has(key)) throw Error("Check the previous draft submission");
    const entry = { operation, requestId, threadId, sending: true };
    pending.set(key, entry);
    notifyDraft();
    try {
      const result = await this.call<T>({ ...params, operation });
      if (key !== this.key() || !matches(entry, result)) throw Error("Unconfirmed task draft");
      pending.delete(key);
      if (operation === "taskDraftConfirm") {
        clearIndependentSessionIfMatched(this.host, this.target);
      }
      notifyDraft();
      return result;
    } catch (error) {
      const e = error as { notDispatched?: boolean; submissionUnknown?: boolean; code?: string };
      if (
        e?.notDispatched ||
        e?.code === "TASK_REJECTED" ||
        (e?.submissionUnknown === false && e.code !== "CORE_UNAVAILABLE")
      ) {
        // 拒绝只结算本次写入，原面板重试仍复用同一独立工作区。
        pending.delete(key);
      }
      entry.sending = false;
      notifyDraft();
      throw error;
    }
  }
  async check() {
    const key = this.key(),
      p = pending.get(key);
    if (!p || p.sending) return;
    const connection = this.host.connectionIdentity?.()?.connectionId;
    let r: {
      requestId: string;
      submissionUnknown: boolean;
      receipt?: Start | Sent | WorkbenchManagedTask;
    };
    try {
      r = await taskReader(this.host)<typeof r>("tasks.read", {
        operation: "receipt",
        projectId: this.target.projectId,
        sourceId: this.target.sourceId,
        requestId: p.requestId,
      });
    } catch (error) {
      const failure = error as { rpcError?: boolean; code?: string };
      if (
        failure?.rpcError &&
        failure.code === "TASK_REJECTED" &&
        key === this.key() &&
        p === pending.get(key) &&
        connection === this.host.connectionIdentity?.()?.connectionId
      ) {
        pending.delete(key);
        notifyDraft();
      }
      throw error;
    }
    if (connection !== this.host.connectionIdentity?.()?.connectionId) return;
    if (
      key !== this.key() ||
      p !== pending.get(key) ||
      r.requestId !== p.requestId ||
      r.submissionUnknown !== false ||
      !matches(p, r.receipt)
    )
      return;
    pending.delete(key);
    if (p.operation === "taskDraftConfirm") {
      clearIndependentSessionIfMatched(this.host, this.target);
    }
    notifyDraft();
    return r.receipt;
  }
  start(timeZone: string, options: { cwd?: string; taskId?: string } = {}) {
    const draftId = crypto.randomUUID();
    return this.write<Start>("taskDraftStart", draftId, {
      draftId,
      timeZone,
      cwd: options.cwd,
      taskId: options.taskId,
    });
  }
  send(threadId: string, text: string, timeZone: string, binding: TaskBinding = {}) {
    if (!text.trim()) throw Error("Missing draft text");
    const requestId = crypto.randomUUID(),
      { model } = taskBinding(binding);
    return this.write<Sent>(
      "taskDraftSend",
      requestId,
      { requestId, threadId, text, timeZone, model, effort: binding.reasoningEffort ?? undefined },
      threadId,
    );
  }
  async read(threadId: string) {
    const view = await this.call<TaskDraftView>({ operation: "taskDraftRead", threadId });
    if (
      view.threadId !== threadId ||
      !Array.isArray(view.messages) ||
      typeof view.running !== "boolean"
    )
      throw Error("Task draft changed");
    return view;
  }
  history(taskId: string) {
    return this.call<{ messages: TaskDraftMessage[]; threadId?: string; timeZone?: string }>({
      operation: "taskDraftHistory",
      taskId,
    });
  }
  confirm(view: TaskDraftView) {
    const { threadId, turnId, digest } = view;
    if (!threadId || !turnId || !digest || !view.proposal || view.running || view.error)
      throw Error("No confirmed proposal");
    return this.write<WorkbenchManagedTask>(
      "taskDraftConfirm",
      confirmation(threadId, turnId),
      { threadId, turnId, digest },
      threadId,
    );
  }
}

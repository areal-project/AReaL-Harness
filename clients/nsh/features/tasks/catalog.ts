import { hasSchedules } from "./hostSchedules";
import { isOlderManagementHost } from "../../shared/managementHost";
import type { ShellHostAdapter } from "../chat/types";
import {
  loadNativeTasksCatalog,
  type NativeTaskProjectRef,
  type NativeTaskRecord,
} from "./tasksController";
import { taskReader, type TaskTarget } from "./schedule";
import type { WorkbenchManagedTasksResult } from "../../../gui/packages/client/generated/host-protocol";

// 完整记录单项目游标仅属于 manage.read/tasks，不能传给 tasks.read 的目录快照。
export async function projectTaskPage(
  host: ShellHostAdapter,
  target: TaskTarget,
  after?: string,
  limit = 100,
) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100 || after === "")
    throw Error("Invalid task page");
  const page = await taskReader(host)<WorkbenchManagedTasksResult>("manage.read", {
    operation: "tasks",
    projectId: target.projectId,
    sourceId: target.sourceId,
    limit,
    ...(after ? { after } : {}),
  });
  if (
    !Array.isArray(page.data) ||
    (page.nextCursor !== null &&
      (typeof page.nextCursor !== "string" ||
        !page.nextCursor ||
        page.nextCursor === after ||
        !page.data.length))
  )
    throw Error("Task cursor did not advance");
  return page;
}

export const taskTemplates = [
  ["检查仓库进展", "检查我指定仓库的公开提交与 PR，整理进展和待处理事项。"],
  ["整理每日计划", "回顾我提供的计划，整理当天待办和需要关注的事项。"],
  ["跟踪行业动态", "整理最近的 AI 行业动态，附上原始来源。"],
  ["整理研究线索", "回顾研究资料，整理关键发现和待验证的问题。"],
  ["每周知识回顾", "回顾我提供的本周记录，总结结论与下一步。"],
  ["跟踪产品变化", "检查我指定产品的公开更新，列出需要关注的变化。"],
].map(([title, objective]) => ({ title, objective }));

const taskTemplatesEn = [
  [
    "Repository progress check",
    "Check recent commits and open pull requests in my repository, then summarize progress and pending items.",
  ],
  [
    "Daily plan digest",
    "Review my active plan and organize today's priorities along with items that need attention.",
  ],
  [
    "Industry updates tracker",
    "Summarize recent AI industry updates and include direct links to original sources.",
  ],
  [
    "Research leads summary",
    "Review my research notes, highlight key findings, and list open questions to verify.",
  ],
  [
    "Weekly knowledge review",
    "Review this week's notes, distill conclusions, and outline concrete next steps.",
  ],
  [
    "Product release monitor",
    "Check public updates for the products I track and flag notable changes.",
  ],
].map(([title, objective]) => ({ title, objective }));

export function localizedTaskTemplates(locale: "en" | "zh-CN" = "zh-CN") {
  return locale === "en" ? taskTemplatesEn : taskTemplates;
}

export function taskGroups(tasks: readonly NativeTaskRecord[], query = "") {
  const groups: {
    enabled: NativeTaskRecord[];
    paused: NativeTaskRecord[];
    finished: NativeTaskRecord[];
  } = { enabled: [], paused: [], finished: [] };
  const terminal = (status?: string) => ["completed", "failed", "cancelled"].includes(status ?? "");
  for (const task of tasks) {
    if (
      (task.mode && task.mode !== "scheduled") ||
      ![task.scheduleTitle, task.objective].join(" ").toLowerCase().includes(query.trim().toLowerCase())
    )
      continue;
    const missed =
      task.lastTriggerDecision?.outcome.kind === "missedWindow" &&
      !(task.hasUnsettledWork ?? task.runs?.some((r) => !terminal(r.status)));
    const finished =
      task.cancelled ||
      (task.nextRunAt == null &&
        (terminal((task.latestRun ?? task.runs?.at(-1))?.status) || missed));
    groups[finished ? "finished" : task.paused ? "paused" : "enabled"].push(task);
  }
  return groups;
}

export type TaskCatalogPage = Awaited<ReturnType<typeof loadNativeTasksCatalog>> & {
  project: NativeTaskProjectRef;
  limit: number;
  loading: boolean;
  paused: boolean;
};
export class TaskCatalog {
  private owners = new Map<string, TaskCatalogPage>();
  private epoch = 0;
  private projects: readonly NativeTaskProjectRef[] = [];
  constructor(
    private host: ShellHostAdapter,
    private pageSize = 100,
  ) {
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 1024)
      throw Error("Invalid page size");
  }
  private key(project: NativeTaskProjectRef) {
    return JSON.stringify([project.alias?.sourceId, project.projectId]);
  }
  pages() {
    return [...this.owners.values()];
  }
  groups(query = "") {
    return taskGroups(
      this.pages().flatMap((p) => p.tasks),
      query,
    );
  }
  invalidate() {
    this.owners.clear();
  }
  async refresh(projects: readonly NativeTaskProjectRef[]) {
    this.projects = projects;
    if (hasSchedules(this.host))
      return this.retry({ projectId: "", name: "" });
    this.invalidate();
    await Promise.all(projects.map((project) => this.retry(project)));
  }
  retry(project: NativeTaskProjectRef) {
    return this.read(project, this.owners.get(this.key(project))?.limit ?? this.pageSize);
  }
  more(project: NativeTaskProjectRef) {
    const previous = this.owners.get(this.key(project));
    if (!previous?.hasMore || previous.loading) return Promise.resolve();
    if (previous.limit === 1024) throw Error("Task catalog limit reached");
    // Host 内部耗尽目录游标，公开接口只有 limit / hasMore。扩大同一项目窗口并整页替换。
    return this.read(project, Math.min(1024, previous.limit + this.pageSize));
  }
  private async read(project: NativeTaskProjectRef, limit: number) {
    const key = this.key(project),
      old = this.owners.get(key);
    const page: TaskCatalogPage = {
      project,
      limit,
      loading: true,
      paused: project.scheduleActivationSuppressed === true,
      tasks: old?.tasks ?? [],
      partial: true,
      errors: [],
      hasMore: old?.hasMore ?? false,
    };
    this.owners.set(key, page);
    const id = this.host.connectionIdentity?.()?.connectionId;
    const result = await loadNativeTasksCatalog({
      host: this.host,
      projects: hasSchedules(this.host) ? this.projects : [project],
      viewEpoch: ++this.epoch,
      explicit: true,
      limit,
    }).catch(error => ({
      tasks: page.tasks, partial: true, errors: [String(error)], hasMore: page.hasMore,
    }));
    if (this.owners.get(key) !== page) return;
    if (this.host.connectionIdentity?.()?.connectionId !== id) {
      this.owners.delete(key);
      return;
    }
    this.owners.set(key, { ...page, ...result, loading: false });
  }
  async resume(project: NativeTaskProjectRef, readOnly = false) {
    const caps = this.host.authority?.()?.capabilities;
    if (
      readOnly ||
      !caps?.canManage ||
      caps.scopedSettingsCapabilities ||
      isOlderManagementHost(caps) ||
      (caps.writeMethods && !caps.writeMethods.includes("desktop.command"))
    )
      throw Error("Scheduling control unavailable");
    const current = this.owners.get(this.key(project));
    const response = await taskReader(this.host)<{
      state: "ready" | "pending" | "blocked";
      projectId: string;
      serviceGeneration?: string;
      activationId?: string;
      reason?: string;
    }>("desktop.command", {
      command: "connect",
      sourceId: project.alias?.sourceId,
      request: { projectId: project.alias?.projectId ?? project.projectId, resumeScheduling: true },
    });
    if (
      response.projectId !== project.projectId ||
      !["ready", "blocked", "pending"].includes(response.state)
    )
      throw Error("Invalid activation response");
    if (current && this.owners.get(this.key(project)) === current && response.state === "ready") {
      await this.host.refreshShell?.();
      if (this.owners.get(this.key(project)) === current)
        await this.retry({ ...project, scheduleActivationSuppressed: false });
    }
    return response;
  }
}

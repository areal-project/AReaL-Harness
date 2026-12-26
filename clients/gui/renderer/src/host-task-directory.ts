import type { HostClient, ShellProject } from "@areal/client";

export type TaskDirectoryState = {
  tasks: Map<string, Record<string, unknown>>;
  reads: Map<string, string>;
  bindings?: ReadonlyMap<string, string>;
  /** 每个项目已写入 tasks 的别名快照；别名改绑后若后续成功读回无截断结果，须替换旧别名的残留任务。 */
  committedBindings?: Map<string, string>;
  /** 在途读请求期间发生别名改绑的项目集合，避免在途旧请求把旧别名任务写入当前目录。 */
  supersededBindings?: Set<string>;
  /** 在途读被别名改绑取代而丢弃响应的项目集合，保持脏标记直到一次未被取代的补读完成。 */
  dirtyReads?: Set<string>;
  /** 别名改绑后仅合并过失败或截断响应的项目集合，保留改绑来源直到完整成功响应替换目录。 */
  rebindPending?: Set<string>;
  /** 单飞标记：任务目录读请求在途时合并后续修订/绑定变化，完成后至多补读一次。 */
  inFlight?: boolean;
  pendingRefresh?: boolean;
  /** 读失败后的退避截止时间；界面每次重绘都会走到这里，不能失败一次就立刻再读。 */
  retryAt?: number;
};
const RETRY_MS = 5000;

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** 任务目录行只带最近与当前运行；补成 runs，界面按同一形状找任务对话。 */
function taskDirectory(rows: unknown[]) {
  const value: Record<string, unknown> = {};
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const task = row as Record<string, unknown>;
    if (typeof task.id !== "string") continue;
    const runs = [task.activeRun, task.latestRun].filter(
      (run, index, all): run is Record<string, unknown> =>
        !!run &&
        typeof run === "object" &&
        all.findIndex(
          (other) => (other as { id?: unknown } | null)?.id === (run as { id?: unknown }).id,
        ) === index,
    );
    value[task.id] = { ...task, runs };
  }
  return value;
}

/** Host 每次任务更新换一次标记；任一项目标记变化时一次读回全部任务目录，并通知已打开的任务视图重读。 */
export function refreshTaskDirectory(
  client: HostClient,
  projects: readonly ShellProject[],
  ids: ReadonlyMap<string, string>,
  state: TaskDirectoryState,
  publish: () => void,
) {
  const { tasks, reads: taskReads } = state;
  // 断连不等于删除。保留目录快照，直到项目移除或新目录覆盖。
  const registered = new Set(projects.map((p) => p.projectId));
  for (const id of tasks.keys()) {
    if (!registered.has(id)) tasks.delete(id);
  }
  for (const tracked of [
    state.committedBindings,
    state.supersededBindings,
    state.dirtyReads,
    state.rebindPending,
  ]) {
    if (!tracked) continue;
    for (const id of tracked.keys()) {
      if (!registered.has(id)) tracked.delete(id);
    }
  }
  if (state.retryAt !== undefined && Date.now() < state.retryAt) return;
  // 冷启动失败或休眠的项目没有实时修订号。用一次被动目录读取取得已发布的任务，
  // 后续只有进入实时新代次、被改绑取代待补读或移除项目才使这次读取失效。
  const revisions = new Map<string, string>();
  for (const project of projects) {
    if (project.kind === "cloud" || project.projectId.startsWith("cloud-session:")) continue;
    if (project.state === "ready" && project.taskRevision)
      revisions.set(project.projectId, project.taskRevision);
    else if (
      project.state !== "ready" &&
      (!tasks.has(project.projectId) ||
        taskReads.get(project.projectId) === "published" ||
        state.dirtyReads?.has(project.projectId))
    )
      revisions.set(project.projectId, "published");
  }
  const changed = projects.filter(
    (project) =>
      revisions.has(project.projectId) &&
      (taskReads.get(project.projectId) !== revisions.get(project.projectId) ||
        state.bindings?.get(project.projectId) !== ids.get(project.projectId) ||
        state.dirtyReads?.has(project.projectId)),
  );
  if (!changed.length && revisions.size === taskReads.size) return;
  if (state.inFlight) {
    state.pendingRefresh = true;
    for (const project of changed) {
      if (state.bindings?.get(project.projectId) !== ids.get(project.projectId)) {
        (state.supersededBindings ??= new Set()).add(project.projectId);
        (state.dirtyReads ??= new Set()).add(project.projectId);
      }
    }
    return;
  }
  // Shell 的别名表会原地重建，旧请求不能按新来源映射、覆盖当前目录。
  const previousBindings = state.bindings;
  const bindings = new Map(ids);
  state.bindings = bindings;
  state.supersededBindings?.clear();
  state.inFlight = true;
  state.pendingRefresh = false;
  const previous = new Map(taskReads);
  taskReads.clear();
  for (const [projectId, revision] of revisions) taskReads.set(projectId, revision);
  const current = () =>
    state.bindings === bindings &&
    taskReads.size === revisions.size &&
    [...revisions].every(([projectId, revision]) => taskReads.get(projectId) === revision);
  if (!revisions.size) {
    state.inFlight = false;
    return;
  }
  const hostIds = new Map([...bindings].map(([hostId, alias]) => [alias, hostId]));
  void client
    .workbench("tasks.read", {
      operation: "observe",
      limit: 1024,
    } as Parameters<HostClient["workbench"]>[1])
    .then((value) => {
      if (!current() || !object(value) || !Array.isArray(value.data)) return;
      // 若在途期间检测到新变化，先落定本次可用结果并让 finally 触发单次最新补读。
      const rows = new Map<string, unknown[]>();
      for (const row of value.data) {
        if (!object(row) || typeof row.projectId !== "string") continue;
        const owner =
          typeof row.executionProjectId === "string" ? row.executionProjectId : row.projectId;
        const projectId = hostIds.get(owner) ?? owner;
        rows.set(projectId, [...(rows.get(projectId) ?? []), row]);
      }

      const failed = new Set(
        Array.isArray(value.errors)
          ? value.errors.filter(object).map((error) => error.projectId)
          : [],
      );
      const committedBindings = (state.committedBindings ??= new Map());
      for (const project of projects) {
        const projectId = project.projectId;
        if (!revisions.has(projectId)) continue;
        // 若在途期间该项目已改绑别名，忽略本次旧别名响应并保持脏标记，等待 finally 触发的新别名补读落定。
        if (state.supersededBindings?.has(projectId)) {
          (state.dirtyReads ??= new Set()).add(projectId);
          state.pendingRefresh = true;
          continue;
        }
        state.dirtyReads?.delete(projectId);
        const owner = project.logicalProjectId ?? projectId;
        const directory = taskDirectory(rows.get(projectId) ?? []);
        const alias = bindings.get(projectId) ?? "";
        const rebound =
          Boolean(state.rebindPending?.has(projectId)) ||
          (committedBindings.has(projectId) && committedBindings.get(projectId) !== alias) ||
          (previousBindings !== undefined &&
            previousBindings.get(projectId) !== bindings.get(projectId));
        // 失败与截断均不能证明旧行已删除；非改绑的冷发布快照亦保持增量合并。
        // 别名改绑后的完整成功补读必须直接替换目录，避免旧别名残留任务滞留。
        if (
          failed.has(bindings.get(owner) ?? owner) ||
          value.hasMore ||
          (revisions.get(projectId) === "published" && !rebound)
        ) {
          if (rebound) {
            (state.rebindPending ??= new Set()).add(projectId);
          }
          if (rows.has(projectId)) {
            tasks.set(projectId, { ...tasks.get(projectId), ...directory });
            // 改绑后的部分/截断合并仍可能残留旧别名任务，不得提前覆盖已提交别名来源。
            if (!rebound && !committedBindings.has(projectId)) {
              committedBindings.set(projectId, alias);
            }
          }
        } else {
          tasks.set(projectId, directory);
          committedBindings.set(projectId, alias);
          state.rebindPending?.delete(projectId);
        }
      }
      publish();
      if (typeof window === "undefined") return;
      const changedOwners = new Set(
        changed
          .filter(
            (project) =>
              previous.has(project.projectId) && !state.supersededBindings?.has(project.projectId),
          )
          .map((project) => project.logicalProjectId ?? project.projectId),
      );
      for (const owner of changedOwners)
        window.dispatchEvent(
          new CustomEvent("areal-scheduled-tasks-changed", {
            detail: bindings.get(owner) ?? owner,
          }),
        );
    })
    .catch(() => {
      if (!current()) return;
      taskReads.clear();
      state.retryAt = Date.now() + RETRY_MS;
      setTimeout(publish, RETRY_MS);
    })
    .finally(() => {
      state.inFlight = false;
      state.supersededBindings?.clear();
      if (state.pendingRefresh) {
        state.pendingRefresh = false;
        publish();
      }
    });
}

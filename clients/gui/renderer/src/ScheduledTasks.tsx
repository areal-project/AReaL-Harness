import {
  ScheduleContext,
  scheduleMutation,
  scheduleRow,
  scheduleProjectId,
  watchSchedules,
} from "./task-center/scheduleClient.js";
import { UiMessageError } from "./i18n/uiMessage.js";
import { ScheduledWorkspace } from "@areal/harness-ui/compositions";
import {
  DelayedVisible,
  TitleTooltip,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@areal/ui-web";
import { useTaskReadOnly } from "./PlatformReadContext.js";
import { currentErrorText } from "./errors/currentErrorText.js";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { Pause, Play } from "lucide-react";
import { MoreOptionsIcon, ScheduledIcon } from "./interfaceIcons.js";
import { useI18n, type Translate } from "./i18n/IntlProvider.js";
import {
  describeSchedule,
  scheduledTaskName,
  scheduledTaskState,
  scheduledTaskStateLabel,
  scheduledTaskSummary,
} from "./scheduleText.js";
import type { Action, Data } from "./services.js";
import { createScheduleEditorLoader, type ScheduleEditorState } from "./schedule-editor-loader.js";
import {
  isStaleTurnResourceError,
  turnResourceCache,
  type TurnResourceKey,
} from "./messages/turnResourceCache.js";
import { resolveConnectionId, useTurnTranscriptScope } from "./messages/turnTranscriptContext.js";

// 定时任务页与会话共用同一处实验组件入口，毕业前只在这里登记一次。
export { ScheduledWorkspace };

export const hasUnsettledWorkers = (run: Data) => {
  const workers: unknown = run.workers;
  return (
    workers != null &&
    (!Array.isArray(workers) || workers.some((worker: Data) => worker?.settled !== true))
  );
};

export const settledRun = (run: Data) =>
  [
    "completed",
    "failed",
    "cancelled",
    "skipped",
    "missed",
    "skipped_overlap",
    "unknown_historical",
  ].includes(run.status) && !hasUnsettledWorkers(run);
export const taskDeletionPending = (task: Data) =>
  task.deletedAt != null &&
  (task.hasUnsettledWork ??
    (Array.isArray(task.runs) ? task.runs : []).some((run: Data) => !settledRun(run)));
export const activeScheduledTask = (task: Data) =>
  task.mode === "scheduled" && (task.deletedAt == null || taskDeletionPending(task));
export const scheduledTaskStatus = (task: Data, t: Translate) =>
  t(
    task.deletedAt != null
      ? taskDeletionPending(task)
        ? "operations.schedules.deleting"
        : "operations.schedules.deleted"
      : task.cancelled
        ? "operations.schedules.cancelled"
        : task.paused
          ? "operations.schedules.paused"
          : "operations.schedules.enabled",
  );
const changed = (projectId: string) =>
  window.dispatchEvent(new CustomEvent("areal-scheduled-tasks-changed", { detail: projectId }));
type ControlOperation = "taskPause" | "taskResume" | "taskRunNow" | "taskDelete" | "taskStopRun";
/** 会话卡片、右侧面板和定时任务页共用的任务控制：同一时间只发一个写入，失败后重读任务。 */
export function useScheduledTaskControl(
  task: Data,
  project: Data,
  action: Action,
  onChanged?: (task: Data) => void,
  disabled = false,
) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const { t } = useI18n();
  const locked = useRef(false);
  const schedules = useContext(ScheduleContext);
  const pending = (Array.isArray(project.pending) ? project.pending : []).some(
    (entry: Data) => entry.params?.taskId === task.id && entry.method?.startsWith("areal/task/"),
  );
  const blocked = disabled || busy || pending || !schedules;
  const run =
    task.activeRun ??
    (Array.isArray(task.runs) ? task.runs : []).find((run: Data) => !settledRun(run));
  const control = async (operation: ControlOperation, runId?: string) => {
    if (blocked || locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    const read = async () =>
      scheduleRow((await schedules.call("read", { taskId: task.id })).task, [project]);
    let accepted = false;
    try {
      const method = {
        taskPause: "pause",
        taskResume: "resume",
        taskRunNow: "runNow",
        taskDelete: "delete",
        taskStopRun: "stop",
      }[operation];
      const result = await scheduleMutation(schedules, method, {
        taskId: task.id,
        requestId: crypto.randomUUID(),
        expectedRevision: task.revision,
        ...(method === "stop" ? { expectedRunId: runId ?? run?.id } : {}),
      });
      if (result.status !== "completed")
        throw Object.assign(new Error(result.error), { code: result.error });
      accepted = true;
      if (method !== "delete" && onChanged) onChanged(await read());
    } catch (cause) {
      // 写入已确认后，回读失败不能再当成写入拒绝，也不能重放控制操作。
      const reason = currentErrorText(cause instanceof AggregateError ? cause.errors[0] : cause);
      if (accepted) setError([t("operations.schedules.readFailed"), reason].join(" · "));
      else {
        setError(reason);
        try {
          const latest = await read();
          onChanged?.(latest);
        } catch (failure) {
          setError(
            [reason, t("operations.schedules.readFailed"), currentErrorText(failure)].join(" · "),
          );
        }
      }
    } finally {
      changed(project.id);
      locked.current = false;
      setBusy(false);
    }
  };
  const reconcile = () => {
    setBusy(true);
    void action("reconcile", { projectId: project.id })
      .then(() => changed(project.id))
      .catch((cause) => setError(currentErrorText(cause)))
      .finally(() => setBusy(false));
  };
  return { control, reconcile, busy, error, pending, blocked, run };
}
/** “⋯”菜单：暂停/开启、立即运行、停止本次、编辑、打开、删除（菜单内二次确认）。 */
export function ScheduledTaskMenu({
  task,
  project,
  action,
  disabled = false,
  onChanged,
  onOpen,
}: {
  task: Data;
  project: Data;
  action: Action;
  disabled?: boolean;
  onChanged?: (task: Data) => void;
  onOpen?: () => void;
}) {
  const { t } = useI18n();
  const { control, reconcile, busy, error, pending, blocked, run } = useScheduledTaskControl(
    task,
    project,
    action,
    onChanged,
    disabled,
  );
  type Editor = (typeof import("./ScheduledTaskEditDialog.js"))["ScheduledTaskEditDialog"];
  const [{ editor: Editor, loading: editorLoading, error: editorError, editing }, setEditorState] =
    useState<ScheduleEditorState<Editor>>({
      editor: null,
      loading: false,
      error: "",
      editing: false,
    });
  const loader = useMemo(
    () =>
      createScheduleEditorLoader(
        async () => (await import("./ScheduledTaskEditDialog.js")).ScheduledTaskEditDialog,
        setEditorState,
      ),
    [],
  );
  useEffect(() => {
    loader.reset();
    return loader.invalidate;
  }, [task.id, project.id, loader]);
  const [confirming, setConfirming] = useState(false);
  const schedules = useContext(ScheduleContext);
  const live = task.deletedAt == null;
  return (
    <>
      <DropdownMenu onOpenChange={(open) => !open && setConfirming(false)}>
        <DropdownMenuTrigger
          render={
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={t("operations.schedules.more")}
              aria-busy={busy || undefined}
              disabled={busy}
              data-scheduled-task-menu={task.id}
            />
          }
        >
          <MoreOptionsIcon />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          {live && (
            <DropdownMenuItem
              disabled={blocked || task.cancelled}
              onClick={() => void control(task.paused ? "taskResume" : "taskPause")}
            >
              {task.paused ? t("operations.schedules.enable") : t("operations.schedules.pause")}
            </DropdownMenuItem>
          )}
          {live && (
            <DropdownMenuItem
              disabled={blocked || task.cancelled || !!run}
              onClick={() => void control("taskRunNow")}
            >
              {t("operations.runNow")}
            </DropdownMenuItem>
          )}
          {live && run && (
            <DropdownMenuItem
              disabled={blocked || (run.reasonPreview ?? run.reason) === "stopRequested"}
              onClick={() => void control("taskStopRun")}
            >
              {t("operations.schedules.stopRun")}
            </DropdownMenuItem>
          )}
          {live && (
            <DropdownMenuItem
              disabled={blocked || task.cancelled}
              onClick={() => void loader.open()}
            >
              {t("operations.schedules.edit")}
            </DropdownMenuItem>
          )}
          {onOpen && (
            <DropdownMenuItem onClick={onOpen}>
              {t("operations.schedules.openInCenter")}
            </DropdownMenuItem>
          )}
          {pending && (
            <DropdownMenuItem disabled={busy || !project.state?.connected} onClick={reconcile}>
              {t("operations.schedules.check")}
            </DropdownMenuItem>
          )}
          {live && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                variant="destructive"
                disabled={blocked}
                closeOnClick={confirming}
                onClick={() => (confirming ? void control("taskDelete") : setConfirming(true))}
              >
                {confirming
                  ? t("operations.schedules.deleteConfirm")
                  : t("operations.schedules.deleteAsk")}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {pending && (
        <span className="sr-only" role="status">
          {t("operations.schedules.unknown")}
        </span>
      )}
      {error && (
        <p role="alert" className="scheduled-task-error">
          {error}
        </p>
      )}
      <DelayedVisible active={editorLoading}>
        <p role="status">{t("common.loading")}</p>
      </DelayedVisible>
      {editorError && (
        <p role="alert" className="scheduled-task-error">
          {editorError}
        </p>
      )}
      {editing && Editor && schedules && (
        <Editor
          schedules={schedules}
          task={task}
          project={project}
          action={action}
          onClose={() => setEditorState((state) => ({ ...state, editing: false }))}
          onChanged={onChanged}
        />
      )}
    </>
  );
}
/** 一行任务：会话卡片（card）或右侧面板（compact）。 */
export function ScheduledTaskRow({
  task,
  project,
  action,
  variant,
  disabled,
  onChanged,
  onOpen,
  ...props
}: {
  task: Data;
  project: Data;
  action: Action;
  variant: "card" | "compact";
  disabled?: boolean;
  onChanged?: (task: Data) => void;
  onOpen?: (task: Data) => void;
} & Record<`data-${string}`, string | undefined>) {
  const { t } = useI18n();
  const state = scheduledTaskState(task, project, t);
  const name = scheduledTaskName(task);
  const summary =
    state.kind === "attention"
      ? state.reason
      : state.kind === "deleted" || state.kind === "finished"
        ? describeSchedule(task, t)
        : scheduledTaskSummary(task, t);
  const { control, busy, blocked } = useScheduledTaskControl(
    task,
    project,
    action,
    onChanged,
    disabled,
  );
  const live = task.deletedAt == null;
  const toggleLabel = task.paused
    ? t("operations.schedules.enable")
    : t("operations.schedules.pause");
  return (
    <>
      <ScheduledWorkspace.TaskRow
        {...props}
        data-task-id={task.id}
        variant={variant}
        icon={<ScheduledIcon size={16} />}
        title={name}
        summary={summary}
        state={state.kind}
        stateLabel={scheduledTaskStateLabel(state, t)}
        onOpen={onOpen ? () => onOpen(task) : undefined}
        openLabel={
          onOpen
            ? t("operations.schedules.openLabel", {
                title: task.objectivePreview ?? task.objective,
              })
            : undefined
        }
        actions={
          <>
            {live && !task.cancelled && (
              <TitleTooltip title={toggleLabel}>
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={toggleLabel}
                  aria-busy={busy || undefined}
                  disabled={blocked}
                  data-scheduled-task-toggle={task.id}
                  onClick={() => void control(task.paused ? "taskResume" : "taskPause")}
                >
                  {task.paused ? <Play size={14} /> : <Pause size={14} />}
                </Button>
              </TitleTooltip>
            )}
            <ScheduledTaskMenu
              task={task}
              project={project}
              action={action}
              disabled={disabled}
              onChanged={onChanged}
              onOpen={onOpen ? () => onOpen(task) : undefined}
            />
          </>
        }
      />
    </>
  );
}
export function ThreadScheduledTasks({
  project,
  thread,
  action,
  onAdd,
  hideWhenEmpty = false,
  onOpen,
}: {
  project: Data;
  thread: Data;
  action: Action;
  onAdd?: () => void;
  hideWhenEmpty?: boolean;
  onOpen?: (task: Data) => void;
}) {
  const { t } = useI18n();
  const [read, setRead] = useState<{
    tasks: Data[];
    status: "pending" | "ready" | "error";
    error?: string;
  }>({ tasks: [], status: "pending" });
  const [retry, setRetry] = useState(0);
  const schedules = useContext(ScheduleContext);
  const registration = scheduleProjectId(project);
  useEffect(() => {
    if (!schedules) return;
    let live = true,
      revision = 0;
    const refresh = async (error?: unknown) => {
      const read = ++revision;
      try {
        if (error) throw error;
        const result = await schedules.call("list", {});
        const tasks = result.tasks
          .filter(
            (task: Data) =>
              task.projectId === registration &&
              (task.threadId === thread.id || task.sourceThreadId === thread.id),
          )
          .map((task: Data) =>
            scheduleRow(task, [{ id: project.id, hostProjectId: registration }]),
          );
        if (live && read === revision) setRead({ tasks, status: "ready" });
      } catch (cause) {
        if (live && read === revision)
          setRead((previous) => ({
            ...previous,
            status: "error",
            error: currentErrorText(cause),
          }));
      }
    };
    const off = watchSchedules(schedules, (error) => void refresh(error));
    const listener = (event: Event) => {
      if ((event as CustomEvent).detail === project.id) void refresh();
    };
    window.addEventListener("areal-scheduled-tasks-changed", listener);
    return () => {
      live = false;
      off();
      window.removeEventListener("areal-scheduled-tasks-changed", listener);
    };
  }, [schedules, project.id, registration, thread.id, retry]);
  const visible = schedules ? read.tasks.filter(activeScheduledTask) : [];
  // 摘要卡只列有内容的行；没有安排时由卡片底部的“添加”入口承担。
  // 读取中也不占位，避免摘要卡打开后先出现“读取中”再消失。
  if (hideWhenEmpty && !visible.length && read.status !== "error") return null;
  return (
    <section className="task-resources-section" aria-label={t("operations.schedules.threadLabel")}>
      <h3 className="task-resources-heading">
        <span>{t("operations.schedules.title")}</span>
        {onAdd && (
          <Button size="sm" variant="ghost" onClick={onAdd}>
            {t("operations.schedules.add")}
          </Button>
        )}
      </h3>
      {!schedules && <p role="status">{t("operations.schedules.unavailable")}</p>}
      {schedules && read.status === "pending" && !visible.length && (
        <p role="status">{t("operations.schedules.loading")}</p>
      )}
      {read.status === "error" && (
        <div>
          <p role="alert">{read.error}</p>
          <Button size="sm" variant="ghost" onClick={() => setRetry((value) => value + 1)}>
            {t("operations.schedules.retry")}
          </Button>
        </div>
      )}
      {read.status === "ready" && !visible.length && (
        <p className="task-resource-note">{t("operations.schedules.empty")}</p>
      )}
      {visible.map((task) => (
        <ScheduledTaskRow
          key={task.id}
          task={task}
          project={project}
          action={action}
          variant="compact"
          disabled={read.status !== "ready"}
          onOpen={onOpen}
          onChanged={(value) =>
            setRead((previous) => ({
              ...previous,
              tasks: previous.tasks.map((row) => (row.id === value.id ? value : row)),
            }))
          }
        />
      ))}
    </section>
  );
}
type SavedSchedule = { task: Data; receipt: { requestId: string; method: string } };
export function savedSchedule(item: Data): SavedSchedule | undefined {
  if (
    item.type !== "dynamicToolCall" ||
    item.status !== "completed" ||
    item.success !== true ||
    !["scheduled_task_create", "scheduled_task_update", "scheduled_task_control"].includes(
      item.tool,
    )
  )
    return;
  for (const content of item.contentItems ?? []) {
    if (content.type !== "inputText" || typeof content.text !== "string") continue;
    try {
      const value = JSON.parse(content.text);
      if (
        value &&
        !value.error &&
        value.task?.mode === "scheduled" &&
        typeof value.task.id === "string" &&
        typeof value.task.objective === "string" &&
        typeof value.receipt?.requestId === "string" &&
        /^areal\/task\/(create|update|pause|resume|runNow|delete|stopRun)$/.test(
          value.receipt.method,
        )
      )
        return value;
    } catch (cause) {
      // 工具输出可混有普通文本，继续寻找结构化回执。
      if (!(cause instanceof SyntaxError)) throw cause;
      continue;
    }
  }
}
/** 同一会话里同一任务的最新一次保存记录：只有它显示为可操作的卡片。 */
export function latestScheduleItems(turns: Data[]) {
  const latest = new Map<string, string>();
  for (const turn of turns)
    for (const item of turn.items ?? []) {
      const saved = savedSchedule(item);
      if (saved) latest.set(saved.task.id, item.id);
    }
  return new Set(latest.values());
}
export function ScheduledTaskCards({
  items,
  project,
  action,
  latest,
  onOpen,
}: {
  items: Data[];
  project: Data;
  action: Action;
  latest?: Set<string>;
  onOpen?: (task: Data) => void;
}) {
  const readOnly = useTaskReadOnly();
  return (
    <>
      {items.flatMap((item) => {
        const saved = savedSchedule(item);
        if (!saved) return [];
        return [
          !readOnly && (!latest || latest.has(item.id)) ? (
            <ScheduledTaskCard
              key={item.id}
              saved={saved}
              project={project}
              action={action}
              onOpen={onOpen}
            />
          ) : (
            <ScheduledTaskRecord key={item.id} saved={saved} />
          ),
        ];
      })}
    </>
  );
}
const savedAction = (method: string, t: Translate) =>
  t(
    method === "areal/task/create"
      ? "operations.schedules.created"
      : method === "areal/task/update"
        ? "operations.schedules.updated"
        : "operations.schedules.controlled",
  );
/** 较早的保存记录退化成一行文字，避免同一任务出现多张可操作卡片。 */
function ScheduledTaskRecord({ saved }: { saved: SavedSchedule }) {
  const { t } = useI18n();
  return (
    <p
      className="scheduled-task-record"
      data-testid="scheduled-task-record"
      data-task-id={saved.task.id}
      data-receipt-id={saved.receipt.requestId}
    >
      {savedAction(saved.receipt.method, t)} · {scheduledTaskName(saved.task)} ·{" "}
      {describeSchedule(saved.task, t)}
    </p>
  );
}
function ScheduledTaskCard({
  saved,
  project,
  action,
  onOpen,
}: {
  saved: SavedSchedule;
  project: Data;
  action: Action;
  onOpen?: (task: Data) => void;
}) {
  const { t } = useI18n();
  const scope = useTurnTranscriptScope();
  const connectionId = resolveConnectionId(scope.connectionId, {
    projectId: project.id,
    connectionGeneration: project.core?.connectionGeneration,
    fallbackObject: action,
  });
  const cacheKey = useMemo<TurnResourceKey>(
    () => ({
      connectionId,
      projectId: project.id,
      sourceThreadId: scope.ownerKey ?? "",
      resourceKind: "scheduled-task",
      generation: String(project.core?.connectionGeneration ?? scope.generation ?? ""),
      turnId: saved.receipt.requestId,
      itemId: saved.task.id,
      identitySig: saved.receipt.requestId,
    }),
    [
      connectionId,
      project.id,
      scope.ownerKey,
      project.core?.connectionGeneration,
      scope.generation,
      saved.receipt.requestId,
      saved.task.id,
    ],
  );
  const registration = scheduleProjectId(project);
  const schedules = useContext(ScheduleContext);
  const readCached = (): { task?: Data; status: "pending" | "ready" | "error" } => {
    const cached = turnResourceCache.get<Data>(cacheKey);
    if (!cached) return { status: "pending" };
    if (cached.status === "ready") return { task: cached.value, status: "ready" };
    return { status: "error" };
  };
  const [read, setRead] = useState<{ task?: Data; status: "pending" | "ready" | "error" }>(
    readCached,
  );
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!schedules) return;
    let live = true;
    const loadTask = (forceRefresh: boolean) =>
      turnResourceCache
        .fetch<Data>(
          cacheKey,
          async () => {
            const task = scheduleRow(
              (await schedules.call("read", { taskId: saved.task.id })).task,
              [{ id: project.id, hostProjectId: registration }],
            );
            if (
              task.id !== saved.task.id ||
              task.projectId !== project.id ||
              task.mode !== "scheduled"
            )
              throw new UiMessageError({ id: "errors.scheduleIdentity" });
            return task;
          },
          { forceRefresh },
        )
        .then((task) => {
          if (live) setRead({ task, status: "ready" });
        })
        .catch((cause) => {
          if (live && !isStaleTurnResourceError(cause)) {
            setRead((previous) => ({ ...previous, status: "error" }));
          }
        });
    const listener = (event: Event) => {
      if ((event as CustomEvent).detail === project.id) void loadTask(true);
    };
    const off = watchSchedules(schedules, (error) => {
      if (error) setRead({ status: "error" });
      else void loadTask(true);
    });
    window.addEventListener("areal-scheduled-tasks-changed", listener);
    return () => {
      live = false;
      off();
      window.removeEventListener("areal-scheduled-tasks-changed", listener);
    };
  }, [
    cacheKey,
    schedules,
    project.id,
    registration,
    project.core?.connectionGeneration,
    saved.task.id,
    saved.receipt.requestId,
    retry,
  ]);
  const task = read.task;
  const ready = read.status === "ready" && !!task;
  return (
    <div
      className="scheduled-task-message-card"
      data-testid="scheduled-task-card"
      data-task-id={saved.task.id}
      data-receipt-id={saved.receipt.requestId}
    >
      {ready ? (
        <ScheduledTaskRow
          task={task}
          project={project}
          action={action}
          variant="card"
          onOpen={onOpen}
          onChanged={(value) => {
            turnResourceCache.set(cacheKey, value);
            setRead({ task: value, status: "ready" });
          }}
        />
      ) : (
        <ScheduledWorkspace.TaskRow
          variant="card"
          icon={<ScheduledIcon size={16} />}
          title={scheduledTaskName(saved.task)}
          summary={describeSchedule(saved.task, t)}
          state="paused"
          stateLabel={
            read.status === "pending" && schedules
              ? t("operations.schedules.reading")
              : t("operations.schedules.unavailable")
          }
          actions={
            (!schedules || read.status === "error") && (
              <Button
                size="sm"
                variant="ghost"
                disabled={!schedules}
                onClick={() => setRetry((value) => value + 1)}
              >
                {t("operations.schedules.retryStatus")}
              </Button>
            )
          }
        />
      )}
    </div>
  );
}

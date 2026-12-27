import { hasSchedules, scheduleApi, watchSchedules } from "./hostSchedules";
import { isOlderManagementHost } from "../../shared/managementHost";
import { olderHostMessage } from "../settings/copy";
import { localizedStatus, tr, uiLocale } from "../../shared/i18n";
import { Scroll, Text, View, cleanup, colorScheme, signal } from "nsh";
import { TitleBar } from "nsh/base";
import { Icon } from "nsh-icon";
import {
  Activity,
  ArrowLeft,
  BookOpen,
  CalendarClock,
  FileSearch,
  GitPullRequest,
  ListChecks,
  Newspaper,
  PanelLeft,
  Play,
  RefreshCw,
  Search,
  Sparkles,
  Square,
  X,
} from "nsh-icon-lucide";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
  Button,
  Card,
  CardContent,
  DescriptionDetails,
  DescriptionItem,
  DescriptionList,
  DescriptionTerm,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Input,
  Separator,
  Spinner,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Tooltip,
} from "nsh-longbridge";
import type { WorkbenchManagedChannelMessage } from "../../../gui/packages/client/generated/host-protocol";
import {
  RunStatusBadge,
  SettingsNotice,
  TaskDetailSheet,
  TaskListRow,
  type SettingsLocale,
} from "../../components/settings-kit";
import { EDGE_FADE, TITLE_BAR_HEIGHT, iconClassFor } from "../../ui-kit/design";
import { useLayerEntry } from "../../ui-kit/layerStack";
import { elevationLadder, hairlineTokens, surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import type { ShellHostAdapter } from "../chat/types";
import { tasksCopy } from "./copy";
import {
  ChannelQuestionCard,
  EmbeddedTaskConversationView,
  GoalUsageCard,
  RunParticipantsList,
} from "./TaskDetailComponents";
import { TaskDraftPanel } from "./TaskDraftPanel";
import { TaskEditorDialog } from "./TaskEditorDialog";
import {
  TaskCatalog,
  TaskRunHistory,
  checkPendingTaskCreateReceipt,
  checkTaskAction,
  controlTaskRun,
  createNativeTask,
  dismissPendingTaskCreateNotice,
  effectiveTaskStatus,
  formatScheduleSummary,
  formatTimestampShort,
  getPendingTaskCreate,
  localizedTaskTemplates,
  mutateNativeTask,
  pendingTaskAction,
  pendingTaskActionsForTask,
  reopenPendingTaskCreateNotice,
  resolveNativeTaskRunJump,
  resolveNativeTaskWriteCapabilities,
  subscribePendingTaskCreate,
  subscribeTaskSubmissions,
  taskChannel,
  taskDetail,
  taskGroups,
  taskRunSummary,
  taskTarget,
  type NativeTaskProjectRef,
  type NativeTaskRecord,
  type NativeTaskRunItem,
  type NativeTaskRunJumpOutcome,
  type PendingTaskCreateSubmission,
  type TaskDraftView,
  type TaskFormValues,
} from "./tasksController";

const TEMPLATE_ICONS = [
  GitPullRequest,
  ListChecks,
  Newspaper,
  FileSearch,
  BookOpen,
  Activity,
] as const;

const TERMINAL_RUN_STATUSES = new Set(["completed", "failed", "cancelled"]);

function formatRunDuration(
  startedAt: number | null | undefined,
  completedAt: number | null | undefined,
): string | null {
  if (
    typeof startedAt !== "number" ||
    typeof completedAt !== "number" ||
    !Number.isFinite(startedAt) ||
    !Number.isFinite(completedAt) ||
    completedAt < startedAt
  ) {
    return null;
  }
  const secs = Math.round(completedAt - startedAt);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

function taskRowKey(task: Pick<NativeTaskRecord, "sourceId" | "executionProjectId" | "projectId" | "id">): string {
  return `${task.sourceId ?? ""}:${task.executionProjectId ?? task.projectId}:${task.id}`;
}

function formatMisfireLabel(
  misfire: NonNullable<NativeTaskRecord["scheduleV2"]>["misfire"] | undefined,
  locale: SettingsLocale,
): string {
  const c = tasksCopy(locale);
  if (!misfire) return c.editor.misfireCoalesce;
  if (misfire.kind === "skip") {
    return `${c.editor.misfireSkip} (${misfire.maxLatenessSeconds}s)`;
  }
  return c.editor.misfireCoalesce;
}

export type NativeTasksWorkspaceProps = {
  host: ShellHostAdapter;
  projects: readonly NativeTaskProjectRef[];
  locale?: SettingsLocale;
  readOnly?: boolean;
  onRestartHostWhenIdle?: () => void;
  chrome: {
    sidebarVisible: boolean;
    headerPaddingLeft: number;
    onExpandSidebar?: () => void;
    onBackToChat: () => void;
    onPickFolder?: () => Promise<string | null>;
  };
  navigation: {
    allocateNavEpoch: () => number;
    getCurrentNavEpoch: () => number;
    getLiveServiceGeneration: (projectId: string) => string | null;
    openResolvedThread: (target: {
      projectId: string;
      serviceGeneration: string;
      threadId: string;
      expectedNavEpoch: number;
    }) => Promise<boolean>;
    onJumpResolved?: (outcome: NativeTaskRunJumpOutcome) => void;
  };
  initial?: {
    tasks?: readonly NativeTaskRecord[];
    selectedTaskId?: string | null;
    detailTab?: "overview" | "conversation";
    editorOpen?: boolean;
    draftOpen?: boolean;
    draftView?: TaskDraftView | null;
  };
};

export function NativeTasksWorkspace(props: NativeTasksWorkspaceProps) {
  const palette = () => surfacePalette(colorScheme());
  const locale = () => props.locale ?? uiLocale();
  const copy = () => tasksCopy(locale());

  const scheduled = hasSchedules(props.host);
  const independentLabel = () => scheduled ? copy().generalTask : copy().independentWorkspace;
  type RunHistoryEntry = {
    open: boolean;
    loading: boolean;
    messages?: string[];
    error?: string;
  };
  const runHistoryMap = signal<Record<string, RunHistoryEntry>>({});
  const catalog = new TaskCatalog(props.host, 50);
  const catalogTick = signal(0);
  const bumpCatalog = () => {
    if (!disposed) catalogTick.set(catalogTick() + 1);
  };

  // 支持无 Host 目录调用的静态夹具（如视觉/离线回归探针）与真实 TaskCatalog 双路径。
  const staticTasks = signal<NativeTaskRecord[] | null>(
    props.initial?.tasks ? [...props.initial.tasks] : null,
  );
  const loading = signal(!props.initial?.tasks);
  const searchQuery = signal("");
  const showFailures = signal(false);
  const errorText = signal("");
  const noticeText = signal("");
  const unknownNotice = signal(false);
  const pendingCreate = signal<PendingTaskCreateSubmission | null>(
    getPendingTaskCreate(props.host),
  );
  const busyTaskKey = signal<string | null>(null);
  const resumingProjectId = signal<string | null>(null);

  const editorOpen = signal(Boolean(props.initial?.editorOpen));
  const editorInitialObjective = signal<string | undefined>(undefined);
  const editingTask = signal<NativeTaskRecord | null>(null);
  const draftOpen = signal(Boolean(props.initial?.draftOpen));
  const draftInitialPrompt = signal<string | undefined>(undefined);
  const previewTemplate = signal<{ title: string; objective: string; index: number } | null>(null);
  const deletingTask = signal<NativeTaskRecord | null>(null);

  const initialSelected =
    props.initial?.selectedTaskId && props.initial?.tasks
      ? (props.initial.tasks.find((t) => t.id === props.initial!.selectedTaskId) ?? null)
      : null;
  const selectedTask = signal<NativeTaskRecord | null>(initialSelected);
  const detailTab = signal<"overview" | "conversation">(props.initial?.detailTab ?? "overview");
  const detailRecord = signal<NativeTaskRecord | null>(initialSelected);
  const detailErrorText = signal("");
  const detailRuns = signal<NativeTaskRunItem[]>(initialSelected?.runs ?? []);
  const detailHasMoreRuns = signal(false);
  const detailRunTotal = signal(initialSelected?.runCount ?? 0);
  const detailMessages = signal<WorkbenchManagedChannelMessage[]>([]);
  const detailChannelError = signal("");
  const runsLoading = signal(false);
  const loadingMoreRuns = signal(false);
  const jumpingRunId = signal<string | null>(null);
  const inspectorOnlyReason = signal<string | null>(null);
  const runActionBusy = signal(false);
  const runActionError = signal("");
  const runActionTick = signal(0);
  const checkingQuestionId = signal<string | null>(null);

  let disposed = false;
  let detailEpoch = 0;
  let activeRunHistory: TaskRunHistory | null = null;

  const unsubscribePending = subscribePendingTaskCreate(() => {
    if (!disposed) pendingCreate.set(getPendingTaskCreate(props.host));
  });
  const unsubscribeSubmissions = subscribeTaskSubmissions(() => {
    if (!disposed) runActionTick.set(runActionTick() + 1);
  });

  cleanup(() => {
    disposed = true;
    detailEpoch += 1;
    catalog.invalidate();
    activeRunHistory?.invalidate();
    activeRunHistory = null;
    unsubscribePending();
    unsubscribeSubmissions();
  });

  const needsRestart = () => {
    const caps = props.host.authority?.()?.capabilities;
    return !scheduled && isOlderManagementHost(caps);
  };
  const writeCaps = () => resolveNativeTaskWriteCapabilities(props.host, props.readOnly);

  const canStopRun = () => {
    if (props.readOnly) return false;
    const caps = props.host.authority?.()?.capabilities;
    if (scheduled) return Boolean(caps?.canManage && caps.writeMethods?.includes("schedules.stop"));
    return Boolean(caps?.canManage && caps.canStopTaskRun && !needsRestart());
  };

  const canResumeRun = () => {
    if (props.readOnly) return false;
    const caps = props.host.authority?.()?.capabilities;
    return Boolean(caps?.canManage && caps.canSend && !needsRestart());
  };

  const allCatalogTasks = (): NativeTaskRecord[] => {
    void catalogTick();
    const fixed = staticTasks();
    if (fixed !== null) return fixed;
    const seen = new Set<string>();
    const out: NativeTaskRecord[] = [];
    for (const page of catalog.pages()) {
      for (const task of page.tasks) {
        const key = taskRowKey(task);
        if (!seen.has(key)) {
          seen.add(key);
          out.push(task);
        }
      }
    }
    return out;
  };

  const groupedTasks = () => {
    void catalogTick();
    const q = searchQuery();
    const fixed = staticTasks();
    if (fixed !== null) return taskGroups(fixed, q);
    return catalog.groups(q);
  };

  const syncSelectedFromList = () => {
    const currentSelected = selectedTask();
    if (!currentSelected) return;
    const key = taskRowKey(currentSelected);
    const refreshed = allCatalogTasks().find((t) => taskRowKey(t) === key);
    if (refreshed) {
      selectedTask.set(refreshed);
      const previous = detailRecord();
      if (scheduled && previous && !runActionBusy() && !busyTaskKey() &&
          (previous.revision !== refreshed.revision || previous.latestRun?.id !== refreshed.latestRun?.id ||
           previous.latestRun?.status !== refreshed.latestRun?.status)) {
        void openTaskDetails(refreshed, true);
      }
    }
  };

  const loadTasks = async () => {
    staticTasks.set(null);
    loading.set(true);
    errorText.set("");
    bumpCatalog();
    try {
      await catalog.refresh(props.projects);
      if (disposed) return;
      bumpCatalog();
      syncSelectedFromList();
    } catch (error) {
      if (!disposed) errorText.set(error instanceof Error ? error.message : String(error));
    } finally {
      if (!disposed) {
        loading.set(false);
        bumpCatalog();
      }
    }
  };

  const caps = props.host.authority?.()?.capabilities;
  if (!props.initial?.tasks && scheduled && props.host.schedules && caps?.canManage &&
      !caps.scopedSettingsCapabilities && caps.writeMethods?.includes("schedules.subscribe")) {
    cleanup(watchSchedules(props.host, () => void loadTasks(), () => void loadTasks()));
  } else if (!props.initial?.tasks) {
    queueMicrotask(() => {
      if (!disposed) void loadTasks();
    });
  } else if (initialSelected) {
    queueMicrotask(() => {
      if (!disposed) void openTaskDetails(initialSelected, true);
    });
  }

  const handleRetryProject = async (project: NativeTaskProjectRef) => {
    errorText.set("");
    bumpCatalog();
    try {
      await catalog.retry(project);
      if (!disposed) {
        bumpCatalog();
        syncSelectedFromList();
      }
    } catch (error) {
      if (!disposed) errorText.set(error instanceof Error ? error.message : String(error));
    }
  };

  const handleShowMoreProject = async (project: NativeTaskProjectRef) => {
    errorText.set("");
    bumpCatalog();
    try {
      await catalog.more(project);
      if (!disposed) bumpCatalog();
    } catch (error) {
      if (!disposed) errorText.set(error instanceof Error ? error.message : String(error));
    }
  };

  const handleResumeProjectScheduling = async (project: NativeTaskProjectRef) => {
    if (resumingProjectId() !== null) return;
    resumingProjectId.set(project.projectId);
    errorText.set("");
    noticeText.set("");
    try {
      const outcome = await catalog.resume(project, props.readOnly);
      if (disposed) return;
      if (outcome.state === "ready") {
        noticeText.set(
          tr("Scheduling resumed for {0}.", project.name),
        );
        bumpCatalog();
      } else if (outcome.state === "pending") {
        noticeText.set(copy().resumePendingNotice);
      } else {
        errorText.set(copy().resumeBlockedNotice(outcome.reason ?? "unavailable"));
      }
    } catch (error) {
      if (!disposed) errorText.set(error instanceof Error ? error.message : String(error));
    } finally {
      if (!disposed) {
        resumingProjectId.set(null);
        bumpCatalog();
      }
    }
  };

  const openTaskDetails = async (task: NativeTaskRecord, preserveTab = false) => {
    activeRunHistory?.invalidate();
    activeRunHistory = null;
    const epoch = ++detailEpoch;
    // 新详情代际立即重置局部忙态（保留原单持久化 UNKNOWN 锁），避免刷新或切任务后永久卡死
    runActionBusy.set(false);
    loadingMoreRuns.set(false);
    checkingQuestionId.set(null);
    selectedTask.set(task);
    detailRecord.set(task);
    detailErrorText.set("");
    if (!preserveTab) {
      detailTab.set("overview");
      runHistoryMap.set({});
    }
    inspectorOnlyReason.set(null);
    runActionError.set("");
    detailChannelError.set("");
    detailMessages.set([]);
    const seedRuns = task.runs ?? (task.latestRun ? [task.latestRun] : []);
    detailRuns.set(seedRuns);
    detailRunTotal.set(Math.max(task.runCount, seedRuns.length));
    detailHasMoreRuns.set(false);
    runsLoading.set(true);

    const isCurrent = () =>
      !disposed &&
      epoch === detailEpoch &&
      selectedTask() !== null &&
      taskRowKey(selectedTask()!) === taskRowKey(task);

    try {
      let full = task;
      if (scheduled || props.host.workbenchRead) {
        try {
          full = await taskDetail(props.host, task);
          if (!isCurrent()) return;
          detailRecord.set(full);
          if (full.runs && full.runs.length > 0) {
            detailRuns.set(full.runs);
            detailRunTotal.set(Math.max(full.runCount, full.runs.length));
          }
        } catch (err) {
          if (!isCurrent()) return;
          detailErrorText.set(err instanceof Error ? err.message : String(err));
          return;
        }
      }

      if (!isCurrent()) return;
      if (scheduled) {
        detailRuns.set([...(full.runs ?? [])].reverse());
        detailRunTotal.set(full.runCount);
        return;
      }
      const history = new TaskRunHistory(props.host, full, 10);
      activeRunHistory = history;
      await history.refresh();
      if (!isCurrent()) {
        history.invalidate();
        return;
      }
      if (history.data.length > 0 || seedRuns.length === 0) {
        detailRuns.set(history.data);
        detailHasMoreRuns.set(history.hasMore);
        detailRunTotal.set(Math.max(full.runCount, history.runCount, history.data.length));
      }

      if (props.host.settingsDesktop || props.host.workbenchRead) {
        try {
          const msgs = await taskChannel(props.host, full, isCurrent);
          if (isCurrent()) detailMessages.set(msgs);
        } catch (err) {
          if (isCurrent()) {
            detailChannelError.set(err instanceof Error ? err.message : String(err));
          }
        }
      }
    } catch (error) {
      if (isCurrent()) detailErrorText.set(error instanceof Error ? error.message : String(error));
    } finally {
      if (isCurrent()) {
        runsLoading.set(false);
        runActionTick.set(runActionTick() + 1);
      }
    }
  };

  const handleLoadMoreRuns = async () => {
    const history = activeRunHistory;
    if (!history || loadingMoreRuns() || !history.hasMore) return;
    const epoch = detailEpoch;
    loadingMoreRuns.set(true);
    try {
      await history.more();
      if (!disposed && epoch === detailEpoch && activeRunHistory === history) {
        detailRuns.set(history.data);
        detailHasMoreRuns.set(history.hasMore);
        detailRunTotal.set(Math.max(detailRunTotal(), history.runCount, history.data.length));
      }
    } catch (error) {
      if (!disposed && epoch === detailEpoch) {
        runActionError.set(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (!disposed && epoch === detailEpoch) loadingMoreRuns.set(false);
    }
  };

  const handleControlRun = async (
    task: NativeTaskRecord,
    run: NativeTaskRunItem,
    operation: "taskStopRun" | "taskResumeRun",
  ) => {
    if (runActionBusy()) return;
    const epoch = detailEpoch;
    runActionBusy.set(true);
    runActionError.set("");
    try {
      // 按 Stage A 守则：运行控制前重读最新权威任务详情；重读失败立即中止，绝不拿旧快照提交
      let latest = detailRecord() ?? task;
      if (props.host.workbenchRead) {
        try {
          latest = await taskDetail(props.host, latest);
        } catch (err) {
          if (!disposed && epoch === detailEpoch) {
            runActionError.set(err instanceof Error ? err.message : String(err));
          }
          return;
        }
      }
      if (disposed || epoch !== detailEpoch) return;
      const latestRun =
        latest.runs?.find((r) => r.id === run.id) ??
        (latest.activeRun?.id === run.id ? latest.activeRun : run);
      const outcome = await controlTaskRun(props.host, latest, latestRun, operation, props.readOnly);
      if (disposed || epoch !== detailEpoch) return;
      if (outcome.status === "accepted") {
        await openTaskDetails(latest, true);
        if (staticTasks() === null) void loadTasks();
      } else if (outcome.status === "unknown") {
        runActionError.set(copy().runActionPendingBody);
      } else if (outcome.status === "rejected" || outcome.status === "blocked") {
        runActionError.set(outcome.error);
      }
    } catch (error) {
      if (!disposed && epoch === detailEpoch) {
        runActionError.set(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (!disposed && epoch === detailEpoch) {
        runActionBusy.set(false);
        runActionTick.set(runActionTick() + 1);
      }
    }
  };

  const handleCheckRunAction = async (task: NativeTaskRecord) => {
    if (runActionBusy()) return;
    const epoch = detailEpoch;
    runActionBusy.set(true);
    runActionError.set("");
    try {
      const outcome = await checkTaskAction(props.host, {
        projectId: taskTarget(task).projectId,
        taskId: task.id,
      });
      if (disposed || epoch !== detailEpoch) return;
      if (outcome.status === "accepted") {
        await openTaskDetails(task, true);
        if (staticTasks() === null) void loadTasks();
      } else if (outcome.status === "rejected" || outcome.status === "blocked") {
        runActionError.set(outcome.error);
      } else {
        runActionError.set(copy().runActionPendingBody);
      }
    } catch (error) {
      if (!disposed && epoch === detailEpoch) {
        runActionError.set(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (!disposed && epoch === detailEpoch) {
        runActionBusy.set(false);
        runActionTick.set(runActionTick() + 1);
      }
    }
  };

  const handleCheckQuestionAction = async (task: NativeTaskRecord, questionId: string) => {
    if (checkingQuestionId() !== null) return;
    const epoch = detailEpoch;
    checkingQuestionId.set(questionId);
    runActionError.set("");
    try {
      const outcome = await checkTaskAction(
        props.host,
        { projectId: taskTarget(task).projectId, taskId: task.id },
        questionId,
      );
      if (disposed || epoch !== detailEpoch) return;
      if (outcome.status === "accepted") {
        await openTaskDetails(task, true);
        if (staticTasks() === null) void loadTasks();
      } else if (outcome.status === "rejected" || outcome.status === "blocked") {
        runActionError.set(outcome.error);
      } else {
        runActionError.set(copy().questionUnknownNotice);
      }
    } catch (error) {
      if (!disposed && epoch === detailEpoch) {
        runActionError.set(error instanceof Error ? error.message : String(error));
      }
    } finally {
      if (!disposed && epoch === detailEpoch) {
        checkingQuestionId.set(null);
        runActionTick.set(runActionTick() + 1);
      }
    }
  };

  const handleToggleEnabled = async (task: NativeTaskRecord, nextEnabled: boolean) => {
    const key = taskRowKey(task);
    const allowed = nextEnabled ? writeCaps().canResume : writeCaps().canPause;
    if (!allowed || busyTaskKey() !== null) return;
    busyTaskKey.set(key);
    errorText.set("");
    unknownNotice.set(false);
    const outcome = await mutateNativeTask({
      host: props.host,
      task,
      operation: nextEnabled ? "taskResume" : "taskPause",
      readOnly: props.readOnly,
    });
    if (disposed) return;
    busyTaskKey.set(null);
    if (outcome.status === "accepted") {
      const fixed = staticTasks();
      if (fixed !== null) {
        staticTasks.set(
          fixed.map((t) =>
            taskRowKey(t) === key
              ? { ...t, paused: !nextEnabled, enabled: nextEnabled, revision: t.revision + 1 }
              : t,
          ),
        );
      } else {
        void loadTasks();
      }
    } else if (outcome.status === "unknown") {
      unknownNotice.set(true);
    } else if (outcome.status === "rejected") {
      errorText.set(outcome.error);
    }
  };

  const handleRunNow = async (task: NativeTaskRecord) => {
    const key = taskRowKey(task);
    if (!writeCaps().canRunNow || busyTaskKey() !== null) return;
    busyTaskKey.set(key);
    errorText.set("");
    unknownNotice.set(false);
    const outcome = await mutateNativeTask({
      host: props.host,
      task,
      operation: "taskRunNow",
      readOnly: props.readOnly,
    });
    if (disposed) return;
    busyTaskKey.set(null);
    if (outcome.status === "accepted") {
      if (staticTasks() === null) void loadTasks();
      if (selectedTask() && taskRowKey(selectedTask()!) === key) {
        void openTaskDetails(task, true);
      }
    } else if (outcome.status === "unknown") {
      unknownNotice.set(true);
    } else if (outcome.status === "rejected") {
      errorText.set(outcome.error);
    }
  };

  const handleDeleteConfirm = async () => {
    const task = deletingTask();
    if (!task || !writeCaps().canDelete || busyTaskKey() !== null) return;
    const key = taskRowKey(task);
    busyTaskKey.set(key);
    errorText.set("");
    unknownNotice.set(false);
    const outcome = await mutateNativeTask({
      host: props.host,
      task,
      operation: "taskDelete",
      readOnly: props.readOnly,
    });
    if (disposed) return;
    busyTaskKey.set(null);
    deletingTask.set(null);
    if (outcome.status === "accepted") {
      const fixed = staticTasks();
      if (fixed !== null) {
        staticTasks.set(fixed.filter((t) => taskRowKey(t) !== key));
      } else {
        void loadTasks();
      }
      if (selectedTask() && taskRowKey(selectedTask()!) === key) {
        detailEpoch += 1;
        activeRunHistory?.invalidate();
        activeRunHistory = null;
        selectedTask.set(null);
        detailRecord.set(null);
      }
    } else if (outcome.status === "unknown") {
      unknownNotice.set(true);
    } else if (outcome.status === "rejected") {
      errorText.set(outcome.error);
    }
  };

  const handleEditorSubmit = async (
    values: TaskFormValues,
    existing?: NativeTaskRecord | null,
  ): Promise<string | null> => {
    unknownNotice.set(false);
    if (existing) {
      const res = await mutateNativeTask({
        host: props.host,
        task: existing,
        operation: "taskUpdate",
        patch: values,
        readOnly: props.readOnly,
      });
      if (res.status === "accepted") {
        if (staticTasks() === null) void loadTasks();
        if (selectedTask() && taskRowKey(selectedTask()!) === taskRowKey(existing)) {
          void openTaskDetails({ ...existing, objective: values.objective }, true);
        }
        return null;
      }
      if (res.status === "blocked" && res.reason === "No changes") {
        // 无实质变更直接关闭，零 RPC 发送
        return null;
      }
      if (res.status === "unknown") {
        unknownNotice.set(true);
        return copy().unknownCommandBody;
      }
      return res.status === "rejected" ? res.error : res.reason;
    }

    const alias = props.projects.find((project) => project.projectId === values.projectId)?.alias;
    const res = await createNativeTask({
      host: props.host,
      values,
      alias,
      readOnly: props.readOnly,
      pendingLock: getPendingTaskCreate(props.host),
    });
    if (res.status === "accepted") {
      if (staticTasks() === null) void loadTasks();
      return null;
    }
    if (res.status === "unknown") {
      pendingCreate.set(getPendingTaskCreate(props.host));
      return copy().pendingCreateBody;
    }
    return res.status === "rejected" ? res.error : res.reason;
  };

  const handleCheckPendingCreate = async () => {
    errorText.set("");
    const result = await checkPendingTaskCreateReceipt(props.host);
    if (disposed) return;
    pendingCreate.set(getPendingTaskCreate(props.host));
    if (result.status === "accepted") {
      editorOpen.set(false);
      if (staticTasks() === null) void loadTasks();
    } else if (result.status === "rejected") {
      errorText.set(result.error);
    }
  };

  const handleDismissPendingNotice = () => {
    dismissPendingTaskCreateNotice(props.host);
  };

  const toggleScheduledRunHistory = async (task: NativeTaskRecord, run: NativeTaskRunItem) => {
    const existing = runHistoryMap()[run.id];
    if (existing?.open && !existing.loading) {
      runHistoryMap.set({ ...runHistoryMap(), [run.id]: { ...existing, open: false } });
      return;
    }
    const epoch = detailEpoch;
    runHistoryMap.set({
      ...runHistoryMap(),
      [run.id]: { open: true, loading: true, messages: existing?.messages },
    });
    try {
      const result = await scheduleApi(props.host).call("schedules.runHistory", {
        taskId: task.id,
        runId: run.id,
      });
      if (result.taskId !== task.id || result.runId !== run.id) throw Error("Stale run");
      if (!disposed && detailEpoch === epoch) {
        runHistoryMap.set({
          ...runHistoryMap(),
          [run.id]: { open: true, loading: false, messages: result.messages },
        });
      }
    } catch {
      if (!disposed && detailEpoch === epoch) {
        runHistoryMap.set({
          ...runHistoryMap(),
          [run.id]: {
            open: true,
            loading: false,
            error: tr("Could not load run history."),
          },
        });
      }
    }
  };

  const handleOpenRunInChat = async (task: NativeTaskRecord, run?: NativeTaskRunItem) => {
    const runKey = run?.id ?? "__latest__";
    if (jumpingRunId() !== null) return;
    inspectorOnlyReason.set(null);
    if (scheduled && run) {
      // 项目定时任务若有 threadId 且项目服务存活，直接打开主对话（与 Electron RunHistory 对齐）；通用任务或离线时内联查看运行对话。
      if (task.scope !== "independent" && run.threadId) {
        const owner = resolveCanonicalOwner(task);
        if (owner) {
          jumpingRunId.set(runKey);
          try {
            const navEpoch = props.navigation.allocateNavEpoch();
            const ok = await props.navigation.openResolvedThread({
              projectId: owner.projectId,
              serviceGeneration: owner.serviceGeneration,
              threadId: run.threadId,
              expectedNavEpoch: navEpoch,
            });
            if (!disposed && ok) return;
          } finally {
            if (!disposed) jumpingRunId.set(null);
          }
        }
      }
      await toggleScheduledRunHistory(task, run);
      return;
    }
    jumpingRunId.set(runKey);
    const outcome = await resolveNativeTaskRunJump({
      host: props.host,
      sourceProjectId: task.projectId,
      taskId: task.id,
      run,
      allocateNavEpoch: props.navigation.allocateNavEpoch,
      getCurrentNavEpoch: props.navigation.getCurrentNavEpoch,
      isDisposed: () => disposed,
      getLiveServiceGeneration: props.navigation.getLiveServiceGeneration,
      openResolvedThread: props.navigation.openResolvedThread,
    });
    if (disposed) return;
    jumpingRunId.set(null);
    props.navigation.onJumpResolved?.(outcome);
    if (outcome.outcome === "inspector_only") {
      inspectorOnlyReason.set(outcome.reason);
      if (!selectedTask() || taskRowKey(selectedTask()!) !== taskRowKey(task)) {
        void openTaskDetails(task);
      }
    } else if (outcome.outcome === "rpc_error") {
      errorText.set(outcome.error);
    }
  };

  const resolveCanonicalOwner = (
    task: NativeTaskRecord,
  ): { projectId: string; serviceGeneration: string } | null => {
    const targetPid = taskTarget(task).projectId;
    const match =
      props.projects.find(
        (p) => p.projectId === task.projectId || p.alias?.projectId === targetPid,
      ) ?? props.projects.find((p) => p.projectId === targetPid);
    const canonicalPid = match?.projectId ?? task.projectId;
    const gen = props.navigation.getLiveServiceGeneration(canonicalPid);
    if (!gen) return null;
    return { projectId: canonicalPid, serviceGeneration: gen };
  };

  const renderTaskGroup = (
    groupTestId: string,
    title: string,
    items: readonly NativeTaskRecord[],
  ) => {
    if (items.length === 0) return null;
    return (
      <View testID={groupTestId} style={{ gap: tokens.spacing.xs }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.xs }}>
          <Text
            style={{
              fontSize: tokens.typography.micro,
              fontWeight: "600",
              color: palette().muted,
            }}
          >
            {title}
          </Text>
          <Badge variant="secondary">{String(items.length)}</Badge>
        </View>
        {items.map((task) => {
          const key = taskRowKey(task);
          const busy = busyTaskKey() === key;
          const latestAt = task.latestRun?.completedAt ?? task.latestRun?.scheduledAt;
          const meta = [
            task.scheduleTitle === undefined && task.runCount > 0 ? tr("{0} runs", task.runCount) : undefined,
            latestAt ? formatTimestampShort(latestAt, locale()) : undefined,
            task.pendingQuestions && task.pendingQuestions > 0
              ? tr("{0} questions", task.pendingQuestions)
              : undefined,
          ]
            .filter(Boolean)
            .join(" · ");
          return (
            <TaskListRow
              testID={`tasks.row.${task.id}`}
              title={task.scheduleTitle || task.objective}
              scheduleText={formatScheduleSummary(task, locale())}
              workspaceLabel={
                task.scope === "independent"
                  ? independentLabel()
                  : (task.projectName || task.projectId)
              }
              status={effectiveTaskStatus(task)}
              metaText={meta || undefined}
              enabled={!task.cancelled && !task.paused && task.enabled}
              actions={{
                locale: locale(),
                selected: selectedTask() !== null && taskRowKey(selectedTask()!) === key,
                toggleDisabled:
                  task.cancelled ||
                  !(task.paused || !task.enabled
                    ? writeCaps().canResume
                    : writeCaps().canPause) ||
                  busy,
                runDisabled: task.cancelled || !writeCaps().canRunNow || busy,
                onToggleEnabled: (next) => void handleToggleEnabled(task, next),
                onRunNow: () => void handleRunNow(task),
                onSelect: () => void openTaskDetails(task),
              }}
            />
          );
        })}
      </View>
    );
  };

  return (
    <View testID="native.tasks.root" style={{ flex: 1, backgroundColor: palette().bg }}>
      <TitleBar
        testID="tasks.titlebar"
        style={{
          height: TITLE_BAR_HEIGHT,
          borderBottomWidth: hairlineTokens(colorScheme()).width,
          borderColor: hairlineTokens(colorScheme()).resting,
          backgroundColor: palette().bg,
          paddingLeft: props.chrome.headerPaddingLeft,
          paddingRight: tokens.spacing.md,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: tokens.spacing.sm,
        }}
      >
        <View
          style={{
            flex: 1,
            flexDirection: "row",
            alignItems: "center",
            gap: tokens.spacing.sm,
            minWidth: 0,
          }}
        >
          {() =>
            !props.chrome.sidebarVisible && props.chrome.onExpandSidebar ? (
              <Button
                variant="ghost"
                size="sm"
                iconOnly
                testID="sidebar.expand"
                accessibilityLabel={tr("Show sidebar")}
                tooltip={<Tooltip>{tr("Show sidebar")}</Tooltip>}
                onPress={props.chrome.onExpandSidebar}
              >
                <Icon icon={PanelLeft} size={15} class={iconClassFor(colorScheme(), "muted")} />
              </Button>
            ) : null
          }
          <Button
            variant="ghost"
            size="sm"
            testID="tasks.backToChat"
            accessibilityLabel={copy().backToChat}
            onPress={props.chrome.onBackToChat}
          >
            <Icon icon={ArrowLeft} size={14} class={iconClassFor(colorScheme(), "muted")} />
            <Text style={{ fontSize: 12.5, fontWeight: "500", color: palette().text }}>
              {copy().backToChat}
            </Text>
          </Button>
          <Text
            testID="tasks.title"
            role="header"
            style={{
              fontSize: tokens.typography.body,
              fontWeight: "600",
              color: palette().text,
            }}
          >
            {copy().title}
          </Text>
          {() => <Badge variant="secondary">{String(allCatalogTasks().length)}</Badge>}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.xs }}>
          <Button
            testID="tasks.refresh"
            variant="ghost"
            size="sm"
            iconOnly
            disabled={loading()}
            accessibilityLabel={copy().refresh}
            tooltip={<Tooltip>{copy().refresh}</Tooltip>}
            onPress={() => void loadTasks()}
          >
            <Icon icon={RefreshCw} size={14} class={iconClassFor(colorScheme(), "muted")} />
          </Button>
          {() =>
            pendingCreate()?.noticeDismissed ? (
              <Button
                testID="tasks.pendingCreate.reopen"
                variant="outline"
                size="sm"
                onPress={() => reopenPendingTaskCreateNotice(props.host)}
              >
                {copy().pendingReceiptChip}
              </Button>
            ) : null
          }
          {!scheduled ? (<Button
            testID="tasks.draft.open"
            variant="outline"
            size="sm"
            disabled={!writeCaps().canCreate}
            onPress={() => {
              draftInitialPrompt.set(undefined);
              draftOpen.set(!draftOpen());
            }}
          >
            <Icon icon={Sparkles} size={13} class={iconClassFor(colorScheme(), "default")} />
            {draftOpen() ? copy().backToTasks : copy().draftWithAi}
          </Button>) : null}
          <Button
            testID="tasks.new"
            variant="default"
            size="sm"
            icon="plus"
            disabled={!writeCaps().canCreate || Boolean(pendingCreate())}
            onPress={() => {
              editingTask.set(null);
              editorInitialObjective.set(undefined);
              editorOpen.set(true);
            }}
          >
            {copy().newTask}
          </Button>
        </View>
      </TitleBar>

      {() => {
        if (draftOpen()) {
          return (
            <View
              style={{
                flex: 1,
                padding: tokens.spacing.xl,
                alignItems: "center",
              }}
            >
              <View style={{ flex: 1, width: "100%", maxWidth: 860 }}>
                <TaskDraftPanel
                  host={props.host}
                  projects={props.projects}
                  locale={locale()}
                  readOnly={props.readOnly}
                  initialPrompt={draftInitialPrompt()}
                  initialView={props.initial?.draftView}
                  onCreated={() => {
                    draftOpen.set(false);
                    void loadTasks();
                  }}
                  onClose={() => draftOpen.set(false)}
                />
              </View>
            </View>
          );
        }

        return (
          <Scroll style={{ flex: 1 }} fadingEdgeLength={EDGE_FADE}>
            <View
              style={{
                paddingTop: tokens.spacing.xl,
                paddingBottom: tokens.spacing.xl + tokens.spacing.lg,
                paddingLeft: tokens.spacing.xl,
                paddingRight: tokens.spacing.xl,
                alignItems: "center",
              }}
            >
              <View style={{ width: "100%", maxWidth: 860, gap: tokens.spacing.md }}>
                {() =>
                  needsRestart() ? (
                    <SettingsNotice testID="tasks.olderHost" tone="info" message={olderHostMessage(locale(), props.onRestartHostWhenIdle ? undefined :
                      props.host.authority?.()?.capabilities.restartGuidance)}
                      action={props.onRestartHostWhenIdle ? (
                        <Button size="xs" variant="outline" onPress={props.onRestartHostWhenIdle}>
                          {tr("Restart Host if idle")}
                        </Button>
                      ) : undefined}
                    />
                  ) : !writeCaps().canWriteAny ? (
                    <SettingsNotice
                      testID="tasks.readonly.notice"
                      tone="info"
                      title={copy().readOnlyTitle}
                      message={copy().readOnlyBody}
                    />
                  ) : null
                }
                {() => {
                  const pending = pendingCreate();
                  if (!pending || pending.noticeDismissed) return null;
                  return (
                    <SettingsNotice
                      testID="tasks.pendingCreate.notice"
                      tone="warning"
                      title={copy().pendingCreateTitle}
                      message={
                        pending.stillPending
                          ? copy().pendingCreateStillPending
                          : copy().pendingCreateBody
                      }
                      action={
                        <View style={{ flexDirection: "row", gap: tokens.spacing.xs }}>
                          <Button
                            testID="tasks.pendingCreate.check"
                            variant="outline"
                            size="xs"
                            disabled={pending.checking}
                            onPress={() => void handleCheckPendingCreate()}
                          >
                            {pending.checking ? copy().checkingReceipt : copy().checkReceipt}
                          </Button>
                          {pending.stillPending && !pending.checking ? (
                            <Button
                              testID="tasks.pendingCreate.dismiss"
                              variant="ghost"
                              size="xs"
                              onPress={handleDismissPendingNotice}
                            >
                              {copy().dismissLock}
                            </Button>
                          ) : null}
                        </View>
                      }
                    />
                  );
                }}
                {() =>
                  unknownNotice() ? (
                    <SettingsNotice
                      testID="tasks.unknown.notice"
                      tone="warning"
                      title={copy().unknownCommandTitle}
                      message={copy().unknownCommandBody}
                      action={
                        <Button
                          variant="outline"
                          size="xs"
                          onPress={() => {
                            unknownNotice.set(false);
                            void loadTasks();
                          }}
                        >
                          {copy().refresh}
                        </Button>
                      }
                    />
                  ) : null
                }
                {() =>
                  noticeText() ? (
                    <SettingsNotice testID="tasks.notice" tone="success" compact message={noticeText()} />
                  ) : null
                }
                {() =>
                  errorText() ? (
                    <SettingsNotice testID="tasks.error.notice" tone="error" message={localizedStatus(errorText(), locale())} />
                  ) : null
                }

                {/* 按项目的暂停调度恢复条 + 每项目 partial/error 重试条 */}
                {() => {
                  void catalogTick();
                  const pages = catalog.pages();
                  const pausedProjects =
                    pages.length > 0
                      ? pages.filter((p) => p.paused).map((p) => p.project)
                      : props.projects.filter((p) => p.scheduleActivationSuppressed === true);
                  const partialOrErrored = pages.filter(
                    (p) => !p.loading && (p.errors.length > 0 || (p.partial && !p.hasMore)),
                  );
                  if (pausedProjects.length === 0 && partialOrErrored.length === 0) return null;
                  return (
                    <View style={{ gap: tokens.spacing.xs }}>
                      {pausedProjects.map((proj) => (
                        <SettingsNotice
                          testID={`tasks.projectPaused.${proj.projectId}`}
                          tone="warning"
                          title={copy().schedulingPausedTitle(proj.name)}
                          message={copy().schedulingPausedBody}
                          action={
                            <Button
                              testID={`tasks.resumeScheduling.${proj.projectId}`}
                              variant="outline"
                              size="xs"
                              loading={resumingProjectId() === proj.projectId}
                              disabled={
                                Boolean(props.readOnly) ||
                                !writeCaps().canWriteAny ||
                                resumingProjectId() !== null
                              }
                              onPress={() => void handleResumeProjectScheduling(proj)}
                            >
                              {resumingProjectId() === proj.projectId
                                ? copy().resumingScheduling
                                : copy().resumeScheduling}
                            </Button>
                          }
                        />
                      ))}

                      {partialOrErrored.length > 1 ? (
                        <SettingsNotice testID="tasks.syncSummary" compact tone="warning"
                          message={tr("Could not sync tasks for {0} projects.", partialOrErrored.length)}
                          action={
                            <Button testID="tasks.toggleFailures" variant="ghost" size="xs"
                              onPress={() => showFailures.set(!showFailures())}>
                              {showFailures() ? tr("Hide details") : tr("Show details")}
                            </Button>
                          }
                        />
                      ) : null}
                      {(partialOrErrored.length === 1 || showFailures()) && partialOrErrored.map((page) => (
                        <SettingsNotice
                          testID={
                            page.errors.length > 0
                              ? `tasks.projectError.${page.project.projectId}`
                              : "tasks.partial"
                          }
                          tone={page.errors.length > 0 ? "error" : "warning"}
                          message={
                            page.errors.length > 0
                              ? `${page.project.name || copy().title}: ${page.errors.map(e => localizedStatus(e, locale())).join(" · ")}`
                              : tr("{0}: Showing partial results or snapshot. Retry for current tasks.", page.project.name || copy().title)
                          }
                          action={
                            <Button
                              testID={`tasks.retry.${page.project.projectId}`}
                              variant="outline"
                              size="xs"
                              disabled={page.loading}
                              onPress={() => void handleRetryProject(page.project)}
                            >
                              {copy().retryProject}
                            </Button>
                          }
                        />
                      ))}
                    </View>
                  );
                }}

                {/* 顶部搜索栏（支持清空与 Esc） */}
                {() => {
                  const total = allCatalogTasks().length;
                  if (total === 0 && !searchQuery()) return null;
                  return (
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: tokens.spacing.xs,
                      }}
                    >
                      <Icon icon={Search} size={14} class={iconClassFor(colorScheme(), "muted")} />
                      <View style={{ flex: 1 }}>
                        <Input
                          testID="tasks.search"
                          size="sm"
                          role="search"
                          value={searchQuery()}
                          placeholder={copy().searchPlaceholder}
                          accessibilityLabel={copy().searchPlaceholder}
                          onChange={(e) => searchQuery.set(e.value)}
                          onKeyPress={(e) => {
                            if (e.key === "Escape" && searchQuery()) {
                              searchQuery.set("");
                            }
                          }}
                        />
                      </View>
                      {searchQuery() ? (
                        <Button
                          testID="tasks.search.clear"
                          variant="ghost"
                          size="xs"
                          onPress={() => searchQuery.set("")}
                        >
                          <Icon icon={X} size={12} class={iconClassFor(colorScheme(), "muted")} />
                          {copy().clearSearch}
                        </Button>
                      ) : null}
                    </View>
                  );
                }}

                {() => {
                  void catalogTick();
                  const total = allCatalogTasks().length;
                  if (loading() && total === 0) {
                    return (
                      <View
                        testID="tasks.loading"
                        style={{
                          alignItems: "center",
                          justifyContent: "center",
                          paddingTop: tokens.spacing.xl * 2,
                          paddingBottom: tokens.spacing.xl * 2,
                          gap: tokens.spacing.md,
                        }}
                      >
                        <Spinner />
                        <Text style={{ fontSize: tokens.typography.meta, color: palette().muted }}>
                          {copy().loading}
                        </Text>
                      </View>
                    );
                  }

                  if (total === 0) {
                    return (
                      <View testID="tasks.empty" style={{ gap: tokens.spacing.lg }}>
                        <View style={{ alignItems: "center", paddingTop: tokens.spacing.md }}>
                          <Empty>
                            <EmptyHeader>
                              <EmptyMedia variant="icon">
                                <Icon
                                  icon={CalendarClock}
                                  size={20}
                                  class={iconClassFor(colorScheme(), "muted")}
                                />
                              </EmptyMedia>
                              <EmptyTitle>{copy().emptyTitle}</EmptyTitle>
                              <EmptyDescription>{scheduled ? copy().scheduleEmpty : copy().emptyDescription}</EmptyDescription>
                            </EmptyHeader>
                            <EmptyContent>
                              <View style={{ flexDirection: "row", gap: tokens.spacing.sm }}>
                                <Button
                                  testID="tasks.empty.new"
                                  variant="default"
                                  size="sm"
                                  icon="plus"
                                  disabled={!writeCaps().canCreate || Boolean(pendingCreate())}
                                  onPress={() => {
                                    editingTask.set(null);
                                    editorInitialObjective.set(undefined);
                                    editorOpen.set(true);
                                  }}
                                >
                                  {copy().newTask}
                                </Button>
                                {!scheduled ? (<Button
                                  testID="tasks.empty.draft"
                                  variant="outline"
                                  size="sm"
                                  disabled={!writeCaps().canCreate}
                                  onPress={() => {
                                    draftInitialPrompt.set(undefined);
                                    draftOpen.set(true);
                                  }}
                                >
                                  <Icon
                                    icon={Sparkles}
                                    size={13}
                                    class={iconClassFor(colorScheme(), "default")}
                                  />
                                  {copy().draftWithAi}
                                </Button>) : null}
                              </View>
                            </EmptyContent>
                          </Empty>
                        </View>

                        {/* 空态 6 个内置自动化模板卡片 */}
                        <View testID="tasks.templates" style={{ gap: tokens.spacing.sm }}>
                          <Text
                            style={{
                              fontSize: tokens.typography.meta,
                              fontWeight: "600",
                              color: palette().text,
                            }}
                          >
                            {copy().templatesHeading}
                          </Text>
                          <View
                            style={{
                              flexDirection: "row",
                              flexWrap: "wrap",
                              gap: tokens.spacing.sm,
                            }}
                          >
                            {localizedTaskTemplates(locale()).map((tpl, idx) => {
                              const TplIcon = TEMPLATE_ICONS[idx % TEMPLATE_ICONS.length];
                              return (
                                <View style={{ width: 274 }}>
                                  <Card
                                    style={{
                                      backgroundColor: palette().surface,
                                      borderColor: palette().border,
                                      borderWidth: 1,
                                      borderRadius: tokens.radius.md,
                                    }}
                                  >
                                    <CardContent style={{ padding: tokens.spacing.md, gap: tokens.spacing.xs }}>
                                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                                        <Icon
                                          icon={TplIcon}
                                          size={15}
                                          class={iconClassFor(colorScheme(), "default")}
                                        />
                                        <Text
                                          style={{
                                            fontSize: tokens.typography.meta,
                                            fontWeight: "600",
                                            color: palette().text,
                                          }}
                                        >
                                          {tpl.title}
                                        </Text>
                                      </View>
                                      <Text
                                        style={{
                                          fontSize: tokens.typography.micro,
                                          color: palette().muted,
                                          lineHeight: 16,
                                          minHeight: 34,
                                          numberOfLines: 2,
                                        }}
                                      >
                                        {tpl.objective}
                                      </Text>
                                      <View style={{ flexDirection: "row", justifyContent: "flex-end", paddingTop: 2 }}>
                                        <Button
                                          testID={`tasks.template.${idx}`}
                                          variant="outline"
                                          size="xs"
                                          disabled={!writeCaps().canCreate}
                                          onPress={() =>
                                            previewTemplate.set({
                                              title: tpl.title,
                                              objective: tpl.objective,
                                              index: idx,
                                            })
                                          }
                                        >
                                          {copy().newTask}
                                        </Button>
                                      </View>
                                    </CardContent>
                                  </Card>
                                </View>
                              );
                            })}
                          </View>
                        </View>
                      </View>
                    );
                  }

                  const groups = groupedTasks();
                  const visibleCount =
                    groups.enabled.length + groups.paused.length + groups.finished.length;
                  const morePages = catalog.pages().filter((p) => p.hasMore);

                  return (
                    <View testID="tasks.list" style={{ gap: tokens.spacing.md }}>
                      {visibleCount === 0 ? (
                        <Text
                          testID="tasks.search.empty"
                          style={{ fontSize: tokens.typography.meta, color: palette().muted }}
                        >
                          {copy().noSearchMatches}
                        </Text>
                      ) : (
                        <View style={{ gap: tokens.spacing.md }}>
                          {renderTaskGroup("tasks.group.enabled", copy().groupEnabled, groups.enabled)}
                          {renderTaskGroup("tasks.group.paused", copy().groupPaused, groups.paused)}
                          {renderTaskGroup(
                            "tasks.group.finished",
                            copy().groupFinished,
                            groups.finished,
                          )}
                        </View>
                      )}

                      {morePages.map((page) => (
                        <View style={{ alignItems: "center", paddingTop: tokens.spacing.xs }}>
                          <Button
                            testID={`tasks.showMore.${page.project.projectId}`}
                            variant="outline"
                            size="sm"
                            loading={page.loading}
                            disabled={page.loading}
                            onPress={() => void handleShowMoreProject(page.project)}
                          >
                            {page.loading
                              ? copy().loadingMore
                              : `${copy().showMore} (${page.project.name})`}
                          </Button>
                        </View>
                      ))}
                    </View>
                  );
                }}
              </View>
            </View>
          </Scroll>
        );
      }}

      {/* 模板预览确认弹窗 */}
      {() => {
        const tpl = previewTemplate();
        if (!tpl) return null;
        return (
          <Dialog
            open={Boolean(tpl)}
            onOpenChange={(e) => {
              if (!e.open) previewTemplate.set(null);
            }}
          >
            <DialogContent testID="tasks.template.dialog" style={{ width: 480, maxWidth: "92%" }}>
              <DialogHeader>
                <DialogTitle>{tpl.title}</DialogTitle>
                <DialogDescription>{copy().templateScheduleHint}</DialogDescription>
              </DialogHeader>
              <View style={{ gap: tokens.spacing.sm }}>
                <View
                  style={{
                    backgroundColor: elevationLadder(colorScheme()).L1,
                    borderColor: hairlineTokens(colorScheme()).resting,
                    borderWidth: hairlineTokens(colorScheme()).width,
                    borderRadius: tokens.radius.sm,
                    borderCurve: "continuous",
                    padding: tokens.spacing.sm,
                  }}
                >
                  <Text style={{ fontSize: tokens.typography.meta, color: palette().text }}>
                    {tpl.objective}
                  </Text>
                </View>
                <Text style={{ fontSize: tokens.typography.micro, color: palette().muted }}>
                  {copy().templateConfirmHint}
                </Text>
              </View>
              <DialogFooter>
                <Button
                  testID="tasks.template.cancel"
                  variant="ghost"
                  size="sm"
                  onPress={() => previewTemplate.set(null)}
                >
                  {copy().cancel}
                </Button>
                {!scheduled ? (<Button
                  testID="tasks.template.useDraft"
                  variant="outline"
                  size="sm"
                  onPress={() => {
                    const obj = tpl.objective;
                    previewTemplate.set(null);
                    draftInitialPrompt.set(obj);
                    draftOpen.set(true);
                  }}
                >
                  {copy().templateUseDraft}
                </Button>) : null}
                <Button
                  testID="tasks.template.useForm"
                  variant="default"
                  size="sm"
                  disabled={Boolean(pendingCreate())}
                  onPress={() => {
                    const obj = tpl.objective;
                    previewTemplate.set(null);
                    editingTask.set(null);
                    editorInitialObjective.set(obj);
                    editorOpen.set(true);
                  }}
                >
                  {copy().templateUseForm}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        );
      }}

      {() => {
        const current = selectedTask();
        if (!current) return null;
        const full = () => detailRecord() ?? current;
        const activeNonTerminalRun = () => {
          const runs = detailRuns();
          const f = full();
          if (f.activeRun && !TERMINAL_RUN_STATUSES.has(f.activeRun.status)) return f.activeRun;
          return runs.find((r) => !TERMINAL_RUN_STATUSES.has(r.status)) ?? null;
        };
        const owner = resolveCanonicalOwner(full());

        return (
          <TaskDetailSheet
            testID="tasks.detail.sheet"
            open={Boolean(current)}
            onOpenChange={(open) => {
              if (!open) {
                detailEpoch += 1;
                activeRunHistory?.invalidate();
                activeRunHistory = null;
                runActionBusy.set(false);
                loadingMoreRuns.set(false);
                checkingQuestionId.set(null);
                detailErrorText.set("");
                runHistoryMap.set({});
                selectedTask.set(null);
                detailRecord.set(null);
                inspectorOnlyReason.set(null);
              }
            }}
            title={full().scheduleTitle || full().objective}
            subtitle={scheduled ? copy().scheduleDetail : copy().detailSubtitle}
            footer={
              <View
                style={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: tokens.spacing.sm,
                  width: "100%",
                }}
              >
                <Button
                  testID="tasks.detail.delete"
                  variant="destructive"
                  size="sm"
                  disabled={!writeCaps().canDelete || busyTaskKey() !== null || Boolean(full().deleteRequested)}
                  onPress={() => deletingTask.set(full())}
                >
                  {copy().delete}
                </Button>
                <View style={{ flexDirection: "row", gap: tokens.spacing.xs }}>
                  {() => {
                    const rec = full();
                    const isPaused = rec.paused || !rec.enabled;
                    const canToggle = isPaused ? writeCaps().canResume : writeCaps().canPause;
                    return (
                      <Button
                        testID="tasks.detail.togglePause"
                        variant="outline"
                        size="sm"
                        disabled={!canToggle || busyTaskKey() !== null || rec.cancelled || Boolean(rec.deleteRequested)}
                        onPress={() => void handleToggleEnabled(rec, isPaused)}
                      >
                        {isPaused ? copy().enableTask : copy().pauseTask}
                      </Button>
                    );
                  }}
                  <Button
                    testID="tasks.detail.edit"
                    variant="outline"
                    size="sm"
                    disabled={!writeCaps().canUpdate || busyTaskKey() !== null || full().cancelled || Boolean(full().deleteRequested)}
                    onPress={() => {
                      editingTask.set(full());
                      editorInitialObjective.set(undefined);
                      editorOpen.set(true);
                    }}
                  >
                    {copy().edit}
                  </Button>
                  <Button
                    testID="tasks.detail.runNow"
                    variant="default"
                    size="sm"
                    disabled={
                      !writeCaps().canRunNow ||
                      busyTaskKey() !== null ||
                      full().cancelled ||
                      Boolean(full().deleteRequested) ||
                      Boolean(full().importBlocked) ||
                      full().remainingBudget === 0
                    }
                    onPress={() => void handleRunNow(full())}
                  >
                    {copy().runNow}
                  </Button>
                </View>
              </View>
            }
          >
            <View style={{ gap: tokens.spacing.md }}>
              {() =>
                detailErrorText() ? (
                  <SettingsNotice
                    testID="tasks.detail.error"
                    tone="error"
                    message={detailErrorText()}
                  />
                ) : null
              }
              {() =>
                inspectorOnlyReason() ? (
                  <SettingsNotice
                    testID="tasks.detail.inspectorOnly"
                    tone="info"
                    title={copy().inspectorOnlyTitle}
                    message={copy().inspectorOnlyBody(inspectorOnlyReason()!)}
                  />
                ) : null
              }

              <Tabs
                testID="tasks.detail.tabs"
                value={detailTab()}
                onChange={(e) => {
                  if (e.value === "overview" || e.value === "conversation") {
                    detailTab.set(e.value);
                  }
                }}
              >
                <TabsList>
                  <TabsTrigger value="overview" testID="tasks.detail.tab.overview">
                    {copy().tabOverview}
                  </TabsTrigger>
                  {!scheduled ? (<TabsTrigger value="conversation" testID="tasks.detail.tab.conversation">
                    {copy().tabConversation}
                  </TabsTrigger>) : null}
                </TabsList>

                <TabsContent value="overview">
                  <View style={{ gap: tokens.spacing.md, paddingTop: tokens.spacing.sm }}>
                    {() =>
                      full().deleteRequested ? (
                        <SettingsNotice
                          testID="tasks.detail.deleting"
                          tone="warning"
                          compact
                          message={copy().deletingStatus}
                        />
                      ) : null
                    }
                    {() =>
                      scheduled && full().objective ? (
                        <View
                          testID="tasks.detail.objective"
                          style={{
                            padding: tokens.spacing.sm,
                            borderRadius: tokens.radius.sm,
                            borderWidth: hairlineTokens(colorScheme()).width,
                            borderColor: hairlineTokens(colorScheme()).resting,
                            backgroundColor: elevationLadder(colorScheme()).L1,
                            gap: 4,
                          }}
                        >
                          <Text
                            style={{
                              fontSize: tokens.typography.micro,
                              fontWeight: "600",
                              color: palette().muted,
                            }}
                          >
                            {copy().metadataObjective}
                          </Text>
                          <Text
                            style={{
                              fontSize: tokens.typography.meta,
                              color: palette().text,
                              lineHeight: 18,
                            }}
                          >
                            {full().objective}
                          </Text>
                        </View>
                      ) : null
                    }
                    <DescriptionList orientation="horizontal" size="sm">
                      <DescriptionItem>
                        <DescriptionTerm>{copy().metadataSchedule}</DescriptionTerm>
                        <DescriptionDetails>
                          {formatScheduleSummary(full(), locale())}
                        </DescriptionDetails>
                      </DescriptionItem>
                      {full().model ? (
                        <DescriptionItem>
                          <DescriptionTerm>{copy().metadataModel}</DescriptionTerm>
                          <DescriptionDetails>
                            {`${full().model!.providerId} / ${full().model!.modelId}${full().parameters?.reasoningEffort ? ` · ${full().parameters!.reasoningEffort}` : ""}`}
                          </DescriptionDetails>
                        </DescriptionItem>
                      ) : null}
                      {full().scheduleV2?.rule.kind === "calendar" ? (
                        <DescriptionItem>
                          <DescriptionTerm>{copy().metadataTimeZone}</DescriptionTerm>
                          <DescriptionDetails>
                            {(full().scheduleV2!.rule as { timeZone: string }).timeZone}
                          </DescriptionDetails>
                        </DescriptionItem>
                      ) : null}
                      {full().scheduleV2 ? (
                        <DescriptionItem>
                          <DescriptionTerm>{copy().metadataMisfire}</DescriptionTerm>
                          <DescriptionDetails>
                            {formatMisfireLabel(full().scheduleV2?.misfire, locale())}
                          </DescriptionDetails>
                        </DescriptionItem>
                      ) : null}
                      <DescriptionItem>
                        <DescriptionTerm>{copy().metadataWorkspace}</DescriptionTerm>
                        <DescriptionDetails>
                          {full().scope === "independent"
                            ? independentLabel()
                            : (full().projectName || full().projectId)}
                        </DescriptionDetails>
                      </DescriptionItem>
                      {!scheduled ? (<DescriptionItem>
                        <DescriptionTerm>{copy().metadataDelivery}</DescriptionTerm>
                        <DescriptionDetails>
                          {full().delivery === "newThread"
                            ? copy().deliveryNewThread
                            : copy().deliveryThread}
                        </DescriptionDetails>
                      </DescriptionItem>) : null}
                      <DescriptionItem>
                        <DescriptionTerm>{copy().metadataNextRun}</DescriptionTerm>
                        <DescriptionDetails>
                          {formatTimestampShort(full().nextRunAt, locale())}
                        </DescriptionDetails>
                      </DescriptionItem>
                      <DescriptionItem>
                        <DescriptionTerm>{copy().metadataRunCount}</DescriptionTerm>
                        <DescriptionDetails>{String(detailRunTotal())}</DescriptionDetails>
                      </DescriptionItem>
                      {full().tokenBudget != null ? (
                        <DescriptionItem>
                          <DescriptionTerm>{copy().metadataTokenBudget}</DescriptionTerm>
                          <DescriptionDetails>
                            {`${new Intl.NumberFormat().format(full().tokensUsed ?? 0)} / ${new Intl.NumberFormat().format(full().tokenBudget!)}`}
                          </DescriptionDetails>
                        </DescriptionItem>
                      ) : null}
                    </DescriptionList>

                    {/* 当前未终结运行控制（Stop / Resume + UNKNOWN Check 锁） */}
                    {() => {
                      void runActionTick();
                      const active = activeNonTerminalRun();
                      const pendingAction = pendingTaskAction(props.host, {
                        projectId: taskTarget(full()).projectId,
                        taskId: full().id,
                      });
                      const showResume =
                        !scheduled && active !== null &&
                        (active.status === "paused" || active.status === "blocked") &&
                        active.reason !== "stopRequested" &&
                        active.reason !== "resumeRequested";
                      if (!active && !pendingAction && !runActionError()) return null;
                      return (
                        <View testID="tasks.detail.runControls" style={{ gap: tokens.spacing.xs }}>
                          {pendingAction ? (
                            <SettingsNotice
                              testID="tasks.detail.actionPending"
                              tone="warning"
                              compact
                              title={copy().runActionPendingTitle}
                              message={copy().runActionPendingBody}
                              action={
                                <Button
                                  testID="tasks.detail.actionCheck"
                                  variant="outline"
                                  size="xs"
                                  disabled={
                                    pendingAction.phase === "sending" ||
                                    pendingAction.phase === "checking" ||
                                    runActionBusy()
                                  }
                                  onPress={() => void handleCheckRunAction(full())}
                                >
                                  <Icon
                                    icon={RefreshCw}
                                    size={11}
                                    class={iconClassFor(colorScheme(), "default")}
                                  />
                                  {copy().checkActionStatus}
                                </Button>
                              }
                            />
                          ) : null}

                          {runActionError() ? (
                            <SettingsNotice
                              testID="tasks.detail.actionError"
                              tone="error"
                              compact
                              message={runActionError()}
                            />
                          ) : null}

                          {active ? (
                            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: tokens.spacing.xs }}>
                              <Button
                                testID="tasks.detail.stopRun"
                                variant="destructive"
                                size="xs"
                                disabled={
                                  !canStopRun() ||
                                  Boolean(pendingAction) ||
                                  runActionBusy()
                                }
                                onPress={() => void handleControlRun(full(), active, "taskStopRun")}
                              >
                                <Icon
                                  icon={Square}
                                  size={11}
                                  class={iconClassFor(colorScheme(), "inverted")}
                                />
                                {runActionBusy() ? copy().stoppingRun : copy().stopRun}
                              </Button>

                              {showResume ? (
                                <Button
                                  testID="tasks.detail.resumeRun"
                                  variant="default"
                                  size="xs"
                                  disabled={
                                    !canResumeRun() ||
                                    Boolean(pendingAction) ||
                                    runActionBusy()
                                  }
                                  onPress={() =>
                                    void handleControlRun(full(), active, "taskResumeRun")
                                  }
                                >
                                  <Icon
                                    icon={Play}
                                    size={11}
                                    class={iconClassFor(colorScheme(), "inverted")}
                                  />
                                  {runActionBusy() ? copy().resumingRun : copy().resumeRun}
                                </Button>
                              ) : null}
                            </View>
                          ) : null}
                        </View>
                      );
                    }}

                    {/* 独立问答 UNKNOWN 核对入口：即使题目已变 answered/expired，只要原单锁仍在即独立展示 Check */}
                    {() => {
                      void runActionTick();
                      const msgs = detailMessages();
                      const pendingQuestionIds = new Set(
                        msgs
                          .filter((m) => m.kind === "question" && m.status === "pending")
                          .map((m) => m.id),
                      );
                      const orphanQuestionLocks = pendingTaskActionsForTask(props.host, {
                        projectId: taskTarget(full()).projectId,
                        taskId: full().id,
                      }).filter(
                        (sub) =>
                          sub.operation === "task.question.reply" &&
                          sub.questionId &&
                          !pendingQuestionIds.has(sub.questionId),
                      );
                      if (orphanQuestionLocks.length === 0) return null;
                      return (
                        <View style={{ gap: tokens.spacing.xs }}>
                          {orphanQuestionLocks.map((sub) => (
                            <SettingsNotice
                              testID={`tasks.detail.questionPending.${sub.questionId}`}
                              tone="warning"
                              compact
                              title={copy().runActionPendingTitle}
                              message={copy().questionUnknownNotice}
                              action={
                                <Button
                                  testID={`tasks.detail.questionCheck.${sub.questionId}`}
                                  variant="outline"
                                  size="xs"
                                  disabled={
                                    sub.phase === "sending" ||
                                    sub.phase === "checking" ||
                                    checkingQuestionId() === sub.questionId
                                  }
                                  onPress={() =>
                                    void handleCheckQuestionAction(full(), sub.questionId!)
                                  }
                                >
                                  <Icon
                                    icon={RefreshCw}
                                    size={11}
                                    class={iconClassFor(colorScheme(), "default")}
                                  />
                                  {copy().checkActionStatus}
                                </Button>
                              }
                            />
                          ))}
                        </View>
                      );
                    }}

                    <Separator />

                    <Text
                      role="header"
                      style={{
                        fontSize: tokens.typography.body,
                        fontWeight: "600",
                        color: palette().text,
                      }}
                    >
                      {`${copy().recentRunsTitle} (${detailRunTotal()})`}
                    </Text>

                    {() =>
                      detailChannelError() ? (
                        <SettingsNotice
                          testID="tasks.detail.channelError"
                          tone="warning"
                          compact
                          message={detailChannelError()}
                        />
                      ) : null
                    }

                    {() => {
                      if (runsLoading() && detailRuns().length === 0) {
                        return <Spinner />;
                      }
                      const runs = detailRuns();
                      const msgs = detailMessages();
                      if (runs.length === 0) {
                        return (
                          <Text style={{ fontSize: tokens.typography.meta, color: palette().muted }}>
                            {copy().noRunsYet}
                          </Text>
                        );
                      }
                      return (
                        <View testID="tasks.detail.runs" style={{ gap: tokens.spacing.sm }}>
                          {runs.map((run) => {
                            const summary = taskRunSummary(full(), run, msgs, locale());
                            const pendingQuestions = summary.channel.filter(
                              (m) => m.kind === "question" && m.status === "pending",
                            );
                            const historyMessages = summary.channel.filter(
                              (m) => !(m.kind === "question" && m.status === "pending") && m.kind !== "report" && m.kind !== "workerReport",
                            );
                            const duration = formatRunDuration(run.startedAt, run.completedAt);
                            const isProjectScheduleWithThread =
                              scheduled && full().scope !== "independent" && Boolean(run.threadId);
                            return (
                              <View
                                testID={`tasks.run.${run.id}`}
                                style={{
                                  padding: tokens.spacing.md,
                                  borderRadius: tokens.radius.sm,
                                  borderWidth: 1,
                                  borderColor: palette().border,
                                  backgroundColor: palette().surface,
                                  gap: tokens.spacing.xs,
                                }}
                              >
                                <View
                                  style={{
                                    flexDirection: "row",
                                    alignItems: "center",
                                    justifyContent: "space-between",
                                    gap: tokens.spacing.sm,
                                  }}
                                >
                                  <View
                                    style={{
                                      flexDirection: "row",
                                      alignItems: "center",
                                      flexWrap: "wrap",
                                      gap: tokens.spacing.xs,
                                      flex: 1,
                                      minWidth: 0,
                                    }}
                                  >
                                    <RunStatusBadge
                                      status={run.status}
                                      label={copy().statusLabel[run.status]}
                                    />
                                    <Badge variant="outline">
                                      {run.trigger === "manual" ? tr("Manual") : tr("Scheduled")}
                                    </Badge>
                                    <Text
                                      style={{
                                        fontSize: tokens.typography.meta,
                                        color: palette().muted,
                                      }}
                                    >
                                      {`${formatTimestampShort(run.startedAt ?? run.scheduledAt, locale())}${duration ? ` · ${duration}` : ""}`}
                                    </Text>
                                  </View>
                                  {scheduled && !run.threadId ? (
                                    <Text
                                      style={{
                                        fontSize: tokens.typography.micro,
                                        color: palette().muted,
                                      }}
                                    >
                                      {copy().noRunThread}
                                    </Text>
                                  ) : (
                                    <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                                      {isProjectScheduleWithThread ? (
                                        <Button
                                          testID={`tasks.run.inspect.${run.id}`}
                                          variant="ghost"
                                          size="xs"
                                          loading={Boolean(runHistoryMap()[run.id]?.loading)}
                                          onPress={() => void toggleScheduledRunHistory(full(), run)}
                                        >
                                          {runHistoryMap()[run.id]?.open
                                            ? copy().hideConversation
                                            : copy().viewConversation}
                                        </Button>
                                      ) : null}
                                      <Button
                                        testID={`tasks.run.open.${run.id}`}
                                        variant="outline"
                                        size="xs"
                                        loading={
                                          jumpingRunId() === run.id ||
                                          (!isProjectScheduleWithThread && Boolean(runHistoryMap()[run.id]?.loading))
                                        }
                                        disabled={jumpingRunId() !== null}
                                        onPress={() => void handleOpenRunInChat(full(), run)}
                                      >
                                        {scheduled && !isProjectScheduleWithThread
                                          ? runHistoryMap()[run.id]?.open
                                            ? copy().hideConversation
                                            : copy().viewConversation
                                          : jumpingRunId() === run.id
                                            ? copy().openingChat
                                            : copy().openInChat}
                                      </Button>
                                    </View>
                                  )}
                                </View>

                                {() => {
                                  const hist = runHistoryMap()[run.id];
                                  if (!hist?.open) return null;
                                  return (
                                    <Card
                                      testID={`tasks.run.history.${run.id}`}
                                      style={{
                                        backgroundColor: palette().surfaceElevated,
                                        borderColor: palette().border,
                                        borderWidth: 1,
                                        borderRadius: tokens.radius.sm,
                                      }}
                                    >
                                      <CardContent style={{ padding: tokens.spacing.sm, gap: 6 }}>
                                        <View
                                          style={{
                                            flexDirection: "row",
                                            alignItems: "center",
                                            justifyContent: "space-between",
                                            gap: tokens.spacing.xs,
                                          }}
                                        >
                                          <Text
                                            style={{
                                              fontSize: tokens.typography.micro,
                                              fontWeight: "600",
                                              color: palette().muted,
                                            }}
                                          >
                                            {`${copy().runConversationTitle}${hist.messages ? ` (${hist.messages.length})` : ""}`}
                                          </Text>
                                          <Button
                                            testID={`tasks.run.history.close.${run.id}`}
                                            variant="ghost"
                                            size="xs"
                                            iconOnly
                                            accessibilityLabel={copy().hideConversation}
                                            onPress={() =>
                                              runHistoryMap.set({
                                                ...runHistoryMap(),
                                                [run.id]: { ...hist, open: false },
                                              })
                                            }
                                          >
                                            <Icon icon={X} size={12} class={iconClassFor(colorScheme(), "muted")} />
                                          </Button>
                                        </View>
                                        {hist.loading ? (
                                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                                            <Spinner size="sm" />
                                            <Text style={{ fontSize: tokens.typography.micro, color: palette().muted }}>
                                              {copy().conversationLoading}
                                            </Text>
                                          </View>
                                        ) : hist.error ? (
                                          <SettingsNotice
                                            tone="error"
                                            compact
                                            message={hist.error}
                                            action={
                                              <Button
                                                variant="outline"
                                                size="xs"
                                                onPress={() => void toggleScheduledRunHistory(full(), run)}
                                              >
                                                {copy().retryProject}
                                              </Button>
                                            }
                                          />
                                        ) : !hist.messages || hist.messages.length === 0 ? (
                                          <Text style={{ fontSize: tokens.typography.micro, color: palette().muted }}>
                                            {tr("No messages yet")}
                                          </Text>
                                        ) : (
                                          <View style={{ gap: 6 }}>
                                            {hist.messages.map((msg, idx) => (
                                              <View
                                                style={{
                                                  paddingTop: idx > 0 ? 6 : 0,
                                                  borderTopWidth: idx > 0 ? hairlineTokens(colorScheme()).width : 0,
                                                  borderColor: hairlineTokens(colorScheme()).resting,
                                                }}
                                              >
                                                <Text
                                                  style={{
                                                    fontSize: tokens.typography.meta,
                                                    color: palette().text,
                                                    lineHeight: 18,
                                                  }}
                                                >
                                                  {msg}
                                                </Text>
                                              </View>
                                            ))}
                                          </View>
                                        )}
                                      </CardContent>
                                    </Card>
                                  );
                                }}

                                {summary.reason ? (
                                  <Text
                                    testID={`tasks.run.reason.${run.id}`}
                                    style={{
                                      fontSize: tokens.typography.meta,
                                      color: palette().muted,
                                      lineHeight: 17,
                                    }}
                                  >
                                    {summary.reason}
                                  </Text>
                                ) : null}

                                {summary.usage ? (
                                  <GoalUsageCard
                                    usage={summary.usage}
                                    locale={locale()}
                                    runId={run.id}
                                  />
                                ) : null}

                                {summary.reports.length > 0 ? (
                                  <View
                                    testID={`tasks.run.reports.${run.id}`}
                                    style={{ gap: 4, paddingTop: 2 }}
                                  >
                                    <Text
                                      style={{
                                        fontSize: tokens.typography.micro,
                                        fontWeight: "600",
                                        color: palette().muted,
                                      }}
                                    >
                                      {copy().reportsHeading}
                                    </Text>
                                    {summary.reports.map((rep) => (
                                      <Text
                                        style={{
                                          fontSize: tokens.typography.micro,
                                          color: palette().text,
                                          lineHeight: 16,
                                        }}
                                      >
                                        {rep}
                                      </Text>
                                    ))}
                                  </View>
                                ) : null}

                                {pendingQuestions.map((msg) => (
                                  <ChannelQuestionCard
                                    host={props.host}
                                    owner={owner}
                                    task={full()}
                                    message={msg}
                                    locale={locale()}
                                    readOnly={props.readOnly}
                                    onReplied={() => void openTaskDetails(full(), true)}
                                  />
                                ))}

                                <RunParticipantsList
                                  runId={run.id}
                                  participants={summary.participants}
                                  locale={locale()}
                                  onOpenWorkerThread={
                                    owner
                                      ? (workerThreadId) => {
                                          const navEpoch = props.navigation.allocateNavEpoch();
                                          void props.navigation.openResolvedThread({
                                            projectId: owner.projectId,
                                            serviceGeneration: owner.serviceGeneration,
                                            threadId: workerThreadId,
                                            expectedNavEpoch: navEpoch,
                                          });
                                        }
                                      : undefined
                                  }
                                />

                                {historyMessages.length > 0 ? (
                                  <View style={{ gap: 4, paddingTop: 2 }}>
                                    <Text
                                      style={{
                                        fontSize: tokens.typography.micro,
                                        fontWeight: "600",
                                        color: palette().muted,
                                      }}
                                    >
                                      {copy().channelHeading}
                                    </Text>
                                    {historyMessages.map((msg) => (
                                      <View
                                        testID={`tasks.channel.msg.${msg.id}`}
                                        style={{
                                          padding: tokens.spacing.xs,
                                          borderRadius: tokens.radius.sm,
                                          borderWidth: 1,
                                          borderColor: palette().border,
                                          gap: 2,
                                        }}
                                      >
                                        <Text
                                          style={{
                                            fontSize: tokens.typography.micro,
                                            color: palette().muted,
                                          }}
                                        >
                                          {`${msg.kindLabel} · ${msg.statusLabel}`}
                                        </Text>
                                        {msg.text ? (
                                          <Text
                                            style={{
                                              fontSize: tokens.typography.micro,
                                              color: palette().text,
                                            }}
                                          >
                                            {msg.text}
                                          </Text>
                                        ) : null}
                                        {msg.status === "answered" && msg.answers ? (
                                          <Text
                                            style={{
                                              fontSize: tokens.typography.micro,
                                              color: palette().muted,
                                            }}
                                          >
                                            {`${copy().questionAcceptedAnswers}: ${Object.values(msg.answers).join("; ")}`}
                                          </Text>
                                        ) : null}
                                      </View>
                                    ))}
                                  </View>
                                ) : null}
                              </View>
                            );
                          })}

                          {detailHasMoreRuns() ? (
                            <View style={{ alignItems: "center", paddingTop: tokens.spacing.xs }}>
                              <Button
                                testID="tasks.detail.runs.more"
                                variant="outline"
                                size="xs"
                                loading={loadingMoreRuns()}
                                disabled={loadingMoreRuns()}
                                onPress={() => void handleLoadMoreRuns()}
                              >
                                {loadingMoreRuns() ? copy().loadingMore : copy().loadMoreRuns}
                              </Button>
                            </View>
                          ) : null}
                        </View>
                      );
                    }}
                  </View>
                </TabsContent>

                <TabsContent value="conversation">
                  <View style={{ paddingTop: tokens.spacing.sm }}>
                    {() =>
                      detailTab() === "conversation" ? (
                        <EmbeddedTaskConversationView
                          host={props.host}
                          task={full()}
                          runs={detailRuns()}
                          owner={owner}
                          locale={locale()}
                          onOpenInChat={(run) => void handleOpenRunInChat(full(), run)}
                        />
                      ) : null
                    }
                  </View>
                </TabsContent>
              </Tabs>
            </View>
          </TaskDetailSheet>
        );
      }}

      {() =>
        editorOpen() ? (
          <TaskEditorDialog
            open={editorOpen()}
            host={props.host}
            task={editingTask()}
            projects={props.projects}
            locale={locale()}
            context={{
              initialObjective: editorInitialObjective(),
              pendingSubmission: pendingCreate(),
              onCheckPending: () => void handleCheckPendingCreate(),
              onDismissPending: handleDismissPendingNotice,
              onPickFolder: props.chrome.onPickFolder,
            }}
            actions={{
              onOpenChange: (open) => editorOpen.set(open),
              onSubmit: handleEditorSubmit,
            }}
          />
        ) : null
      }

      {() => {
        const targetDelete = deletingTask();
        if (!targetDelete) return null;
        return (
          <AlertDialog
            open={Boolean(targetDelete)}
            onOpenChange={(e) => {
              if (!e.open) deletingTask.set(null);
            }}
          >
            <AlertDialogContent testID="tasks.delete.confirm">
              <AlertDialogHeader>
                <AlertDialogTitle>{copy().deleteConfirmTitle}</AlertDialogTitle>
                <AlertDialogDescription>{copy().deleteConfirmBody}</AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>{copy().cancel}</AlertDialogCancel>
                <AlertDialogAction
                  testID="tasks.delete.confirm.action"
                  variant="destructive"
                  onPress={() => void handleDeleteConfirm()}
                >
                  {copy().confirmDelete}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        );
      }}
    </View>
  );
}

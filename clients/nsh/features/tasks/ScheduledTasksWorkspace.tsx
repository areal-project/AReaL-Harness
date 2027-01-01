import { scheduleDomain, controlSchedule, markScheduleRead, saveSchedule, taskProjectId } from "./scheduleDomain";
import { hasUnreadProgress, type WorkbenchManageInputScheduleDefinition } from "../../../client-ts/src/schedules/index.ts";
import { Text, View, cleanup, signal, effect } from "nsh";
import { windowState } from "nsh/desktop";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
} from "nsh-longbridge";
import type { ScheduleRecord } from "../../../client-ts/generated/host-protocol";
import {
  type NormalizedScheduleTask,
  type ScheduleProjectRef,
  type SchedulesRecoveryNotice,
  type ScheduleWarningRecord,
} from "../../../client-ts/src/schedules/index.ts";
import { findScheduleProject } from "../../../client-ts/src/task-center-filter/index.ts";
import type { SettingsLocale } from "../../components/settings-kit/types";
import { uiLocale } from "../../shared/i18n";
import type { ClipboardWriter } from "../chat/copy";
import type { ShellHostAdapter } from "../chat/types";
import { ScheduleInspectorPane } from "./ScheduleInspectorPane";
import { ScheduleListPane } from "./ScheduleListPane";
import { ScheduledTaskModal, type ScheduledTaskSubmitValues } from "./ScheduledTaskModal";
import { schedulesCopy } from "./schedulesCopy";
import {
  canWriteHostSchedules,
  createSchedulesStore,
  hasHostSchedules,
  recoveryNoticeKey,
} from "./schedulesStore";
import { resolveNativeTaskRunJump, type NativeTaskProjectRef, type NativeTaskRunJumpOutcome } from "./tasksController";

export type ScheduledTasksWorkspaceProps = {
  host: ShellHostAdapter;
  currentProjectId?: string;
  projects: readonly NativeTaskProjectRef[];
  locale?: SettingsLocale;
  readOnly?: boolean;
  connected?: boolean;
  viewportWidth?: number;
  nowMs?: number;
  clipboardWriter?: ClipboardWriter;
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
      scheduleTaskId?: string;
    }) => Promise<boolean>;
    onJumpResolved?: (outcome: NativeTaskRunJumpOutcome) => void;
  };
  initial?: {
    selectedTaskId?: string | null;
    modalOpen?: boolean;
    modalEditTaskId?: string | null;
    modalAdvancedOpen?: boolean;
    promptExpanded?: boolean;
    menuOpen?: boolean;
    staticSnapshot?: {
      tasks: readonly ScheduleRecord[];
      warnings?: readonly ScheduleWarningRecord[];
      recovery?: SchedulesRecoveryNotice;
    };
  };
};

function toScheduleProjects(
  projects: readonly NativeTaskProjectRef[],
): ScheduleProjectRef[] {
  return projects.map((project) => ({
    id: project.projectId,
    name: project.name,
    projectless: Boolean(project.projectless),
    scheduling: {
      suppressed: Boolean(project.scheduleActivationSuppressed),
    },
  }));
}

/** 原生定时任务工作区：Master-Detail 响应式分栏（380px / 296px / 单栏），1:1 对齐 Electron TaskCenterWorkspace。 */
export function ScheduledTasksWorkspace(props: ScheduledTasksWorkspaceProps) {
  const locale = (): SettingsLocale => props.locale ?? uiLocale();
  const connected = () => props.connected ?? true;
  const scheduleProjects = () => toScheduleProjects(props.projects);
  const catalogSupported = () =>
    Boolean(props.initial?.staticSnapshot) || hasHostSchedules(props.host);
  const readOnly = () =>
    Boolean(props.readOnly) ||
    (!props.initial?.staticSnapshot && !canWriteHostSchedules(props.host, props.readOnly));

  const transport = scheduleDomain(props.host);
  const store = createSchedulesStore({
    currentProjectId: props.currentProjectId,
    host: props.host,
    getProjects: scheduleProjects,
    getNativeProject: (id) => props.projects.find((p) => p.projectId === id),
    initialSelectedTaskId: props.initial?.selectedTaskId,
    staticSnapshot: props.initial?.staticSnapshot,
  });

  type DraftState = {
    text: string;
    task?: NormalizedScheduleTask;
    openAdvanced: boolean;
  };
  const draft = signal<DraftState | null>(null);
  const deletingTask = signal<NormalizedScheduleTask | null>(null);

  store.start();
  let viewed = "";
  effect(() => {
    const task = store.detail();
    if (!task || !transport || task.id !== store.selectedTaskId() ||
        (task.scopeKind !== "project" && !(task.scopeKind === "global_internal" && transport.getConnectionState().nativeParent)) ||
        !hasUnreadProgress(task) || transport.getConnectionState().readOnly) return;
    const key = JSON.stringify([task.id, task.progressSeq]);
    if (key === viewed) return;
    viewed = key;
    void markScheduleRead(transport, taskProjectId(transport, task, scheduleProjects()), task.id, task.progressSeq ?? 0)
      .catch(error => { if (!disposed) store.setFailure(String(error)); });
  });
  if (props.initial?.modalOpen) {
    const editId = props.initial.modalEditTaskId;
    const editTarget = editId ? store.tasks().find((t) => t.id === editId) : undefined;
    draft.set({
      text: "",
      task: editTarget,
      openAdvanced: Boolean(props.initial.modalAdvancedOpen),
    });
  }

  let disposed = false;
  cleanup(() => {
    disposed = true;
    store.dispose();
  });

  const handleOpenThread = async (runId: string) => {
    const task = store.detail();
    const run = task?.runs.find((entry) => entry.runId === runId);
    if (!task || !run || task.id !== store.selectedTaskId() || task.scopeKind !== "project") return;
    const outcome = await resolveNativeTaskRunJump({
      ...props.navigation,
      host: props.host,
      sourceProjectId: task.projectId,
      taskId: task.id,
      scheduleRun: run,
      openResolvedThread: target => props.navigation.openResolvedThread({ ...target, scheduleTaskId: task.id }),
      isDisposed: () => disposed,
    });
    if (!disposed && outcome.outcome === "rpc_error") store.setFailure(outcome.error);
    props.navigation.onJumpResolved?.(outcome);
  };

  const runMutation = async (
    method: "runNow" | "stop" | "pause" | "resume" | "delete",
    task: NormalizedScheduleTask,
    expectedRunId?: string,
  ) => {
    const copy = schedulesCopy(locale());
    try {
      if (transport) {
        const action = method === "stop" ? "stopRun" :
          method === "resume" && task.completionState === "completed" ? "reopen" : method;
        await store.domainMutation(() => controlSchedule(transport, task, action, expectedRunId, false, scheduleProjects()), task, method === "delete");
        if (method === "delete") deletingTask.set(null);
        return;
      }
      const outcome = await store.mutate(
        method,
        (api, requestId) => {
          if (method === "runNow") {
            return api.call("schedules.runNow", {
              taskId: task.id,
              requestId,
              expectedRevision: task.revision,
            });
          }
          if (method === "stop") {
            return api.call("schedules.stop", {
              taskId: task.id,
              expectedRunId: expectedRunId ?? "",
              requestId,
              expectedRevision: task.revision,
            });
          }
          if (method === "pause") {
            return api.call("schedules.pause", {
              taskId: task.id,
              requestId,
              expectedRevision: task.revision,
            });
          }
          if (method === "resume") {
            return api.call("schedules.resume", {
              taskId: task.id,
              requestId,
              expectedRevision: task.revision,
            });
          }
          return api.call("schedules.delete", {
            taskId: task.id,
            requestId,
            expectedRevision: task.revision,
          });
        },
        task,
      );

      if (outcome.status === "completed") {
        if (method === "delete") deletingTask.set(null);
        return;
      }
      if (outcome.status === "rejected") {
        const owner = findScheduleProject(scheduleProjects(), task.projectId);
        if (
          method === "runNow" &&
          outcome.error === "blocked" &&
          owner?.scheduling?.suppressed === true
        ) {
          store.setFailure(copy.runBlockedProjectSuppressed);
        } else {
          store.setFailure(outcome.error);
        }
        return;
      }
      store.setFailure(copy.unknownOp);
    } catch (cause) {
      store.setFailure(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const handleSubmitModal = async (
    values: ScheduledTaskSubmitValues,
    base?: NormalizedScheduleTask,
  ) => {
    const copy = schedulesCopy(locale());
    if (transport) {
      await store.domainMutation(() => saveSchedule(transport, values, base), base);
      return;
    }
    const v1Schedule = values.schedule as WorkbenchManageInputScheduleDefinition | undefined;
    const outcome = await store.mutate(
      base ? "edit" : "create",
      (api, requestId) => {
        if (base) {
          return api.call("schedules.edit", {
            taskId: base.id,
            requestId,
            expectedRevision: base.revision,
            title: values.title,
            objective: values.objective,
            ...(v1Schedule ? { schedule: v1Schedule } : {}),
          });
        }
        return api.call("schedules.create", {
          requestId,
          expectedRevision: 0,
          scopeKind: values.scopeKind,
          ...(values.scopeKind === "project" && values.projectId
            ? { projectId: values.projectId }
            : {}),
          title: values.title,
          objective: values.objective,
          schedule: v1Schedule!,
        });
      },
      base,
      base ? undefined : { projectId: values.projectId ?? "global_internal", objective: values.objective },
    );
    if (outcome.status === "completed" || (!base && outcome.status === "unknown")) return;
    if (outcome.status === "rejected") throw new Error(outcome.error);
    throw new Error(copy.unknownOp);
  };

  return (
    <View
      testID="native.tasks.root"
      class="flex-1 min-w-0 h-full flex-col bg-background"
    >
      {() => {
        const copy = schedulesCopy(locale());
        const currentRecovery = store.recovery();
        const currentRecoveryKey = recoveryNoticeKey(currentRecovery);
        const showRecoveryBanner = Boolean(
          connected() &&
            currentRecovery &&
            currentRecoveryKey &&
            store.dismissedRecoveryKey() !== currentRecoveryKey,
        );
        const needsUpgrade = store.needsUpgrade() || (connected() && !catalogSupported() && Boolean(props.onRestartHostWhenIdle));
        const currentFailure = needsUpgrade ? copy.upgradeHost : store.failure();
        const pendingCreate = store.pendingCreate();
        const selectedId = store.selectedTaskId();
        const isSplit = Boolean(selectedId);
        const width =
          props.viewportWidth ??
          windowState()?.contentBounds.size.width ??
          windowState()?.bounds.size.width ??
          1440;
        const singlePane = width <= 680;
        const railWidthClass = width <= 1120 ? "w-[296px]" : "w-[380px]";
        const projects = scheduleProjects();
        const activeDraft = draft();
        const pendingDelete = deletingTask();

        return (
          <View class="flex-1 min-w-0 h-full flex-col">
            {/* Schedules Recovery Banner */}
            {showRecoveryBanner && currentRecovery ? (
              <View class="px-6 pt-3 shrink-0">
                <Alert variant="warning" testID="tasks.recovery.banner">
                  <AlertDescription>
                    {copy.recovered(currentRecovery.backupPath)}
                  </AlertDescription>
                  <AlertAction>
                    <Button
                      variant="ghost"
                      size="xs"
                      testID="tasks.recovery.dismiss"
                      onPress={() => store.dismissRecovery()}
                    >
                      {copy.dismissRecovery}
                    </Button>
                  </AlertAction>
                </Alert>
              </View>
            ) : null}

            {pendingCreate ? (
              <Alert variant="warning" testID="tasks.create.pending">
                <AlertDescription>{copy.unknownOp}</AlertDescription>
                <AlertAction>
                  <Button
                    variant="outline"
                    size="xs"
                    testID="tasks.create.check"
                    disabled={pendingCreate.checking || !connected()}
                    onPress={() => void store.checkCreate()}
                  >
                    {copy.checkReceipt}
                  </Button>
                </AlertAction>
              </Alert>
            ) : null}

            {/* Schedule Failure Alert */}
            {currentFailure ? (
              <View class="px-6 pt-3 shrink-0">
                <Alert variant={needsUpgrade ? "warning" : "destructive"} testID="tasks.failure.banner">
                  <AlertDescription>{currentFailure}</AlertDescription>
                  {needsUpgrade ? props.onRestartHostWhenIdle ? (
                    <AlertAction>
                      <Button variant="outline" size="xs" testID="tasks.failure.restart" onPress={props.onRestartHostWhenIdle}>
                        {copy.restartHost}
                      </Button>
                    </AlertAction>
                  ) : null : <AlertAction>
                    <Button
                      variant="outline"
                      size="xs"
                      testID="tasks.failure.retry"
                      onPress={() => {
                        store.clearFailure();
                        void store.refresh();
                      }}
                    >
                      {copy.retry}
                    </Button>
                  </AlertAction>}
                </Alert>
              </View>
            ) : null}

            {/* Master-Detail Split Layout */}
            <View
              testID="tasks.masterDetail"
              class="flex-1 min-h-0 min-w-0 flex-row"
            >
              {!singlePane || !isSplit ? (
                <View
                  testID="tasks.masterDetail.left"
                  class={
                    isSplit && !singlePane
                      ? `${railWidthClass} shrink-0 h-full border-r border-border flex-col`
                      : "flex-1 min-w-0 h-full flex-col"
                  }
                >
                  <ScheduleListPane
                    currentProjectId={props.currentProjectId}
                    tracking={Boolean(transport)}
                    split={isSplit && !singlePane}
                    tasks={store.tasks()}
                    projects={projects}
                    warnings={store.warnings()}
                    selectedTaskId={selectedId}
                    locale={locale()}
                    connected={connected()}
                    catalogSupported={!needsUpgrade && catalogSupported()}
                    upgradeShown={needsUpgrade}
                    createPending={Boolean(pendingCreate)}
                    loading={store.loading()}
                    loaded={store.loaded()}
                    readOnly={needsUpgrade || readOnly()}
                    resumingProjectId={store.resumingProjectId()}
                    nowMs={props.nowMs}
                    onSelectTask={(taskId) => store.selectTask(taskId)}
                    onBeginCreate={(text = "") =>
                      draft.set({ text, openAdvanced: false })
                    }
                    onResumeProjectScheduling={(pid) =>
                      void store.resumeProjectScheduling(pid)
                    }
                  />
                </View>
              ) : null}

              {isSplit ? (
                <ScheduleInspectorPane
                  task={store.detail()}
                  loading={store.detailLoading()}
                  projects={projects}
                  warnings={store.warnings()}
                  locale={locale()}
                  connected={connected()}
                  readOnly={needsUpgrade || readOnly()}
                  busy={Boolean(store.busyTaskId())}
                  resumingProjectId={store.resumingProjectId()}
                  initialPromptExpanded={props.initial?.promptExpanded}
                  initialMenuOpen={props.initial?.menuOpen}
                  clipboardWriter={props.clipboardWriter}
                  onClose={() => store.selectTask("")}
                  onEdit={(task, openAdvanced) =>
                    draft.set({ text: "", task, openAdvanced })
                  }
                  onRunNow={(task) => void runMutation("runNow", task)}
                  onStopRun={(task, runId) => void runMutation("stop", task, runId)}
                  onTogglePause={(task) =>
                    void runMutation(task.paused ? "resume" : "pause", task)
                  }
                  onRequestDelete={(task) => deletingTask.set(task)}
                  onResumeProjectScheduling={(pid) =>
                    void store.resumeProjectScheduling(pid)
                  }
                  onOpenThread={(runId) => void handleOpenThread(runId)}
                  canResolveRun={Boolean(props.host.resolveTaskRunThread)}
                  onReadInternalHistory={(taskId, runId) =>
                    store.readInternalRunHistory(taskId, runId)
                  }
                />
              ) : null}
            </View>

            {/* Delete Confirmation AlertDialog */}
            <AlertDialog
              open={pendingDelete !== null}
              onOpenChange={(ev) => {
                // AlertDialog requests close before Action.onPress. Keep the target mounted until confirmation runs.
                if (!ev.open && ev.reason !== "select" && !store.busyTaskId()) deletingTask.set(null);
              }}
            >
              {() => {
                const target = deletingTask();
                if (!target) return null;
                return (
                  <AlertDialogContent testID="tasks.delete.dialog">
                    <AlertDialogHeader>
                      <AlertDialogTitle>{copy.deleteDialogTitle}</AlertDialogTitle>
                      <AlertDialogDescription>
                        {copy.deleteDialogDescription}
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel
                        testID="tasks.delete.cancel"
                        disabled={Boolean(store.busyTaskId())}
                        onPress={() => deletingTask.set(null)}
                      >
                        {copy.deleteDialogCancel}
                      </AlertDialogCancel>
                      <AlertDialogAction
                        variant="destructive"
                        testID="tasks.delete.confirm"
                        disabled={Boolean(store.busyTaskId())}
                        onPress={() => void runMutation("delete", target)}
                      >
                        {copy.deleteDialogConfirm}
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                );
              }}
            </AlertDialog>

            {/* Create / Edit Modal */}
            {activeDraft ? (
              <ScheduledTaskModal
                tracking={Boolean(transport)}
                open
                task={activeDraft.task}
                projects={projects}
                locale={locale()}
                initialObjective={activeDraft.text}
                initialAdvancedOpen={activeDraft.openAdvanced}
                onClose={() => draft.set(null)}
                onSubmit={handleSubmitModal}
                onReloadLatest={(taskId) => store.readLatestTask(taskId)}
              />
            ) : null}
          </View>
        );
      }}
    </View>
  );
}

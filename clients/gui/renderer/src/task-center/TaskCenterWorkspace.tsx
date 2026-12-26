import {
  Button,
  ConfirmDialog,
  CopyButton,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@areal/ui-web";
import {
  ArrowUpRight,
  CalendarClock,
  ChevronDown,
  ChevronUp,
  Info,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  Square,
  Trash2,
  X,
} from "lucide-react";
import { useI18n } from "../i18n/IntlProvider.js";
import { UiMessageError } from "../i18n/uiMessage.js";
import { safeReadString, safeWritePreference } from "../resilience/safeStorage.js";
import { Fragment, useLayoutEffect, useState, useRef, type ReactNode } from "react";
import type { Data } from "../services.js";
import type { TaskCenterProps } from "./types.js";
import { TaskList } from "./TaskList.js";
import { ScheduledWorkspace } from "../ScheduledTasks.js";
import { WorkspaceHeader } from "../app-shell/WorkbenchShell.js";
import { ScheduledTaskDialog } from "../ScheduledTaskEditDialog.js";
import { errorText } from "../errors/errorCopy.js";
import { useTaskReadOnly } from "../PlatformReadContext.js";
import { scheduleRow, scheduleMutation, scheduleProject, scheduleTitle } from "./scheduleClient.js";
import { useHostSchedules } from "./useTaskDetails.js";
import { describeSchedule, scheduledTaskState, scheduleTimeZone } from "../scheduleText.js";
import {
  budgetUsageState,
  displayTaskTitle,
  formatCompactTokens,
  formatRunTimestamp,
  taskKey,
} from "./taskPresentation.js";
import { RunHistory } from "./RunHistory.js";
import { ScheduleWarningsNotice } from "./ScheduleWarningsNotice.js";

export function ScheduleFailure({ error, retry }: { error: string; retry: () => void }) {
  const { t } = useI18n();
  return error ? (
    <p role="alert" className="task-plan-note task-failure-banner">
      {error}
      <Button variant="outline" size="sm" onClick={retry}>
        {t("operations.schedules.retry")}
      </Button>
    </p>
  ) : null;
}

const INLINE_TOKEN_RE =
  /(`[^`]+`|\/(?:Users|workspace|private\/tmp|opt|etc|var)\/[^\s，。；、）)]+|\b(?:AGENTS\.override\.md|AGENTS\.md|git status|staged|unstaged|untracked|diff|push|pnpm\s+\S+)\b|--[a-z][a-z0-9-]*)/g;

/** 轻量渲染指令正文中的路径与命令代码片段，保持中文自然混排节奏。 */
function renderInstructionProse(raw: string): ReactNode[] {
  const parts = raw.split(INLINE_TOKEN_RE);
  return parts.map((segment, index) => {
    if (!segment) return null;
    if (segment.startsWith("`") && segment.endsWith("`") && segment.length >= 2) {
      return (
        <code key={index} className="task-inline-code task-inline-code-nowrap">
          {segment.slice(1, -1)}
        </code>
      );
    }
    if (segment.startsWith("/")) {
      return (
        <code key={index} className="task-inline-code task-inline-code-path">
          {segment}
        </code>
      );
    }
    if (
      segment.startsWith("--") ||
      /^(?:AGENTS\.override\.md|AGENTS\.md|git status|staged|unstaged|untracked|diff|push|pnpm\s+\S+)$/.test(
        segment,
      )
    ) {
      return (
        <code key={index} className="task-inline-code task-inline-code-nowrap">
          {segment}
        </code>
      );
    }
    return <Fragment key={index}>{segment}</Fragment>;
  });
}

export function TaskCenterWorkspace({
  schedules,
  projects,
  projectTitles,
  connected,
  action,
  navigation,
  onOpenThread,
  target,
  catalogRequest,
}: TaskCenterProps) {
  const { t, locale } = useI18n();
  const readOnly = useTaskReadOnly();
  const [selected, select] = useState(target?.taskId ?? "");
  const [draft, setDraft] = useState<{ text: string; task?: Data; openAdvanced?: boolean }>();
  const [busyTaskId, setBusyTaskId] = useState("");
  const [resumingProjectId, setResumingProjectId] = useState("");
  const [error, setError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [promptExpanded, setPromptExpanded] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const busy = !!busyTaskId;

  useLayoutEffect(() => {
    select(target?.taskId ?? "");
    setDraft(undefined);
    setConfirmDelete(false);
    setPromptExpanded(false);
  }, [target, catalogRequest]);

  const dismissalKey = "areal-dismissed-schedules-recovery";
  const [dismissed, setDismissed] = useState(() => safeReadString(dismissalKey));
  const { rows, detail, warnings, recovery, failure, loaded, refresh } = useHostSchedules(
    schedules,
    connected,
    selected,
  );
  const recoveryId = JSON.stringify([recovery?.backupPath, recovery?.recoveredAt]);
  const dismissRecovery = () => {
    setDismissed(recoveryId);
    safeWritePreference(dismissalKey, recoveryId);
  };
  const task = detail ? scheduleRow(detail, projects) : undefined;
  const listed = rows.map((row) => scheduleRow(row, projects));
  const selectedRow = listed.find((row) => row.id === selected);
  const selectedKey = selectedRow ? taskKey(selectedRow) : "";
  const current = task?.runs.find((r: Data) =>
    ["pending", "held", "running", "dispatching", "cancelling", "unknown_live"].includes(r.status),
  );

  const mutate = async (method: string, fields: Data, base?: Data) => {
    if (!schedules || busy) throw new Error(t("operations.schedules.disconnectedCatalog"));
    setBusyTaskId(base?.id ?? "__create__");
    setError("");
    try {
      const result = await scheduleMutation(schedules, method, {
        ...fields,
        requestId: crypto.randomUUID(),
        expectedRevision: base?.revision ?? 0,
        ...(base ? { taskId: base.id } : {}),
      });
      if (result.status !== "completed") {
        const baseProject = base ? projects.find((p) => p.id === base.projectId) : undefined;
        if (
          method === "runNow" &&
          result.error === "blocked" &&
          baseProject?.scheduling?.suppressed === true
        ) {
          throw new UiMessageError({
            id: "operations.schedules.runBlockedProjectSuppressed",
          });
        }
        throw new Error(result.error ?? t("operations.schedules.unknown"));
      }
      if (method === "create") select(result.taskId);
      if (method === "delete") {
        setConfirmDelete(false);
        select("");
      }
      await refresh();
    } finally {
      setBusyTaskId("");
    }
  };
  const runFor = (base: Data | undefined, method: string, params: Data = {}) =>
    void mutate(method, params, base).catch((e) => setError(errorText(t, e)));
  const run = (method: string, params: Data = {}) => runFor(task, method, params);

  const resumeProjectScheduling = async (id: string) => {
    if (!connected || resumingProjectId) return;
    setResumingProjectId(id);
    setError("");
    try {
      await action("connect", { projectId: id, resumeScheduling: true });
      await refresh();
    } catch (e) {
      setError(errorText(t, e));
    } finally {
      setResumingProjectId("");
    }
  };

  const taskProject = task ? projects.find((p) => p.id === task.projectId) : undefined;
  const isGlobal = task?.scopeKind === "global_internal";
  const projectSuppressed = Boolean(
    task && !isGlobal && taskProject?.scheduling?.suppressed === true && !task.deleteRequested,
  );
  const detailWarnings = task
    ? warnings.filter((w) => {
        if (
          projectSuppressed &&
          (w.reason === "suppressed" || w.reason === "scheduling_suppressed")
        ) {
          return false;
        }
        const mapped = scheduleProject(projects, w.projectId);
        return mapped?.id === task.projectId || w.projectId === task.projectId;
      })
    : [];
  const detailState = task ? scheduledTaskState(task, taskProject, t) : undefined;
  const usage = task ? budgetUsageState(task.tokensUsed, task.tokenBudget) : undefined;
  const showBudgetNotice = Boolean(
    task &&
    usage &&
    usage.budget > 0 &&
    (usage.overBudget || usage.exhausted || task.remainingBudget === 0),
  );
  const objectiveText = String(task?.objective ?? "");
  const runsDescending = task && Array.isArray(task.runs) ? [...task.runs].reverse() : [];
  const lastRun = runsDescending[0] ?? task?.latestRun;
  const latestThreadRun = runsDescending.find((entry: Data) => Boolean(entry.threadId));
  const lastRunText =
    lastRun?.scheduledAt != null
      ? formatRunTimestamp(lastRun.scheduledAt, locale, scheduleTimeZone(task ?? {}))
      : "";
  const scopeLabel = task
    ? isGlobal
      ? t("operations.schedules.globalShort")
      : (taskProject?.name ?? task.projectId)
    : "";
  const subtitleParts = task
    ? [
        describeSchedule(task, t),
        scopeLabel,
        task.deleteRequested
          ? t("operations.schedules.deleting")
          : task.paused
            ? t("operations.schedules.paused")
            : detailState?.kind === "finished"
              ? t("operations.schedules.finishedGroup")
              : detailState?.kind === "running"
                ? t("operations.schedules.running")
                : null,
      ].filter(Boolean)
    : [];
  const canRunNow = Boolean(
    task && connected && !busy && !current && !task.importBlocked && task.remainingBudget !== 0,
  );

  return (
    <section
      className={`task-center text-ui-base ${selected ? "has-detail" : ""}`}
      aria-label={t("operations.schedules.center")}
    >
      <WorkspaceHeader>{navigation}</WorkspaceHeader>
      {connected && recovery && dismissed !== recoveryId && (
        <div className="task-warnings-notice" role="status">
          <div className="task-warnings-item">
            <span className="task-warnings-reason">
              {t("operations.schedules.recovered", { path: recovery.backupPath })}
            </span>
            <Button variant="ghost" onClick={dismissRecovery}>
              {t("operations.schedules.dismissRecovery")}
            </Button>
          </div>
        </div>
      )}
      <ScheduleFailure
        error={error || failure}
        retry={() => {
          setError("");
          void refresh();
        }}
      />
      <ScheduledWorkspace>
        <div className="task-master-detail" data-split={selected ? "true" : "false"}>
          <TaskList
            split={!!selected}
            newTaskButton={button}
            connected={connected}
            beginCreate={async (text = "") => setDraft({ text })}
            resumeScheduling={resumeProjectScheduling}
            projects={projects}
            projectTitles={projectTitles}
            catalog={{}}
            warnings={warnings}
            projection={{
              listed,
              listedTask: task,
              catalogSupported: !!schedules,
              failedProjects: [],
              loading: !loaded,
              initialLoading: !!schedules && connected && !loaded,
              fresh: loaded,
              moreAvailable: false,
            }}
            selected={selectedKey}
            busyTaskId={busyTaskId}
            onSelect={(key) => {
              setPromptExpanded(false);
              setConfirmDelete(false);
              select(listed.find((r) => taskKey(r) === key)?.id ?? "");
            }}
            onTogglePause={(row) => runFor(row, row.paused ? "resume" : "pause")}
            onRunNow={(row) => runFor(row, "runNow")}
            refresh={refresh}
          />
          {selected && (
            <main className="task-conversation task-inspector" data-task-id={selected}>
              <header className="task-inspector-header">
                <div className="task-inspector-head-left">
                  <span className="task-inspector-head-icon" aria-hidden="true">
                    <CalendarClock size={16} />
                  </span>
                  <div className="task-inspector-titles">
                    <h2 className="task-inspector-title">
                      {task ? displayTaskTitle(task) : t("operations.schedules.reading")}
                    </h2>
                    {subtitleParts.length > 0 && (
                      <div className="task-inspector-subtitle">{subtitleParts.join(" · ")}</div>
                    )}
                  </div>
                </div>
                <div className="task-inspector-actions">
                  {task && !readOnly && !task.deleteRequested && (
                    <>
                      <DropdownMenu>
                        <DropdownMenuTrigger
                          render={
                            <Button
                              type="button"
                              size="icon-sm"
                              variant="ghost-subtle"
                              aria-label={t("operations.schedules.more")}
                              title={t("operations.schedules.more")}
                              disabled={busy}
                              data-testid="task-inspector-more"
                            />
                          }
                        >
                          <MoreHorizontal size={16} aria-hidden="true" />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem disabled={!canRunNow} onClick={() => run("runNow")}>
                            <Play size={14} aria-hidden="true" />
                            <span>{t("operations.runNow")}</span>
                          </DropdownMenuItem>
                          {current && (
                            <DropdownMenuItem
                              disabled={!connected || busy || current.cancelRequested}
                              onClick={() => run("stop", { expectedRunId: current.runId })}
                            >
                              <Square size={13} aria-hidden="true" />
                              <span>{t("operations.schedules.stopRun")}</span>
                            </DropdownMenuItem>
                          )}
                          <DropdownMenuItem
                            disabled={!connected || busy || task.cancelled}
                            onClick={() => run(task.paused ? "resume" : "pause")}
                          >
                            {task.paused ? (
                              <Play size={14} aria-hidden="true" />
                            ) : (
                              <Pause size={14} aria-hidden="true" />
                            )}
                            <span>
                              {t(
                                task.paused
                                  ? "operations.schedules.enableTask"
                                  : "operations.schedules.pauseTask",
                              )}
                            </span>
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem
                            variant="destructive"
                            disabled={!connected || busy}
                            onClick={() => setConfirmDelete(true)}
                          >
                            <Trash2 size={14} aria-hidden="true" />
                            <span>{t("operations.schedules.deleteTask")}</span>
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                      <Button
                        type="button"
                        size="icon-sm"
                        variant="ghost-subtle"
                        disabled={!connected || busy}
                        aria-label={t("operations.schedules.editTitle")}
                        title={t("operations.schedules.editTitle")}
                        data-testid="task-inspector-edit"
                        onClick={() => setDraft({ text: "", task, openAdvanced: false })}
                      >
                        <Pencil size={14} aria-hidden="true" />
                      </Button>
                    </>
                  )}
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost-subtle"
                    aria-label={t("operations.schedules.backToList")}
                    title={t("operations.schedules.closeDetail")}
                    data-testid="task-inspector-close"
                    onClick={() => {
                      setConfirmDelete(false);
                      setPromptExpanded(false);
                      select("");
                    }}
                  >
                    <X size={16} aria-hidden="true" />
                  </Button>
                </div>
              </header>

              <div className="task-detail-scroll">
                <div className="task-detail-inner">
                  <ScheduleWarningsNotice warnings={detailWarnings} projects={projects} />
                  {!task ? (
                    <p role="status" className="task-conversation-pending">
                      {t("operations.schedules.reading")}
                    </p>
                  ) : (
                    <>
                      {projectSuppressed && taskProject && (
                        <div
                          className="task-calm-notice"
                          role="status"
                          data-testid="task-project-suppressed-notice"
                        >
                          <div className="task-calm-notice-left">
                            <span className="task-warnings-dot" aria-hidden="true" />
                            <span className="task-calm-notice-copy">
                              {t("operations.schedules.inspectorProjectSuppressedNotice")}
                            </span>
                          </div>
                          {!readOnly && (
                            <div className="task-calm-notice-action">
                              <Button
                                type="button"
                                variant="outline"
                                size="xs"
                                disabled={
                                  !connected || busy || resumingProjectId === taskProject.id
                                }
                                data-testid="task-project-suppressed-resume"
                                onClick={() => void resumeProjectScheduling(taskProject.id)}
                              >
                                {t("recovery.resumeScheduling")}
                              </Button>
                            </div>
                          )}
                        </div>
                      )}

                      {showBudgetNotice && usage && (
                        <div
                          className="task-calm-notice"
                          role="status"
                          data-testid="task-budget-notice"
                        >
                          <div className="task-calm-notice-left">
                            <span className="task-calm-notice-icon" aria-hidden="true">
                              <Info size={14} />
                            </span>
                            <span>
                              {t("operations.schedules.budgetAutoPausedNotice", {
                                used: formatCompactTokens(usage.used),
                                budget: formatCompactTokens(usage.budget),
                              })}
                            </span>
                          </div>
                          {!readOnly && !task.deleteRequested && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              disabled={!connected || busy}
                              data-testid="task-budget-notice-action"
                              onClick={() => setDraft({ text: "", task, openAdvanced: true })}
                            >
                              {t("operations.schedules.adjustBudget")}
                            </Button>
                          )}
                        </div>
                      )}

                      {runsDescending.length > 0 ? (
                        <>
                          <div className="task-last-run-block">
                            {lastRunText && (
                              <div className="task-last-run-meta">
                                {t("operations.schedules.lastRunAt", { time: lastRunText })}
                              </div>
                            )}
                            {latestThreadRun && !isGlobal && (
                              <div className="task-open-chat-wrap">
                                <Button
                                  type="button"
                                  variant="ghost-subtle"
                                  size="sm"
                                  disabled={!connected}
                                  data-testid="task-open-latest-thread"
                                  onClick={() =>
                                    onOpenThread(task.projectId, latestThreadRun.threadId)
                                  }
                                >
                                  {t("operations.schedules.openChat")}
                                  <ArrowUpRight size={14} aria-hidden="true" />
                                </Button>
                              </div>
                            )}
                          </div>

                          <section
                            className="task-runs-section"
                            aria-label={t("operations.runHistory")}
                          >
                            <div className="task-section-row">
                              <h3 className="task-section-label">
                                <span>{t("operations.runHistory")}</span>
                                <span className="task-section-count">{runsDescending.length}</span>
                              </h3>
                            </div>
                            <RunHistory
                              task={task}
                              connected={connected}
                              onOpenThread={onOpenThread}
                            />
                          </section>
                        </>
                      ) : (
                        <p className="task-runs-empty">{t("operations.schedules.noRuns")}</p>
                      )}

                      {objectiveText && (
                        <section
                          className="task-instruction-disclosure"
                          aria-label={t("operations.schedules.instructionTitle")}
                        >
                          <div className="task-section-row">
                            <div className="task-disclosure-trigger-wrap">
                              <Button
                                type="button"
                                variant="ghost-subtle"
                                size="sm"
                                aria-expanded={promptExpanded}
                                data-testid="task-instruction-toggle"
                                onClick={() => setPromptExpanded((value) => !value)}
                              >
                                {t("operations.schedules.viewInstruction")}
                                {promptExpanded ? (
                                  <ChevronUp size={14} aria-hidden="true" />
                                ) : (
                                  <ChevronDown size={14} aria-hidden="true" />
                                )}
                              </Button>
                            </div>
                            {promptExpanded && (
                              <CopyButton
                                text={objectiveText}
                                labels={{
                                  copy: t("operations.schedules.copyObjective"),
                                  copied: t("recovery.copied"),
                                  failed: t("content.copyFailed"),
                                }}
                              />
                            )}
                          </div>
                          {promptExpanded && (
                            <p
                              className="task-instruction-prose"
                              data-testid="task-instruction-prose"
                            >
                              {renderInstructionProse(objectiveText)}
                            </p>
                          )}
                        </section>
                      )}
                    </>
                  )}
                </div>
              </div>
            </main>
          )}
        </div>
      </ScheduledWorkspace>
      <ConfirmDialog
        open={confirmDelete && !!task}
        onOpenChange={setConfirmDelete}
        title={t("operations.schedules.deleteDialogTitle")}
        description={t("operations.schedules.deleteDialogDescription")}
        confirmLabel={t("operations.schedules.deleteDialogConfirm")}
        cancelLabel={t("operations.schedules.deleteDialogCancel")}
        tone="destructive"
        pending={busy}
        onConfirm={() => run("delete")}
      />
      {draft && (
        <ScheduledTaskDialog
          task={draft.task}
          projects={projects}
          initialObjective={draft.text}
          initialAdvancedOpen={draft.openAdvanced}
          action={action}
          onClose={() => setDraft(undefined)}
          onSubmit={async (values) => {
            const project = values.projectId !== "global_internal";
            await mutate(
              draft.task ? "edit" : "create",
              {
                title: scheduleTitle(values.title ?? draft.task?.title, values.objective),
                objective: values.objective,
                ...(values.scheduleV2 ? { schedule: values.scheduleV2 } : {}),
                ...(draft.task
                  ? {}
                  : project
                    ? { scopeKind: "project", projectId: values.projectId }
                    : { scopeKind: "global_internal" }),
              },
              draft.task,
            );
          }}
        />
      )}
    </section>
  );
}

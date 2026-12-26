import { Button, ConfirmDialog, CopyButton, TitleTooltip } from "@areal/ui-web";
import {
  CalendarClock,
  Clock,
  Folder,
  Globe,
  Pause,
  Pencil,
  Play,
  Square,
  Trash2,
} from "lucide-react";
import { useI18n } from "../i18n/IntlProvider.js";
import { useLayoutEffect, useState, useRef } from "react";
import type { Data } from "../services.js";
import type { TaskCenterProps } from "./types.js";
import { TaskList } from "./TaskList.js";
import { ScheduledWorkspace } from "../ScheduledTasks.js";
import { WorkspaceHeader } from "../app-shell/WorkbenchShell.js";
import { NavigationBackIcon } from "../interfaceIcons.js";
import { ScheduledTaskDialog } from "../ScheduledTaskEditDialog.js";
import { errorText } from "../errors/errorCopy.js";
import { useTaskReadOnly } from "../PlatformReadContext.js";
import { scheduleRow, scheduleMutation, scheduleProject, scheduleTitle } from "./scheduleClient.js";
import { useHostSchedules } from "./useTaskDetails.js";
import {
  describeMoment,
  describeSchedule,
  scheduledTaskState,
  scheduledTaskStateLabel,
  scheduleTimeZone,
} from "../scheduleText.js";
import {
  budgetUsageState,
  formatCompactTokens,
  formatExactTokens,
  formatRunTimestamp,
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

const taskStateTone = (kind: string) => {
  switch (kind) {
    case "enabled":
      return "success";
    case "running":
      return "running";
    case "waiting":
      return "info";
    case "attention":
      return "warning";
    default:
      return "neutral";
  }
};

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
  const [draft, setDraft] = useState<{ text: string; task?: Data }>();
  const [busyTaskId, setBusyTaskId] = useState("");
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

  const { rows, detail, warnings, failure, loaded, refresh } = useHostSchedules(
    schedules,
    connected,
    selected,
  );
  const task = detail ? scheduleRow(detail, projects) : undefined;
  const listed = rows.map((row) => scheduleRow(row, projects));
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
      if (result.status !== "completed")
        throw new Error(result.error ?? t("operations.schedules.unknown"));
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

  const taskProject = task ? projects.find((p) => p.id === task.projectId) : undefined;
  const detailWarnings = task
    ? warnings.filter((w) => {
        const mapped = scheduleProject(projects, w.projectId);
        return mapped?.id === task.projectId || w.projectId === task.projectId;
      })
    : [];
  const detailState = task ? scheduledTaskState(task, taskProject, t) : undefined;
  const usage = task ? budgetUsageState(task.tokensUsed, task.tokenBudget) : undefined;
  const objectiveText = String(task?.objective ?? "");
  const isLongPrompt = objectiveText.length > 320 || objectiveText.split("\n").length > 5;
  const lastRun = task ? (task.latestRun ?? task.runs?.at(-1)) : undefined;
  const nextRunText =
    task && !task.paused && task.nextRunAt != null
      ? describeMoment(task.nextRunAt, t, scheduleTimeZone(task))
      : "";
  const lastRunText =
    lastRun?.scheduledAt != null
      ? formatRunTimestamp(lastRun.scheduledAt, locale, scheduleTimeZone(task ?? {}))
      : "";

  return (
    <section
      className={`task-center text-ui-base ${selected ? "has-detail" : ""}`}
      aria-label={t("operations.schedules.center")}
    >
      <WorkspaceHeader>{navigation}</WorkspaceHeader>
      <ScheduleFailure
        error={error || failure}
        retry={() => {
          setError("");
          void refresh();
        }}
      />
      <ScheduledWorkspace>
        <TaskList
          hidden={!!selected}
          newTaskButton={button}
          connected={connected}
          beginCreate={async (text = "") => setDraft({ text })}
          resumeScheduling={async (id) => {
            try {
              await action("connect", { projectId: id, resumeScheduling: true });
              await refresh();
            } catch (e) {
              setError(errorText(t, e));
            }
          }}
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
          selected=""
          busyTaskId={busyTaskId}
          onSelect={(key) => {
            setPromptExpanded(false);
            select(listed.find((r) => r.projectId + ":" + r.id === key)?.id ?? "");
          }}
          onTogglePause={(row) => runFor(row, row.paused ? "resume" : "pause")}
          onRunNow={(row) => runFor(row, "runNow")}
          refresh={refresh}
        />
        {selected && (
          <main className="task-conversation" data-task-id={selected}>
            <header className="task-detail-topbar">
              <div className="task-detail-topbar-inner">
                <div className="task-detail-back">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setConfirmDelete(false);
                      select("");
                    }}
                  >
                    <NavigationBackIcon />
                    {t("operations.schedules.backToList")}
                  </Button>
                </div>
                {task && !readOnly && !task.deleteRequested && (
                  <div className="task-detail-actions">
                    <Button
                      variant="default"
                      size="sm"
                      disabled={
                        !connected ||
                        busy ||
                        !!current ||
                        task.importBlocked ||
                        task.remainingBudget === 0
                      }
                      onClick={() => run("runNow")}
                    >
                      <Play size={14} aria-hidden="true" />
                      {t("operations.runNow")}
                    </Button>
                    {current && (
                      <Button
                        disabled={!connected || busy || current.cancelRequested}
                        variant="warning"
                        size="sm"
                        onClick={() => run("stop", { expectedRunId: current.runId })}
                      >
                        <Square size={13} aria-hidden="true" />
                        {t("operations.schedules.stopRun")}
                      </Button>
                    )}
                    <Button
                      disabled={!connected || busy}
                      variant="outline"
                      size="sm"
                      onClick={() => setDraft({ text: "", task })}
                    >
                      <Pencil size={14} aria-hidden="true" />
                      {t("operations.schedules.editTitle")}
                    </Button>
                    <Button
                      disabled={!connected || busy}
                      variant="outline"
                      size="sm"
                      onClick={() => run(task.paused ? "resume" : "pause")}
                    >
                      {task.paused ? (
                        <Play size={14} aria-hidden="true" />
                      ) : (
                        <Pause size={14} aria-hidden="true" />
                      )}
                      {t(
                        task.paused ? "operations.schedules.enable" : "operations.schedules.pause",
                      )}
                    </Button>
                    <Button
                      variant="destructive-subtle"
                      size="sm"
                      disabled={!connected || busy}
                      onClick={() => setConfirmDelete(true)}
                    >
                      <Trash2 size={14} aria-hidden="true" />
                      {t("operations.schedules.delete")}
                    </Button>
                  </div>
                )}
              </div>
            </header>
            <div className="task-detail-scroll">
              <div className="task-detail-column">
                <ScheduleWarningsNotice warnings={detailWarnings} projects={projects} />
                {!task ? (
                  <p role="status" className="task-conversation-pending">
                    {t("operations.schedules.reading")}
                  </p>
                ) : (
                  <>
                    <section className="task-detail-hero">
                      <div className="task-detail-title-row">
                        <h2 className="task-detail-title">{task.title}</h2>
                        {detailState && (
                          <span
                            className="task-status-pill"
                            data-tone={taskStateTone(detailState.kind)}
                            role="status"
                          >
                            <span className="task-status-dot" aria-hidden="true" />
                            <span>{scheduledTaskStateLabel(detailState, t)}</span>
                          </span>
                        )}
                      </div>
                      <div className="task-detail-meta-row">
                        <span className="task-meta-pill">
                          {task.scopeKind === "global_internal" ? (
                            <Globe size={12} aria-hidden="true" />
                          ) : (
                            <Folder size={12} aria-hidden="true" />
                          )}
                          <span>
                            {task.scopeKind === "global_internal"
                              ? t("operations.schedules.globalShort")
                              : (taskProject?.name ?? task.projectId)}
                          </span>
                        </span>
                        <span className="task-meta-pill">
                          <Clock size={12} aria-hidden="true" />
                          <span>{describeSchedule(task, t)}</span>
                        </span>
                        {nextRunText && (
                          <span className="task-meta-pill">
                            <CalendarClock size={12} aria-hidden="true" />
                            <span>{t("operations.schedules.next", { time: nextRunText })}</span>
                          </span>
                        )}
                        {!nextRunText && lastRunText && (
                          <span className="task-meta-pill">
                            <CalendarClock size={12} aria-hidden="true" />
                            <span>{t("operations.schedules.lastRun", { time: lastRunText })}</span>
                          </span>
                        )}
                      </div>
                      {task.deleteRequested && (
                        <p role="status" className="task-meta-cached">
                          {t("operations.schedules.deleting")}
                        </p>
                      )}
                    </section>

                    <section
                      className="task-inspector-card"
                      aria-label={t("operations.schedules.instructionTitle")}
                    >
                      <div className="task-inspector-card-header">
                        <h3 className="task-inspector-card-title">
                          {t("operations.schedules.instructionTitle")}
                        </h3>
                        <CopyButton
                          text={objectiveText}
                          labels={{
                            copy: t("operations.schedules.copyObjective"),
                            copied: t("recovery.copied"),
                            failed: t("content.copyFailed"),
                          }}
                        />
                      </div>
                      <div className="task-inspector-card-body">
                        <p
                          className="task-prompt-text"
                          data-clamped={isLongPrompt && !promptExpanded ? "true" : undefined}
                        >
                          {objectiveText}
                        </p>
                        {isLongPrompt && (
                          <div className="task-prompt-toggle">
                            <Button
                              variant="ghost"
                              size="xs"
                              onClick={() => setPromptExpanded((value) => !value)}
                            >
                              {t(
                                promptExpanded
                                  ? "operations.schedules.collapseInstruction"
                                  : "operations.schedules.expandInstruction",
                              )}
                            </Button>
                          </div>
                        )}
                      </div>
                    </section>

                    {usage && (
                      <section
                        className="task-inspector-card"
                        data-testid="task-usage-card"
                        aria-label={t("common.schedules.usageDetails")}
                      >
                        <div className="task-inspector-card-header">
                          <h3 className="task-inspector-card-title">
                            {t("common.schedules.usageDetails")}
                          </h3>
                          <div className="task-usage-summary">
                            {usage.overBudget && (
                              <span className="task-status-pill" data-tone="danger">
                                <span className="task-status-dot" aria-hidden="true" />
                                <span>{t("operations.schedules.overBudget")}</span>
                              </span>
                            )}
                            <TitleTooltip
                              title={
                                usage.budget > 0
                                  ? `${formatExactTokens(usage.used, locale)} / ${formatExactTokens(usage.budget, locale)} tokens`
                                  : `${formatExactTokens(usage.used, locale)} tokens`
                              }
                            >
                              <span className="task-usage-numbers">
                                {usage.budget > 0
                                  ? `${formatCompactTokens(usage.used)} / ${formatCompactTokens(usage.budget)}`
                                  : `${formatCompactTokens(usage.used)} tokens`}
                              </span>
                            </TitleTooltip>
                          </div>
                        </div>
                        {usage.budget > 0 && (
                          <div className="task-inspector-card-body">
                            <div
                              className="task-usage-track"
                              role="progressbar"
                              aria-label={t("common.schedules.usageDetails")}
                              aria-valuemin={0}
                              aria-valuemax={usage.budget}
                              aria-valuenow={Math.min(usage.used, usage.budget)}
                              aria-valuetext={`${formatCompactTokens(usage.used)} / ${formatCompactTokens(usage.budget)}`}
                            >
                              <div
                                className="task-usage-fill"
                                data-tone={usage.tone}
                                style={{ width: `${usage.percent}%` }}
                              />
                            </div>
                            <p className="task-usage-caption" data-tone={usage.tone}>
                              {usage.exhausted || task.remainingBudget === 0
                                ? t("operations.schedules.budgetExhausted")
                                : t("operations.schedules.budgetRemaining", {
                                    remaining: formatCompactTokens(
                                      Math.max(0, usage.budget - usage.used),
                                    ),
                                  })}
                            </p>
                          </div>
                        )}
                      </section>
                    )}

                    <section
                      className="task-inspector-card"
                      aria-label={t("operations.runHistory")}
                    >
                      <div className="task-inspector-card-header">
                        <h3 className="task-inspector-card-title">
                          <span>{t("operations.runHistory")}</span>
                          <span className="scheduled-group-count">{task.runs.length}</span>
                        </h3>
                      </div>
                      <RunHistory task={task} connected={connected} onOpenThread={onOpenThread} />
                    </section>
                  </>
                )}
              </div>
            </div>
          </main>
        )}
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
          action={action}
          onClose={() => setDraft(undefined)}
          onSubmit={async (values) => {
            const project = values.projectId !== "global_internal";
            await mutate(
              draft.task ? "edit" : "create",
              {
                title: scheduleTitle(draft.task?.title, values.objective),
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

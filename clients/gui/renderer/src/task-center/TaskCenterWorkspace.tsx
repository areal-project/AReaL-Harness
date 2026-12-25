import { Button } from "@areal/ui-web";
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
import { describeSchedule } from "../scheduleText.js";
import { RunHistory } from "./RunHistory.js";

export function ScheduleFailure({ error, retry }: { error: string; retry: () => void }) {
  const { t } = useI18n();
  return error ? (
    <p role="alert" className="task-plan-note">
      {error}
      <Button variant="ghost" onClick={retry}>
        {t("operations.schedules.retry")}
      </Button>
    </p>
  ) : null;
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
  const { t } = useI18n();
  const readOnly = useTaskReadOnly();
  const [selected, select] = useState(target?.taskId ?? "");
  const [draft, setDraft] = useState<{ text: string; task?: Data }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const button = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    select(target?.taskId ?? "");
    setDraft(undefined);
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
    setBusy(true);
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
      if (method === "delete") select("");
      await refresh();
    } finally {
      setBusy(false);
    }
  };
  const run = (method: string, params: Data = {}) =>
    void mutate(method, params, task).catch((e) => setError(errorText(t, e)));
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
      {warnings.map((w) => (
        <p className="task-plan-note" key={w.projectId + w.reason}>
          {scheduleProject(projects, w.projectId)?.name ?? w.projectId} ·{" "}
          {t("operations.schedules.attention")}
        </p>
      ))}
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
          onSelect={(key) => select(listed.find((r) => r.projectId + ":" + r.id === key)?.id ?? "")}
          refresh={refresh}
        />
        {selected && (
          <main className="task-conversation" data-task-id={selected}>
            <header>
              <Button
                variant="ghost"
                aria-label={t("operations.schedules.backToList")}
                onClick={() => select("")}
              >
                <NavigationBackIcon />
              </Button>
              <h2>{task?.title ?? t("operations.schedules.reading")}</h2>
            </header>
            {task && (
              <div className="flex flex-col gap-field overflow-auto p-4">
                <p>
                  {task.scopeKind === "global_internal"
                    ? t("operations.schedules.global")
                    : (projects.find((p) => p.id === task.projectId)?.name ?? task.projectId)}{" "}
                  · {describeSchedule(task, t)}
                </p>
                <p className="whitespace-pre-wrap break-words">{task.objective}</p>
                <p>
                  {t("common.schedules.usageDetails")} · {task.tokensUsed} / {task.tokenBudget}
                </p>
                {readOnly ? null : task.deleteRequested ? (
                  <p>{t("operations.schedules.deleting")}</p>
                ) : (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="default"
                      disabled={
                        !connected ||
                        busy ||
                        !!current ||
                        task.importBlocked ||
                        task.remainingBudget === 0
                      }
                      onClick={() => run("runNow")}
                    >
                      {t("operations.runNow")}
                    </Button>
                    <Button
                      disabled={!connected || busy}
                      variant="secondary"
                      onClick={() => setDraft({ text: "", task })}
                    >
                      {t("operations.schedules.editTitle")}
                    </Button>
                    <Button
                      disabled={!connected || busy}
                      variant="secondary"
                      onClick={() => run(task.paused ? "resume" : "pause")}
                    >
                      {t(
                        task.paused ? "operations.schedules.enable" : "operations.schedules.pause",
                      )}
                    </Button>
                    {current && (
                      <Button
                        disabled={!connected || busy || current.cancelRequested}
                        variant="secondary"
                        onClick={() => run("stop", { expectedRunId: current.runId })}
                      >
                        {t("operations.schedules.stopRun")}
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      disabled={!connected || busy}
                      onClick={() => {
                        if (window.confirm(t("operations.schedules.deleteConfirm"))) run("delete");
                      }}
                    >
                      {t("operations.schedules.delete")}
                    </Button>
                  </div>
                )}
                <h3>{t("operations.runHistory")}</h3>
                <RunHistory task={task} connected={connected} onOpenThread={onOpenThread} />
              </div>
            )}
          </main>
        )}
      </ScheduledWorkspace>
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

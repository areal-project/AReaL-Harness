import { Button } from "@areal/ui-web";
import React, { useEffect, useRef, useState } from "react";
import { useI18n } from "./i18n/IntlProvider.js";
import type { Action, Data, Snapshot } from "./services.js";
import { SettingsPage } from "./settings/SettingsWorkspace.js";
import { activeScheduledTask, ScheduledTaskRow } from "./ScheduledTasks.js";
import {
  describeSchedule,
  scheduledTaskName,
  scheduledTaskState,
  scheduledTaskStateLabel,
} from "./scheduleText.js";
import { SettingsSection } from "@areal/harness-ui/compositions";
import { currentErrorText } from "./errors/currentErrorText.js";
import "@areal/harness-ui/task-center.css";

// 独立任务窗复用目录、计划编辑器和任务控制，不请求工作台的会话、资源或创建入口。
export default function ScopedTasks({
  snapshot,
  action,
  scoped,
  onOpenTask,
}: {
  snapshot?: Snapshot;
  action: Action;
  scoped?: boolean;
  onOpenTask?: (sourceProjectId: string, taskId: string, runId?: string) => void;
}) {
  const { t } = useI18n();
  const [revision, refresh] = React.useReducer((n: number) => n + 1, 0);
  const [rows, setRows] = useState<Data[]>();
  const [error, setError] = useState("");
  const [selectedDetail, setSelectedDetail] = useState<{
    projectId: string;
    projectName: string;
    project: Data;
    task: Data;
    runId?: string;
  } | null>(null);
  const inspectorRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (scoped && selectedDetail) {
      inspectorRef.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [scoped, selectedDetail]);
  useEffect(() => {
    let live = true;
    window.addEventListener("areal-scheduled-tasks-changed", refresh);
    void action("tasks", { operation: "observe", limit: 1024 })
      .then((result) => {
        if (!live) return;
        setError(result.errors.length ? t("operations.schedules.readFailed") : "");
        const nextRows = result.data.filter(activeScheduledTask);
        setRows(nextRows);
        setSelectedDetail((prev) => {
          if (!prev) return null;
          const updated = nextRows.find(
            (row) => row.projectId === prev.projectId && row.id === prev.task.id,
          );
          return updated ? { ...prev, task: updated } : null;
        });
      })
      .catch((cause) => {
        if (live) setError(currentErrorText(cause));
      });
    return () => {
      live = false;
      window.removeEventListener("areal-scheduled-tasks-changed", refresh);
    };
  }, [action, revision, t]);
  const openScopedTask = (project: Data, task: Data, runId?: string) => {
    setSelectedDetail({
      projectId: String(project.id),
      projectName: String(task.projectName || project.root || project.id),
      project,
      task,
      runId,
    });
    onOpenTask?.(String(project.id), String(task.id), runId);
  };
  return (
    <div className="h-screen overflow-auto">
      <SettingsPage title={t("operations.schedules.title")}>
        {error && (
          <div role="alert">
            {error}
            <Button variant="ghost" onClick={refresh}>
              {t("operations.schedules.retry")}
            </Button>
          </div>
        )}
        {!error && !rows?.length && (
          <output>
            {t(rows ? "operations.schedules.catalogEmpty" : "operations.schedules.loading")}
          </output>
        )}
        {scoped && selectedDetail && (
          <section
            ref={inspectorRef}
            data-testid="scoped-task-inspector"
            data-selected-task-id={String(selectedDetail.task.id)}
            data-selected-run-id={selectedDetail.runId ?? ""}
            className="sticky top-0 z-10 mb-3 rounded-lg border border-border bg-card p-3 text-ui-base shadow-sm"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="font-medium text-foreground">
                  {t("settings.scoped.taskInspectorTitle")} ·{" "}
                  {scheduledTaskName(selectedDetail.task) || String(selectedDetail.task.id)}
                </div>
                <div className="mt-1 text-ui-meta text-foreground-subtle">
                  {selectedDetail.projectName} ·{" "}
                  {scheduledTaskStateLabel(
                    scheduledTaskState(selectedDetail.task, selectedDetail.project, t),
                    t,
                  )}
                  {selectedDetail.task.schedule || selectedDetail.task.scheduleV2
                    ? ` · ${describeSchedule(selectedDetail.task, t)}`
                    : ""}
                </div>
                <div className="mt-1.5 text-ui-meta text-foreground-subtle">
                  {selectedDetail.runId
                    ? t("settings.scoped.taskInspectorRun", {
                        id: selectedDetail.runId,
                      })
                    : selectedDetail.task.latestRun?.id || selectedDetail.task.activeRun?.id
                      ? t("settings.scoped.taskInspectorRunsSummary", {
                          count: Number(selectedDetail.task.runCount ?? 1),
                          id: String(
                            selectedDetail.task.activeRun?.id || selectedDetail.task.latestRun?.id,
                          ),
                        })
                      : t("settings.scoped.taskInspectorNoRunsYet")}
                </div>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => setSelectedDetail(null)}
              >
                {t("common.close")}
              </Button>
            </div>
          </section>
        )}
        {snapshot?.projects.map((project) => {
          const tasks = rows?.filter((task) => task.projectId === project.id);
          return tasks?.length ? (
            <SettingsSection key={project.id} title={tasks[0].projectName || project.root}>
              {tasks.map((task) => {
                if (!scoped) {
                  return (
                    <ScheduledTaskRow
                      key={task.id}
                      project={project}
                      action={action}
                      task={task}
                      variant="card"
                      disabled={!!error}
                    />
                  );
                }
                const recentRuns: Data[] = [];
                if (onOpenTask) {
                  const seenRunIds = new Set<string>();
                  const candidates = [
                    task.activeRun,
                    task.latestRun,
                    ...(Array.isArray(task.runs) ? (task.runs as Data[]).slice(-3).reverse() : []),
                  ];
                  for (const run of candidates) {
                    if (
                      run &&
                      typeof run === "object" &&
                      typeof run.id === "string" &&
                      run.id.trim().length > 0 &&
                      !seenRunIds.has(run.id)
                    ) {
                      seenRunIds.add(run.id);
                      recentRuns.push(run as Data);
                    }
                  }
                }
                return (
                  <div key={task.id} className="flex flex-col gap-1.5">
                    <ScheduledTaskRow
                      project={project}
                      action={action}
                      task={task}
                      variant="card"
                      disabled={!!error}
                      onOpen={
                        onOpenTask
                          ? (clickedTask) => openScopedTask(project, clickedTask)
                          : undefined
                      }
                    />
                    {recentRuns.length > 0 && (
                      <div
                        className="flex flex-wrap items-center gap-1.5 px-2 pb-1"
                        data-scoped-task-runs={task.id}
                      >
                        {recentRuns.map((run) => (
                          <Button
                            key={run.id}
                            type="button"
                            variant="ghost"
                            size="xs"
                            data-scoped-task-run={run.id}
                            onClick={() => openScopedTask(project, task, String(run.id))}
                          >
                            {t("settings.scoped.taskRunItem", {
                              id: String(run.id).slice(0, 8),
                            })}
                          </Button>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </SettingsSection>
          ) : null;
        })}
      </SettingsPage>
    </div>
  );
}

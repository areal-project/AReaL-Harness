import { DelayedVisible, TitleTooltip, Button } from "@areal/ui-web";
import { currentErrorText } from "./errors/currentErrorText.js";
import { NavigationBackIcon } from "./interfaceIcons.js";
import { useEffect, useState, type ReactNode } from "react";
import { useI18n } from "./i18n/IntlProvider.js";
import {
  ScheduledTaskMenu,
  ScheduledWorkspace,
  useScheduledTaskControl,
} from "./ScheduledTasks.js";
import {
  scheduledTaskConversation,
  scheduledTaskName,
  scheduledTaskState,
  scheduledTaskStateLabel,
  scheduledTaskSummary,
} from "./scheduleText.js";
import type { TaskConversationRenderer } from "./TaskDraft.js";
import { TaskRunConversations } from "./TaskRunConversations.js";
import type { Action, Data } from "./services.js";
import { usePlatformReads, useTaskReadOnly } from "./PlatformReadContext.js";

export function ScheduledTaskConversation({
  task,
  project,
  action,
  disabled,
  history,
  onClose,
  onOpenThread,
  onResumeRun,
  renderConversation,
  renderResources,
}: {
  task: Data;
  project: Data;
  action: Action;
  disabled: boolean;
  history: ReactNode;
  onClose: () => void;
  onOpenThread: (projectId: string, threadId: string) => void;
  onResumeRun?: (runId: string) => Promise<void>;
  renderConversation: TaskConversationRenderer;
  renderResources: (project: Data, thread: Data) => ReactNode;
}) {
  const { t } = useI18n();
  const platformReads = usePlatformReads();
  const taskReadOnly = useTaskReadOnly();
  const [read, setRead] = useState<{
    scope: string;
    status: "pending" | "ready" | "error";
    error?: string;
  }>({
    scope: "",
    status: "pending",
  });
  const [retry, setRetry] = useState(0);
  const state = scheduledTaskState(task, project, t);
  const {
    control: controlTask,
    blocked: controlBlocked,
    error: controlError,
  } = useScheduledTaskControl(task, project, action, undefined, disabled);
  // 运行接在这段对话里时，详情就是这段对话；旧的“每次新开”任务列出各次运行的对话。
  const bound = scheduledTaskConversation(task);
  const target: string | undefined = bound ?? task.sourceThreadId ?? task.threadId ?? undefined;
  const connected = task.executionConnected ?? project.state?.connected;
  const generation = task.executionCore?.connectionGeneration ?? project.core?.connectionGeneration;
  const readScope = `${project.id}:${target ?? ""}:${generation ?? ""}:${retry}`;
  const effectiveRead =
    read.scope === readScope ? read : { scope: readScope, status: "pending" as const };
  useEffect(() => {
    if ((!connected && !platformReads?.readWatched) || !target) return;
    let live = true;
    const release = platformReads?.watch?.({ projectId: project.id, threadId: target });
    setRead({ scope: readScope, status: "pending" });
    const request = { projectId: project.id, threadId: target };
    void (platformReads?.readWatched?.(request) ?? action("open", request))
      .then(() => {
        if (live) setRead({ scope: readScope, status: "ready" });
      })
      .catch((cause) => {
        if (live) setRead({ scope: readScope, status: "error", error: currentErrorText(cause) });
      });
    return () => {
      live = false;
      release?.();
    };
  }, [action, platformReads, project.id, connected, generation, target, retry, readScope]);
  const observed = target
    ? (platformReads?.readWatched ? project.state?.watchedThreads : project.state?.threads)?.[
        target
      ]
    : undefined;
  const thread = observed?.id === target ? observed : undefined;
  return (
    <main
      className="task-conversation"
      aria-label={t("operations.schedules.conversation")}
      data-task-id={task.id}
    >
      <header className="scheduled-task-header">
        <Button
          size="icon-sm"
          variant="ghost"
          aria-label={t("operations.schedules.backToList")}
          onClick={onClose}
        >
          <NavigationBackIcon />
        </Button>
        <TitleTooltip title={task.objective}>
          <h2>{scheduledTaskName(task)}</h2>
        </TitleTooltip>
        {task.sourceThreadId && (
          <Button
            size="sm"
            variant="ghost"
            disabled={effectiveRead.status !== "ready" || !thread}
            onClick={() => onOpenThread(project.id, task.sourceThreadId)}
          >
            {t("operations.schedules.openSource")}
          </Button>
        )}
        {thread && renderResources(project, thread)}
        {!taskReadOnly && (!thread || effectiveRead.status === "error") && (
          <ScheduledTaskMenu task={task} project={project} action={action} disabled={disabled} />
        )}
      </header>
      <section
        className="scheduled-task-pinned-summary"
        aria-label={t("operations.schedules.pinnedSummary")}
      >
        <div className="scheduled-task-summary-content">
          <ScheduledWorkspace.Status state={state.kind} label={scheduledTaskStateLabel(state, t)} />
          <span className="scheduled-task-summary-text">
            {state.kind === "attention" ? state.reason : scheduledTaskSummary(task, t)}
          </span>
          {!taskReadOnly &&
            task.deletedAt == null &&
            state.kind === "attention" &&
            state.retryRunId && (
              <Button
                size="sm"
                variant="outline"
                disabled={onResumeRun ? disabled : controlBlocked}
                onClick={() =>
                  void (onResumeRun
                    ? onResumeRun(state.retryRunId!)
                    : controlTask("taskResumeRun", state.retryRunId))
                }
              >
                {t("operations.schedules.retryRun")}
              </Button>
            )}
        </div>
        {controlError && (
          <p role="alert" className="task-plan-note">
            {controlError}
          </p>
        )}
      </section>
      {target && effectiveRead.status === "error" && (
        <p role="alert" className="task-plan-note">
          {t("operations.schedules.sourceUnavailable")}
          {effectiveRead.error}
          <Button size="sm" variant="ghost" onClick={() => setRetry((value) => value + 1)}>
            {t("operations.schedules.retrySource")}
          </Button>
        </p>
      )}
      <DelayedVisible
        active={Boolean(
          !platformReads?.readWatched &&
          bound &&
          connected &&
          effectiveRead.status === "pending" &&
          !thread,
        )}
      >
        <p role="status" className="task-plan-note">
          {t("operations.schedules.readingSource")}
        </p>
      </DelayedVisible>
      {bound && thread && effectiveRead.status !== "error" && (
        <div className="task-conversation-body">
          <section className="task-chat-pane">
            {renderConversation(project, thread, undefined, {
              readOnly:
                effectiveRead.status !== "ready" ||
                Boolean(thread.staleHistory || thread.persistedHistory) ||
                !!thread.desktop?.archived,
            })}
          </section>
        </div>
      )}
      {bound && !thread && effectiveRead.status !== "pending" && (
        <div className="task-plan-note">
          <p>{t("operations.schedules.sourceMissing")}</p>
          {history}
        </div>
      )}
      {!bound && (
        <div className="task-conversation-body">
          <section className="task-chat-pane">
            {history}
            <TaskRunConversations
              project={project}
              task={task}
              action={action}
              disabled={disabled}
              renderConversation={renderConversation}
            />
          </section>
        </div>
      )}
    </main>
  );
}

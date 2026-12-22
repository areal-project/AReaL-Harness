import { Button, TitleTooltip } from "@areal/ui-web";
import type { Data } from "../services.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { date, terminal } from "./taskPresentation.js";
import type { TaskCenterProps } from "./types.js";
import type { ComponentType } from "react";
import type { ChannelQuestionProps } from "./ChannelQuestionForm.js";
import type { useTaskDetails } from "./useTaskDetails.js";
import { ChannelRecord, WorkerParticipant } from "./RunParticipants.js";
import type { MessageId } from "../i18n/IntlProvider.js";
import { triggerExplanation } from "../TaskDraft.js";
import { describeMoment } from "../scheduleText.js";
import { runZone } from "../TaskRunConversations.js";
import { goalBudgetMessage } from "../conversationPresentation.js";
import { Disclosure } from "@areal/ui-web";
import { GoalUsageSummary } from "../GoalUsage.js";
import { recordItems } from "../data-shapes.js";

const statusLabels: Record<string, MessageId> = {
  queued: "operations.schedules.statusQueued",
  running: "operations.schedules.statusRunning",
  waitingForInput: "operations.schedules.statusWaitingInput",
  waitingForAgents: "operations.schedules.statusWaitingAgents",
  paused: "operations.schedules.pausedGroup",
  blocked: "operations.schedules.statusBlocked",
  completed: "operations.schedules.statusCompleted",
  failed: "operations.schedules.statusFailed",
  cancelled: "operations.schedules.statusCancelled",
};

const RUN_PREVIEW = 5;
const runReasons: Record<string, string> = {
  "task token budget exhausted":
    "任务总 Token 预算已用完。本次运行不能增加额度；如需更多预算，请创建新任务。",
  approvalExpired: "审批已过期，执行已受阻。继续本次运行将重新检查并申请批准。",
  hostUnavailable: "桌面应用断开过，这次运行已暂停。需要你点继续才会接着运行。",
  stopRequested: "正在停止这次运行。",
  resumeRequested: "正在准备继续本次运行。",
  usageUnknown: "还没确认这次用了多少额度，运行先停下了。",
  goalBudget: "已达到运行预算，请在执行会话中调整目标后恢复。",
  // Core 打开持久化任务时，把未结束 Run 记为 serverRestarted。这是重启事实，不能把内部代码直接给用户。
  serverRestarted: "应用重新启动过，这次运行已暂停。需要你点继续才会接着运行。",
};

const scheduledTokenLimit = (task: Data, reason: string) =>
  task.mode === "scheduled" && reason === "GOAL_TOKEN_BUDGET";
const runReason = (reason: string, task: Data) =>
  scheduledTokenLimit(task, reason)
    ? "周期任务剩余 Token 预算不足。如需更多额度，请新建任务。"
    : (goalBudgetMessage(reason) ?? runReasons[reason] ?? reason);
export function RunHistory({
  task,
  project,
  details,
  selected,
  target,
  connected,
  action,
  onOpenThread,
  allRunsShown,
  setAllRunsShown,
  refresh,
  Question,
}: Pick<TaskCenterProps, "action" | "connected" | "onOpenThread" | "target"> & {
  task: Data;
  project: Data;
  details: ReturnType<typeof useTaskDetails>;
  selected: string;
  allRunsShown: boolean;
  setAllRunsShown: (shown: boolean) => void;
  refresh: () => Promise<void>;
  Question: ComponentType<ChannelQuestionProps>;
}) {
  const { t, intl } = useI18n();
  const { taskConnected, messages, channelError, control, disabled } = details;
  const { history, readRuns, displayedRuns, targetRead, setTargetRead, historyEpoch } =
    details.runs;
  const activeRun = task?.runs?.find((run: Data) => !terminal(run));
  // 常显短列表（R-CHECK-019）：需要处理的运行排在前面，默认只列最近几次。
  const sortedRuns = [...displayedRuns].sort(
    (a: Data, b: Data) =>
      Number(["blocked", "waitingForInput", "paused"].includes(b.status)) -
      Number(["blocked", "waitingForInput", "paused"].includes(a.status)),
  );
  const visibleRuns = allRunsShown ? sortedRuns : sortedRuns.slice(0, RUN_PREVIEW);
  const hiddenRuns = sortedRuns.length - visibleRuns.length;
  const runTotal = Math.max(
    task?.runCount ?? 0,
    history.owner === selected ? history.runCount : 0,
    displayedRuns.length,
  );
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {activeRun && (
          <Button
            size="sm"
            variant="ghost"
            disabled={!connected || !taskConnected}
            onClick={() =>
              activeRun.threadId
                ? onOpenThread(project.id, activeRun.threadId)
                : setAllRunsShown(true)
            }
          >
            {t("operations.viewCurrentRun")}
          </Button>
        )}
        {history.owner === selected && history.enabled !== null && !history.runNow && (
          <p className="text-foreground-subtle">{t("operations.runNowUnsupported")}</p>
        )}
      </div>
      <section
        className="task-resource-history"
        data-task-history-owner={selected}
        aria-label={t("operations.runHistory")}
      >
        <h3 className="task-resources-heading">
          {t("operations.runHistoryCount", { count: runTotal })}
        </h3>
        <div className="grid gap-3">
          {channelError && <p role="alert">{channelError}</p>}
          {task.runsComplete === false && history.enabled === false && (
            <p role="status">{t("operations.recentOnly")}</p>
          )}
          {targetRead &&
            targetRead.target === target &&
            targetRead.epoch === historyEpoch.current &&
            targetRead.status === "pending" && (
              <p role="status">{t("operations.loadingNotification")}</p>
            )}
          {targetRead &&
            targetRead.target === target &&
            targetRead.epoch === historyEpoch.current &&
            targetRead.status === "error" && (
              <div>
                <p role="alert">{targetRead.error}</p>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!connected || !taskConnected}
                  onClick={() => setTargetRead(null)}
                >
                  {t("operations.retryNotification")}
                </Button>
              </div>
            )}
          {history.owner === selected && history.error && (
            <div>
              <p role="alert">{history.error}</p>
              <Button
                size="sm"
                variant="ghost"
                disabled={history.pending || !connected}
                onClick={() => void readRuns.current(history.retryMode)}
              >
                {t("operations.retryHistory")}
              </Button>
            </div>
          )}
          {history.owner === selected && history.needsRefresh && (
            <div>
              <p role="status">{t("operations.historyChanged")}</p>
              <Button
                size="sm"
                variant="ghost"
                disabled={history.pending || !connected || !taskConnected}
                onClick={() => void readRuns.current("refresh")}
              >
                {t("operations.refreshHistory")}
              </Button>
            </div>
          )}
          {task.lastTriggerDecision && <p>{triggerExplanation(task.lastTriggerDecision)}</p>}
          {!!task.skippedRuns && <p>前次运行未结束，已跳过 {task.skippedRuns} 次触发。</p>}
          {!displayedRuns.length && !task.runCount && (
            <p className="text-foreground-subtle">尚未运行</p>
          )}
          {visibleRuns.map((run: Data) => (
            <article
              key={run.id}
              data-run-id={run.id}
              className="grid gap-1 rounded-control border border-border p-2"
            >
              <div className="flex flex-wrap justify-between gap-1">
                <span>
                  {statusLabels[run.status]
                    ? t(statusLabels[run.status])
                    : t("errors.unknownStatus")}
                </span>
                <TitleTooltip title={date(run.startedAt, runZone(run, task))}>
                  <span className="text-foreground-subtle">
                    {run.trigger === "manual" ? t("operations.manual") : t("operations.scheduled")}
                    ：{describeMoment(run.scheduledAt ?? run.startedAt, t, runZone(run, task))}
                  </span>
                </TitleTooltip>
              </div>
              {run.objective && run.objective !== task.objective && (
                <p className="whitespace-pre-wrap">任务内容：{run.objective}</p>
              )}
              {run.reason && (
                <p className="break-words text-foreground-subtle">{runReason(run.reason, task)}</p>
              )}
              {goalBudgetMessage(run.reason) && !scheduledTokenLimit(task, run.reason) && (
                <p className="text-foreground-subtle">
                  打开执行会话，在“编辑目标”中调整预算后恢复。
                </p>
              )}
              {run.usage && (
                <>
                  <p className="text-foreground-subtle">
                    {intl.formatNumber(run.usage.tokensUsed)} Token · {run.usage.turnsStarted} 轮 ·{" "}
                    {intl.formatNumber(run.usage.timeUsedSeconds, {
                      maximumFractionDigits: 1,
                    })}{" "}
                    秒{!run.usage.accountingComplete && " · 用量尚未结算完整"}
                  </p>
                  <Disclosure variant="text-action" title={t("common.schedules.usageDetails")}>
                    <GoalUsageSummary usage={run.usage} label="运行用量" />
                  </Disclosure>
                </>
              )}
              {messages
                .filter((message) => message.runId === run.id && message.kind === "report")
                .at(-1)?.text && (
                <p>
                  {
                    messages
                      .filter((message) => message.runId === run.id && message.kind === "report")
                      .at(-1)?.text
                  }
                </p>
              )}
              {!terminal(run) && task.runs.some((live: Data) => live.id === run.id) && (
                <div className="flex gap-1">
                  {["blocked", "paused"].includes(run.status) && (
                    <Button
                      size="sm"
                      disabled={
                        disabled || ["stopRequested", "resumeRequested"].includes(run.reason)
                      }
                      onClick={() => void control({ operation: "taskResumeRun", runId: run.id })}
                    >
                      继续本次运行
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={disabled || run.reason === "stopRequested"}
                    onClick={() => void control({ operation: "taskStopRun", runId: run.id })}
                  >
                    停止本次运行
                  </Button>
                </div>
              )}
              {run.threadId && (
                <Button
                  className="justify-self-start"
                  size="sm"
                  variant="ghost"
                  onClick={() => onOpenThread(project.id, run.threadId)}
                >
                  打开执行会话
                </Button>
              )}
              {messages
                .filter((message) => message.runId === run.id)
                .map((message) => (
                  <ChannelRecord
                    Question={Question}
                    key={message.id}
                    message={message}
                    task={task}
                    projectId={project.id}
                    action={action}
                    disabled={disabled || !!channelError}
                    onReplied={() => void refresh()}
                  />
                ))}
              {recordItems(run.workers).map((worker: Data) => (
                <WorkerParticipant
                  key={`${worker.threadId}:${worker.turnId}`}
                  task={task}
                  run={run}
                  worker={worker}
                  messages={messages}
                  project={project}
                  onOpenThread={onOpenThread}
                />
              ))}
            </article>
          ))}
          {hiddenRuns > 0 && (
            <Button
              className="justify-self-start"
              size="sm"
              variant="ghost"
              onClick={() => setAllRunsShown(true)}
            >
              {t("operations.showAllRuns", { count: sortedRuns.length })}
            </Button>
          )}
          {history.owner === selected && history.pending && (
            <p role="status">{t("operations.loadingHistory")}</p>
          )}
          {history.owner === selected && history.enabled && history.nextCursor && (
            <Button
              size="sm"
              variant="ghost"
              disabled={history.pending || !connected || !taskConnected}
              onClick={() => {
                setAllRunsShown(true);
                void readRuns.current("more");
              }}
            >
              {t("operations.loadEarlier")}
            </Button>
          )}
          {messages
            .filter((message) => !displayedRuns.some((run: Data) => run.id === message.runId))
            .map((message) => (
              <ChannelRecord
                Question={Question}
                key={message.id}
                message={message}
                task={task}
                projectId={project.id}
                action={action}
                disabled={disabled || !!channelError}
                onReplied={() => void refresh()}
              />
            ))}
        </div>
      </section>
    </>
  );
}

import { retryProgress } from "./conversationEvents.js";
import { useI18n } from "./i18n/IntlProvider.js";
import { useState, type ComponentProps, type ReactNode } from "react";
import { ActivityGroup, ThinkingStatus } from "@areal/ui/compositions";
import "@areal/ui/conversation.css";
import { spawnedAgent } from "./AgentIdentity.js";
import { CircleAlert } from "lucide-react";
import { ActivityIcon } from "./ActivityIcon.js";
import { ReasoningGroup } from "./ReasoningGroup.js";
import { readingDisclosure, rememberDisclosure } from "./conversationReading.js";
import {
  activityLabel,
  activityRunLabel,
  activityRunStages,
  activityStageIcon,
  activityRuns,
  agentSettlements,
  executionOutcome,
  processItems,
  statusTarget,
  timelineItems,
  toolPresentation,
} from "./conversationPresentation.js";
import type { Data } from "./services.js";
import { dataItems, stringItems } from "./data-shapes.js";

function ReadingActivityGroup({
  readingKey,
  ...props
}: ComponentProps<typeof ActivityGroup> & { readingKey?: string }) {
  const [open, setOpen] = useState(
    () => (readingKey ? readingDisclosure(readingKey) : undefined) ?? false,
  );
  return (
    <ActivityGroup
      {...props}
      open={open}
      onOpenChange={(next) => {
        if (readingKey) rememberDisclosure(readingKey, next);
        setOpen(next);
      }}
    />
  );
}

function visibleModelRetry(turn: Data) {
  return turn.modelRetry &&
    (typeof turn.modelRetry.delayMs !== "number" || turn.modelRetry.delayMs >= 1000)
    ? turn.modelRetry
    : undefined;
}

function canAnimateTurn(project: Data, threadId: string, turn: Data) {
  return (
    turn.status === "inProgress" &&
    (project.state?.threads?.[threadId]?.executionConnected ?? !!project.state?.connected) &&
    !visibleModelRetry(turn) &&
    !project.state?.interactions?.[threadId]?.data?.some((item: Data) => item.status === "pending")
  );
}

/**
 * CONV-STATUS-01: one live status per turn, at its tail. Running tools and model
 * progress both use the sweeping one-line status; tool rows above stay static.
 * When the host shows the pending decision card (decisionShown), the card is the
 * only place that asks — the tail does not repeat "等待你的确认或回答".
 */
export function TurnActivity({
  turn,
  project,
  threadId,
  decisionShown = false,
}: {
  turn: Data;
  project: Data;
  threadId: string;
  decisionShown?: boolean;
}) {
  const { t } = useI18n();
  if (turn.status !== "inProgress") return null;
  if (
    decisionShown &&
    project.state?.interactions?.[threadId]?.data?.some((item: Data) => item.status === "pending")
  )
    return null;
  // 短暂退避（< 1 秒）或已重新进入运行态的重试请求在后台静默恢复，不持续用警示“正在重试”覆盖实时状态。
  const retry = retryProgress(turn).findLast(
    (entry) => entry.state === "waiting" && (entry.delayMs ?? 0) >= 1000,
  );
  const modelRetry = visibleModelRetry(turn);
  const animate = canAnimateTurn(project, threadId, turn) && !retry;
  const items = processItems(dataItems(turn.items), turn.status);
  const currentTool =
    animate &&
    items.findLast((item) => item.type === "dynamicToolCall" && toolPresentation(item).running);
  const detail = currentTool ? statusTarget(toolPresentation(currentTool).detail) : undefined;
  const unconfirmed = items.some(
    (item) => item.type === "dynamicToolCall" && toolPresentation(item).unsettled,
  );
  const last = items.filter((item) => item.type !== "modelContext").at(-1);
  const summary =
    last?.type === "reasoning"
      ? stringItems(last.summary)
          .filter((part) => part.trim())
          .at(-1)
      : undefined;
  const retrying =
    retry && (project.state?.threads?.[threadId]?.executionConnected ?? project.state?.connected);
  const label = retrying
    ? `${t("chat.timeline.retry.waiting", { attempts: retry.attempts })}${retry.delayMs != null ? ` ${t("chat.timeline.retry.delay", { seconds: retry.delayMs / 1000 })}` : ""}`
    : activityLabel(project, threadId, modelRetry ? turn : { ...turn, modelRetry: undefined });
  // 需要你注意的状态只在这一行表达：图标着色、文字加深，不再在过程标题或其他位置重复。
  const tone =
    !(project.state?.threads?.[threadId]?.executionConnected ?? project.state?.connected) ||
    modelRetry ||
    retry ||
    project.state?.interactions?.[threadId]?.data?.some((item: Data) => item.status === "pending")
      ? "attention"
      : unconfirmed
        ? "unknown"
        : undefined;
  return (
    <div className="turn-activity" data-testid="turn-activity">
      {currentTool ? (
        <ThinkingStatus lines="single" label={detail ? `${label} ${detail}` : label} />
      ) : animate && !unconfirmed ? (
        <ThinkingStatus
          lines="single"
          fallbackLabel={t("chat.activity.thinking")}
          label={summary || (/^(等待模型|正在思考)/.test(label) ? undefined : label)}
        />
      ) : (
        <p className="execution-status" role="status" data-tone={tone}>
          {tone && <CircleAlert size={14} aria-hidden="true" />}
          <span>{unconfirmed && animate ? t("chat.tool.unconfirmed") : label}</span>
        </p>
      )}
    </div>
  );
}

/**
 * Core work items are disclosed in order between visible conversation messages.
 * 两段文字之间的工具合成一组（CONV-ACTIVITY-01）：一项时直接显示该项，多项时折叠为
 * "已修改 2 个文件，已探索"等过去式短语串，图标取第一个短语；思考组与子代理行各自成段。
 */
export function TurnExecution({
  items,
  turn,
  project,
  threadId,
  renderItem,
  readingKey,
}: {
  items: Data[];
  turn: Data;
  project: Data;
  threadId: string;
  renderItem: (item: Data, disclosure: { animate: boolean }) => ReactNode;
  readingKey?: string;
}) {
  const { t } = useI18n();
  const { unfinished } = executionOutcome(items);
  // 失败的步骤留在原位，由所在活动行写明结果（CONV-ACTIVITY-01），过程标题不另作提示。
  const visibleItems = dataItems(items).filter((item) => !item.historyOmitted);
  const tools = visibleItems.filter((item) => item.type === "dynamicToolCall");
  const unconfirmed = tools.some((item) => toolPresentation(item).state === "unsettled");
  const rows = timelineItems(items);
  const canAnimate = canAnimateTurn(project, threadId, turn);
  if (!rows.length) return null;
  const status =
    turn.interruption === "userPause" ? null : unconfirmed ? (
      <p role="status">{t("chat.activity.status", { state: "unsettled" })}</p>
    ) : unfinished && turn.status !== "inProgress" ? (
      <p role="status">{t("chat.activity.stillRunning")}</p>
    ) : turn.status === "failed" ? (
      <p role="status">{t("common.turn.failed")}</p>
    ) : null;
  const runs = activityRuns(
    rows,
    (item) => !!spawnedAgent(item) || agentSettlements(item).length > 0,
  )
    .map((run) => ({
      ...run,
      items: run.items.flatMap((item) => {
        if (item.type === "reasoningGroup") {
          const resident = dataItems(item.items).filter((entry: Data) => !entry.historyOmitted);
          return resident.length ? [{ ...item, items: resident }] : [];
        }
        return item.historyOmitted ? [] : [item];
      }),
    }))
    .filter((run) => run.items.length);
  const row = (item: Data) => (
    <div key={item.id} className="execution-row">
      {item.type === "reasoningGroup" ? (
        <ReasoningGroup
          items={item.items}
          readingKey={readingKey && JSON.stringify([readingKey, item.id])}
          renderGap={(gap) => renderItem(gap, { animate: canAnimate })}
        />
      ) : (
        renderItem(item, { animate: canAnimate })
      )}
    </div>
  );
  return (
    <div className="turn-execution" data-testid="turn-execution">
      {runs.map((run, index) => {
        const last = index === runs.length - 1;
        const activities = {
          ...run,
          items: run.items.filter((item) => item.type !== "historyPageGap"),
        };
        const grouped = run.key !== null && activities.items.length > 1;
        const icon = activityStageIcon(grouped ? activityRunStages(activities)[0] : null);
        const activeRun =
          grouped &&
          activities.items.some(
            (item) => item.type === "activity" && item.activity?.status === "running",
          );
        const totalDurationMs = grouped
          ? activities.items.reduce((sum, item) => {
              if (item.type !== "activity") return sum;
              const entry = item.activity;
              if (typeof entry?.durationMs === "number" && entry.durationMs > 0) {
                return sum + entry.durationMs;
              }
              if (
                typeof entry?.startedAt === "number" &&
                typeof entry?.completedAt === "number" &&
                entry.completedAt > entry.startedAt
              ) {
                return sum + (entry.completedAt - entry.startedAt);
              }
              return sum;
            }, 0)
          : 0;
        const duration =
          !activeRun && totalDurationMs >= 1000
            ? totalDurationMs >= 60_000
              ? `${Math.floor(totalDurationMs / 60_000)}m ${Math.round((totalDurationMs % 60_000) / 1000)}s`
              : `${(totalDurationMs / 1000).toFixed(1)}s`
            : undefined;
        return (
          <ReadingActivityGroup
            key={run.id}
            readingKey={readingKey && JSON.stringify([readingKey, run.id, "activity"])}
            presentation={grouped ? "collapsible" : "inline"}
            active={activeRun}
            duration={duration}
            label={
              run.key !== null
                ? activityRunLabel(activities, t, turn.status)
                : run.items[0].type === "reasoningGroup"
                  ? t("common.turn.reasoning")
                  : t("common.turn.activity")
            }
            icon={grouped ? <ActivityIcon kind={icon} /> : undefined}
            status={last ? status : undefined}
          >
            {run.items.map(row)}
          </ReadingActivityGroup>
        );
      })}
    </div>
  );
}

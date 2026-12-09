import { retryProgress, runningCompaction } from "./conversationEvents.js";
import { useI18n } from "./i18n/IntlProvider.js";
import { memo, useEffect, type ComponentProps, type ReactNode } from "react";
import { ActivityGroup, ThinkingStatus } from "@areal/ui/compositions";
import "@areal/ui/conversation.css";
import { spawnedAgent } from "./AgentIdentity.js";
import { CircleAlert } from "lucide-react";
import { ActivityIcon } from "./ActivityIcon.js";
import { readingDisclosure, rememberDisclosure } from "./conversationReading.js";
import { turnUiStateStore, usePersistedTurnState } from "./messages/turnUiStateStore.js";
import {
  parseReadingKeyTuple,
  usePendingDisclosureReveal,
  useTurnRevealStore,
  useTurnTranscriptScope,
} from "./messages/turnTranscriptContext.js";
import {
  activityLabel,
  activityRunHeading,
  activityRunStages,
  activityStageIcon,
  activityRuns,
  agentSettlements,
  executionOutcome,
  planUpdateSummary,
  processItems,
  statusTarget,
  timelineItems,
  toolPresentation,
} from "./conversationPresentation.js";
import type { Data } from "./services.js";
import { dataItems, stringItems } from "./data-shapes.js";

function ReadingActivityGroup({
  readingKey,
  turnId,
  runId,
  itemIds,
  ...props
}: ComponentProps<typeof ActivityGroup> & {
  readingKey?: string;
  turnId?: string;
  runId?: string;
  itemIds?: readonly string[];
}) {
  const scope = useTurnTranscriptScope();
  const store = scope.uiStateStore ?? turnUiStateStore;
  const parsed = parseReadingKeyTuple(readingKey);
  const resolvedTurnId = turnId ?? parsed.turnId ?? scope.turnId ?? "";
  const ownerKey =
    scope.ownerKey ??
    parsed.ownerKey ??
    (readingKey
      ? `turn-exec:${readingKey}`
      : resolvedTurnId
        ? `turn-exec:${resolvedTurnId}`
        : "turn-exec");
  const entryKey = readingKey
    ? `activity-group:${readingKey}`
    : `activity-group:${resolvedTurnId}:${runId ?? ""}`;
  const [persistedOpen, setPersistedOpen] = usePersistedTurnState<boolean>(
    scope.viewId,
    ownerKey,
    entryKey,
    () => (readingKey ? readingDisclosure(readingKey) : undefined) ?? false,
    store,
  );
  const revealStore = useTurnRevealStore(ownerKey);
  const reveal = usePendingDisclosureReveal({
    revealStore,
    turnId: resolvedTurnId,
    matchesItem: itemIds
      ? (latestItemId) => latestItemId === runId || itemIds.includes(latestItemId)
      : undefined,
    handledKey: `activity-group-reveal:${entryKey}`,
    viewId: scope.viewId,
    ownerKey,
    uiStateStore: store,
  });
  const effectiveOpen = persistedOpen || reveal.pending;
  useEffect(() => {
    if (!reveal.pending) return;
    reveal.markHandled();
    if (readingKey) rememberDisclosure(readingKey, true);
    setPersistedOpen(true);
  }, [reveal.pending, reveal.version, readingKey, setPersistedOpen]);

  return (
    <ActivityGroup
      {...props}
      open={effectiveOpen}
      onOpenChange={(next) => {
        if (readingKey) rememberDisclosure(readingKey, next);
        setPersistedOpen(next);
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
  const compacting = runningCompaction(turn);
  const animate = canAnimateTurn(project, threadId, turn) && !retry;
  const items = processItems(dataItems(turn.items), turn.status);
  const currentTool =
    animate &&
    !compacting &&
    items.findLast((item) => item.type === "dynamicToolCall" && toolPresentation(item).running);
  const currentToolView = currentTool ? toolPresentation(currentTool) : undefined;
  const detail = currentToolView
    ? statusTarget(currentToolView.displayDetail ?? currentToolView.detail)
    : undefined;
  const unconfirmed = items.some(
    (item) => item.type === "dynamicToolCall" && toolPresentation(item).unsettled,
  );
  const last = items.filter((item) => item.type !== "modelContext").at(-1);
  // 仅展示模型明确返回的公开思考摘要，不把原始思考正文首行截断泄露到实时状态行。
  const summary =
    !compacting && last?.type === "reasoning"
      ? stringItems(last.summary)
          .filter((part) => part.trim())
          .at(-1)
      : undefined;
  const retrying =
    retry && (project.state?.threads?.[threadId]?.executionConnected ?? project.state?.connected);
  const label = retrying
    ? `${t("chat.timeline.retry.waiting", { attempts: retry.attempts })}${retry.delayMs != null ? ` ${t("chat.timeline.retry.delay", { seconds: retry.delayMs / 1000 })}` : ""}`
    : compacting && animate
      ? t("chat.timeline.compaction.running")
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

function sameVisibleItemRefs(a: Data[], b: Data[]): boolean {
  if (a === b) return true;
  let ia = 0;
  let ib = 0;
  while (true) {
    while (ia < a.length && a[ia]?.type === "reasoning") ia += 1;
    while (ib < b.length && b[ib]?.type === "reasoning") ib += 1;
    if (ia >= a.length || ib >= b.length) return ia >= a.length && ib >= b.length;
    if (a[ia] !== b[ib]) return false;
    ia += 1;
    ib += 1;
  }
}

/**
 * Core work items are disclosed in order between visible conversation messages.
 * 两段文字之间的工具合成一组（CONV-ACTIVITY-01）：一项时直接显示该项，多项时折叠为
 * "已修改 2 个文件，已探索"等过去式短语串，图标取第一个短语；子代理行各自成段，
 * 思考过程不内联渲染，统一由调用轨迹承载。
 */
export const TurnExecution = memo(
  function TurnExecution({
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
    /** 供 memo 跳过已落定执行组的上下文戳；省略时回退按全 props 比较。 */
    renderStamp?: string;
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
      (item) =>
        !!spawnedAgent(item) || agentSettlements(item).length > 0 || !!planUpdateSummary(item),
    )
      .map((run) => ({
        ...run,
        items: run.items.filter((item) => !item.historyOmitted),
      }))
      .filter((run) => run.items.length);
    if (!runs.length) return null;

    const isGroupedToolRun = (run: { key: string | null; items: Data[] }) =>
      run.key !== null && run.items.filter((item) => item.type === "dynamicToolCall").length > 1;
    const row = (item: Data) => (
      <div key={item.id} className="execution-row">
        {renderItem(item, { animate: canAnimate })}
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
          const grouped = isGroupedToolRun(run);
          const icon = activityStageIcon(grouped ? activityRunStages(activities)[0] : null);
          const heading =
            run.key !== null
              ? activityRunHeading(activities, t)
              : { label: t("common.turn.activity") };
          return (
            <ReadingActivityGroup
              key={run.id}
              readingKey={readingKey && JSON.stringify([readingKey, run.id, "activity"])}
              turnId={typeof turn.id === "string" ? turn.id : undefined}
              runId={run.id}
              itemIds={run.items.map((entry) => String(entry.id ?? ""))}
              presentation={grouped ? "collapsible" : "inline"}
              label={heading.label}
              icon={grouped ? <ActivityIcon kind={icon} /> : undefined}
              status={last ? status : undefined}
            >
              {run.items.map(row)}
            </ReadingActivityGroup>
          );
        })}
      </div>
    );
  },
  (prev, next) => {
    if (prev.renderStamp === undefined || next.renderStamp === undefined) {
      return (
        prev.readingKey === next.readingKey &&
        prev.threadId === next.threadId &&
        prev.turn === next.turn &&
        prev.project === next.project &&
        prev.renderItem === next.renderItem &&
        sameVisibleItemRefs(prev.items, next.items)
      );
    }
    return (
      prev.readingKey === next.readingKey &&
      prev.threadId === next.threadId &&
      prev.renderStamp === next.renderStamp &&
      sameVisibleItemRefs(prev.items, next.items)
    );
  },
);

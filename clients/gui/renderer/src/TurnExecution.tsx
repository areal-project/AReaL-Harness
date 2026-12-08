import { retryProgress, runningCompaction } from "./conversationEvents.js";
import { useI18n } from "./i18n/IntlProvider.js";
import { memo, useState, type ComponentProps, type ReactNode } from "react";
import { ActivityGroup, ThinkingStatus } from "@areal/ui/compositions";
import "@areal/ui/conversation.css";
import { spawnedAgent } from "./AgentIdentity.js";
import { CircleAlert } from "lucide-react";
import { ActivityIcon } from "./ActivityIcon.js";
import { ReasoningGroup } from "./ReasoningGroup.js";
import { readingDisclosure, rememberDisclosure } from "./conversationReading.js";
import {
  activityLabel,
  activityRunHeading,
  activityRunStages,
  activityStageIcon,
  activityRuns,
  agentSettlements,
  executionOutcome,
  isTruncatedReasoningFragment,
  processItems,
  reasoningPreview,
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
  const summary =
    !compacting && last?.type === "reasoning"
      ? stringItems(last.summary)
          .filter((part) => part.trim())
          .at(-1) || reasoningPreview([last])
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

function sameItemRefs(a: Data[], b: Data[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Core work items are disclosed in order between visible conversation messages.
 * 两段文字之间的工具合成一组（CONV-ACTIVITY-01）：一项时直接显示该项，多项时折叠为
 * "已修改 2 个文件，已探索"等过去式短语串，图标取第一个短语；思考组与子代理行各自成段。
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
    const rawRuns = activityRuns(
      rows,
      (item) => !!spawnedAgent(item) || agentSettlements(item).length > 0,
    )
      .map((run) => ({
        ...run,
        items: run.items.flatMap((item) => {
          if (item.type === "reasoningGroup") {
            const resident = dataItems(item.items).filter((entry: Data) => !entry.historyOmitted);
            if (!resident.length) return [];
            // 已停止或失败回合末尾残留的极短思考碎片（如单个 "The"）不单独撑出一行。
            if (turn.status !== "inProgress" && isTruncatedReasoningFragment(resident)) return [];
            return [{ ...item, items: resident }];
          }
          return item.historyOmitted ? [] : [item];
        }),
      }))
      .filter((run) => run.items.length);
    if (!rawRuns.length) return null;

    const isGroupedToolRun = (run: { key: string | null; items: Data[] }) =>
      run.key !== null && run.items.filter((item) => item.type === "dynamicToolCall").length > 1;
    const isStandaloneAbsorbableReasoning = (run: { key: string | null; items: Data[] }) =>
      run.key === null &&
      run.items.length === 1 &&
      run.items[0].type === "reasoningGroup" &&
      !dataItems(run.items[0].items).some((entry: Data) => entry.type === "historyPageGap");

    // 紧跟在分组工具前的单段前置思考并入该活动组底部的次级推理抽屉，避免工具段前反复刷出“思考过程”。
    const runs: { id: string; key: string | null; items: Data[]; leadingReasoning: Data[] }[] = [];
    for (let i = 0; i < rawRuns.length; i += 1) {
      const current = rawRuns[i];
      const next = rawRuns[i + 1];
      if (next && isStandaloneAbsorbableReasoning(current) && isGroupedToolRun(next)) {
        runs.push({
          ...next,
          leadingReasoning: dataItems(current.items[0].items),
        });
        i += 1;
        continue;
      }
      runs.push({ ...current, leadingReasoning: [] });
    }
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
          const grouped = isGroupedToolRun(run);
          const icon = activityStageIcon(grouped ? activityRunStages(activities)[0] : null);
          const heading =
            run.key !== null
              ? activityRunHeading(activities, t)
              : {
                  label:
                    run.items[0].type === "reasoningGroup"
                      ? t("common.turn.reasoning")
                      : t("common.turn.activity"),
                };
          // 展开后的活动组只放同质工具行；组内与前置的思考合并为底部一个次级推理抽屉，保留全部原记录。
          const visibleRows = grouped
            ? run.items.filter((item) => item.type !== "reasoningGroup")
            : run.items;
          const consolidatedReasoning = grouped
            ? [
                ...run.leadingReasoning,
                ...run.items.flatMap((item) =>
                  item.type === "reasoningGroup" ? dataItems(item.items) : [],
                ),
              ]
            : [];
          const children = [
            ...visibleRows.map(row),
            ...(consolidatedReasoning.length > 0
              ? [
                  <div key={`${run.id}:reasoning`} className="execution-row">
                    <ReasoningGroup
                      items={consolidatedReasoning}
                      secondary
                      readingKey={readingKey && JSON.stringify([readingKey, run.id, "reasoning"])}
                      renderGap={(gap) => renderItem(gap, { animate: canAnimate })}
                    />
                  </div>,
                ]
              : []),
          ];
          return (
            <ReadingActivityGroup
              key={run.id}
              readingKey={readingKey && JSON.stringify([readingKey, run.id, "activity"])}
              presentation={grouped ? "collapsible" : "inline"}
              label={heading.label}
              icon={grouped ? <ActivityIcon kind={icon} /> : undefined}
              status={last ? status : undefined}
            >
              {children}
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
        sameItemRefs(prev.items, next.items)
      );
    }
    return (
      prev.readingKey === next.readingKey &&
      prev.threadId === next.threadId &&
      prev.renderStamp === next.renderStamp &&
      sameItemRefs(prev.items, next.items)
    );
  },
);

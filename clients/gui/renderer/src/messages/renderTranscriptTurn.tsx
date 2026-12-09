import { currentErrorText } from "../errors/currentErrorText.js";
import {
  MessageTime,
  ModelChanges,
  SystemNoticeCluster,
  TurnTraceSteps,
  TimelineNotice,
  TurnTimelineNoticeItem,
  hasTraceProgressSteps,
} from "../ConversationTimeline.js";
import { dataItems } from "../data-shapes.js";
import { projectConversationContent, conversationContentToText } from "../conversationContent.js";
import { TurnUsage } from "../TurnUsage.js";
import { UnknownToolInspection } from "../UnknownToolInspection.js";
import { hasUnknownToolOutcome, showTurnStatus } from "../toolInspection.js";
import { turnIdentity } from "../conversationTurns.js";
import {
  executionOutcome,
  turnFailureMessage,
  additionalSettlementMessages,
} from "../conversationPresentation.js";
import {
  buildCoalescedDisplayGroups,
  collectTurnTailNoticeEntries,
  sameSystemNoticeCluster,
  type GroupEntry,
} from "./turnNoticeCoalescing.js";
import { TurnProgress } from "../TurnProgress.js";
import { TurnElapsed } from "../TurnElapsed.js";
import { ForkIcon } from "../interfaceIcons.js";
import { MessageActions } from "../MessageActions.js";
import { UserFeedback } from "../UserFeedback.js";
import { TurnHookStats } from "../TurnHookStats.js";
import { TurnActivity } from "../TurnExecution.js";
import { Fragment, memo, type CSSProperties, type ReactNode } from "react";
import { Button } from "../components/ui/button.js";
import { navigateToReadingTarget } from "../conversationReadingDom.js";
import { settledTurnClassName, settledTurnStyle } from "../turnVisibility.js";
import { ScheduledTaskCards } from "../ScheduledTasks.js";
import { TurnFileSummary } from "../TurnFileSummary.js";
import type { Data } from "../services.js";
import { renderTurnItem } from "./renderTurnItem.js";
import type { VirtualTranscriptHandle } from "./transcriptHandle.js";
import type { TurnContext, TurnLocation } from "./turnContext.js";
import { turnPresentation } from "./turnPresentation.js";

const PROGRESS_CHUNK_SIZE = 8;

// 内部缺页静默观察哨兵：零净视觉占位，滚动接近时自动补读，不展示手动加载按钮。
const HISTORY_GAP_SENTINEL_STYLE: CSSProperties = {
  width: 1,
  height: 1,
  marginTop: -1,
  opacity: 0,
  pointerEvents: "none",
};

function sameEntryItem(a: Data, b: Data): boolean {
  if (a === b) return true;
  if (sameSystemNoticeCluster(a, b)) return true;
  if (a.type === "executionGroup" && b.type === "executionGroup" && a.id === b.id) {
    const ai = a.items as Data[] | undefined;
    const bi = b.items as Data[] | undefined;
    if (ai === bi) return true;
    if (!ai || !bi) return false;
    let ia = 0;
    let ib = 0;
    while (true) {
      while (ia < ai.length && ai[ia]?.type === "reasoning") ia += 1;
      while (ib < bi.length && bi[ib]?.type === "reasoning") ib += 1;
      if (ia >= ai.length || ib >= bi.length) return ia >= ai.length && ib >= bi.length;
      if (ai[ia] !== bi[ib]) return false;
      ia += 1;
      ib += 1;
    }
  }
  return false;
}

function sameChunkEntries(a: GroupEntry[], b: GroupEntry[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!sameEntryItem(a[i].item, b[i].item)) return false;
  }
  return true;
}

type ProgressEntryChunkProps = {
  entries: GroupEntry[];
  progress: boolean;
  context: TurnContext;
  turn: Data;
  isInherited: boolean;
  view: ReturnType<typeof turnPresentation>;
  renderGap: (gap: Data, compact?: boolean) => ReactNode;
  lastInteractiveItemId?: string;
  executionStamp: string;
  chunkStamp: string;
};

/**
 * 将长轮次条目按固定 8 项分块隔离：流式追加只落入最后一个块，前面所有已落定块
 * 在 React 调和阶段 O(1) 跳过 renderTurnItem 与 JSX 构造，且条目索引与块号终身不变，零卸载重建。
 */
const ProgressEntryChunk = memo(
  function ProgressEntryChunk({
    entries,
    progress,
    context,
    turn,
    isInherited,
    view,
    renderGap,
    lastInteractiveItemId,
    executionStamp,
  }: ProgressEntryChunkProps) {
    return (
      <>
        {entries.map(({ item }) =>
          renderTurnItem(
            item,
            progress,
            context,
            turn,
            isInherited,
            view,
            renderGap,
            lastInteractiveItemId,
            executionStamp,
          ),
        )}
      </>
    );
  },
  (prev, next) =>
    prev.progress === next.progress &&
    prev.isInherited === next.isInherited &&
    prev.lastInteractiveItemId === next.lastInteractiveItemId &&
    prev.executionStamp === next.executionStamp &&
    prev.chunkStamp === next.chunkStamp &&
    sameChunkEntries(prev.entries, next.entries),
);

export function renderTranscriptTurn(context: TurnContext, location: TurnLocation) {
  const {
    turn,
    isInherited,
    forkPreTurnCompaction,
    inspectTurn,
    turnStartIncomplete,
    turnIndex,
    totalTurns,
    anchorTurnIndex,
    forceEager,
    measuredHeight,
    leadingExternalNotices,
    tailNoticesAbsorbed = false,
  } = location;
  const {
    t,
    live,
    project,
    thread,
    localThread,
    action,
    dark,
    readOnly,
    decisionShown,
    ordinary,
    canFork,
    forking,
    setForking,
    forkError,
    setForkError,
    latestTurnId,
    latestSchedules,
    continuableTurnId,
    matchesFailedGap,
    retryHistory,
  } = context;
  const forkReason = inspectTurn ? "历史包含未结算或未核查的操作；请在来源核查或选择更早轮次" : "";
  const forkAt = (anchor: HTMLElement) => {
    setForking(true);
    setForkError(null);
    void live
      .onFork?.(turn.id, anchor)
      .catch((cause: Error & { data?: { reason?: string } }) => {
        const reason = cause.data?.reason;
        const message =
          reason === "TURN_NOT_TERMINAL"
            ? "此轮仍在运行；请等待完成后重新分支。"
            : reason === "HISTORY_UNRESOLVED"
              ? "来源历史有未结算或未核查的操作；请在来源核查 UNKNOWN，或选择更早轮次。"
              : reason === "ANCHOR_NOT_FOUND"
                ? "轮次位置已变化；请刷新来源后重新选择。"
                : currentErrorText(cause);
        setForkError({ turnId: turn.id, message });
      })
      .finally(() => setForking(false));
  };
  const forkControls = (
    <>
      {canFork && turn.status !== "inProgress" && turn.status !== "failed" && (
        <Button
          type="button"
          variant="ghost-subtle"
          size="sm"
          data-fork-trigger="true"
          disabled={forking || !!forkReason}
          title={forkReason || undefined}
          aria-label={t("chat.fork.createFromTurn")}
          aria-describedby={forkReason ? `fork-reason-${turn.id}` : undefined}
          onClick={(event) => forkAt(event.currentTarget)}
        >
          <ForkIcon className="size-3.5" />
          <span>{t("chat.fork.label")}</span>
        </Button>
      )}
      {canFork && inspectTurn && turn.status !== "inProgress" && turn.status !== "failed" && (
        <Button
          type="button"
          variant="ghost-subtle"
          size="xs"
          aria-label={t("chat.selection.inspectSourceTurn")}
          onClick={() => {
            const scrollToTurn = (
              live as typeof live & {
                scrollToTurn?: VirtualTranscriptHandle["scrollToTurn"];
              }
            ).scrollToTurn;
            if (scrollToTurn) {
              void scrollToTurn(inspectTurn, { align: "center", behavior: "smooth" });
              return;
            }
            const target = document.querySelector<HTMLElement>(
              `section[data-turn-id="${CSS.escape(inspectTurn)}"], [data-turn-id="${CSS.escape(inspectTurn)}"]`,
            );
            navigateToReadingTarget(target, { block: "center", behavior: "smooth" });
          }}
        >
          {t("chat.selection.inspectSource")}
        </Button>
      )}
    </>
  );
  const canContinueHere = !isInherited && turn.id === continuableTurnId;
  const view = turnPresentation(project, thread, turn, turnStartIncomplete, canContinueHere);
  let lastInteractiveItemId: string | undefined;
  if (turn.status === "inProgress" && Array.isArray(turn.items)) {
    for (let i = turn.items.length - 1; i >= 0; i -= 1) {
      const candidate = turn.items[i];
      if (
        candidate &&
        (candidate.type === "agentMessage" ||
          candidate.type === "dynamicToolCall" ||
          candidate.type === "userMessage" ||
          candidate.type === "agentMedia")
      ) {
        lastInteractiveItemId = candidate.id;
        break;
      }
    }
  }
  const otherThreadsStamp = (() => {
    const threads = project.state?.threads as Record<string, Data> | undefined;
    if (!threads) return "";
    let out = "";
    for (const key in threads) {
      const value = threads[key];
      if (value && value.id !== thread.id) out += `${key}:${turnIdentity(value)},`;
    }
    return out;
  })();
  const pendingInteraction = project.state?.interactions?.[thread.id]?.data?.some(
    (entry: Data) => entry.status === "pending",
  )
    ? 1
    : 0;
  const executionConnected =
    project.state?.threads?.[thread.id]?.executionConnected ?? !!project.state?.connected;
  const loadingItems = context.localThread.displayHistory?.loadingItems as
    | Record<string, unknown>
    | undefined;
  let loadingItemsStamp = "";
  if (loadingItems) {
    for (const key in loadingItems) {
      if (loadingItems[key]) loadingItemsStamp += `${key},`;
    }
  }
  const executionStamp = `${turn.status ?? ""}|${turn.interruption ?? ""}|${turn.modelRetry?.retry ?? ""}|${turn.modelRetry?.delayMs ?? ""}|${executionConnected ? 1 : 0}|${pendingInteraction}|${turnIdentity(project.state?.interactions?.[thread.id]?.data)}|${turnIdentity(project.state?.tasks)}|${readOnly ? 1 : 0}|${isInherited ? 1 : 0}|${context.localThread.displayHistory?.viewGeneration ?? ""}|${loadingItemsStamp}|${turnIdentity(context.history.failure)}|${view.approval.elapsed.awaiting ? 1 : 0}|${otherThreadsStamp}|${turnIdentity(t)}`;
  const {
    groups,
    firstProgress,
    initialUser,
    approval,
    hasReadingSummary,
    // 过渡：到 0.2.0 删；旧快照推断回复仅用于区分早期过程文案。
    legacyReply,
    pendingInput,
    responseMessage,
    trailingNotices,
    inlineContinueRetryId,
    stopAccepted,
    resourceLabel,
    settlementMessage,
    hasInterruption,
    omittedTurnFailures,
    hasTailHistoryGap,
  } = view;
  const renderGap = (gap: Data) => {
    if (matchesFailedGap(gap)) {
      const cue =
        gap.tailGap === true
          ? omittedTurnFailures > 0
            ? t("chat.history.turnTailOmittedWithFailures", {
                count: omittedTurnFailures,
              })
            : t("chat.history.turnTailOmitted")
          : undefined;
      return (
        <div
          key={gap.id}
          className="notice"
          data-history-page-id={gap.id}
          data-history-newest-page-id={gap.newestPageId || undefined}
        >
          {cue && <span>{cue}</span>}
          {retryHistory}
        </div>
      );
    }
    // 正常阅读不渲染手动“加载此处历史消息”按钮，仅留不可见观察哨兵由 useOlderHistory 静默补读。
    return (
      <div
        key={gap.id}
        className="history-gap-sentinel"
        style={HISTORY_GAP_SENTINEL_STYLE}
        aria-hidden="true"
        data-history-page-id={gap.id}
        data-history-newest-page-id={gap.newestPageId || undefined}
        data-history-gap-disjoint={gap.disjoint === true ? "true" : undefined}
      />
    );
  };
  const stopHeading = (
    <TimelineNotice className="turn-stop-heading" role="status">
      <span>{settlementMessage && t(settlementMessage)}</span>
      {canContinueHere && (
        <Button
          type="button"
          variant="secondary"
          size="xs"
          data-testid="timeline-continue-button"
          onClick={() => live.onContinue?.()}
        >
          {t("chat.timeline.continue")}
        </Button>
      )}
    </TimelineNotice>
  );
  const chunkStamp = `${context.owner}|${turn.id}|${dark ? 1 : 0}|${context.editable ?? ""}|${context.creationAnchor ?? ""}|${view.inlineContinueRetryId ?? ""}|${view.finalMessage?.id ?? ""}|${view.initialUser?.id ?? ""}|${localThread.worktreeEvents?.length ?? 0}|${localThread.worktree?.directory ?? ""}:${localThread.worktree?.branch ?? ""}|${turn.continuedFromTurnId ?? ""}|${turn.goal?.origin ?? ""}|${turn.goal?.goalId ?? ""}`;
  const locationExt = location as TurnLocation & { virtualized?: boolean };
  const contextExt = context as TurnContext & { embedded?: boolean; virtualized?: boolean };
  const isEmbedded = contextExt.embedded ?? context.owner.endsWith(",true]");
  // 虚拟化列表（!embedded）由外层窗口挂载控制 DOM 数量，不再套用 content-visibility: auto，
  // 避免已挂载行被跳过排版而返回过期的 240px 固有占位高度。
  const isVirtualized =
    locationExt.virtualized === true ||
    contextExt.virtualized === true ||
    (locationExt.virtualized !== false && !isEmbedded);
  const settledClassName = isVirtualized
    ? undefined
    : settledTurnClassName(turn, latestTurnId, !!pendingInput, {
        turnIndex,
        totalTurns,
        anchorTurnIndex,
        forceEager,
      });
  const firstUserId = dataItems(turn.items).find((entry) => entry.type === "userMessage")?.id;
  const onContinueHandler = live.onContinue ? () => live.onContinue?.() : undefined;
  const primaryProgressId = firstProgress >= 0 ? groups[firstProgress]?.id : undefined;
  const displayGroups = buildCoalescedDisplayGroups({
    groups,
    leadingExternalNotices,
    turn,
    threadCloud: Boolean(thread.cloud),
    initialUser,
    t,
    firstUserId,
    inlineContinueRetryId,
    onContinue: onContinueHandler,
  });
  const additionalMessages = additionalSettlementMessages(turn);
  const statusNoticeVisible = showTurnStatus(
    turn,
    hasInterruption,
    hasReadingSummary || hasTailHistoryGap,
  );
  const tailNoticeEntries = tailNoticesAbsorbed
    ? []
    : collectTurnTailNoticeEntries({
        turn,
        t,
        firstUserId,
        hasInterruption,
        settlementMessage,
        canContinueHere,
        additionalMessages,
        trailingNotices,
        inlineContinueRetryId,
        forkPreTurnCompaction,
        statusNoticeVisible,
        onContinue: onContinueHandler,
      });
  const coalesceTailNotices = !tailNoticesAbsorbed && tailNoticeEntries.length >= 2;
  return (
    <section
      data-turn-id={turn.id}
      data-turn-status={turn.status}
      data-latest-turn={turn.id === latestTurnId}
      className={settledClassName}
      style={settledTurnStyle(settledClassName, measuredHeight)}
    >
      {stopAccepted && (
        <TimelineNotice role="status">
          {ordinary ? t("chat.turn.pauseRequested") : t("chat.turn.stopRequested")}
        </TimelineNotice>
      )}
      {resourceLabel && <TimelineNotice role="status">{resourceLabel}</TimelineNotice>}
      {displayGroups.map((group) => {
        const outcome = executionOutcome(
          group.entries.flatMap(({ item }) => item.items ?? []),
          turn.status,
        );
        // 从第 1 条起统一走固定 8 项分块包装，避免第 8→9 条越界时把已有 1–8 条整体卸载重建并丢失展开态或键盘焦点。
        const contents = Array.from(
          { length: Math.ceil(group.entries.length / PROGRESS_CHUNK_SIZE) },
          (_, chunkIndex) => {
            const start = chunkIndex * PROGRESS_CHUNK_SIZE;
            const slice = group.entries.slice(start, start + PROGRESS_CHUNK_SIZE);
            const chunkLastInteractiveId =
              lastInteractiveItemId && slice.some(({ item }) => item.id === lastInteractiveItemId)
                ? lastInteractiveItemId
                : undefined;
            return (
              <ProgressEntryChunk
                key={`chunk:${chunkIndex}`}
                entries={slice}
                progress={group.progress}
                context={context}
                turn={turn}
                isInherited={isInherited}
                view={view}
                renderGap={renderGap}
                lastInteractiveItemId={chunkLastInteractiveId}
                executionStamp={executionStamp}
                chunkStamp={chunkStamp}
              />
            );
          },
        );
        const settled =
          turn.status === "completed" && hasReadingSummary && !outcome.unfinished && !pendingInput;
        const isTerminal = turn.status !== "inProgress";
        const isPrimaryProgress = group.id === primaryProgressId;
        // 已结束轮次在展开态（!settled）若因媒体/问答拆成多段，后续段直接沿时间线展示，
        // 避免嵌套冗余的“本轮过程”折叠头；已收起态（settled）仍保留可展开入口并使用完成态文案。
        const showProgressHeading = isPrimaryProgress || !isTerminal || settled;
        const progressLabel =
          // 过渡：到 0.2.0 删；无 phase 旧快照过程标题沿用早期活动文案。
          legacyReply
            ? t("chat.turn.earlierActivity")
            : !isTerminal
              ? t("chat.turn.currentProgress")
              : isPrimaryProgress
                ? t("chat.turn.completedProgress")
                : t("chat.turn.continuedProgress");
        return (
          <Fragment key={group.id}>
            {group.progress ? (
              <TurnProgress
                readingKey={JSON.stringify([project.id, thread.id, turn.id, group.id])}
                summaryAvailable={showProgressHeading}
                turn={!thread.cloud && isPrimaryProgress ? turn : undefined}
                compactionCount={group.compactionCount}
                {...approval.elapsed}
                label={progressLabel}
                settled={settled}
                {...outcome}
              >
                {contents}
              </TurnProgress>
            ) : (
              contents
            )}
            {group.hasInitialUser &&
              firstProgress < 0 &&
              (hasTraceProgressSteps(turn) ? (
                <TurnProgress
                  readingKey={JSON.stringify([project.id, thread.id, turn.id, "trace"])}
                  summaryAvailable
                  turn={turn}
                  {...approval.elapsed}
                  settled={turn.status === "completed" && hasReadingSummary && !pendingInput}
                >
                  <TurnTraceSteps turn={turn} />
                </TurnProgress>
              ) : (
                <TurnElapsed turn={turn} {...approval.elapsed} />
              ))}
          </Fragment>
        );
      })}
      {!isInherited &&
        (turn.items ?? [])
          .filter((item: Data) => item.type === "dynamicToolCall" && hasUnknownToolOutcome(item))
          .map((item: Data) => (
            <UnknownToolInspection
              key={`${project.id}:${thread.id}:${item.id}`}
              item={item}
              project={
                readOnly ? { ...project, state: { ...project.state, connected: false } } : project
              }
              thread={thread}
              action={action}
            />
          ))}
      <ScheduledTaskCards
        items={turn.items ?? []}
        project={project}
        action={action}
        latest={latestSchedules}
      />
      <TurnFileSummary
        nativeActions={!readOnly}
        turn={turn}
        readTurnReview={live.readTurnReview}
        onFile={live.onFile}
        onReview={live.onReview}
      />
      {responseMessage && turn.status !== "inProgress" ? (
        <MessageActions
          text={conversationContentToText(
            projectConversationContent(responseMessage.text, turn.status === "completed", false),
          )}
        >
          <TurnHookStats turn={turn} />
          <TurnUsage
            project={project}
            thread={localThread}
            turn={turn}
            action={action}
            inherited={isInherited}
          />
          {turn.status !== "failed" && (
            <span className="message-branch-meta">
              {forkControls}
              <MessageTime createdAt={responseMessage.createdAt} />
            </span>
          )}
          {live.responseActions?.(responseMessage)}
          {!isInherited && !readOnly && (
            <UserFeedback
              project={project}
              thread={localThread}
              turn={turn}
              item={responseMessage}
              action={action}
              dark={dark}
            />
          )}
        </MessageActions>
      ) : turn.status !== "inProgress" ? (
        <div className="message-actions">
          <TurnHookStats turn={turn} />
          <TurnUsage
            project={project}
            thread={localThread}
            turn={turn}
            action={action}
            inherited={isInherited}
          />
          {turn.status !== "failed" && (
            <span className="message-branch-meta">
              {forkControls}
              <MessageTime
                createdAt={
                  turn.items?.findLast((item: Data) => item.type === "agentMessage")?.createdAt
                }
              />
            </span>
          )}
        </div>
      ) : null}
      {coalesceTailNotices ? (
        <SystemNoticeCluster entries={tailNoticeEntries} />
      ) : !tailNoticesAbsorbed ? (
        <>
          {hasInterruption && stopHeading}
          {additionalMessages.map((notice) => (
            <TimelineNotice key={notice} role="status">
              {t(notice)}
            </TimelineNotice>
          ))}
          {trailingNotices.map((notice) => (
            <TurnTimelineNoticeItem
              key={notice.id}
              notice={notice}
              onContinue={notice.id === inlineContinueRetryId ? onContinueHandler : undefined}
            />
          ))}
          {forkPreTurnCompaction && (
            <TimelineNotice data-compaction="fork-checkpoint" role="status">
              {t("chat.timeline.compaction.completed")}
            </TimelineNotice>
          )}
        </>
      ) : null}
      <ModelChanges changes={thread.desktop?.modelChanges} afterTurnId={turn.id} />
      {canFork && forkReason && turn.status !== "inProgress" && turn.status !== "failed" && (
        <p id={`fork-reason-${turn.id}`} className="notice">
          {forkReason}
        </p>
      )}
      {canFork && forkError?.turnId === turn.id && (
        <p role="alert" className="notice">
          {forkError?.message /* raw-error-ok: 已呈现 */}
        </p>
      )}
      {!coalesceTailNotices && !tailNoticesAbsorbed && statusNoticeVisible && (
        <TimelineNotice>
          {(
            {
              completed: t("chat.turn.statusCompleted"),
              interrupted: t("chat.turn.statusInterrupted"),
              failed: t("chat.turn.statusFailed"),
            } as Data
          )[turn.status] ?? turn.status}
          {turn.error ? `：${turnFailureMessage(turn)}` : ""}
        </TimelineNotice>
      )}
      <TurnActivity
        turn={turn}
        project={project}
        threadId={thread.id}
        decisionShown={decisionShown}
      />
    </section>
  );
}

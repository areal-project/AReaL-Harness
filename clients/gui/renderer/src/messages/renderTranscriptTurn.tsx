import { currentErrorText } from "../errors/currentErrorText.js";
import {
  MessageTime,
  ModelChanges,
  TurnTraceSteps,
  TimelineNotice,
  TurnTimelineNoticeItem,
  hasTraceProgressSteps,
} from "../ConversationTimeline.js";
import { projectConversationContent, conversationContentToText } from "../conversationContent.js";
import { TurnUsage } from "../TurnUsage.js";
import { UnknownToolInspection } from "../UnknownToolInspection.js";
import { showTurnStatus } from "../toolInspection.js";
import {
  executionOutcome,
  hasVisibleProgressEntries,
  turnFailureMessage,
  additionalSettlementMessages,
} from "../conversationPresentation.js";
import { TurnProgress } from "../TurnProgress.js";
import { TurnElapsed } from "../TurnElapsed.js";
import { ForkIcon } from "../interfaceIcons.js";
import { MessageActions } from "../MessageActions.js";
import { UserFeedback } from "../UserFeedback.js";
import { TurnHookStats } from "../TurnHookStats.js";
import { TurnActivity } from "../TurnExecution.js";
import { Fragment } from "react";
import { Button } from "../components/ui/button.js";
import { settledTurnClassName } from "../turnVisibility.js";
import { ScheduledTaskCards } from "../ScheduledTasks.js";
import { TurnFileSummary } from "../TurnFileSummary.js";
import type { Data } from "../services.js";
import { renderTurnItem } from "./renderTurnItem.js";
import type { TurnContext, TurnLocation } from "./turnContext.js";
import { turnPresentation } from "./turnPresentation.js";

export function renderTranscriptTurn(
  context: TurnContext,
  { turn, isInherited, forkPreTurnCompaction, inspectTurn, turnStartIncomplete }: TurnLocation,
) {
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
          onClick={() =>
            document
              .querySelector<HTMLElement>(`[data-turn-id="${CSS.escape(inspectTurn)}"]`)
              ?.scrollIntoView({ block: "center" })
          }
        >
          {t("chat.selection.inspectSource")}
        </Button>
      )}
    </>
  );
  const canContinueHere = !isInherited && turn.id === continuableTurnId;
  const view = turnPresentation(project, thread, turn, turnStartIncomplete, canContinueHere);
  const {
    groups,
    firstProgress,
    initialUser,
    approval,
    hasReadingSummary,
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
  return (
    <section
      data-turn-id={turn.id}
      data-turn-status={turn.status}
      data-latest-turn={turn.id === latestTurnId}
      className={settledTurnClassName(turn, latestTurnId, !!pendingInput)}
    >
      {stopAccepted && (
        <TimelineNotice role="status">
          {ordinary ? t("chat.turn.pauseRequested") : t("chat.turn.stopRequested")}
        </TimelineNotice>
      )}
      {resourceLabel && <TimelineNotice role="status">{resourceLabel}</TimelineNotice>}
      {groups.map((group, groupIndex) => {
        if (group.progress && !hasVisibleProgressEntries(group.entries)) return null;
        const outcome = executionOutcome(
          group.entries.flatMap(({ item }) => item.items ?? []),
          turn.status,
        );
        const contents = group.entries.map(({ item }) =>
          renderTurnItem(item, group.progress, context, turn, isInherited, view, renderGap),
        );
        return (
          <Fragment key={group.id}>
            {group.progress ? (
              <TurnProgress
                readingKey={JSON.stringify([project.id, thread.id, turn.id, group.id])}
                summaryAvailable
                turn={!thread.cloud && groupIndex === firstProgress ? turn : undefined}
                {...approval.elapsed}
                label={
                  legacyReply ? t("chat.turn.earlierActivity") : t("chat.turn.currentProgress")
                }
                settled={
                  turn.status === "completed" &&
                  hasReadingSummary &&
                  !outcome.unfinished &&
                  !pendingInput
                }
                {...outcome}
              >
                {contents}
              </TurnProgress>
            ) : (
              contents
            )}
            {group.entries.some(({ item }) => !thread.cloud && item === initialUser) &&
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
          .filter((item: Data) => item.type === "dynamicToolCall")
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
      {hasInterruption && stopHeading}
      {additionalSettlementMessages(turn).map((notice) => (
        <TimelineNotice key={notice} role="status">
          {t(notice)}
        </TimelineNotice>
      ))}
      {trailingNotices.map((notice) => (
        <TurnTimelineNoticeItem
          key={notice.id}
          notice={notice}
          onContinue={notice.id === inlineContinueRetryId ? () => live.onContinue?.() : undefined}
        />
      ))}
      {forkPreTurnCompaction && (
        <TimelineNotice data-compaction="fork-checkpoint" role="status">
          {t("chat.timeline.compaction.completed")}
        </TimelineNotice>
      )}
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
      {showTurnStatus(turn, hasInterruption, hasReadingSummary || hasTailHistoryGap) && (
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

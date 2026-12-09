import {
  isTurnTimelineNotice,
  turnTimelineNotices,
  type TurnTimelineNotice,
} from "../conversationEvents.js";
import { dataItems } from "../data-shapes.js";
import {
  executionOutcome,
  executionSegments,
  hasVisibleProgressEntries,
  progressGroups,
  splitTurnTrailingNotices,
  turnSettlementMessage,
  approvalProgress,
  commandResourceLabel,
} from "../conversationPresentation.js";
import type { Data } from "../services.js";

export function turnPresentation(
  project: Data,
  thread: Data,
  turn: Data,
  turnStartIncomplete: boolean,
  canContinueHere: boolean,
) {
  const allSegments = executionSegments(turn.items ?? [], turn.status, turnTimelineNotices(turn), {
    turnStartIncomplete,
  });
  const hasFinal = allSegments.some(
    (item: Data) =>
      item.type === "agentMessage" && item.phase === "final_answer" && item.text?.trim(),
  );
  const turnItems = dataItems(turn.items);
  const omittedTurnItems = turnItems.filter((item: Data) => item.historyOmitted === true);
  const omittedTurnFailures = omittedTurnItems.filter(
    (item: Data) => item.historyFailed === true,
  ).length;
  const hasOmittedFinal = allSegments.some(
    (item: Data) =>
      item.historyOmitted === true &&
      item.type === "agentMessage" &&
      (item.phase === "final_answer" || item.phase == null),
  );
  const hasTailHistoryGap = turnItems.some(
    (item: Data) => item.type === "historyPageGap" && item.tailGap === true,
  );
  const finalMessage = allSegments.findLast(
    (item: Data) =>
      item.type === "agentMessage" && item.phase === "final_answer" && item.text?.trim(),
  );
  // Old snapshots have no phases. A completed text-tail allows a purely
  // chronological disclosure; it does not classify or rewrite any message.
  // Unsettled work, pending input and terminal exceptions stay inspectable.
  const tail = allSegments.findLast((item: Data) => item.type !== "timelineNotice");
  const pendingInput = project.state?.interactions?.[thread.id]?.data?.some(
    (item: Data) => item.status === "pending" && item.turnId === turn.id,
  );
  const approval = approvalProgress(project, thread.id);
  // 过渡：到 0.2.0 删；仅无消息阶段的旧快照需要从末条消息推断最终回复。
  const legacyReply =
    turn.status === "completed" &&
    tail?.type === "agentMessage" &&
    allSegments.every((item: Data) => item.type !== "agentMessage" || item.phase == null) &&
    !executionOutcome(allSegments.flatMap((item: Data) => item.items ?? [])).unfinished &&
    !pendingInput
      ? tail
      : undefined;
  // 过渡：到 0.2.0 删；兼容无 phase 旧快照的推断最终回复。
  const responseMessage =
    finalMessage ??
    legacyReply ??
    allSegments.findLast((item: Data) => item.type === "agentMessage" && item.text?.trim());
  // 过渡：到 0.2.0 删；旧快照尾注切分沿用推断回复边界。
  const { segments, trailingNotices: rawTrailingNotices } = splitTurnTrailingNotices(
    allSegments,
    turn.status,
    finalMessage,
    legacyReply,
  );
  const trailingNotices: TurnTimelineNotice[] = rawTrailingNotices.filter(isTurnTimelineNotice);
  // 过渡：到 0.2.0 删；旧快照用推断回复判定过程可折叠摘要。
  const hasReadingSummary =
    hasFinal || !!legacyReply || (turn.status === "completed" && hasOmittedFinal);
  // 过渡：到 0.2.0 删；旧快照使用推断的回复来折叠过程。从运行期起保留挂载，
  // 完成收敛只隐藏内容，不重置工具详情或改变历史顺序。
  // 非运行终态（如 interrupted）若无 final_answer，则将末尾部分正文留在过程组外，
  // 避免纯文本中断轮次把半截答复误包进展开态 TurnProgress。
  const terminalReplyId =
    finalMessage?.id ??
    // 过渡：到 0.2.0 删；旧快照终态回复标识回退到推断回复。
    legacyReply?.id ??
    (turn.status !== "inProgress" && !pendingInput && responseMessage === tail
      ? responseMessage?.id
      : undefined);
  // 过渡：到 0.2.0 删；向 progressGroups 透传旧快照推断回复标识。
  const groups = progressGroups(segments, turn.id, legacyReply?.id, terminalReplyId);
  const firstProgress = groups.findIndex(
    (group) => group.progress && hasVisibleProgressEntries(group.entries),
  );
  const initialUser = segments.find((item) => item.type === "userMessage");
  const queue = project.state?.queues?.[thread.id];
  const stopAccepted =
    turn.status === "inProgress" && queue?.paused === true && queue?.pauseReason === "stopped";
  const command = (turn.items ?? []).find(
    (item: Data) => item.type === "dynamicToolCall" && item.tool === "run_command",
  );
  const resourceLabel =
    command && queue?.pauseReason === "stopped" && turn.interruption !== "userPause"
      ? commandResourceLabel(command)
      : null;
  const settlementMessage = turnSettlementMessage(turn);
  const hasInterruption = !!settlementMessage;
  const inlineContinueRetryId =
    canContinueHere && !hasInterruption
      ? [...allSegments]
          .reverse()
          .find(
            (item) =>
              isTurnTimelineNotice(item) &&
              item.noticeKind === "retry" &&
              (item.retry.state === "exhausted" || item.retry.state === "stopped"),
          )?.id
      : undefined;
  return {
    groups,
    firstProgress,
    finalMessage,
    initialUser,
    approval,
    hasReadingSummary,
    // 过渡：到 0.2.0 删；透传旧快照推断回复供过程标题文案区分。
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
  };
}

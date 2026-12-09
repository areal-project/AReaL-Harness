import { scheduledRunTask, scheduledTaskName } from "../scheduleText.js";
import {
  SystemNoticeCluster,
  TimelineNotice,
  TurnTimelineNoticeItem,
  type SystemNoticeEntry,
} from "../ConversationTimeline.js";
import { isTurnTimelineNotice } from "../conversationEvents.js";
import { WorktreeStatus } from "../WorktreeStatus.js";
import { DeferredHistoryItem } from "../ConversationHistory.js";
import { dataItems, recordItems } from "../data-shapes.js";
import { ErrorBoundary } from "../resilience/ErrorBoundary.js";
import { agentSettledStatusOf, goalContinuationLabel } from "../conversationPresentation.js";
import { agentAssignment } from "../AgentIdentity.js";
import { ToolEvent } from "../ToolEvent.js";
import { TurnExecution } from "../TurnExecution.js";
import { SentUserMessage } from "../SentUserMessage.js";
import { Fragment, type ReactNode } from "react";
import { mediaOwner, SentAttachment } from "../MessageAttachment.js";
import type { Data } from "../services.js";
import { SettingsDisclosure } from "../settings/SettingsDisclosure.js";
import type { TurnContext } from "./turnContext.js";
import type { turnPresentation } from "./turnPresentation.js";

export function renderTurnItem(
  item: Data,
  progress: boolean,
  context: TurnContext,
  turn: Data,
  isInherited: boolean,
  view: ReturnType<typeof turnPresentation>,
  renderGap: (gap: Data, compact?: boolean) => ReactNode,
  lastInteractiveItemId?: string,
  executionStamp?: string,
) {
  const {
    localThread,
    history,
    t,
    project,
    thread,
    action,
    owner,
    editable,
    dark,
    readOnly,
    live,
    creationAnchor,
    onExpandUserMessage,
  } = context;
  const { inlineContinueRetryId, initialUser, finalMessage, approval } = view;
  const mediaGeneration = localThread.displayHistory?.viewGeneration;
  if (item.historyOmitted) return null;
  if (item.type === "systemNoticeCluster")
    return <SystemNoticeCluster key={item.id} entries={item.entries as SystemNoticeEntry[]} />;
  if (isTurnTimelineNotice(item))
    return (
      <TurnTimelineNoticeItem
        key={item.id}
        notice={item}
        inline={progress}
        onContinue={item.id === inlineContinueRetryId ? () => live.onContinue?.() : undefined}
      />
    );
  if (item.type === "historyPageGap") return renderGap(item);
  if (item.type === "historyDeferred")
    return (
      <DeferredHistoryItem
        key={item.id}
        item={item}
        loading={localThread.displayHistory?.loadingItems?.[item.id]}
        error={
          history.failure?.itemId === item.id
            ? /* raw-error-ok: 已是词条 */ history.failure?.message
            : undefined
        }
        onLoad={() => {
          live.readHere?.();
          void live.loadHistory?.(item.id);
        }}
      />
    );
  if (item.type === "questionAnswer")
    return (
      <div className="user-message" data-question-answer={item.id} key={item.id}>
        <div className="user-message-content">
          <div className="user-bubble question-answer-bubble">
            {dataItems(item.questions).map((question: Data) => (
              <div key={question.id}>
                <p className="question-answer-title">{question.title}</p>
                <p>{item.answers[question.id]}</p>
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  if (item.type === "userMessage") {
    const continuation = turn.continuedFromTurnId
      ? t("chat.timeline.continuation")
      : goalContinuationLabel(turn);
    if (
      continuation &&
      item.id === turn.items?.find((entry: Data) => entry.type === "userMessage")?.id
    ) {
      return <TimelineNotice key={item.id}>{continuation}</TimelineNotice>;
    }
    const scheduled =
      turn.goal?.origin === "initial" &&
      item.id === turn.items?.find((entry: Data) => entry.type === "userMessage")?.id
        ? scheduledRunTask(project.state?.tasks, turn.goal.goalId)
        : undefined;
    return (
      <Fragment key={item.id}>
        {scheduled && (
          <TimelineNotice data-scheduled-run={scheduled.id}>
            {t("operations.schedules.runNotice", {
              name: scheduledTaskName(scheduled),
            })}
          </TimelineNotice>
        )}
        <SentUserMessage
          item={item}
          mediaSource={mediaOwner(item, turn.id, mediaGeneration)}
          owner={owner}
          project={project}
          localThread={localThread}
          action={action}
          dark={dark}
          editable={item.id === editable}
          onLink={live.onLink}
          onFile={readOnly ? undefined : live.onFile}
          onExpand={onExpandUserMessage}
          onRequestReveal={live.onRevealCollapsed}
        />
        {turn.id === creationAnchor && item.id === initialUser?.id && (
          <WorktreeStatus events={localThread.worktreeEvents} current={localThread.worktree} />
        )}
      </Fragment>
    );
  }
  if (item.type === "agentMessage")
    return live.renderAgentMessage?.(
      item,
      turn,
      item.id === finalMessage?.id,
      progress && item.phase === "commentary",
      lastInteractiveItemId,
    );
  if (item.type === "agentMedia")
    return (
      <div className="assistant-media flex flex-wrap gap-2" key={item.id}>
        <SentAttachment
          mediaSource={mediaOwner(item, turn.id, mediaGeneration)}
          part={{
            type: item.modality,
            uri: item.media.uri,
            name:
              item.modality === "image"
                ? "生成的图片"
                : item.modality === "audio"
                  ? "生成的音频"
                  : "生成的文件",
          }}
          projectId={project.id}
          threadId={thread.id}
          action={action}
        />
      </div>
    );
  return (
    <TurnExecution
      key={item.id}
      readingKey={JSON.stringify([project.id, thread.id, turn.id, item.id])}
      renderStamp={executionStamp}
      items={item.items}
      turn={turn}
      project={project}
      threadId={thread.id}
      renderItem={(entry: Data, disclosure) => {
        if (entry.type === "historyPageGap") return renderGap(entry, true);
        if (entry.type === "dynamicToolCall") {
          // prettier-ignore
          const processRecords = recordItems(entry.processRecords ?? [entry]);
          return (
            <div data-side-item-id={entry.id} key={entry.id}>
              <ErrorBoundary level="item" scope="messages.toolEvent" resetKey={entry.id}>
                <ToolEvent
                  item={approval.mark(entry)}
                  mediaGeneration={localThread.displayHistory?.viewGeneration}
                  onLoadDetails={
                    processRecords.some((record: Data) => record.deferredHistory)
                      ? async () => {
                          for (const record of processRecords) {
                            if (record.deferredHistory && !(await live.loadHistory?.(record.id)))
                              throw Error("Tool detail read failed");
                          }
                        }
                      : undefined
                  }
                  // prettier-ignore
                  detailsLoading={processRecords.some((record: Data) => localThread.displayHistory?.loadingItems?.[record.id])}
                  // prettier-ignore
                  detailsError={processRecords.some((record: Data) => record.id === history.failure?.itemId) ? /* raw-error-ok: 历史读取错误已在 ConversationHistory 中转为词条 */ history.failure?.message : undefined}
                  {...disclosure}
                  onFile={readOnly ? undefined : live.onFile}
                  onAgent={readOnly || isInherited ? undefined : live.onAgent}
                  agents={isInherited ? undefined : project.state?.threads}
                  agentTaskOf={(id) => agentAssignment(thread, id)}
                  agentStatusOf={(id) => agentSettledStatusOf(thread, id)}
                  turnId={turn.id}
                  action={action}
                  projectId={project.id}
                  threadId={thread.id}
                  readTurnReview={
                    !readOnly && turn.status === "completed" ? live.readTurnReview : undefined
                  }
                />
              </ErrorBoundary>
            </div>
          );
        }
        if (entry.type === "modelContext") return null;
        return (
          <SettingsDisclosure
            className="tool-call"
            data-side-item-id={entry.id}
            key={entry.id}
            title={entry.type}
          >
            <pre>{JSON.stringify(entry, null, 2)}</pre>
          </SettingsDisclosure>
        );
      }}
    />
  );
}

import { UiMessageError } from "./i18n/uiMessage.js";
import { TaskCenterWorkspace } from "./task-center/TaskCenterWorkspace.js";
import type { Action, Data } from "./services.js";
import type { TaskCenterProps, ReadChannel } from "./task-center/types.js";
import { type RecoveryFailure } from "./recoveryPresentation.js";
import {
  ChannelQuestionForm,
  type ChannelQuestionProps,
} from "./task-center/ChannelQuestionForm.js";
import { taskFolderName } from "./task-center/taskPresentation.js";
import "@areal/harness-ui/workbench.css";
import "./TaskCenter.layout.css";
import "@areal/harness-ui/task-center.css";

export { taskFolderName };

export { pendingChannelQuestions } from "./task-center/ChannelQuestionForm.js";
const readChannelMessages: ReadChannel = async (action, owner, acceptPage, isCurrent) => {
  let afterSequence = 0;
  for (;;) {
    const page = await action("manage", {
      ...owner,
      operation: "taskChannel",
      afterSequence,
      limit: 100,
    });
    if (isCurrent && !isCurrent()) return;
    acceptPage(page.data);
    if (!page.hasMore) return;
    if (page.nextSequence <= afterSequence) throw new UiMessageError({ id: "errors.channelPage" });
    afterSequence = page.nextSequence;
  }
};

async function submitReply(
  action: Action,
  row: Data,
  projectId: string,
  answers: Record<string, string>,
) {
  const message = row.message;
  const result = await action("manage", {
    projectId,
    executionProjectId: row.executionProjectId,
    operation: "taskReply",
    taskId: row.taskId,
    runId: message.runId,
    questionId: message.id,
    answers,
  });
  if (
    result?.accepted !== true ||
    result.taskId !== row.taskId ||
    result.runId !== message.runId ||
    result.questionId !== message.id
  )
    throw unconfirmedError(new UiMessageError({ id: "errors.answerMismatch" }));
}

function unconfirmedError(error: UiMessageError, requestId?: string) {
  return Object.assign(error, {
    submissionUnknown: true,
    ...(requestId === undefined ? {} : { requestId }),
  });
}

function isUnconfirmed(cause: unknown) {
  return Boolean((cause as RecoveryFailure).submissionUnknown);
}

export function ChannelQuestion(props: ChannelQuestionProps) {
  return (
    <ChannelQuestionForm
      {...props}
      readChannel={readChannelMessages}
      submitReply={submitReply}
      isReplyUnknown={isUnconfirmed}
    />
  );
}

export function TaskCenter(props: TaskCenterProps) {
  return <TaskCenterWorkspace {...props} />;
}

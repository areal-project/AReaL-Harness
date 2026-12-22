import { currentTranslate } from "../errors/currentErrorText.js";
import { Button } from "@areal/ui-web";
import type { Data, Action } from "../services.js";
import type { ComponentType } from "react";
import type { ChannelQuestionProps } from "./ChannelQuestionForm.js";

const channelStatus: Record<string, string> = {
  pending: "待回答",
  answered: "已回答",
  expired: "已过期",
  cancelled: "已取消",
  published: "已发布",
};

const channelKind: Record<string, string> = {
  question: "问题",
  reply: "回答",
  report: "运行报告",
  workerReport: "worker 报告",
};

// Settlement is the Core pair status/settled. A failed worker stays failed;
// pause or cancel while unsettled is still settling, not success.
function workerSettlement(task: Data, run: Data, worker: Data) {
  if (
    !worker.settled &&
    (task.cancelled || ["stopRequested", "hostUnavailable"].includes(run.reason))
  )
    return "结算中";
  if (!worker.settled) return "运行中";
  if (worker.status === "failed") return "失败";
  if (worker.status === "cancelled") return "已取消";
  if (worker.status === "completed") return "成功";
  return currentTranslate("errors.unknownStatus");
}

export function WorkerParticipant({
  task,
  run,
  worker,
  messages,
  project,
  onOpenThread,
}: {
  task: Data;
  run: Data;
  worker: Data;
  messages: Data[];
  project: Data;
  onOpenThread: (projectId: string, id: string) => void;
}) {
  const report = messages
    .filter(
      (message) =>
        message.kind === "workerReport" &&
        message.runId === run.id &&
        message.author === worker.threadId,
    )
    .reduce<Data | undefined>(
      (best, item) => (!best || item.sequence > best.sequence ? item : best),
      undefined,
    );
  return (
    <section
      aria-label={`worker ${worker.threadId}`}
      data-worker-thread={worker.threadId}
      data-worker-turn={worker.turnId}
      className="grid gap-2 border-t border-border pt-2"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h5 className="font-medium">worker</h5>
        <span role="status" className="text-foreground-subtle">
          {workerSettlement(task, run, worker)}
        </span>
      </div>
      <p className="break-all text-foreground-subtle">{worker.threadId}</p>
      <p className="break-all text-foreground-subtle">{worker.turnId}</p>
      <Button
        className="justify-self-start"
        size="sm"
        variant="ghost"
        disabled={!(task.executionConnected ?? project.state?.connected)}
        onClick={() => onOpenThread(project.id, worker.threadId)}
      >
        打开 worker 会话
      </Button>
      <div className="grid gap-1">
        <p className="text-foreground-subtle">工作记录</p>
        {report?.text ? (
          <p className="whitespace-pre-wrap break-words">{report.text}</p>
        ) : (
          <p className="text-foreground-subtle">工作记录尚未发布</p>
        )}
      </div>
    </section>
  );
}

export function ChannelRecord({
  Question,
  message,
  task,
  projectId,
  action,
  disabled,
  onReplied,
}: {
  Question: ComponentType<ChannelQuestionProps>;
  message: Data;
  task: Data;
  projectId: string;
  action: Action;
  disabled: boolean;
  onReplied: () => void;
}) {
  if (message.kind === "question" && message.status === "pending") {
    return (
      <Question
        row={{
          taskId: task.id,
          executionProjectId: task.executionProjectId,
          objective: task.objective,
          message,
        }}
        projectId={projectId}
        action={action}
        disabled={disabled}
        showTitle={false}
        onReplied={onReplied}
      />
    );
  }
  return (
    <article
      data-channel-message-id={message.id}
      data-question-id={message.kind === "question" ? message.id : undefined}
      className="grid gap-1 border-t border-border pt-2"
    >
      <p className="text-foreground-subtle">
        {channelKind[message.kind] ?? currentTranslate("errors.unknownStatus")} ·{" "}
        {channelStatus[message.status] ?? currentTranslate("errors.unknownStatus")}
      </p>
      {message.text && <p className="whitespace-pre-wrap break-words">{message.text}</p>}
      {message.questions?.map((question: Data) => (
        <p key={question.id}>
          {question.title}
          {message.answers?.[question.id] && `：${message.answers[question.id]}`}
        </p>
      ))}
      {message.kind === "reply" &&
        Object.entries(message.answers ?? {}).map(([id, answer]) => (
          <p key={id}>{String(answer)}</p>
        ))}
    </article>
  );
}

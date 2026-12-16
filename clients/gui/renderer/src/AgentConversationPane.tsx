import { TitleTooltip } from "@areal/ui";
import { Button } from "@areal/ui";
import { useCallback, useEffect, useState } from "react";
import { currentErrorText } from "./errors/currentErrorText.js";
import { Messages } from "./Messages.js";
import { AgentAvatar, agentName, agentStatus, agentAssignment } from "./AgentIdentity.js";
import type { Action, Data } from "./services.js";
import { useI18n } from "./i18n/IntlProvider.js";
import { usePlatformReads } from "./PlatformReadContext.js";

/** 子对话复用权威投影与消息组件；标签关闭只关闭阅读视图。 */
export function AgentConversationPane({
  project,
  parentId,
  childId,
  action,
  dark,
  onLink,
  onFile,
  onReview,
  onAgent,
}: {
  project: Data;
  parentId: string;
  childId: string;
  action: Action;
  dark: boolean;
  onLink: (url: string) => void;
  onFile: (path: string) => void;
  onReview: (threadId: string, turnId: string) => void;
  onAgent: (id: string) => void;
}) {
  const { t } = useI18n();
  const reads = usePlatformReads();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [revision, refresh] = useState(0);
  const thread = (reads?.readWatched ? project.state?.watchedThreads : project.state?.threads)?.[
    childId
  ];
  const readable =
    !!reads?.readWatched || (thread?.executionConnected ?? !!project.state?.connected);
  useEffect(
    () => reads?.watch?.({ projectId: project.id, threadId: childId, parentThreadId: parentId }),
    [reads, project.id, childId, parentId],
  );
  // Reading a comparison refreshes the snapshot. Preserve the reader identity
  // across that refresh so file summaries can accept the pending result.
  const readTurnReview = useCallback(
    (turnId: string, itemId?: string) =>
      action("workspace", {
        projectId: project.id,
        threadId: childId,
        turnId,
        itemId,
        operation: "turnReview",
      }),
    [action, project.id, childId],
  );
  useEffect(() => {
    let live = true;
    setLoading(true);
    setError("");
    if (!readable) {
      setLoading(false);
      return;
    }
    const target = { projectId: project.id, threadId: childId };
    void (reads?.readWatched?.({ ...target, parentThreadId: parentId }) ?? action("open", target))
      .catch((cause) => {
        if (live) setError(currentErrorText(cause));
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [project.id, childId, parentId, readable, reads, action, revision]);
  // 迟到的旧任务投影不能成为当前标签的内容。
  const owned = thread?.id === childId && thread.parentThreadId === parentId;
  const parent = project.state?.threads[parentId];
  const title =
    (parent?.id === parentId ? agentAssignment(parent, childId) : undefined) || agentName(childId);
  return (
    <section
      className="agent-conversation-pane"
      data-agent-conversation={childId}
      aria-label={`${agentName(childId)} 子对话`}
    >
      <div className="agent-conversation-heading">
        <AgentAvatar id={childId} />
        <div className="agent-conversation-title">
          <span>{t("chat.agent.conversation")}</span>
          <TitleTooltip title={title}>
            <strong>{title}</strong>
          </TitleTooltip>
        </div>
        <span role="status">{agentStatus(owned ? thread.turns?.at(-1)?.status : undefined)}</span>
      </div>
      {!readable && (
        <p className="agent-pane-notice" role="status">
          连接不可用，已显示的历史可能已过期。
        </p>
      )}
      {error && (
        <div className="agent-pane-notice" role="alert">
          {error}
          <Button
            unstyled
            data-slot={undefined}
            type="button"
            disabled={!readable || loading}
            onClick={() => refresh((n) => n + 1)}
          >
            重新读取
          </Button>
        </div>
      )}
      {owned ? (
        <Messages
          project={project}
          thread={thread}
          action={action}
          dark={dark}
          onLink={onLink}
          onFile={onFile}
          onReview={(turnId) => onReview(childId, turnId)}
          onAgent={onAgent}
          readTurnReview={readTurnReview}
        />
      ) : (
        !error &&
        !loading &&
        readable && (
          <p className="agent-pane-notice" role="status">
            子对话不可用。
          </p>
        )
      )}
    </section>
  );
}

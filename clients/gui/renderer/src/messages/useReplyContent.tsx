import type { MediaOwner } from "../PlatformReadContext.js";
import { projectConversationContent } from "../conversationContent.js";
import { ConversationContentView } from "../ConversationContentView.js";
import { errorText } from "../errors/errorCopy.js";
import { CollapsibleText } from "../CollapsibleText.js";
import { useCallback, useEffect, useState, type ComponentProps } from "react";
import { toast } from "../components/ui/toast.js";
import { MessageResponse } from "../components/ai-elements/message.js";
import type { DiagramSelection } from "../components/ai-elements/diagram-reader.js";
import { mediaOwner, SentAttachment } from "../MessageAttachment.js";
import {
  WorkspaceFileCard,
  WorkspaceImage,
  isWorkspaceImagePath,
  opensOutside,
  workspaceFileCardType,
} from "../WorkspaceMedia.js";
import type { Data } from "../services.js";
import type { Messages } from "../Messages.js";
import type { Translate } from "../i18n/IntlProvider.js";

export function useReplyContent({
  project,
  thread,
  action,
  dark,
  fileOpen,
  onFile,
  onLink,
  owner,
  t,
  mediaGeneration,
  readHere,
}: Pick<
  ComponentProps<typeof Messages>,
  "project" | "thread" | "action" | "dark" | "fileOpen" | "onFile" | "onLink"
> & {
  owner: string;
  t: Translate;
  mediaGeneration?: string;
  readHere: () => void;
}) {
  // 历史投影可能重挂消息，阅读器由对话按消息身份持有。
  const [diagram, setDiagram] = useState<(DiagramSelection & { owner: string }) | null>(null);
  useEffect(() => setDiagram(null), [owner]);
  const renderImage = useCallback(
    (uri: string, name: string, mediaSource?: MediaOwner) =>
      /^areal:\/\/blob\/[A-Za-z0-9_-]+$/.test(uri) ? (
        <SentAttachment
          mediaSource={mediaSource}
          part={{ type: "image", uri, name: name || "回复图片" }}
          projectId={project.id}
          threadId={thread.id}
          action={action}
        />
      ) : fileOpen && isWorkspaceImagePath(uri) ? (
        <WorkspaceImage path={uri} alt={name} projectId={project.id} fileOpen={fileOpen} />
      ) : fileOpen && workspaceFileCardType(uri) ? (
        <WorkspaceFileCard
          path={uri}
          label={name}
          projectId={project.id}
          fileOpen={fileOpen}
          onOpen={onFile}
        />
      ) : null,
    [project.id, thread.id, action, fileOpen, onFile],
  );
  const renderFileCard = useCallback(
    (path: string, label: string) =>
      fileOpen && workspaceFileCardType(path) ? (
        <WorkspaceFileCard
          path={path}
          label={label}
          projectId={project.id}
          fileOpen={fileOpen}
          onOpen={onFile}
        />
      ) : null,
    [project.id, fileOpen, onFile],
  );
  const openReplyFile = useCallback(
    (path: string, line?: number) => {
      if (fileOpen && /\.html?$/i.test(path)) {
        void fileOpen({
          operation: "openHtml",
          projectId: project.id,
          threadId: thread.id,
          path,
        }).catch((error: unknown) => toast(errorText(t, error), "error"));
        return;
      }
      if (fileOpen && opensOutside(path))
        void fileOpen({ operation: "open", projectId: project.id, path }).catch(() =>
          onFile(path, line),
        );
      else onFile(path, line);
    },
    [fileOpen, onFile, project.id, thread.id],
  );
  const renderAgentMessage = (
    entry: Data,
    turn: Data,
    deferActions = false,
    collapsible = false,
  ) => {
    if (!entry.text?.trim()) return null;
    const blocks = projectConversationContent(
      entry.text,
      turn.status === "completed",
      turn.status === "inProgress",
    );
    const streaming =
      turn.status === "inProgress" &&
      (entry.phase !== "commentary" ||
        entry.id ===
          turn.items?.findLast((item: Data) =>
            ["agentMessage", "dynamicToolCall", "userMessage", "agentMedia"].includes(item.type),
          )?.id);
    const content = (
      <ConversationContentView
        blocks={blocks}
        markdown={(text, offset) => (
          <MessageResponse
            diagramScope={JSON.stringify([owner, turn.id, entry.id, offset])}
            onExpandDiagram={(selection) => setDiagram({ ...selection, owner })}
            className="conversation-markdown"
            preserveLineBreaks
            streaming={streaming}
            theme={dark ? "dark" : "light"}
            onOpenExternalUrl={onLink}
            onOpenFileLink={openReplyFile}
            onRenderImage={(uri, name) =>
              renderImage(uri, name, mediaOwner(entry, turn.id, mediaGeneration))
            }
            onRenderFileCard={renderFileCard}
            fileLinks
            webPreviews
          >
            {text}
          </MessageResponse>
        )}
      />
    );
    return (
      <div
        className={`assistant-message${deferActions ? " assistant-message-final" : ""}`}
        data-message-phase={entry.phase ?? "legacy"}
        data-side-item-id={entry.id}
        key={entry.id}
      >
        {collapsible && !streaming ? (
          <CollapsibleText key={`${owner}:${entry.id}`} onExpandedChange={() => readHere()}>
            {content}
          </CollapsibleText>
        ) : (
          content
        )}
      </div>
    );
  };
  return { diagram, setDiagram, renderAgentMessage };
}

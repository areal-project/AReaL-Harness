import { UserMessageBubble } from "@areal/harness-ui/compositions";
import { memo, useCallback, useEffect, useRef } from "react";
import type { MediaOwner } from "./PlatformReadContext.js";
import type { Data, Action } from "./services.js";
import { turnUiStateStore, usePersistedTurnState } from "./messages/turnUiStateStore.js";
import {
  usePendingDisclosureReveal,
  useTurnRevealStore,
  useTurnTranscriptScope,
} from "./messages/turnTranscriptContext.js";
import { isSnapShotDecoration, sentSnapShots } from "./snapshots/source.js";
import { sentReviewFeedback, reviewCommentsFromContextParts } from "./reviewComments.js";
import { SentReviewComments } from "./ReviewCommentViews.js";
import { Disclosure } from "@areal/ui-web";
import { SentBrowserAnnotations } from "./BrowserAnnotationAttachments.js";
import { sentBrowserAnnotations } from "./browserAnnotations.js";
import { sentImageAnnotations } from "./imageAnnotations.js";
import { ImageAnnotationList } from "./ImageAnnotationViews.js";
import { SentAttachment } from "./MessageAttachment.js";
import { CollapsibleText, revealCollapsedInChat } from "./CollapsibleText.js";
import { UserMessageBody } from "./UserMessageBody.js";
import { MessageTime } from "./ConversationTimeline.js";
import { MessageActions } from "./MessageActions.js";
import { UserPromptEdit } from "./UserPromptEdit.js";
import { useI18n } from "./i18n/IntlProvider.js";

type McpBlock = {
  type?: string;
  mimeType?: string;
  data?: string;
  text?: string;
  title?: string;
  name?: string;
  resource?: { uri?: string };
  _meta?: Record<string, unknown>;
};

function McpContentLabel({ block }: { block: McpBlock }) {
  const { t } = useI18n();
  const title = block._meta?.["openai/title"];
  if (block.type === "image")
    return (
      <>
        <img
          alt={typeof title === "string" ? title : t("mcp.attachments.image")}
          src={`data:${block.mimeType};base64,${block.data}`}
          style={{ maxWidth: 96, maxHeight: 72 }}
        />
        <span>{typeof title === "string" ? title : t("mcp.attachments.image")}</span>
      </>
    );
  if (block.type === "text")
    return (
      <Disclosure
        variant="text-action"
        title={typeof title === "string" ? title : t("mcp.attachments.text")}
      >
        <p style={{ whiteSpace: "pre-wrap" }}>{block.text ?? ""}</p>
      </Disclosure>
    );
  if (block.type === "resource_link") return <span>{block.title ?? block.name}</span>;
  if (block.type === "resource")
    return <span>{typeof title === "string" ? title : block.resource?.uri}</span>;
  return null;
}

/** 时间线里已发送的用户消息：附件、批注、折叠正文与编辑入口。 */
export const SentUserMessage = memo(
  function SentUserMessage({
    item,
    owner,
    project,
    localThread,
    action,
    dark,
    editable,
    onLink,
    onFile,
    onExpand,
    onRequestReveal,
    mediaSource,
  }: {
    item: Data;
    owner: string;
    project: Data;
    localThread: Data;
    action: Action;
    dark: boolean;
    editable: boolean;
    onLink?: (url: string) => void;
    onFile?: (path: string, line?: number) => void;
    onExpand: () => void;
    onRequestReveal?: (element: HTMLElement) => void;
    mediaSource?: MediaOwner;
  }) {
    const { t } = useI18n();
    const scope = useTurnTranscriptScope();
    const store = scope.uiStateStore ?? turnUiStateStore;
    const ownerKey = scope.ownerKey ?? owner;
    const collapsibleKey = `collapsible:user:${item.id}`;
    const [persistedExpanded, setPersistedExpanded] = usePersistedTurnState<boolean>(
      scope.viewId,
      ownerKey,
      collapsibleKey,
      false,
      store,
    );
    const revealStore = useTurnRevealStore(ownerKey);
    const reveal = usePendingDisclosureReveal({
      revealStore,
      turnId: mediaSource?.turnId ?? scope.turnId ?? "",
      itemId: String(item.id ?? ""),
      handledKey: `collapsible-reveal:user:${item.id}`,
      viewId: scope.viewId,
      ownerKey,
      uiStateStore: store,
    });
    const expanded = persistedExpanded || reveal.pending;
    useEffect(() => {
      if (!reveal.pending) return;
      reveal.markHandled();
      setPersistedExpanded(true);
    }, [reveal.pending, reveal.version, setPersistedExpanded]);
    const actionRef = useRef(action);
    actionRef.current = action;
    const stableAction = useCallback<Action>((name, params) => actionRef.current(name, params), []);
    const onLinkRef = useRef(onLink);
    onLinkRef.current = onLink;
    const hasOnLink = Boolean(onLink);
    const stableOnLink = useCallback((url: string) => onLinkRef.current?.(url), []);
    const onFileRef = useRef(onFile);
    onFileRef.current = onFile;
    const hasOnFile = Boolean(onFile);
    const stableOnFile = useCallback(
      (path: string, line?: number) => onFileRef.current?.(path, line),
      [],
    );
    const onExpandRef = useRef(onExpand);
    onExpandRef.current = onExpand;
    const stableOnExpand = useCallback(
      (next: boolean) => {
        setPersistedExpanded(next);
        onExpandRef.current();
      },
      [setPersistedExpanded],
    );
    const onRequestRevealRef = useRef(onRequestReveal);
    onRequestRevealRef.current = onRequestReveal;
    const stableOnRequestReveal = useCallback(
      (element: HTMLElement) => (onRequestRevealRef.current ?? revealCollapsedInChat)(element),
      [],
    );
    const content = item.content ?? [];
    const imageParts = content.filter((part: Data) => part.type === "image");
    const decorations = content
      .filter((part: Data) => part.type === "text" && part.mcpContent)
      .map((part: Data) => part.mcpContent);
    const appContent = content.filter(
      (part: Data) =>
        part.type === "text" &&
        part.mcpContent &&
        !isSnapShotDecoration(part.mcpContent, imageParts),
    );
    const text = content
      .filter((part: Data) => part.type === "text" && !part.mcpContent)
      .map((part: Data) => part.text ?? "")
      .join("\n");
    const structuredComments = content.flatMap((part: Data) =>
      part.type === "text" ? reviewCommentsFromContextParts(part.contextParts) : [],
    );
    const feedback = structuredComments.length
      ? { text, comments: structuredComments }
      : sentReviewFeedback(text);
    const attachments: Data[] = content.filter((part: Data) => part.type !== "text");
    const browserFeedback = sentBrowserAnnotations(feedback.text, attachments);
    const snapshotFeedback = sentSnapShots(browserFeedback.text, attachments, decorations);
    const imageFeedback = sentImageAnnotations(snapshotFeedback.text, attachments);
    const ordinaryAttachments = attachments
      .map((part: Data, index: number) => ({ part, index }))
      .filter(
        ({ part }) =>
          !browserFeedback.notes.some((note) => note.imageUri === (part.url ?? part.uri)),
      );
    return (
      <div className="user-message" data-side-item-id={item.id}>
        <div className="user-message-content">
          <SentReviewComments comments={feedback.comments} />
          {appContent.length > 0 && (
            <div className="user-attachments" aria-label={t("chat.sent.appContent")}>
              {appContent.map((part: Data, index: number) => (
                <McpContentLabel key={index} block={part.mcpContent} />
              ))}
            </div>
          )}
          <SentBrowserAnnotations
            mediaSource={mediaSource}
            notes={browserFeedback.notes}
            attachments={attachments}
            projectId={project.id}
            threadId={localThread.id}
            action={stableAction}
          />
          {ordinaryAttachments.length > 0 ? (
            <div className="user-attachments" data-testid="user-attachments">
              {ordinaryAttachments.map(({ part, index }) => {
                const note = imageFeedback.notes.find((note) => note.attachmentIndex === index);
                return (
                  <div key={`${index}:${part.url ?? part.uri}`} className="flex flex-col gap-2">
                    <SentAttachment
                      mediaSource={mediaSource}
                      part={part}
                      annotation={note}
                      snapShotSource={
                        snapshotFeedback.notes.find(
                          (record) => record.imageUri === (part.url ?? part.uri),
                        )?.source
                      }
                      projectId={project.id}
                      threadId={localThread.id}
                      action={stableAction}
                    />
                    {note && <ImageAnnotationList note={note} />}
                  </div>
                );
              })}
            </div>
          ) : null}
          {imageFeedback.text.trim() ? (
            <UserMessageBubble>
              <CollapsibleText
                key={`${owner}:${item.id}`}
                expanded={expanded}
                onExpandedChange={stableOnExpand}
                onRequestReveal={stableOnRequestReveal}
              >
                <UserMessageBody
                  fileReferenceRoot={localThread.worktree?.directory ?? project.root}
                  theme={dark ? "dark" : "light"}
                  onOpenExternalUrl={hasOnLink ? stableOnLink : undefined}
                  onOpenFileLink={hasOnFile ? stableOnFile : undefined}
                >
                  {imageFeedback.text}
                </UserMessageBody>
              </CollapsibleText>
            </UserMessageBubble>
          ) : null}
          {text.trim() || editable ? (
            <MessageActions text={text}>
              <MessageTime createdAt={item.createdAt} />
              {editable && (
                <UserPromptEdit
                  key={`${owner}:${item.id}`}
                  project={project}
                  thread={localThread}
                  item={item}
                  action={stableAction}
                />
              )}
            </MessageActions>
          ) : (
            <MessageTime createdAt={item.createdAt} />
          )}
        </div>
      </div>
    );
  },
  (prev, next) =>
    !prev.editable &&
    !next.editable &&
    prev.item === next.item &&
    prev.owner === next.owner &&
    prev.dark === next.dark &&
    prev.project.id === next.project.id &&
    prev.project.root === next.project.root &&
    prev.localThread.id === next.localThread.id &&
    prev.localThread.worktree?.directory === next.localThread.worktree?.directory &&
    prev.mediaSource?.turnId === next.mediaSource?.turnId &&
    prev.mediaSource?.itemId === next.mediaSource?.itemId &&
    prev.mediaSource?.generation === next.mediaSource?.generation &&
    Boolean(prev.onLink) === Boolean(next.onLink) &&
    Boolean(prev.onFile) === Boolean(next.onFile),
);

import type { MediaOwner } from "../PlatformReadContext.js";
import { projectConversationContent } from "../conversationContent.js";
import { ConversationContentView } from "../ConversationContentView.js";
import { errorText } from "../errors/errorCopy.js";
import { CollapsibleText, revealCollapsedInChat } from "../CollapsibleText.js";
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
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
import { turnUiStateStore, usePersistedTurnState } from "./turnUiStateStore.js";
import {
  usePendingDisclosureReveal,
  usePinTurnWhile,
  useTurnRevealStore,
  useTurnTranscriptScope,
} from "./turnTranscriptContext.js";

type AgentMessageViewProps = {
  entry: Data;
  turnId: string;
  turnCompleted: boolean;
  turnInProgress: boolean;
  streaming: boolean;
  deferActions: boolean;
  collapsible: boolean;
  owner: string;
  dark: boolean;
  mediaGeneration?: string;
  onLink: (url: string) => void;
  openReplyFile: (path: string, line?: number) => void;
  renderImage: (uri: string, name: string, mediaSource?: MediaOwner) => ReactNode;
  renderFileCard: (path: string, label: string) => ReactNode;
  onExpandDiagram: (selection: DiagramSelection) => void;
  onReadHere: () => void;
  onRevealCollapsed: (element: HTMLElement) => void;
};

/**
 * 隔离单条助手消息的 Markdown 投影与渲染：活跃轮次内仅尾条流式消息在增量帧上重渲染，
 * 同一轮次中已落定的数十条前置 commentary 消息直接命中 memo 跳过重算。
 */
const AgentMessageView = memo(function AgentMessageView({
  entry,
  turnId,
  turnCompleted,
  turnInProgress,
  streaming,
  deferActions,
  collapsible,
  owner,
  dark,
  mediaGeneration,
  onLink,
  openReplyFile,
  renderImage,
  renderFileCard,
  onExpandDiagram,
  onReadHere,
  onRevealCollapsed,
}: AgentMessageViewProps) {
  const scope = useTurnTranscriptScope();
  const store = scope.uiStateStore ?? turnUiStateStore;
  const ownerKey = scope.ownerKey ?? owner;
  const collapsibleKey = `collapsible:commentary:${turnId}:${entry.id}`;
  const [persistedExpanded, setPersistedExpanded] = usePersistedTurnState<boolean>(
    scope.viewId,
    ownerKey,
    collapsibleKey,
    false,
    store,
  );
  const [deferredClamp, setDeferredClamp] = usePersistedTurnState<boolean>(
    scope.viewId,
    ownerKey,
    `${collapsibleKey}:deferredClamp`,
    false,
    store,
  );
  const revealStore = useTurnRevealStore(ownerKey);
  const reveal = usePendingDisclosureReveal({
    revealStore,
    turnId,
    itemId: String(entry.id ?? ""),
    handledKey: `collapsible-reveal:commentary:${turnId}:${entry.id}`,
    viewId: scope.viewId,
    ownerKey,
    uiStateStore: store,
  });
  const effectiveExpanded = persistedExpanded || reveal.pending;
  const prevStreamingRef = useRef(streaming);
  const deferredClampRef = useRef(deferredClamp);
  deferredClampRef.current = deferredClamp;
  useEffect(() => {
    if (!reveal.pending) return;
    reveal.markHandled();
    setDeferredClamp(false);
    setPersistedExpanded(true);
  }, [reveal.pending, reveal.version, setDeferredClamp, setPersistedExpanded]);
  useEffect(() => {
    prevStreamingRef.current = streaming;
  }, [streaming]);
  const handleCollapsibleChange = useCallback(
    (next: boolean) => {
      const settlingFromStreaming = prevStreamingRef.current && !streaming;
      const wasDeferred = deferredClampRef.current;
      setPersistedExpanded(next);
      if (next && settlingFromStreaming) {
        setDeferredClamp(true);
        return;
      }
      if (!next) {
        setDeferredClamp(false);
        if (wasDeferred) return;
      }
      onReadHere();
    },
    [streaming, setPersistedExpanded, setDeferredClamp, onReadHere],
  );
  const blocks = useMemo(
    () => projectConversationContent(entry.text, turnCompleted, turnInProgress),
    [entry.text, turnCompleted, turnInProgress],
  );
  const ownerMedia = useMemo(
    () => mediaOwner(entry, turnId, mediaGeneration),
    [entry, turnId, mediaGeneration],
  );
  const handleRenderImage = useCallback(
    (uri: string, name: string) => renderImage(uri, name, ownerMedia),
    [renderImage, ownerMedia],
  );
  const renderMarkdownBlock = useCallback(
    (text: string, offset: number) => (
      <MessageResponse
        diagramScope={JSON.stringify([owner, turnId, entry.id, offset])}
        stateScope={JSON.stringify([scope.viewId, ownerKey, turnId, entry.id, offset])}
        eagerHighlight={scope.virtualized}
        onExpandDiagram={onExpandDiagram}
        className="conversation-markdown"
        preserveLineBreaks
        streaming={streaming}
        theme={dark ? "dark" : "light"}
        onOpenExternalUrl={onLink}
        onOpenFileLink={openReplyFile}
        onRenderImage={handleRenderImage}
        onRenderFileCard={renderFileCard}
        fileLinks
        webPreviews
      >
        {text}
      </MessageResponse>
    ),
    [
      scope.viewId,
      scope.virtualized,
      ownerKey,
      owner,
      turnId,
      entry.id,
      onExpandDiagram,
      streaming,
      dark,
      onLink,
      openReplyFile,
      handleRenderImage,
      renderFileCard,
    ],
  );
  const content = <ConversationContentView blocks={blocks} markdown={renderMarkdownBlock} />;
  return (
    <div
      className={`assistant-message${deferActions ? " assistant-message-final" : ""}`}
      // 过渡：到 0.2.0 删；兼容无 phase 字段的旧消息样式属性。
      data-message-phase={entry.phase ?? "legacy"}
      data-side-item-id={entry.id}
    >
      {collapsible ? (
        <CollapsibleText
          key={`${owner}:${entry.id}`}
          active={!streaming}
          expanded={effectiveExpanded}
          onExpandedChange={handleCollapsibleChange}
          onRequestReveal={onRevealCollapsed}
        >
          {content}
        </CollapsibleText>
      ) : (
        content
      )}
    </div>
  );
});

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
  onRevealCollapsed,
}: Pick<
  ComponentProps<typeof Messages>,
  "project" | "thread" | "action" | "dark" | "fileOpen" | "onFile" | "onLink"
> & {
  owner: string;
  t: Translate;
  mediaGeneration?: string;
  readHere: () => void;
  onRevealCollapsed?: (element: HTMLElement) => void;
}) {
  // 历史投影可能重挂消息，阅读器由对话按消息身份持有。
  const [diagram, setDiagram] = useState<(DiagramSelection & { owner: string }) | null>(null);
  useEffect(() => setDiagram(null), [owner]);
  const diagramTurnId = useMemo(() => {
    if (!diagram?.scope) return undefined;
    try {
      const parsed: unknown = JSON.parse(diagram.scope);
      return Array.isArray(parsed) && typeof parsed[1] === "string" ? parsed[1] : undefined;
    } catch {
      return undefined;
    }
  }, [diagram?.scope]);
  usePinTurnWhile(diagramTurnId, "portal", diagram !== null);
  const readHereRef = useRef(readHere);
  readHereRef.current = readHere;
  const stableReadHere = useCallback(() => readHereRef.current(), []);
  const onRevealCollapsedRef = useRef(onRevealCollapsed);
  onRevealCollapsedRef.current = onRevealCollapsed;
  const stableOnRevealCollapsed = useCallback(
    (element: HTMLElement) => (onRevealCollapsedRef.current ?? revealCollapsedInChat)(element),
    [],
  );
  const onLinkRef = useRef(onLink);
  onLinkRef.current = onLink;
  const stableOnLink = useCallback((url: string) => onLinkRef.current(url), []);
  const actionRef = useRef(action);
  actionRef.current = action;
  const stableAction = useCallback<ComponentProps<typeof Messages>["action"]>(
    (name, params) => actionRef.current(name, params),
    [],
  );
  const fileOpenRef = useRef(fileOpen);
  fileOpenRef.current = fileOpen;
  const hasFileOpen = Boolean(fileOpen);
  const stableFileOpen = useCallback<NonNullable<ComponentProps<typeof Messages>["fileOpen"]>>(
    (request) => {
      const handler = fileOpenRef.current;
      if (!handler) return Promise.resolve({});
      return handler(request);
    },
    [],
  );
  const onFileRef = useRef(onFile);
  onFileRef.current = onFile;
  const stableOnFile = useCallback(
    (path: string, line?: number) => onFileRef.current(path, line),
    [],
  );
  const tRef = useRef(t);
  tRef.current = t;
  const expandDiagram = useCallback(
    (selection: DiagramSelection) => setDiagram({ ...selection, owner }),
    [owner],
  );
  const renderImage = useCallback(
    (uri: string, name: string, mediaSource?: MediaOwner) =>
      /^areal:\/\/blob\/[A-Za-z0-9_-]+$/.test(uri) ? (
        <SentAttachment
          mediaSource={mediaSource}
          part={{ type: "image", uri, name: name || "回复图片" }}
          projectId={project.id}
          threadId={thread.id}
          action={stableAction}
        />
      ) : hasFileOpen && isWorkspaceImagePath(uri) ? (
        <WorkspaceImage path={uri} alt={name} projectId={project.id} fileOpen={stableFileOpen} />
      ) : hasFileOpen && workspaceFileCardType(uri) ? (
        <WorkspaceFileCard
          path={uri}
          label={name}
          projectId={project.id}
          fileOpen={stableFileOpen}
          onOpen={stableOnFile}
        />
      ) : null,
    [project.id, thread.id, hasFileOpen, stableAction, stableFileOpen, stableOnFile],
  );
  const renderFileCard = useCallback(
    (path: string, label: string) =>
      hasFileOpen && workspaceFileCardType(path) ? (
        <WorkspaceFileCard
          path={path}
          label={label}
          projectId={project.id}
          fileOpen={stableFileOpen}
          onOpen={stableOnFile}
        />
      ) : null,
    [project.id, hasFileOpen, stableFileOpen, stableOnFile],
  );
  const openReplyFile = useCallback(
    (path: string, line?: number) => {
      const currentFileOpen = fileOpenRef.current;
      if (currentFileOpen && /\.html?$/i.test(path)) {
        void currentFileOpen({
          operation: "openHtml",
          projectId: project.id,
          threadId: thread.id,
          path,
        }).catch((error: unknown) => toast(errorText(tRef.current, error), "error"));
        return;
      }
      if (currentFileOpen && opensOutside(path))
        void currentFileOpen({ operation: "open", projectId: project.id, path }).catch(() =>
          onFileRef.current(path, line),
        );
      else onFileRef.current(path, line);
    },
    [project.id, thread.id],
  );
  const renderAgentMessage = (
    entry: Data,
    turn: Data,
    deferActions = false,
    collapsible = false,
    lastInteractiveItemId?: string,
  ) => {
    if (!entry.text?.trim()) return null;
    const lastId =
      lastInteractiveItemId !== undefined
        ? lastInteractiveItemId
        : turn.items?.findLast((item: Data) =>
            ["agentMessage", "dynamicToolCall", "userMessage", "agentMedia"].includes(item.type),
          )?.id;
    const streaming =
      turn.status === "inProgress" && (entry.phase !== "commentary" || entry.id === lastId);
    return (
      <AgentMessageView
        key={entry.id}
        entry={entry}
        turnId={turn.id}
        turnCompleted={turn.status === "completed"}
        turnInProgress={turn.status === "inProgress"}
        streaming={streaming}
        deferActions={deferActions}
        collapsible={collapsible}
        owner={owner}
        dark={dark}
        mediaGeneration={mediaGeneration}
        onLink={stableOnLink}
        openReplyFile={openReplyFile}
        renderImage={renderImage}
        renderFileCard={renderFileCard}
        onExpandDiagram={expandDiagram}
        onReadHere={stableReadHere}
        onRevealCollapsed={stableOnRevealCollapsed}
      />
    );
  };
  return { diagram, setDiagram, renderAgentMessage };
}

import { EmptyState, Button } from "@areal/ui-web";
import { FeedbackNotice } from "./FeedbackNotice.js";
import { MessageActions } from "./MessageActions.js";
import { PendingMessageView, UserMessageBody } from "./UserMessageBody.js";
import { RuntimePanel } from "./host-browser/RuntimePanel.js";
import { useBrowserLaunch } from "./host-browser/useBrowserLaunch.js";
import { useI18n } from "./i18n/IntlProvider.js";
import { errorText } from "./errors/errorCopy.js";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { Composer, sending } from "./Composer.js";
import { Messages } from "./Messages.js";
import { navigateToReadingTarget } from "./conversationReadingDom.js";
import {
  createDomFallbackTranscriptHandle,
  registerTranscriptHandle,
} from "./messages/threadFindHighlights.js";
import { findTurnIdForItemId } from "./messages/threadFindIndex.js";
import type { VirtualTranscriptHandle } from "./messages/transcriptHandle.js";
import { turnUiStateStore } from "./messages/turnUiStateStore.js";
import { useConversationEscape } from "./useConversationEscape.js";
import { registerTransientComposer, composerDraftStorage } from "./composerDraftStorage.js";
import {
  addConversationSelection,
  conversationSelectionScope,
  selectionLimitMessage,
} from "./conversationSelectionReference.js";
import {
  useBrowserWorkspace,
  browserPageId,
  browserTabId,
} from "./app-shell/useBrowserWorkspace.js";
import { Preview } from "./Preview.js";
import { GitPane } from "./GitPane.js";
import { WorkspaceFilePane, confirmCloseFiles } from "./WorkspaceFilePane.js";
import { WorkspaceFileTree } from "./workspace-file-tree/WorkspaceFileTree.js";
import { AgentConversationPane } from "./AgentConversationPane.js";
import { McpSettings, TaskSkillsSettings } from "./settings/ResourceSettings.js";
import { ContextPane } from "./ContextPane.js";
import { ProcessesPane } from "./ProcessesPane.js";
import { PlanPane } from "./PlanPane.js";
import { SavedPermissionsPane } from "./SavedPermissionsPane.js";
import { ImageAnnotationPane } from "./ImageAnnotationViews.js";
import { setImageAnnotationEditing, type ImageAnnotationTarget } from "./imageAnnotations.js";
import { SideChatIcon } from "./interfaceIcons.js";
import { usePendingMessage } from "./pendingMessage.js";
import { call, type Action, type Data, type PlatformServices } from "./services.js";
import {
  isPendingSideChildId,
  type SideChatTab,
  type SideResourceBinding,
} from "./useSideChatTabs.js";
import "./SideChat.layout.css";
import "@areal/harness-ui/side-chat.css";

export function ExecutableSideChatPane({
  tab,
  project,
  services,
  dark,
  active,
  resource,
  executionBlocked,
  onNew,
  onOpenResource,
  onBackToChat,
  onBinding,
  onInspectClose,
  onRetryCreation,
  onInspectCreation,
  onDismissCreation,
  onRestoreCreationToInput,
  onCreationSettled,
}: {
  tab: SideChatTab;
  project: Data;
  projects: Data[];
  services: PlatformServices;
  dark: boolean;
  active: boolean;
  resource: string;
  executionBlocked: boolean;
  onNew: () => void;
  onOpenResource: (resource: string) => void;
  onRemoveResource: (resource: string) => void;
  onBackToChat: () => void;
  onBinding: (binding: SideResourceBinding | null) => void;
  onInspectClose: () => void;
  onRetryCreation?: () => void;
  onInspectCreation?: () => void;
  onDismissCreation?: () => void;
  onRestoreCreationToInput?: () => void;
  onCreationSettled?: () => void;
}) {
  const { t } = useI18n();
  const isPending = isPendingSideChildId(tab.childId);
  const creation = tab.creation;
  const creationStatus = creation?.status;
  const creationText = creation?.initialText ?? "";
  const optimisticPendingMessage = useMemo(
    () =>
      creationText.trim()
        ? {
            text: creationText,
            files: [],
            previousUserIds: [],
            status:
              creationStatus === "connecting"
                ? ("chat.side.connecting" as const)
                : ("chat.side.preparing" as const),
          }
        : undefined,
    [creationText, creationStatus],
  );
  const pending = usePendingMessage(`areal-gui:draft:${project.id}:${tab.childId}`);
  const action: Action = useCallback<Action>(
    (name, params) =>
      call(
        services,
        name,
        name === "workspace" &&
          "projectId" in params &&
          params.projectId === project.id &&
          !("threadId" in params && params.threadId)
          ? { ...params, threadId: tab.childId }
          : params,
      ),
    [services, project.id, tab.childId],
  );
  const fileOpen = useMemo<PlatformServices["fileOpen"]>(
    () =>
      services.fileOpen
        ? (request) =>
            services.fileOpen!(
              "projectId" in request && request.projectId === project.id
                ? { ...request, threadId: tab.childId }
                : request,
            )
        : undefined,
    [services.fileOpen, project.id, tab.childId],
  );
  if (!isPending) registerTransientComposer(project.id, tab.childId);
  const pane = useRef<HTMLElement>(null);
  const childTranscriptHandleRef = useRef<VirtualTranscriptHandle | null>(null);
  const toolJumpEpochRef = useRef(0);
  const pendingToolJumpRef = useRef<{ itemId: string; turnId?: string; epoch: number } | null>(
    null,
  );
  const [error, setError] = useState("");
  const [readError, setReadError] = useState("");
  const [retry, reload] = useState(0);
  const agentParents = useRef(new Map<string, string>());
  const setResource = (name: string) => (name ? onOpenResource(name) : onBackToChat());
  const onFile = (path: string) =>
    onOpenResource(
      `file:${path.startsWith(project.root + "/") ? path.slice(project.root.length + 1) : path}`,
    );
  const [review, setReview] = useState<{ threadId: string; turnId: string }>();
  const [annotation, setAnnotation] = useState<ImageAnnotationTarget | null>(null);
  const thread = (
    services.reads?.readWatched ? project.state?.watchedThreads : project.state?.threads
  )?.[tab.childId];
  const latestThreadRef = useRef(thread);
  latestThreadRef.current = thread;
  const childViewId = `side:${project.id}:${tab.childId}`;
  const childOwner = JSON.stringify([project.id, tab.childId, false]);
  const childFallbackHandle = useMemo(
    () =>
      createDomFallbackTranscriptHandle({
        viewId: childViewId,
        owner: childOwner,
        getContainer: () => pane.current?.querySelector<HTMLElement>(".messages") ?? pane.current,
        getTurns: () =>
          Array.isArray(latestThreadRef.current?.turns) ? latestThreadRef.current.turns : [],
        getRevealStore: () => turnUiStateStore.getDisclosureRevealStore(childViewId, childOwner),
        isTurnEvicted: (targetTurnId) => {
          const topology = latestThreadRef.current?.displayHistory?.pageTopology;
          if (!Array.isArray(topology)) return false;
          const residentTurns = Array.isArray(latestThreadRef.current?.turns)
            ? latestThreadRef.current.turns
            : [];
          if (residentTurns.some((turn: { id?: string }) => turn?.id === targetTurnId))
            return false;
          return topology.some(
            (record: { items?: Array<{ turnId?: string }> }) =>
              Array.isArray(record?.items) &&
              record.items.some((item) => item?.turnId === targetTurnId),
          );
        },
      }),
    [childViewId, childOwner],
  );
  const childTranscriptProxy = useMemo<VirtualTranscriptHandle>(
    () => ({
      viewId: childViewId,
      owner: childOwner,
      getActiveTurnId: (insetPx) =>
        (childTranscriptHandleRef.current ?? childFallbackHandle).getActiveTurnId(insetPx),
      getTotalHeight: () =>
        (childTranscriptHandleRef.current ?? childFallbackHandle).getTotalHeight(),
      scrollToTurn: (targetTurnId, options) =>
        (childTranscriptHandleRef.current ?? childFallbackHandle).scrollToTurn(
          targetTurnId,
          options,
        ),
      scrollToFindMatch: (match, options) =>
        (childTranscriptHandleRef.current ?? childFallbackHandle).scrollToFindMatch(match, options),
      setPinnedTurnIds: (source, turnIds) =>
        (childTranscriptHandleRef.current ?? childFallbackHandle).setPinnedTurnIds(source, turnIds),
      revealItemInTurn: (targetTurnId, itemId) =>
        (childTranscriptHandleRef.current ?? childFallbackHandle).revealItemInTurn(
          targetTurnId,
          itemId,
        ),
      getResidentPageSnapshot: () =>
        (childTranscriptHandleRef.current ?? childFallbackHandle).getResidentPageSnapshot?.() ?? {
          owner: childOwner,
          viewId: childViewId,
          residentTurnIds: [],
          mountedTurnIds: [],
          pinnedTurnIds: [],
          totalHeightPx: 0,
        },
    }),
    [childViewId, childOwner, childFallbackHandle],
  );
  useEffect(() => {
    toolJumpEpochRef.current += 1;
    pendingToolJumpRef.current = null;
    const unregister = registerTranscriptHandle(
      { projectId: project.id, threadId: tab.childId, scope: "side" },
      childTranscriptProxy,
    );
    return () => {
      toolJumpEpochRef.current += 1;
      pendingToolJumpRef.current = null;
      unregister();
    };
  }, [project.id, tab.childId, childTranscriptProxy]);
  const owned =
    !isPending &&
    thread?.id === tab.childId &&
    thread?.conversation?.kind === "side" &&
    thread.conversation.policy?.kind === "sideExecutableV2" &&
    thread.conversation.origin?.sourceThreadId === tab.parentId;
  const readable = !!services.reads?.readWatched || !!project.state?.connected;
  useEffect(() => {
    if (!active || !readable || isPending) return;
    let current = true;
    const target = { projectId: project.id, threadId: tab.childId, parentThreadId: tab.parentId };
    setReadError("");
    const release = services.reads?.watch?.(target);
    void (
      services.reads?.readWatched?.(target) ??
      action("open", { projectId: project.id, threadId: tab.childId })
    ).catch((cause) => {
      if (current) setReadError(errorText(t, cause));
    });
    return () => {
      current = false;
      release?.();
    };
  }, [
    active,
    readable,
    isPending,
    action,
    services.reads,
    project.id,
    tab.childId,
    tab.parentId,
    t,
    retry,
  ]);
  const onCreationSettledRef = useRef(onCreationSettled);
  onCreationSettledRef.current = onCreationSettled;
  useEffect(() => {
    if (
      owned &&
      creationStatus === "connecting" &&
      (Boolean(thread?.turns?.length) || !creationText.trim())
    ) {
      onCreationSettledRef.current?.();
    }
  }, [owned, creationStatus, creationText, thread?.turns?.length]);
  useConversationEscape({
    pane,
    project,
    thread,
    action,
    enabled: active && owned && !executionBlocked && !tab.closeRequestId,
    onError: setError,
  });
  const browser = useBrowserWorkspace(services, project.id, tab.childId, browserPageId(resource));
  const launch = useBrowserLaunch(
    project.id,
    tab.childId,
    String(project.core?.connectionGeneration),
    active && resource === "preview" && !annotation && !tab.closeRequestId,
    browser.request,
    (id) => setResource(browserTabId(id)),
  );
  const openBrowser = useCallback(
    async (url?: string, create = false) => {
      if (services.browserRuntime && (!browser.workspace || (create && !url))) {
        launch.queue(create, url);
        setResource("preview");
        return;
      }
      let state = await browser.request({ operation: "state" });
      if (!state.workspace?.selectedPageId) state = await browser.request({ operation: "newPage" });
      const pageId = state.browser?.pageId ?? state.workspace?.selectedPageId;
      if (!pageId) return;
      if (url) await browser.request({ operation: "navigate", pageId, url });
      await browser.request({ operation: "selectPage", pageId });
      setResource(browserTabId(pageId));
    },
    [browser.request, browser.workspace, services.browserRuntime, launch],
  );
  const onLink = useCallback(
    (url: string) => {
      if (services.browserRuntime && !browser.workspace) {
        void openBrowser(url, true);
        return;
      }
      void services
        .preview({ operation: "openLink", projectId: project.id, threadId: tab.childId, url })
        .then((result) => {
          if (result.destination === "internal") return openBrowser(result.url);
        })
        .catch((cause) => setError(errorText(t, cause)));
    },
    [services, project.id, tab.childId, openBrowser, browser.workspace],
  );
  useEffect(
    () =>
      services.onPreviewEvent?.((event) => {
        if (
          event.kind === "reveal" &&
          event.projectId === project.id &&
          event.threadId === tab.childId &&
          active
        )
          setResource(browserTabId(event.pageId));
      }),
    [services, project.id, tab.childId, active],
  );
  const bindingCallback = useRef(onBinding);
  bindingCallback.current = onBinding;
  const binding = useRef<SideResourceBinding>({ close: async () => {} });
  binding.current = {
    close: async (name) => {
      if (name.startsWith("browser:"))
        await browser.request({
          operation: "release",
          pageId: browserPageId(name),
          userIntent: true,
        });
      else if (
        name.startsWith("file:") &&
        !confirmCloseFiles(project.id, [name.slice(5)], project.root)
      )
        throw new Error(t("chat.side.fileUnsaved"));
    },
  };
  useEffect(() => {
    bindingCallback.current({ close: (name) => binding.current.close(name) });
    return () => bindingCallback.current(null);
  }, []);
  const readTurnReview = useCallback(
    (turnId: string, itemId?: string) =>
      action("workspace", {
        operation: "turnReview",
        projectId: project.id,
        threadId: tab.childId,
        turnId,
        itemId,
      }),
    [action, project.id, tab.childId],
  );
  const openReview = (threadId: string, turnId: string) => {
    setReview({ threadId, turnId });
    setResource("changes");
  };
  const onReview = (turnId: string) => openReview(tab.childId, turnId);
  useEffect(() => {
    if (!annotation) return;
    setImageAnnotationEditing(annotation.draftKey, true);
    return () => setImageAnnotationEditing(annotation.draftKey, false);
  }, [annotation]);
  useEffect(() => {
    if (resource || annotation || !owned) return;
    const pendingJump = pendingToolJumpRef.current;
    if (!pendingJump) return;
    pendingToolJumpRef.current = null;
    const { itemId, turnId, epoch } = pendingJump;
    const frame = requestAnimationFrame(() => {
      if (toolJumpEpochRef.current !== epoch) return;
      const resolvedTurnId = turnId ?? findTurnIdForItemId(latestThreadRef.current?.turns, itemId);
      if (resolvedTurnId) {
        childTranscriptProxy.revealItemInTurn(resolvedTurnId, itemId);
        void childTranscriptProxy
          .scrollToTurn(resolvedTurnId, {
            align: "center",
            behavior: "smooth",
            itemId,
            intentEpoch: epoch,
          })
          .then((result) => {
            if (toolJumpEpochRef.current !== epoch) return;
            if (result === "evicted" || result === "missing") {
              setError("该工具记录已移出当前常驻历史，暂无法定位。");
            }
          });
        return;
      }
      const target =
        pane.current?.querySelector<HTMLElement>(`[data-tool-id="${CSS.escape(itemId)}"]`) ??
        pane.current?.querySelector<HTMLElement>(`[data-side-item-id="${CSS.escape(itemId)}"]`);
      if (target) {
        navigateToReadingTarget(target, { block: "center", behavior: "smooth" });
      } else {
        setError("该工具记录已移出当前常驻历史，暂无法定位。");
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [resource, annotation, owned, childTranscriptProxy]);
  const renderResource = () => {
    if (annotation)
      return (
        <ImageAnnotationPane
          file={annotation.file}
          onDone={() => {
            const focus = annotation.returnFocus;
            setAnnotation(null);
            requestAnimationFrame(focus);
          }}
        />
      );
    if (resource === "preview" && services.browserRuntime)
      return (
        <RuntimePanel
          key={launch.sequence}
          request={services.browserRuntime}
          projectId={project.id}
          threadId={tab.childId}
          launch={launch}
          cancel={onBackToChat}
        />
      );
    if (resource.startsWith("browser:"))
      return (
        <Preview
          services={services}
          projectId={project.id}
          threadId={tab.childId}
          pageId={browserPageId(resource)!}
          initialAddress={launch.addressFor(browserPageId(resource)!)}
          state={browser.state}
          requestPage={browser.request}
          thread={thread}
          action={action}
          onReview={onReview}
          onError={setError}
          onTool={(itemId) => {
            const epoch = ++toolJumpEpochRef.current;
            pendingToolJumpRef.current = {
              itemId,
              turnId: findTurnIdForItemId(thread?.turns, itemId),
              epoch,
            };
            setResource("");
          }}
        />
      );
    if (resource === "changes")
      return (
        <GitPane
          projectId={project.id}
          threadId={review?.threadId ?? tab.childId}
          root={project.root}
          action={action}
          turnId={thread?.turns?.findLast((turn: Data) => turn.status !== "inProgress")?.id}
          reviewRequest={review ? { turnId: review.turnId } : undefined}
          onReveal={onFile}
          onFile={onFile}
          fileOpen={fileOpen}
          commentsDisabled={
            executionBlocked ||
            !!tab.closeRequestId ||
            (!!review && review.threadId !== tab.childId)
          }
        />
      );
    if (resource.startsWith("file:"))
      return (
        <WorkspaceFilePane
          projectId={project.id}
          root={project.root}
          path={resource.slice(5)}
          action={action}
          onDirty={() => {}}
          onLink={onLink}
          fileOpen={fileOpen}
          filesOpen={false}
          onToggleFiles={() => setResource("files")}
        />
      );
    if (resource === "files")
      return (
        <WorkspaceFileTree
          projectId={project.id}
          root={project.root}
          action={action}
          onClose={() => setResource("")}
          onOpen={onFile}
          activePath=""
        />
      );
    if (resource.startsWith("agent:")) {
      const childId = resource.slice(6);
      return (
        <AgentConversationPane
          project={project}
          parentId={agentParents.current.get(childId) ?? tab.childId}
          childId={childId}
          action={action}
          dark={dark}
          onLink={onLink}
          onFile={onFile}
          onReview={openReview}
          onAgent={(id) => {
            agentParents.current.set(id, childId);
            setResource(`agent:${id}`);
          }}
        />
      );
    }
    const props = { project, thread, action };
    if (resource === "MCP") return <McpSettings {...props} />;
    if (resource === "Skills") return <TaskSkillsSettings {...props} />;
    if (resource === "context") return <ContextPane {...props} />;
    if (resource === "processes")
      return (
        <ProcessesPane
          {...props}
          onOpenService={(url) => {
            void openBrowser(url).catch((cause) => setError(errorText(t, cause)));
          }}
        />
      );
    if (resource === "plan") return <PlanPane {...props} />;
    if (resource === "permissions") return <SavedPermissionsPane {...props} />;
    return null;
  };
  return (
    <section
      ref={pane}
      className="side-chat-pane"
      data-testid="side-chat-pane"
      data-thread-id={tab.childId}
      data-side-creation-status={creationStatus}
      aria-label={t("chat.side.numbered", { ordinal: tab.ordinal })}
    >
      {(resource || annotation) && (
        <div className="side-chat-toolbar">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              onBackToChat();
              setAnnotation(null);
            }}
          >
            {t("chat.side.back")}
          </Button>
        </div>
      )}
      {readError && (
        <div role="alert" className="notice">
          {readError}
          <Button size="sm" variant="ghost" onClick={() => reload((value) => value + 1)}>
            {t("chat.side.retryRestore")}
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="notice">
          {error}
        </p>
      )}
      {tab.closeRequestId && (
        <p role="status" className="notice">
          {tab.closeError || t("chat.side.closing")}
          <Button variant="ghost" size="sm" onClick={onInspectClose}>
            {t("chat.side.inspectClose")}
          </Button>
        </p>
      )}
      {resource || annotation ? (
        <div className="side-chat-resource">{renderResource()}</div>
      ) : creation?.status === "failed" || creation?.status === "awaitingRecovery" ? (
        <div className="side-chat-transcript">
          <div className="messages conversation-loading-body">
            <div className="message-column">
              <section className="side-chat-pending-error">
                {creation.initialText.trim() && (
                  <div className="user-message">
                    <div className="user-message-content">
                      <div className="user-bubble break-words">
                        <UserMessageBody
                          theme={dark ? "dark" : "light"}
                          fileReferenceRoot={project.root}
                        >
                          {creation.initialText}
                        </UserMessageBody>
                      </div>
                      <MessageActions text={creation.initialText} />
                    </div>
                  </div>
                )}
                <FeedbackNotice
                  layout="stacked"
                  tone={creation.status === "awaitingRecovery" ? "warning" : "error"}
                  requestId={
                    creation.status === "awaitingRecovery" ? creation.requestId : undefined
                  }
                  message={creation.message}
                  detail={creation.detail}
                  actions={
                    <>
                      {creation.status === "failed" && onRetryCreation && (
                        <Button
                          data-testid="side-retry-creation"
                          size="sm"
                          variant="default"
                          onClick={onRetryCreation}
                        >
                          {t("chat.side.retryCreation")}
                        </Button>
                      )}
                      {creation.status === "failed" &&
                        creation.initialText.trim() &&
                        onRestoreCreationToInput && (
                          <Button
                            data-testid="side-restore-creation"
                            size="sm"
                            variant="outline"
                            onClick={onRestoreCreationToInput}
                          >
                            {t("chat.side.restoreToInput")}
                          </Button>
                        )}
                      {creation.status === "awaitingRecovery" && onInspectCreation && (
                        <Button
                          data-testid="side-inspect-creation"
                          size="sm"
                          variant="outline"
                          onClick={onInspectCreation}
                        >
                          {t("chat.side.inspectCreation")}
                        </Button>
                      )}
                      {onDismissCreation && (
                        <Button
                          data-testid="side-dismiss-creation"
                          size="sm"
                          variant="ghost"
                          onClick={onDismissCreation}
                        >
                          {t("chat.side.dismissPending")}
                        </Button>
                      )}
                    </>
                  }
                />
              </section>
            </div>
          </div>
        </div>
      ) : owned ? (
        <>
          <div className="side-chat-transcript">
            {!thread?.turns?.length && !pending ? (
              optimisticPendingMessage && creationStatus === "connecting" ? (
                <div className="conversation-loading" role="status" aria-busy="true">
                  <div className="messages conversation-loading-body">
                    <div className="message-column">
                      <PendingMessageView
                        message={optimisticPendingMessage}
                        fileReferenceRoot={project.root}
                        theme={dark ? "dark" : "light"}
                        status="chat.side.connecting"
                      />
                    </div>
                  </div>
                </div>
              ) : (
                <div className="side-chat-empty">
                  <EmptyState
                    size="compact"
                    icon={<SideChatIcon size={20} />}
                    title={t("chat.side.emptyTitle")}
                    description={t("chat.side.emptyDescription")}
                  />
                </div>
              )
            ) : (
              <Messages
                {...({
                  project,
                  thread,
                  action,
                  decisionShown: true,
                  dark,
                  onLink,
                  onFile,
                  fileOpen,
                  onReview,
                  readTurnReview,
                  onAgent: (id: string) => {
                    agentParents.current.set(id, tab.childId);
                    setResource(`agent:${id}`);
                  },
                  onAddSelection: (
                    reference: Parameters<
                      NonNullable<ComponentProps<typeof Messages>["onAddSelection"]>
                    >[0],
                  ) => {
                    const key = `areal-gui:draft:${project.id}:${tab.childId}`;
                    if (
                      sending.has(key) ||
                      composerDraftStorage.getItem(`${key}:pending`) ||
                      composerDraftStorage.getItem(`${key}:queue-edit`)
                    )
                      return;
                    const result = addConversationSelection(
                      conversationSelectionScope(project.id, tab.childId),
                      reference,
                    );
                    if (!result.ok) setError(selectionLimitMessage(t, result.reason));
                  },
                  transcriptHandleRef: childTranscriptHandleRef,
                } as ComponentProps<typeof Messages> & {
                  transcriptHandleRef: React.RefObject<VirtualTranscriptHandle | null>;
                })}
              />
            )}
          </div>
          <Composer
            stageSend={services.writes?.stageSend}
            inputTestId="side-chat-input"
            submitTestId="side-chat-send"
            project={project}
            thread={thread}
            executionBlocked={executionBlocked || !!tab.closeRequestId}
            action={action}
            readAction={action}
            onPanel={(name) =>
              name === "preview"
                ? void openBrowser().catch((cause) => setError(errorText(t, cause)))
                : setResource(name)
            }
            onNew={onNew}
            onAnnotate={setAnnotation}
          />
        </>
      ) : thread ? (
        <p className="notice" role="alert">
          {t("chat.side.ownerMismatch")}
        </p>
      ) : !readError ? (
        <div className="side-chat-transcript">
          {optimisticPendingMessage ? (
            <div className="conversation-loading" role="status" aria-busy="true">
              <div className="messages conversation-loading-body">
                <div className="message-column">
                  <PendingMessageView
                    message={optimisticPendingMessage}
                    fileReferenceRoot={project.root}
                    theme={dark ? "dark" : "light"}
                    status={
                      creationStatus === "connecting"
                        ? "chat.side.connecting"
                        : "chat.side.preparing"
                    }
                  />
                </div>
              </div>
            </div>
          ) : (
            <div className="side-chat-empty" role="status" aria-busy="true">
              <EmptyState
                size="compact"
                icon={<SideChatIcon size={20} />}
                title={t("chat.side.emptyTitle")}
                description={t(
                  creationStatus === "connecting" ? "chat.side.connecting" : "chat.side.preparing",
                )}
              />
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
}

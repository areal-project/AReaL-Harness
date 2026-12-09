import {
  useReadOnly,
  useConversationSubmitReadOnly,
  useConversationCreateReadOnly,
} from "../PlatformReadContext.js";
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { DelayedVisible } from "@areal/ui";
import { ThreadFindBar, ThreadSummaryItem, ThreadSummaryPanel } from "@areal/ui/compositions";
import { Check, Cloud } from "lucide-react";
import { matchesWorkspaceShortcut, useWorkspaceShortcuts } from "../settings/workspaceShortcuts.js";
import { projectUserState } from "../state/userStates.js";
import { useCloudConfigStatus } from "../state/useCloudConfigStatus.js";
import { flushComposerDrafts } from "../composerDraftStorage.js";
import { ComposerSurface } from "../prompt-editor/ComposerSurface.js";
import { Button } from "../components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu.js";
import { CloudComposer } from "../CloudComposer.js";
import { FeedbackNotice } from "../FeedbackNotice.js";
import { Composer } from "../Composer.js";
import { useReducedMotion } from "../settings/applicationPreferences.js";
import {
  applyThreadFindHighlights,
  clearThreadFindHighlights,
  createDomFallbackTranscriptHandle,
  registerTranscriptHandle,
} from "../messages/threadFindHighlights.js";
import { indexThreadFindMatches, MAX_FIND_MATCHES } from "../messages/threadFindIndex.js";
import type { ThreadFindMatch, VirtualTranscriptHandle } from "../messages/transcriptHandle.js";
import { turnUiStateStore } from "../messages/turnUiStateStore.js";
import { ComposerWorkspaceContext } from "../ComposerWorkspaceContext.js";
import { ConversationDraftEmptyState } from "../ConversationDraftEmptyState.js";
import { DraftComposer } from "../DraftComposer.js";
import {
  LeaveProjectIcon,
  NewProjectIcon,
  ProjectFolderIcon,
  WorkspaceLocalIcon,
} from "../homeChromeIcons.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { DismissIcon } from "../interfaceIcons.js";
import { Messages } from "../Messages.js";
import { ProjectlessDraft } from "../ProjectlessDraft.js";
import { recoverySettings } from "../recoveryPresentation.js";
import { diagnosticDetail } from "../errors/errorCopy.js";
import { conversationLoadState } from "./conversationLoadState.js";
import { type Action, type PlatformServices } from "../services.js";
import { projectExecutionBlocked } from "../state/projectExecution.js";
import { useTaskWorkspace } from "../state/taskWorkspace.js";
import type { useComposerWorkspace } from "../state/useComposerWorkspace.js";
import type { useConversationFork } from "../state/useConversationFork.js";
import type { usePanelNavigation } from "../state/usePanelNavigation.js";
import type { useSessionNavigation } from "../state/useSessionNavigation.js";
import type { useSideConversations } from "../state/useSideConversations.js";
import type { useStartupRecovery } from "../state/useStartupRecovery.js";
import type { useWorkbenchNavigation } from "../state/useWorkbenchNavigation.js";
import { useWorkbenchSurfaces } from "../state/useWorkbenchSurfaces.js";
import type { useWorkspaceAnnotation } from "../state/useWorkspaceAnnotation.js";
import type { useWorkspaceDocuments } from "../state/useWorkspaceDocuments.js";
import { useWorkspacePanels } from "../state/useWorkspacePanels.js";
import type { useWorkspacePreview } from "../state/useWorkspacePreview.js";
import { WorktreeStarter } from "../WorktreeStarter.js";
import { usePendingMessage } from "../pendingMessage.js";
import { PendingMessageView } from "../UserMessageBody.js";

type ConversationWorkspaceProps = {
  session: ReturnType<typeof useSessionNavigation>;
  services: PlatformServices;
  action: Action;
  dark: boolean;
  empty: boolean;
  admitting: boolean;
  mainPane: React.RefObject<HTMLElement | null>;
  workspacePanels: ReturnType<typeof useWorkspacePanels>;
  side: ReturnType<typeof useSideConversations>;
  fork: ReturnType<typeof useConversationFork>;
  preview: ReturnType<typeof useWorkspacePreview>;
  documents: ReturnType<typeof useWorkspaceDocuments>;
  panelNavigation: ReturnType<typeof usePanelNavigation>;
  composerWorkspace: ReturnType<typeof useComposerWorkspace>;
  annotation: ReturnType<typeof useWorkspaceAnnotation>;
  surfaces: ReturnType<typeof useWorkbenchSurfaces>;
  tasks: ReturnType<typeof useTaskWorkspace>["workspace"];
  startup: ReturnType<typeof useStartupRecovery>;
  navigationCommands: ReturnType<typeof useWorkbenchNavigation>;
  setError: (message: string) => void;
  conversationReferences: React.ComponentProps<typeof Composer>["conversationReferences"];
  readTurnReview: NonNullable<React.ComponentProps<typeof Messages>["readTurnReview"]>;
  pending: boolean | undefined;
};
const ConversationContext = createContext<ConversationWorkspaceProps | null>(null);
function useConversationContext() {
  const context = useContext(ConversationContext);
  if (!context) throw new Error("Conversation context is missing");
  return context;
}
const TerminalPane = React.lazy(async () => {
  const { TerminalPane } = await import("../terminal/TerminalPane.js");
  return { default: TerminalPane };
});
export function ConversationWorkspace(props: ConversationWorkspaceProps) {
  return (
    <ConversationContext.Provider value={props}>
      <ConversationContent />
    </ConversationContext.Provider>
  );
}
function ConversationContent() {
  const {
    session,
    action,
    dark,
    empty,
    admitting,
    mainPane,
    workspacePanels,
    preview,
    panelNavigation,
    startup,
    surfaces,
    pending,
    setError,
  } = useConversationContext();
  const { project, thread, threadId, retryRestoration } = session;
  const pendingMessage = usePendingMessage(`areal-gui:draft:${project?.id}:${threadId}`);
  const conversationSubmitReadOnly = useConversationSubmitReadOnly();
  const conversationCreateReadOnly = useConversationCreateReadOnly();

  const { onLink } = preview;

  const { terminalOpen, setTerminalOpen } = panelNavigation;

  const { restorationFailed, viewFailure, viewRefreshing } = startup;
  const settings = viewFailure && recoverySettings(viewFailure);
  const loadState = conversationLoadState(project, startup, !!settings);

  const { t } = useI18n();
  return (
    <div className="workspace-content">
      <div className="conversation-column">
        <section
          ref={mainPane}
          className={`conversation-pane ${empty ? "draft-pane" : ""}`}
          data-testid="chat-view"
        >
          {thread && project ? (
            <ActiveConversation />
          ) : threadId ||
            (project &&
              (conversationCreateReadOnly || conversationSubmitReadOnly) &&
              (restorationFailed || viewRefreshing || loadState.kind !== "reading")) ? (
            <div
              className="conversation-loading"
              role="status"
              aria-busy={loadState.kind !== "failed"}
            >
              <div
                className={
                  pendingMessage
                    ? "messages conversation-loading-body"
                    : "settings-empty conversation-loading-body"
                }
              >
                {pendingMessage && (
                  <div className="message-column">
                    <PendingMessageView
                      message={pendingMessage}
                      fileReferenceRoot={project?.root}
                      theme={dark ? "dark" : "light"}
                    />
                  </div>
                )}
                {(!pendingMessage || loadState.kind === "failed") &&
                  (loadState.kind === "failed" ? (
                    <FeedbackNotice
                      tone="error"
                      message={loadState.detail || t(loadState.message)}
                      detail={viewFailure ? diagnosticDetail(viewFailure) : undefined}
                    />
                  ) : loadState.kind === "starting" && startup.isCloudSession ? (
                    <p>{t(loadState.message)}</p>
                  ) : (
                    <DelayedVisible active>
                      <p>{t(loadState.message)}</p>
                    </DelayedVisible>
                  ))}
                {loadState.kind === "failed" && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="mt-3"
                    onClick={() => void retryRestoration()}
                  >
                    {startup.isCloudSession ? t("cloud.reconnect") : t("recovery.retryView")}
                  </Button>
                )}
                {loadState.kind === "failed" && loadState.settings && settings && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="mt-3"
                    onClick={() => {
                      surfaces.setSettingsTab(settings);
                      surfaces.setSettingsOpen(true);
                    }}
                  >
                    {settings === "Cloud" ? t("cloud.openSettings") : t("recovery.checkSettings")}
                  </Button>
                )}
                {loadState.kind === "failed" && !settings && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="mt-3"
                    onClick={() => {
                      surfaces.setSettingsTab("diagnostics");
                      surfaces.setSettingsOpen(true);
                    }}
                  >
                    {t("recovery.details")}
                  </Button>
                )}
              </div>
              <div className="composer-dock" aria-hidden="true">
                <ComposerSurface
                  editor={<div className="conversation-loading-editor" />}
                  toolbar={<div className="composer-toolbar" />}
                />
              </div>
            </div>
          ) : conversationCreateReadOnly || conversationSubmitReadOnly ? null : (
            <DraftConversation />
          )}
        </section>
        {terminalOpen && thread && project && (
          <section className="bottom-terminal">
            <div className="panel-header">
              <strong>{t("terminal.title")}</strong>
              <Button
                variant="ghost-subtle"
                size="icon"
                aria-label={t("common.navigation.closePanel")}
                onClick={() => setTerminalOpen(false)}
              >
                <DismissIcon size={16} />
              </Button>
            </div>
            <React.Suspense
              fallback={
                <p role="status" className="p-3 text-ui-base text-foreground-subtle">
                  {t("common.loading")}
                </p>
              }
            >
              <TerminalPane
                key={`${project.id}:${threadId}`}
                project={project}
                thread={thread}
                action={action}
                onClosed={workspacePanels.removeTerminalTab}
                canStart={!admitting && !pending && projectUserState(project).canAct}
                onError={setError}
                onLink={onLink}
              />
            </React.Suspense>
          </section>
        )}
      </div>
    </div>
  );
}
function ActiveConversation() {
  const {
    session,
    services,
    action,
    dark,
    empty,
    mainPane,
    workspacePanels,
    side,
    fork,
    preview,
    documents,
    panelNavigation,
    annotation,
    surfaces,
    tasks,
    startup,
    navigationCommands,
    conversationReferences,
    readTurnReview,
    setError,
  } = useConversationContext();
  const { project, thread, threadId, library, snapshot, resourceAction } = session;
  const continueHandlerRef = useRef<(() => void) | null>(null);
  const platformReadOnly = useReadOnly();
  const readOnly = platformReadOnly || session.readOnly;
  const conversationSubmitReadOnly = useConversationSubmitReadOnly();
  const conversationCreateReadOnly = useConversationCreateReadOnly();
  const readStatus = services.reads?.status();
  const canActivatePersisted =
    services.capabilities?.native === true ||
    services.capabilities?.mutations === true ||
    (readStatus?.connection === "ready" &&
      readStatus.identity.writeMethods?.includes("project.activate") === true);
  const dormantWritable =
    !platformReadOnly &&
    !conversationSubmitReadOnly &&
    canActivatePersisted &&
    Boolean(thread && "persistedHistory" in thread && thread.persistedHistory === true);
  const panelOwner = `${project?.id ?? ""}:${threadId}`;
  const { workspaceView } = workspacePanels.view;
  const {
    sideChats,
    canStageSelection,
    canCreateSide,
    addSelectionToChat,
    openSideSelection,
    newSide,
    createSide,
  } = side;
  const { forkFromTurn } = fork;
  const { onLink, rememberPanelTrigger } = preview;
  const { openFile, requestReview: setReviewRequest } = documents;
  const { showPanel } = panelNavigation;
  const { openImageAnnotation } = annotation;
  const { viewRefreshing } = startup;
  const { newTask } = navigationCommands;

  const { t } = useI18n();
  const shortcuts = useWorkspaceShortcuts();
  const reducedMotion = useReducedMotion();
  const transcriptHandleRef = useRef<VirtualTranscriptHandle | null>(null);
  const findIntentEpochRef = useRef(0);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [summaryPinned, setSummaryPinned] = useState(true);
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findMatchIndex, setFindMatchIndex] = useState(0);
  const [findNotice, setFindNotice] = useState<string | null>(null);
  const projectId = project?.id ?? "";
  const activeThreadId = thread?.id ?? threadId;
  const residentTurns = useMemo(
    () => (Array.isArray(thread?.turns) ? thread.turns : []),
    [thread?.turns],
  );
  const latestTurnsRef = useRef(residentTurns);
  latestTurnsRef.current = residentTurns;
  const latestThreadRef = useRef(thread);
  latestThreadRef.current = thread;
  const findViewId = `main:${projectId}:${activeThreadId}`;
  const transcriptOwner = JSON.stringify([projectId, activeThreadId, false]);

  const fallbackHandle = useMemo(
    () =>
      createDomFallbackTranscriptHandle({
        viewId: findViewId,
        owner: transcriptOwner,
        getContainer: () =>
          mainPane.current?.querySelector<HTMLElement>(".messages") ?? mainPane.current,
        getTurns: () => latestTurnsRef.current,
        getRevealStore: () =>
          turnUiStateStore.getDisclosureRevealStore(findViewId, transcriptOwner),
        isTurnEvicted: (targetTurnId) => {
          const topology = latestThreadRef.current?.displayHistory?.pageTopology;
          if (!Array.isArray(topology)) return false;
          const isResident = latestTurnsRef.current.some(
            (turn: { id?: string }) => turn?.id === targetTurnId,
          );
          if (isResident) return false;
          return topology.some(
            (record: { items?: Array<{ turnId?: string }> }) =>
              Array.isArray(record?.items) &&
              record.items.some((item) => item?.turnId === targetTurnId),
          );
        },
      }),
    [findViewId, transcriptOwner, mainPane],
  );

  // 向跨面板调用方（浏览器工具跳转、侧边会话来源定位）暴露单一代理句柄：
  // 优先委托给 Messages 注入的虚拟化句柄，未接入时自动回退到 DOM 适配器。
  const transcriptHandleProxy = useMemo<VirtualTranscriptHandle>(
    () => ({
      viewId: findViewId,
      owner: transcriptOwner,
      getActiveTurnId: (insetPx) =>
        (transcriptHandleRef.current ?? fallbackHandle).getActiveTurnId(insetPx),
      getTotalHeight: () => (transcriptHandleRef.current ?? fallbackHandle).getTotalHeight(),
      scrollToTurn: (targetTurnId, options) =>
        (transcriptHandleRef.current ?? fallbackHandle).scrollToTurn(targetTurnId, options),
      scrollToFindMatch: (match, options) =>
        (transcriptHandleRef.current ?? fallbackHandle).scrollToFindMatch(match, options),
      setPinnedTurnIds: (source, turnIds) =>
        (transcriptHandleRef.current ?? fallbackHandle).setPinnedTurnIds(source, turnIds),
      revealItemInTurn: (targetTurnId, itemId) =>
        (transcriptHandleRef.current ?? fallbackHandle).revealItemInTurn(targetTurnId, itemId),
      getResidentPageSnapshot: () =>
        (transcriptHandleRef.current ?? fallbackHandle).getResidentPageSnapshot?.() ?? {
          owner: transcriptOwner,
          viewId: findViewId,
          residentTurnIds: [],
          mountedTurnIds: [],
          pinnedTurnIds: [],
          totalHeightPx: 0,
        },
    }),
    [findViewId, transcriptOwner, fallbackHandle],
  );

  useEffect(() => {
    if (!projectId || !activeThreadId || empty) return;
    return registerTranscriptHandle(
      { projectId, threadId: activeThreadId, scope: "main" },
      transcriptHandleProxy,
    );
  }, [projectId, activeThreadId, empty, transcriptHandleProxy]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented) return;
      if (matchesWorkspaceShortcut(event, shortcuts.pinSummary)) {
        event.preventDefault();
        setSummaryPinned((prev) => {
          if (!prev) {
            setSummaryOpen(true);
            return true;
          }
          setSummaryOpen((open) => !open);
          return prev;
        });
        return;
      }
      if (!empty && matchesWorkspaceShortcut(event, shortcuts.threadFind)) {
        event.preventDefault();
        setFindOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [empty, shortcuts.pinSummary, shortcuts.threadFind]);

  const findResult = useMemo(
    () =>
      findOpen
        ? indexThreadFindMatches(residentTurns, findQuery)
        : { matches: [] as readonly ThreadFindMatch[], capped: false, scope: "resident" as const },
    [findOpen, residentTurns, findQuery],
  );
  const findMatches = findResult.matches;
  const clampedMatchIndex =
    findMatches.length > 0 ? Math.min(findMatchIndex, findMatches.length - 1) : 0;
  const activeFindMatch = findMatches[clampedMatchIndex] ?? null;

  useEffect(() => {
    setFindMatchIndex(0);
    setFindNotice(null);
  }, [findQuery, activeThreadId]);

  const locateFindMatch = useCallback(
    (match: ThreadFindMatch | null) => {
      const epoch = ++findIntentEpochRef.current;
      if (!match) {
        setFindNotice(null);
        return;
      }
      if (match.collapsedAncestorIds?.length) {
        transcriptHandleProxy.revealItemInTurn(match.turnId, match.itemId);
      }
      void transcriptHandleProxy
        .scrollToFindMatch(match, {
          align: "center",
          behavior: reducedMotion ? "auto" : "smooth",
          intentEpoch: epoch,
        })
        .then((result) => {
          if (findIntentEpochRef.current !== epoch) return;
          if (result === "evicted" || result === "missing") {
            setFindNotice(t("chat.find.matchUnavailable"));
            return;
          }
          setFindNotice(null);
          const container =
            mainPane.current?.querySelector<HTMLElement>(".messages") ?? mainPane.current;
          applyThreadFindHighlights(findViewId, container, findMatches, match);
        });
    },
    [transcriptHandleProxy, reducedMotion, mainPane, findViewId, findMatches],
  );

  useEffect(() => {
    if (!findOpen || !findQuery.trim()) {
      findIntentEpochRef.current += 1;
      setFindNotice(null);
      clearThreadFindHighlights(findViewId);
      return;
    }
    locateFindMatch(findMatches[0] ?? null);
  }, [findOpen, findQuery, activeThreadId]);

  useEffect(() => {
    if (!findOpen || findMatches.length === 0) {
      clearThreadFindHighlights(findViewId);
      return;
    }
    const container = mainPane.current?.querySelector<HTMLElement>(".messages") ?? mainPane.current;
    const paint = () => {
      applyThreadFindHighlights(findViewId, container, findMatches, activeFindMatch);
    };
    paint();
    if (!container || typeof MutationObserver === "undefined") {
      return () => clearThreadFindHighlights(findViewId);
    }
    let frame: number | undefined;
    const observer = new MutationObserver(() => {
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        paint();
      });
    });
    observer.observe(container, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
      clearThreadFindHighlights(findViewId);
    };
  }, [findOpen, findMatches, activeFindMatch, findViewId, mainPane]);

  const jumpFindMatch = (delta: number) => {
    if (!findMatches.length) return;
    const next = (clampedMatchIndex + delta + findMatches.length) % findMatches.length;
    setFindMatchIndex(next);
    locateFindMatch(findMatches[next] ?? null);
  };
  const pendingSide =
    project && thread ? sideChats.pendingCreation(project.id, thread.id) : undefined;
  const sideError = project && thread ? sideChats.creationError(project.id, thread.id) : undefined;
  if (!project || !thread) return null;
  const turns = Array.isArray(thread.turns) ? thread.turns : [];
  const pendingApprovals = Array.isArray(thread.approvals) ? thread.approvals.length : 0;
  const pendingQuestions = Array.isArray(thread.questions) ? thread.questions.length : 0;
  const pendingDecisions = pendingApprovals + pendingQuestions;
  const changedFileCount = turns.reduce((count: number, turn: { files?: unknown[] }) => {
    return count + (Array.isArray(turn?.files) ? turn.files.length : 0);
  }, 0);
  const summaryParts = [
    pendingDecisions > 0 ? `${pendingDecisions} 项待确认` : null,
    changedFileCount > 0 ? `${changedFileCount} 个变更文件` : null,
    turns.length > 0 ? `${turns.length} 轮对话` : null,
  ].filter(Boolean);
  const hasSummaryContext = !empty && (pendingDecisions > 0 || changedFileCount > 0);
  const showPinnedSummary = hasSummaryContext && summaryPinned;
  return (
    <>
      {!empty && findOpen && (
        <div className="composer-dock">
          <ThreadFindBar
            value={findQuery}
            onChange={setFindQuery}
            matchIndex={clampedMatchIndex}
            matchCount={findMatches.length}
            onPrevious={() => jumpFindMatch(-1)}
            onNext={() => jumpFindMatch(1)}
            onClose={() => {
              setFindOpen(false);
              setFindQuery("");
              setFindNotice(null);
            }}
          />
          {findQuery.trim().length > 0 && (
            <p
              role="status"
              data-testid="thread-find-status"
              data-find-scope={findResult.scope}
              data-find-capped={findResult.capped ? "true" : "false"}
              className="text-ui-xs text-foreground-subtle"
            >
              {findNotice
                ? findNotice
                : findResult.capped
                  ? t("chat.find.residentScopeCapped", { max: MAX_FIND_MATCHES })
                  : t("chat.find.residentScope")}
            </p>
          )}
        </div>
      )}
      {showPinnedSummary && (
        <div className="composer-dock">
          <ThreadSummaryPanel
            title={thread.title || t("chat.summary.currentConversation")}
            summary={summaryParts.join(" · ")}
            variant={summaryOpen ? "card" : "compact"}
            open={summaryOpen}
            onOpenChange={setSummaryOpen}
            pinned={summaryPinned}
            onPinnedChange={setSummaryPinned}
          >
            {pendingDecisions > 0 && (
              <ThreadSummaryItem
                label={t("chat.summary.pendingDecisions")}
                meta={`${pendingDecisions}`}
                tone="attention"
              />
            )}
            {changedFileCount > 0 && (
              <ThreadSummaryItem
                label={t("chat.summary.changedFiles")}
                meta={`${changedFileCount}`}
                onClick={() => showPanel("changes")}
              />
            )}
            {turns.length > 0 && (
              <ThreadSummaryItem
                label={t("chat.summary.turns")}
                meta={`${turns.length}`}
                tone="muted"
              />
            )}
          </ThreadSummaryPanel>
        </div>
      )}
      {hasSummaryContext && !summaryPinned && (
        <div className="composer-dock">
          <Button type="button" variant="ghost" size="xs" onClick={() => setSummaryPinned(true)}>
            {t("chat.summary.showPinned", { summary: summaryParts.join(" · ") })}
          </Button>
        </div>
      )}
      {empty ? (
        <div className="draft-greeting">
          <ConversationDraftEmptyState
            projectName={
              project
                ? library.projects?.[project.id]?.title ||
                  (project.projectless
                    ? thread?.title || t("operations.schedules.newTitle")
                    : project.root.split("/").pop())
                : undefined
            }
          />
        </div>
      ) : (
        <Messages
          {...({
            project: thread.cloud
              ? {
                  ...project,
                  cloud: true,
                  state: { ...project.state, connected: thread.cloud.connected },
                }
              : project,
            thread,
            action,
            readOnly: readOnly && !dormantWritable,
            decisionShown: true,
            onFork: (readOnly && !dormantWritable) || thread.cloud ? undefined : forkFromTurn,
            onContinue:
              (readOnly && !dormantWritable) || thread.cloud
                ? undefined
                : () => continueHandlerRef.current?.(),
            onAddSelection:
              (!readOnly || dormantWritable) && !thread.cloud && canStageSelection
                ? addSelectionToChat
                : undefined,
            onSideSelection:
              (!readOnly || dormantWritable) && !thread.cloud && canStageSelection && canCreateSide
                ? openSideSelection
                : undefined,
            dark,
            onLink,
            onFile: thread.cloud ? () => setError(t("cloud.remoteFile")) : openFile,
            fileOpen: thread.cloud ? undefined : session.contextualFileOpen,
            onReview: (turnId: string) => {
              rememberPanelTrigger();
              setReviewRequest({ owner: panelOwner, turnId });
              workspacePanels.selectPanel("changes");
              workspacePanels.exposePanel();
            },
            readTurnReview,
            onAgent: (id: string) => showPanel(`agent:${id}`),
            transcriptHandleRef,
          } as React.ComponentProps<typeof Messages> & {
            transcriptHandleRef: React.RefObject<VirtualTranscriptHandle | null>;
          })}
        />
      )}
      {!conversationSubmitReadOnly &&
        (!("persistedHistory" in thread && thread.persistedHistory === true) ||
          !platformReadOnly) &&
        (!thread.cloud || !readOnly) && (
          <div className={empty ? "draft-composer" : "active-composer"}>
            {(empty ||
              (!thread.cloud &&
                (project.scheduling?.suppressed === true ||
                  Boolean(project.error || project.state?.error) ||
                  projectUserState(project).kind === "unavailable"))) && (
              <div className="composer-project-bar">
                <div className="composer-project-leading">
                  <div className="composer-project">
                    <ProjectFolderIcon />
                    <span>
                      {library.projects?.[project.id]?.title ||
                        (project.projectless
                          ? thread?.title || t("operations.schedules.newTitle")
                          : project.root.split("/").pop())}
                    </span>
                  </div>
                  {!platformReadOnly && (
                    <ComposerWorkspaceContext
                      project={project}
                      threadId={thread?.id}
                      cloud={!!thread.cloud}
                      action={action}
                      readAction={resourceAction}
                      backendReady={snapshot.connection?.state === "ready"}
                    />
                  )}
                </div>
              </div>
            )}
            {(pendingSide || sideError) && (
              <FeedbackNotice
                tone={pendingSide ? "warning" : "error"}
                requestId={pendingSide?.requestId}
                message={sideError || t("chat.side.createUnconfirmed")}
                actions={
                  pendingSide && (
                    <Button variant="ghost" size="sm" onClick={newSide}>
                      {t("chat.side.inspectCreation")}
                    </Button>
                  )
                }
              />
            )}
            {thread.cloud ? (
              <CloudComposer
                key={`${project.id}:${thread.id}`}
                project={project}
                thread={thread}
                action={resourceAction}
              />
            ) : (
              <Composer
                surfaceLayout={workspaceView === "panel" ? "compact" : "default"}
                surfacePlacement={empty ? "home" : "thread"}
                onAnnotate={openImageAnnotation}
                continueRef={continueHandlerRef}
                key={`${project.id}:${thread.id}`}
                conversationReferences={conversationReferences}
                project={project}
                thread={thread}
                executionBlocked={
                  snapshot.connection?.state !== "ready" ||
                  (viewRefreshing &&
                    (!projectUserState(project).canAct ||
                      ("persistedHistory" in thread && thread.persistedHistory === true) ||
                      !!startup.viewFailure)) ||
                  projectExecutionBlocked(snapshot.lifecycle, project.id)
                }
                action={action}
                readAction={resourceAction}
                onPanel={showPanel}
                onSide={
                  (!readOnly || dormantWritable) && canCreateSide
                    ? async (text) => {
                        await createSide(text);
                      }
                    : undefined
                }
                onNew={() => {
                  if (!conversationCreateReadOnly) void newTask();
                }}
                onOpenTask={(target) => {
                  surfaces.leaveSettings();
                  tasks.openTarget({ ...target, eventId: crypto.randomUUID() });
                }}
              />
            )}
          </div>
        )}
    </>
  );
}
function DraftConversation() {
  const readOnly = useReadOnly();
  const conversationCreateReadOnly = useConversationCreateReadOnly();
  const conversationSubmitReadOnly = useConversationSubmitReadOnly();
  const {
    session,
    services,
    action,
    dark,
    admitting,
    workspacePanels,
    panelNavigation,
    composerWorkspace,
    annotation,
    surfaces,
    startup,
    navigationCommands,
    conversationReferences,
  } = useConversationContext();
  const { project, thread, projects, library, snapshot, resourceAction, retryRestoration } =
    session;
  const { workspaceView } = workspacePanels.view;

  const { showPanel } = panelNavigation;
  const {
    worktreeSelection,
    changeWorktreeSelection,
    draftEnvironment = "local",
    changeDraftEnvironment,
  } = composerWorkspace;
  const { openImageAnnotation } = annotation;

  const { newTask, choose, leaveProject, open } = navigationCommands;
  const { setWorktreeSettingsTarget, setSettingsTab, setSettingsOpen } = surfaces;
  const { t } = useI18n();
  const canSelectEnvironment = Boolean(
    project &&
    !project.projectless &&
    !readOnly &&
    !conversationCreateReadOnly &&
    !conversationSubmitReadOnly,
  );
  const inCloud = canSelectEnvironment && draftEnvironment === "cloud";
  const cloudStatus = useCloudConfigStatus(
    resourceAction,
    canSelectEnvironment && snapshot.connection?.state === "ready",
  );
  const selectEnvironment = (next: "local" | "cloud") => {
    if (!project || next === draftEnvironment) return;
    flushComposerDrafts();
    changeDraftEnvironment?.(project.id, next);
  };
  const draftSettings = startup.viewFailure && recoverySettings(startup.viewFailure);
  const waitForProjectCapabilities = async (
    initial: NonNullable<typeof project>,
  ): Promise<NonNullable<typeof project>> => {
    if (initial.core?.features != null || typeof services.onState !== "function") return initial;
    return await new Promise<NonNullable<typeof project>>((resolve) => {
      let settled = false;
      const finish = (value: NonNullable<typeof project>) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe();
        resolve(value);
      };
      const unsubscribe = services.onState((nextSnapshot) => {
        const match = nextSnapshot.projects.find((item) => item.id === initial.id);
        if (match && projectUserState(match).canAct && match.core?.features != null) {
          finish(match);
        }
      });
      const timer = setTimeout(() => {
        void services
          .snapshot()
          .then((latest) => {
            const match = latest.projects.find((item) => item.id === initial.id);
            finish(match ?? initial);
          })
          .catch(() => finish(initial));
      }, 3000);
    });
  };
  const prepareProject =
    project && (!projectUserState(project).canAct || project.core?.features == null)
      ? async () => {
          const pending = session.pendingRestoration();
          if (pending) await pending.catch(() => {});
          const current = (await services.snapshot()).projects.find(
            (item) => item.id === project.id,
          );
          if (current?.scheduling?.suppressed === true) {
            throw new Error("项目已手动停止，请先点击“重新连接项目”再继续，草稿已保留。");
          }
          if (current && projectUserState(current).canAct) {
            return await waitForProjectCapabilities(current);
          }
          // 普通草稿唤醒必须保留其他窗口的显式停止意图，绝不隐式传 resumeScheduling: true。
          await resourceAction("connect", {
            projectId: project.id,
          });
          const refreshed = (await services.snapshot()).projects.find(
            (item) => item.id === project.id,
          );
          if (!refreshed || !projectUserState(refreshed).canAct) {
            throw new Error("项目尚未连接完成，草稿已保留，请稍后重试。");
          }
          return await waitForProjectCapabilities(refreshed);
        }
      : undefined;
  return (
    <>
      {!inCloud && project && !projectUserState(project).canAct && startup.restorationFailed && (
        <FeedbackNotice
          tone="error"
          message={startup.restorationError || t("startup.projectStartFailed")}
          detail={startup.viewFailure ? diagnosticDetail(startup.viewFailure) : undefined}
          actions={
            <>
              <Button variant="ghost" size="sm" onClick={() => void retryRestoration()}>
                {t("recovery.retryView")}
              </Button>
              {draftSettings && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setSettingsTab(draftSettings);
                    setSettingsOpen(true);
                  }}
                >
                  {t("recovery.checkSettings")}
                </Button>
              )}
            </>
          }
        />
      )}
      <div className="draft-greeting">
        <ConversationDraftEmptyState
          projectName={
            project
              ? library.projects?.[project.id]?.title ||
                (project.projectless
                  ? thread?.title || t("operations.schedules.newTitle")
                  : project.root.split("/").pop())
              : undefined
          }
        />
      </div>
      <div className="draft-composer">
        <div className="composer-project-bar">
          <div className="composer-project-leading">
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost-subtle"
                    size="chip"
                    className="shrink-0"
                    aria-label={
                      project
                        ? t("common.conversation.newInProject", {
                            project:
                              library.projects?.[project.id]?.title ||
                              (project.projectless
                                ? thread?.title || t("operations.schedules.newTitle")
                                : project.root.split("/").pop()),
                          })
                        : t("common.conversation.projectless")
                    }
                  >
                    {project ? <ProjectFolderIcon /> : <LeaveProjectIcon />}
                    <span className="max-w-80 truncate">
                      {project
                        ? library.projects?.[project.id]?.title ||
                          (project.projectless
                            ? thread?.title || t("operations.schedules.newTitle")
                            : project.root.split("/").pop())
                        : t("common.conversation.projectless")}
                    </span>
                  </Button>
                }
              />
              <DropdownMenuContent align="start" className="gap-0">
                {projects
                  .filter((p) => !p.projectless)
                  .map((p) => (
                    <DropdownMenuItem key={p.id} onClick={() => newTask(p.id)}>
                      <ProjectFolderIcon />
                      {library.projects?.[p.id]?.title || p.root.split("/").pop()}
                    </DropdownMenuItem>
                  ))}
                {!readOnly && (
                  <DropdownMenuItem onClick={() => void choose()}>
                    <NewProjectIcon />
                    {t("chat.newProject")}
                  </DropdownMenuItem>
                )}
                {!readOnly && (
                  <DropdownMenuItem onClick={() => leaveProject()}>
                    <LeaveProjectIcon />
                    {t("common.conversation.projectless")}
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
            {canSelectEnvironment && (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="ghost-subtle"
                      size="chip"
                      className="shrink-0"
                      aria-label={`${t("workspace.environment")} · ${inCloud ? t("workspace.cloud") : t("workspace.local")}`}
                      data-testid="draft-environment-trigger"
                    >
                      {inCloud ? (
                        <Cloud className="size-4 shrink-0" aria-hidden="true" />
                      ) : (
                        <WorkspaceLocalIcon />
                      )}
                      <span>{inCloud ? t("workspace.cloud") : t("workspace.local")}</span>
                    </Button>
                  }
                />
                <DropdownMenuContent align="start" className="gap-0">
                  <DropdownMenuItem
                    data-testid="draft-environment-local"
                    onClick={() => selectEnvironment("local")}
                  >
                    <WorkspaceLocalIcon />
                    <span className="flex-1">{t("workspace.local")}</span>
                    {!inCloud && <Check className="size-3.5 shrink-0" aria-hidden="true" />}
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    data-testid="draft-environment-cloud"
                    onClick={() => selectEnvironment("cloud")}
                  >
                    <Cloud className="size-4 shrink-0" aria-hidden="true" />
                    <span className="flex-1">{t("workspace.cloud")}</span>
                    {cloudStatus.state === "ready" && !cloudStatus.configured && (
                      <span className="text-foreground-subtle">{t("cloud.unconfiguredTag")}</span>
                    )}
                    {inCloud && <Check className="size-3.5 shrink-0" aria-hidden="true" />}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {project && !readOnly && (
              <ComposerWorkspaceContext
                project={project}
                showBranch={false}
                cloud={inCloud}
                action={action}
                readAction={resourceAction}
                backendReady={snapshot.connection?.state === "ready"}
              />
            )}
          </div>
          {project && !inCloud && (
            <WorktreeStarter
              key={project.id}
              project={project}
              action={resourceAction}
              value={worktreeSelection}
              onChange={(value) => changeWorktreeSelection(project.id, value)}
              onConfigureEnvironments={
                readOnly
                  ? undefined
                  : () => {
                      setWorktreeSettingsTarget({
                        projectId: project.id,
                        tab: "environments",
                      });
                      setSettingsTab("Worktrees");
                      setSettingsOpen(true);
                    }
              }
              disabled={admitting}
            />
          )}
        </div>
        {project ? (
          inCloud ? (
            <CloudComposer
              key={`${project.id}:cloud-draft`}
              project={project}
              dark={dark}
              action={resourceAction}
              onOpen={(pid, id) => open(pid, id, "replace")}
              cloudConfigured={cloudStatus.configured}
              cloudStatusChecking={cloudStatus.state === "idle" || cloudStatus.state === "loading"}
              cloudStatusError={cloudStatus.error}
              onOpenCloudSettings={() => {
                setSettingsTab("Cloud");
                setSettingsOpen(true);
              }}
            />
          ) : (
            <DraftComposer
              prepareBrowserDraft={session.prepareBrowserDraft}
              worktree={worktreeSelection}
              onWorktreeCreated={() => changeWorktreeSelection(project.id, undefined)}
              conversationReferences={conversationReferences}
              surfaceLayout={workspaceView === "panel" ? "compact" : "default"}
              onAnnotate={openImageAnnotation}
              key={project.id}
              project={project}
              backendReady={snapshot.connection?.state === "ready"}
              modelCatalogReady={Boolean(
                project.models?.length || project.core?.features?.conversation,
              )}
              prepareProject={prepareProject}
              action={action}
              readAction={resourceAction}
              onOpen={(pid, id) => open(pid, id, "replace")}
              onPanel={showPanel}
            />
          )
        ) : !readOnly ? (
          <ProjectlessDraft
            onAnnotate={openImageAnnotation}
            snapshot={snapshot}
            services={services}
            action={action}
            readAction={resourceAction}
            onPanel={showPanel}
            onOpen={(pid, id) => open(pid, id, "replace")}
          />
        ) : null}
      </div>
    </>
  );
}

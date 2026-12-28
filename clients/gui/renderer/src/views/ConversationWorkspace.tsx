import { projectLabels } from "../projectLabels.js";
import {
  DelayedVisible,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@areal/ui-web";
import {
  ComposerDock,
  ThreadFindBar,
  ThreadSummaryItem,
  ThreadSummaryPanel,
} from "@areal/harness-ui/compositions";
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
import { Check, Cloud } from "lucide-react";
import { matchesWorkspaceShortcut, useWorkspaceShortcuts } from "../settings/workspaceShortcuts.js";
import { canWakeForChat, projectUserState } from "../state/userStates.js";
import { useCloudConfigStatus } from "../state/useCloudConfigStatus.js";
import { flushComposerDrafts } from "../composerDraftStorage.js";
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
import { projectExecutionBlocked, waitForProjectCapabilities } from "../state/projectExecution.js";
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
import {
  PersistentChatPromptEditor,
  usePersistentEditorBridge,
} from "../prompt-editor/PersistentEditorBridge.js";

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
  const historyFallback = !thread && (
    <div className="conversation-loading" role="status" aria-busy={loadState.kind !== "failed"}>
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
              layout="inline"
              tone="error"
              message={loadState.detail || t(loadState.message)}
              detail={viewFailure ? diagnosticDetail(viewFailure) : undefined}
            />
          ) : loadState.kind === "starting" && startup.isCloudSession ? (
            <p>{t(loadState.message)}</p>
          ) : (
            <DelayedVisible key={JSON.stringify([project?.id, threadId])} active>
              {!conversationSubmitReadOnly && <p>{t(loadState.message)}</p>}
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
    </div>
  );
  const isActiveView = Boolean(
    project && (thread || (threadId && !startup.isCloudSession && !conversationSubmitReadOnly)),
  );
  const isFallbackOnly =
    !isActiveView &&
    Boolean(
      threadId ||
      (project &&
        (conversationCreateReadOnly || conversationSubmitReadOnly) &&
        (restorationFailed || viewRefreshing || loadState.kind !== "reading")),
    );
  const isDraftView =
    !isActiveView && !isFallbackOnly && !(conversationCreateReadOnly || conversationSubmitReadOnly);
  return (
    <div className="workspace-content">
      <div className="conversation-column">
        <section
          ref={mainPane}
          className={`conversation-pane ${empty ? "draft-pane" : ""}`}
          data-testid="chat-view"
        >
          {isActiveView ? (
            <ActiveConversationBody historyFallback={historyFallback} />
          ) : isFallbackOnly ? (
            historyFallback
          ) : isDraftView ? (
            <DraftConversationBody />
          ) : null}
          {(isActiveView || isDraftView) && <WorkspaceComposerHost isActiveView={isActiveView} />}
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
                submitting={admitting || !!pending}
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
function ActiveConversationBody({ historyFallback }: { historyFallback: React.ReactNode }) {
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
    readTurnReview,
    setError,
  } = useConversationContext();
  const { project, threadId, library } = session;
  // 首帧仅给编辑器绑定草稿归属。历史、工具和执行权限仍由实际会话提供。
  const thread: NonNullable<typeof session.thread> = session.thread ?? {
    id: threadId,
    turns: [],
    desktop: {
      archived: project?.summaries?.find((item: { id: string }) => item.id === threadId)?.desktop
        ?.archived,
    },
  };
  const platformReadOnly = useReadOnly();
  const readOnly = platformReadOnly || session.readOnly;
  const conversationSubmitReadOnly = useConversationSubmitReadOnly();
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
  const { canStageSelection, canCreateSide, addSelectionToChat, openSideSelection } = side;
  const { forkFromTurn } = fork;
  const { onLink, rememberPanelTrigger } = preview;
  const { openFile, requestReview: setReviewRequest } = documents;
  const { showPanel } = panelNavigation;

  const { t } = useI18n();
  const shortcuts = useWorkspaceShortcuts();
  const reducedMotion = useReducedMotion();
  const transcriptHandleRef = useRef<VirtualTranscriptHandle | null>(null);
  const findIntentEpochRef = useRef(0);
  const findNavigation = useRef<AbortController | null>(null);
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
      findNavigation.current?.abort();
      const epoch = ++findIntentEpochRef.current;
      if (!match) {
        setFindNotice(null);
        return;
      }
      if (match.collapsedAncestorIds?.length) {
        transcriptHandleProxy.revealItemInTurn(match.turnId, match.itemId);
      }
      const controller = new AbortController();
      findNavigation.current = controller;
      void transcriptHandleProxy
        .scrollToFindMatch(match, {
          align: "center",
          behavior: reducedMotion ? "auto" : "smooth",
          intentEpoch: epoch,
          signal: controller.signal,
        })
        .then((result) => {
          if (controller.signal.aborted || findIntentEpochRef.current !== epoch) return;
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
    return () => findNavigation.current?.abort();
  }, [findOpen, findQuery, activeThreadId, findMatches.length > 0]);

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
      {!session.thread ? (
        historyFallback
      ) : empty ? (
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
            searching: findOpen && !!findQuery.trim(),
            onFork: (readOnly && !dormantWritable) || thread.cloud ? undefined : forkFromTurn,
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
    </>
  );
}

function DraftConversationBody() {
  const readOnly = useReadOnly();
  const conversationCreateReadOnly = useConversationCreateReadOnly();
  const conversationSubmitReadOnly = useConversationSubmitReadOnly();
  const { session, composerWorkspace, surfaces, startup } = useConversationContext();
  const { project, thread, projects, library, snapshot, retryRestoration } = session;
  const { draftEnvironment = "local" } = composerWorkspace;
  const { setSettingsTab, setSettingsOpen } = surfaces;
  const { t } = useI18n();
  const choices = projects.filter((item) => !item.projectless);
  const labels = projectLabels(choices, t, library.projects);
  const projectName = project
    ? (labels.get(project.id) ??
      library.projects?.[project.id]?.title ??
      (project.projectless
        ? thread?.title || t("operations.schedules.newTitle")
        : project.root.split("/").pop()))
    : t("common.conversation.projectless");
  const canSelectEnvironment = Boolean(
    project &&
    !project.projectless &&
    !readOnly &&
    !conversationCreateReadOnly &&
    !conversationSubmitReadOnly,
  );
  const inCloud = canSelectEnvironment && draftEnvironment === "cloud";
  const draftOwner =
    project ?? snapshot.projects.find((p) => p.projectless && projectUserState(p).canAct);
  const draftSettings = startup.viewFailure && recoverySettings(startup.viewFailure);
  return (
    <>
      {!inCloud && project && !projectUserState(project).canAct && startup.restorationFailed && (
        <FeedbackNotice
          layout="inline"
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
          needsModel={
            !readOnly &&
            !inCloud &&
            !conversationCreateReadOnly &&
            !conversationSubmitReadOnly &&
            snapshot.connection?.state === "ready" &&
            draftOwner?.modelCatalogReady &&
            draftOwner.models.length === 0
          }
          projectName={project ? projectName : undefined}
        />
      </div>
    </>
  );
}

/** 保持单一常驻 Lexical 编辑器实例跨 Draft -> Active Thread 交接（零重挂载、零失焦）。 */
function PersistentLocalComposer({
  isActiveView,
  composerProps,
  draftProps,
}: {
  isActiveView: boolean;
  composerProps: Omit<React.ComponentProps<typeof Composer>, "persistentEditor"> | null;
  draftProps: Omit<React.ComponentProps<typeof DraftComposer>, "persistentEditor">;
}) {
  const persistentEditor = usePersistentEditorBridge();
  persistentEditor.beginParentRender();
  return (
    <ComposerDock>
      {isActiveView && composerProps ? (
        <Composer
          key={`${composerProps.project.id}:${composerProps.thread.id}`}
          {...composerProps}
          persistentEditor={persistentEditor}
        />
      ) : (
        <DraftComposer
          key={draftProps.project.id}
          {...draftProps}
          persistentEditor={persistentEditor}
        />
      )}
      <PersistentChatPromptEditor bridge={persistentEditor} />
    </ComposerDock>
  );
}

function WorkspaceComposerHost({ isActiveView }: { isActiveView: boolean }) {
  const platformReadOnly = useReadOnly();
  const conversationCreateReadOnly = useConversationCreateReadOnly();
  const conversationSubmitReadOnly = useConversationSubmitReadOnly();
  const {
    session,
    services,
    action,
    dark,
    empty,
    admitting,
    workspacePanels,
    side,
    panelNavigation,
    composerWorkspace,
    annotation,
    surfaces,
    tasks,
    startup,
    navigationCommands,
    conversationReferences,
  } = useConversationContext();
  const { project, threadId, projects, library, snapshot, resourceAction } = session;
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
  const { viewRefreshing } = startup;
  const { sideChats, canCreateSide, newSide, submitSide } = side;
  const { t } = useI18n();

  const thread: NonNullable<typeof session.thread> | undefined = isActiveView
    ? (session.thread ?? {
        id: threadId,
        turns: [],
        desktop: {
          archived: project?.summaries?.find((item: { id: string }) => item.id === threadId)
            ?.desktop?.archived,
        },
      })
    : session.thread;

  const readOnly = platformReadOnly || (isActiveView ? session.readOnly : false);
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

  const choices = projects.filter((item) => !item.projectless);
  const labels = projectLabels(choices, t, library.projects);
  const projectName = project
    ? (labels.get(project.id) ??
      library.projects?.[project.id]?.title ??
      (project.projectless
        ? thread?.title || t("operations.schedules.newTitle")
        : project.root.split("/").pop()))
    : t("common.conversation.projectless");
  const canSelectEnvironment = Boolean(
    !isActiveView &&
    project &&
    !project.projectless &&
    !platformReadOnly &&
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
  const prepareProject =
    project && (!projectUserState(project).canAct || project.core?.features == null)
      ? async () => {
          const pending = session.pendingRestoration();
          if (pending) await pending.catch(() => {});
          const current = (await services.snapshot()).projects.find(
            (item) => item.id === project.id,
          );
          if (current && projectUserState(current).canAct) {
            return await waitForProjectCapabilities(services, current);
          }
          // 普通草稿只唤醒执行项目，保留定时任务的暂停状态。
          await resourceAction("connect", {
            projectId: project.id,
          });
          const refreshed = (await services.snapshot()).projects.find(
            (item) => item.id === project.id,
          );
          if (!refreshed || !projectUserState(refreshed).canAct) {
            throw new Error("项目尚未连接完成，草稿已保留，请稍后重试。");
          }
          return await waitForProjectCapabilities(services, refreshed);
        }
      : undefined;

  const deferred =
    isActiveView &&
    project &&
    thread &&
    !conversationSubmitReadOnly &&
    !thread.cloud &&
    !startup.restorationFailed
      ? services.writes?.deferred?.(project.id, thread.id)
      : undefined;
  if (
    isActiveView &&
    (!project ||
      !thread ||
      conversationSubmitReadOnly ||
      ("persistedHistory" in thread &&
        thread.persistedHistory === true &&
        platformReadOnly &&
        !deferred) ||
      (thread.cloud && readOnly))
  ) {
    return null;
  }

  const pendingSide =
    isActiveView && project && session.thread && thread
      ? sideChats.pendingCreation(project.id, thread.id)
      : undefined;
  const cleanup =
    isActiveView && project && thread ? sideChats.cleanup(project.id, thread.id) : undefined;
  const sideError =
    isActiveView && project && session.thread && thread
      ? sideChats.creationError(project.id, thread.id)
      : undefined;

  const activeComposerProps: Omit<
    React.ComponentProps<typeof Composer>,
    "persistentEditor"
  > | null =
    isActiveView && project && thread && !thread.cloud
      ? {
          surfaceLayout: workspaceView === "panel" ? "compact" : "default",
          surfacePlacement: empty ? "home" : "thread",
          onAnnotate: openImageAnnotation,
          deferred,
          stageSend: services.writes?.stageSend,
          conversationReferences,
          project,
          thread,
          executionBlocked:
            (!session.thread && (!services.writes?.stageSend || startup.restorationFailed)) ||
            snapshot.connection?.state !== "ready" ||
            (viewRefreshing &&
              !deferred &&
              !canWakeForChat(project) &&
              (!projectUserState(project).canAct ||
                ("persistedHistory" in thread && thread.persistedHistory === true) ||
                !!startup.viewFailure)) ||
            projectExecutionBlocked(snapshot.lifecycle, project.id),
          action,
          readAction: resourceAction,
          onPanel: showPanel,
          onSide:
            session.thread && (!readOnly || dormantWritable) && canCreateSide
              ? submitSide
              : undefined,
          onNew: () => {
            if (!conversationCreateReadOnly) void newTask();
          },
          onOpenTask: (target) => {
            surfaces.leaveSettings();
            tasks.openTarget({ ...target, eventId: crypto.randomUUID() });
          },
        }
      : null;

  const draftComposerProps: Omit<
    React.ComponentProps<typeof DraftComposer>,
    "persistentEditor"
  > | null = project
    ? {
        prepareBrowserDraft: session.prepareBrowserDraft,
        worktree: worktreeSelection,
        onWorktreeCreated: () => changeWorktreeSelection(project.id, undefined),
        conversationReferences,
        surfaceLayout: workspaceView === "panel" ? "compact" : "default",
        onAnnotate: openImageAnnotation,
        project,
        backendReady: snapshot.connection?.state === "ready",
        modelCatalogReady: Boolean(project.models?.length || project.core?.features?.conversation),
        restorationBanner:
          startup.restorationFailed && !projectUserState(project).canAct
            ? startup.restorationError
            : undefined,
        prepareProject,
        action,
        readAction: resourceAction,
        onOpen: (pid, id) => open(pid, id, "replace"),
        onPanel: showPanel,
      }
    : null;

  return (
    <div className={empty ? "draft-composer" : "active-composer"}>
      {isActiveView && project && thread ? (
        <>
          {(empty ||
            (!thread.cloud &&
              !startup.restorationFailed &&
              (Boolean(project.error || project.state?.error) ||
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
                {!platformReadOnly && !startup.restorationFailed && (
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
              layout="inline"
              tone={pendingSide ? "warning" : "error"}
              requestId={pendingSide?.requestId}
              message={pendingSide ? t("chat.side.createUnconfirmed") : sideError!}
              actions={
                (pendingSide || cleanup) && (
                  <Button variant="ghost" size="sm" onClick={newSide}>
                    {t(pendingSide ? "chat.side.inspectCreation" : "chat.side.inspectClose")}
                  </Button>
                )
              }
            />
          )}
        </>
      ) : (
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
                        ? t("common.conversation.newInProject", { project: projectName })
                        : t("common.conversation.projectless")
                    }
                  >
                    {project ? <ProjectFolderIcon /> : <LeaveProjectIcon />}
                    <span className="max-w-80 truncate">{projectName}</span>
                  </Button>
                }
              />
              <DropdownMenuContent
                align="start"
                side="top"
                className="gap-0 max-h-[min(360px,var(--available-height))] overflow-y-auto"
              >
                {choices.map((p) => (
                  <DropdownMenuItem key={p.id} onClick={() => newTask(p.id)}>
                    <ProjectFolderIcon />
                    {labels.get(p.id)}
                  </DropdownMenuItem>
                ))}
                {!platformReadOnly && (
                  <DropdownMenuItem onClick={() => void choose()}>
                    <NewProjectIcon />
                    {t("chat.newProject")}
                  </DropdownMenuItem>
                )}
                {!platformReadOnly && (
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
                <DropdownMenuContent side="top" align="start" className="gap-0">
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
            {project && !platformReadOnly && !startup.restorationFailed && (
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
                platformReadOnly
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
      )}
      {isActiveView && project && thread?.cloud ? (
        <CloudComposer
          key={`${project.id}:${thread.id}`}
          project={project}
          thread={thread}
          action={resourceAction}
        />
      ) : !isActiveView && project && inCloud ? (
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
      ) : project && draftComposerProps ? (
        <PersistentLocalComposer
          key={project.id}
          isActiveView={isActiveView}
          composerProps={activeComposerProps}
          draftProps={draftComposerProps}
        />
      ) : !platformReadOnly ? (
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
  );
}

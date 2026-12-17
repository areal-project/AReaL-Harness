import React from "react";
import { navigateToReadingTarget } from "../conversationReadingDom.js";
import { getTranscriptHandle } from "../messages/threadFindHighlights.js";
import { findTurnIdForItemId } from "../messages/threadFindIndex.js";
import { projectUserState } from "../state/userStates.js";
import { AgentHistoryPane } from "../AgentHistoryPane.js";
import { browserPageId, isBrowserTab } from "../app-shell/useBrowserWorkspace.js";
import { ContextPane } from "../ContextPane.js";
import { createCorePanels } from "../CorePanels.js";
import { ExecutionsPane } from "../ExecutionsPane.js";
import { lastFinishedTurnId } from "../gitReviewState.js";
import { GitPane } from "../GitPane.js";
import { GoalEditor } from "../Goal.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { PlanPane } from "../PlanPane.js";
import { RuntimePanel } from "../host-browser/RuntimePanel.js";
import { Preview } from "../Preview.js";
import { Button } from "../components/ui/button.js";
import { ProcessesPane } from "../ProcessesPane.js";
import { Queue } from "../Queue.js";
import { SavedPermissionsPane } from "../SavedPermissionsPane.js";
import { type Action, type PlatformServices } from "../services.js";
import { McpSettings, TaskSkillsSettings } from "../settings/ResourceSettings.js";
import { SideChatPane, hasSelectedSide } from "../SideChatPane.js";
import { projectExecutionBlocked } from "../state/projectExecution.js";
import type { usePanelNavigation } from "../state/usePanelNavigation.js";
import type { useSessionNavigation } from "../state/useSessionNavigation.js";
import type { useWorkbenchNavigation } from "../state/useWorkbenchNavigation.js";
import type { useWorkspaceDocuments } from "../state/useWorkspaceDocuments.js";
import { useWorkspacePanels } from "../state/useWorkspacePanels.js";
import type { useWorkspacePreview } from "../state/useWorkspacePreview.js";
import { isTerminalTab } from "../terminal/terminalWorkspace.js";
import { isSideChatTab, parseSideResourceTab } from "../useSideChatTabs.js";
import { ConversationUsage } from "../views/ConversationUsage.js";
import { WorkgroupsPane } from "../WorkgroupsPane.js";
import { WorkspaceFilePane } from "../WorkspaceFilePane.js";

type WorkspacePanelProps = {
  panel: string;
  session: ReturnType<typeof useSessionNavigation>;
  services: PlatformServices;
  action: Action;
  workspacePanels: ReturnType<typeof useWorkspacePanels>;
  preview: ReturnType<typeof useWorkspacePreview>;
  panelNavigation: ReturnType<typeof usePanelNavigation>;
  navigationCommands: ReturnType<typeof useWorkbenchNavigation>;
  documents: ReturnType<typeof useWorkspaceDocuments>;
  dark: boolean;
  setError: (message: string) => void;
  workspaceFileTree: React.ReactNode;
  pending: boolean | undefined;
  admitting: boolean;
  currentTitle: string;
};
const panels = createCorePanels(React);
const TerminalPane = React.lazy(async () => {
  const { TerminalPane } = await import("../terminal/TerminalPane.js");
  return { default: TerminalPane };
});
const ModelTrajectoryPane = React.lazy(async () => {
  const { ModelTrajectoryPane } = await import("../ModelTrajectoryPane.js");
  return { default: ModelTrajectoryPane };
});
export function WorkspacePanelContent({
  panel,
  session,
  services,
  action,
  workspacePanels,
  preview,
  panelNavigation,
  navigationCommands,
  documents,
  dark,
  setError,
  workspaceFileTree,
  pending,
  admitting,
  currentTitle,
}: WorkspacePanelProps) {
  const { project, thread, threadId, snapshot, library, resourceAction, contextualFileOpen } =
    session;
  const panelOwner = `${project?.id ?? ""}:${threadId}`;
  const { browserWorkspace, openBrowser, onLink, rememberPanelTrigger, browserDraftIssue } =
    preview;
  const { showPanel, hidePanel } = panelNavigation;
  const { open } = navigationCommands;
  const { openFile, reviewRequest, requestReview: setReviewRequest } = documents;
  const { filesOpen } = workspacePanels.view;
  const queue = project?.state?.queues[threadId];
  const { t } = useI18n();
  const agentParents = React.useMemo(() => new Map<string, string>(), [panelOwner]);
  const toolJumpEpochRef = React.useRef(0);
  const activeTargetRef = React.useRef({ projectId: project?.id ?? "", threadId });
  activeTargetRef.current = { projectId: project?.id ?? "", threadId };
  React.useEffect(() => {
    // 会话切换或卸载时递增值以废止迟到的异步工具跳转回调。
    toolJumpEpochRef.current += 1;
    return () => {
      toolJumpEpochRef.current += 1;
    };
  }, [project?.id, threadId]);

  if (!project) return null;
  const props = { project, thread, action };
  if (
    (panel === "side-chat" || panel === "side-chat-history") &&
    thread &&
    (project.core?.features?.sidePreview === true ||
      (project.core?.features?.sidePreview === undefined &&
        snapshot.sideConnectionId &&
        services.reads?.readWatched &&
        hasSelectedSide(snapshot.sideConnectionId, project.id, thread.id))) &&
    !thread.parentThreadId &&
    thread.conversation?.kind !== "side"
  ) {
    return (
      <SideChatPane
        onPanel={showPanel}
        key={`${snapshot.sideConnectionId ?? project.core?.instanceId}:${project.id}:${thread.id}:side`}
        ownerId={snapshot.sideConnectionId}
        stageSend={services.writes?.stageSend}
        project={project}
        source={thread}
        executionBlocked={projectExecutionBlocked(snapshot.lifecycle, project.id)}
        action={resourceAction}
        dark={dark}
      />
    );
  }
  if (isSideChatTab(panel) || parseSideResourceTab(panel)) return null;
  if ((panel === "subagents" || panel.startsWith("agent:")) && thread) {
    const childId = panel.startsWith("agent:") ? panel.slice(6) : undefined;
    // 打开孙会话后父观察会释放，只保留导航建立的归属关系。
    const parent =
      childId && (agentParents.get(childId) ?? project.state?.threads?.[childId]?.parentThreadId);
    const ownerThread =
      parent && parent !== thread.id
        ? (project.state?.watchedThreads?.[parent] ??
          project.state?.threads?.[parent] ?? { id: parent })
        : thread;
    return (
      <AgentHistoryPane
        key={`${panelOwner}:${panel}`}
        project={project}
        thread={ownerThread}
        initialId={childId}
        action={resourceAction}
        dark={dark}
        onLink={onLink}
        onFile={openFile}
        onClose={hidePanel}
        onAgent={(id, parentId) => {
          agentParents.set(id, parentId);
          showPanel(`agent:${id}`);
        }}
        onReview={(id, turnId) => {
          setReviewRequest({ owner: panelOwner, threadId: id, turnId });
          showPanel("changes");
        }}
      />
    );
  }
  if (panel === "edit-goal" && thread)
    return (
      <GoalEditor
        key={`${project.id}:${thread.id}:${thread.goals?.goal?.id ?? "new"}`}
        project={project}
        thread={thread}
        action={resourceAction}
      />
    );
  if (panel.startsWith("file:"))
    return (
      <WorkspaceFilePane
        key={`${project.id}:${project.root}:${panel}`}
        projectId={project.id}
        root={project.root}
        path={panel.slice(5)}
        location={workspacePanels.view.fileLocation}
        action={action}
        onDirty={(path, dirty) => {
          documents.markDirty(project.id, project.root, path, dirty);
        }}
        onLink={onLink}
        fileOpen={thread?.cloud ? undefined : contextualFileOpen}
        preferredFileOpenTarget={library.settings?.fileOpenTarget}
        filesOpen={filesOpen}
        onToggleFiles={workspacePanels.toggleFiles}
        tree={workspaceFileTree}
      />
    );
  if (panel === "files")
    return <div className="file-preview-empty">{t("common.files.selectPreview")}</div>;
  if (panel === "changes") {
    const reviewedId =
      (reviewRequest?.owner === panelOwner ? (reviewRequest.threadId ?? threadId) : threadId) ||
      "new";
    const reviewedThread = project.state?.threads[reviewedId];
    return (
      <GitPane
        key={`${project.id}:${reviewedId}`}
        projectId={project.id}
        threadId={reviewedId}
        turnId={lastFinishedTurnId(reviewedThread?.turns)}
        reviewRequest={reviewRequest?.owner === panelOwner ? reviewRequest : undefined}
        root={project.root}
        action={resourceAction}
        onFile={openFile}
        fileOpen={contextualFileOpen}
        commentsDisabled={
          !!(
            reviewRequest?.owner === panelOwner &&
            reviewRequest.threadId &&
            reviewRequest.threadId !== threadId
          ) ||
          !projectUserState(project).canAct ||
          !!thread?.desktop?.archived ||
          !!(thread?.source === "nativeTaskAgent" && thread?.goalOwner) ||
          !!pending ||
          admitting ||
          (!!threadId && !thread)
        }
        filesOpen={filesOpen}
        onToggleFiles={workspacePanels.toggleFiles}
        onReveal={documents.revealFile}
      />
    );
  }
  if (panel === "MCP")
    return (
      <div className="utility-content">
        <McpSettings key={project.id} {...props} action={resourceAction} />
      </div>
    );
  if (panel === "settings")
    return (
      <div className="utility-content">
        <panels.Providers {...props} />
      </div>
    );
  if (
    panel === "preview" &&
    services.browserRuntime &&
    threadId &&
    services.capabilities?.native !== false
  )
    return (
      <RuntimePanel
        key={JSON.stringify([project.id, threadId, preview.launch.sequence])}
        request={services.browserRuntime}
        projectId={project.id}
        threadId={threadId}
        launch={preview.launch}
        cancel={hidePanel}
      />
    );
  if (panel === "preview") {
    const showModelSettings =
      browserDraftIssue === "model" &&
      panelNavigation.canOpenSettings &&
      (!services.capabilities?.settings || services.capabilities.settings.includes("providers"));
    return services.capabilities?.native === false ? (
      <p role="status" className="p-3 text-ui-base text-foreground-subtle">
        {t("browser.desktopRequired")}
      </p>
    ) : (
      <div className="flex min-w-0 flex-col items-start gap-3 p-3">
        {browserDraftIssue && (
          <p role="status" className="text-ui-base text-foreground-subtle">
            {t(
              browserDraftIssue === "model"
                ? "browser.modelRequired"
                : browserDraftIssue === "project"
                  ? "browser.projectPending"
                  : "browser.createFailed",
            )}
          </p>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {showModelSettings && (
            <Button variant="default" onClick={() => panelNavigation.openSettings("providers")}>
              {t("recovery.openModelSettings")}
            </Button>
          )}
          <Button
            variant={showModelSettings ? "secondary" : "default"}
            onClick={() => void openBrowser()}
          >
            {t("browser.open")}
          </Button>
        </div>
      </div>
    );
  }
  // 标签选中先反馈，画面订阅等目标页确认，期间卸载旧画布并释放其订阅。
  if (
    isBrowserTab(panel) &&
    (browserWorkspace.selecting ||
      browserWorkspace.workspace?.selectedPageId !== browserPageId(panel))
  )
    return null;
  if (isBrowserTab(panel))
    return (
      <Preview
        key={`${project.id}:${threadId}:${panel}`}
        services={services}
        projectId={project.id}
        threadId={threadId}
        pageId={browserPageId(panel)!}
        initialAddress={preview.launch.addressFor(browserPageId(panel)!)}
        state={browserWorkspace.state}
        requestPage={browserWorkspace.request}
        fullAddress={library.settings?.browserFullAddress === true}
        thread={thread}
        action={resourceAction}
        onReview={(turnId) => {
          rememberPanelTrigger();
          setReviewRequest({ owner: panelOwner, turnId });
          workspacePanels.selectPanel("changes");
        }}
        onTool={(itemId) => {
          workspacePanels.selectLayout("split");
          const targetProjectId = project.id;
          const targetThreadId = threadId;
          const epoch = ++toolJumpEpochRef.current;
          const turnId = findTurnIdForItemId(thread?.turns, itemId);
          requestAnimationFrame(() => {
            if (
              toolJumpEpochRef.current !== epoch ||
              activeTargetRef.current.projectId !== targetProjectId ||
              activeTargetRef.current.threadId !== targetThreadId
            ) {
              return;
            }
            const handle = getTranscriptHandle({
              projectId: targetProjectId,
              threadId: targetThreadId,
              scope: "main",
            });
            if (handle && turnId) {
              handle.revealItemInTurn(turnId, itemId);
              void handle
                .scrollToTurn(turnId, {
                  align: "center",
                  behavior: "smooth",
                  itemId,
                  intentEpoch: epoch,
                })
                .then((result) => {
                  if (
                    toolJumpEpochRef.current !== epoch ||
                    activeTargetRef.current.projectId !== targetProjectId ||
                    activeTargetRef.current.threadId !== targetThreadId
                  ) {
                    return;
                  }
                  if (result === "evicted" || result === "missing") {
                    setError("该工具记录已移出当前常驻历史，暂无法在对话中定位。");
                  }
                });
              return;
            }
            const target =
              document.querySelector<HTMLElement>(`[data-tool-id="${CSS.escape(itemId)}"]`) ??
              document.querySelector<HTMLElement>(`[data-side-item-id="${CSS.escape(itemId)}"]`);
            if (target) {
              navigateToReadingTarget(target, { block: "center", behavior: "smooth" });
            } else {
              setError("该工具记录已移出当前常驻历史，暂无法在对话中定位。");
            }
          });
        }}
        onError={setError}
      />
    );
  if (panel === "workgroups")
    return <WorkgroupsPane key={project.id} project={project} action={resourceAction} />;
  if (!thread) return <div className="utility-content">{t("common.tasks.select")}</div>;
  const threadProps = { project, thread, action };
  if (panel === "plan")
    return <PlanPane key={`${project.id}:${threadId}`} {...threadProps} action={resourceAction} />;
  if (panel === "permissions")
    return (
      <SavedPermissionsPane
        key={`${project.id}:${threadId}`}
        {...threadProps}
        action={resourceAction}
      />
    );
  if (panel === "context")
    return (
      <ContextPane key={`${project.id}:${threadId}`} {...threadProps} action={resourceAction} />
    );
  if (panel === "processes")
    return (
      <ProcessesPane
        key={`${project.id}:${threadId}`}
        {...threadProps}
        action={resourceAction}
        onOpenService={(url) => {
          void openBrowser(false, url);
        }}
      />
    );
  if (panel === "Skills")
    return (
      <div className="utility-content">
        <TaskSkillsSettings
          key={`${project.id}:${threadId}`}
          {...threadProps}
          action={resourceAction}
        />
      </div>
    );
  if (panel === "trajectory")
    return (
      <React.Suspense
        fallback={
          <p role="status" className="p-3 text-ui-base text-foreground-subtle">
            {t("common.loading")}
          </p>
        }
      >
        <ModelTrajectoryPane
          key={`${project.id}:${threadId}`}
          thread={thread}
          title={currentTitle}
          projectId={project.id}
          action={resourceAction}
          refresh={() => resourceAction("open", { projectId: project.id, threadId })}
          onClose={() => workspacePanels.selectPanel("")}
        />
      </React.Suspense>
    );
  if (panel === "subtasks")
    return (
      <ExecutionsPane
        key={`${project.id}:${threadId}`}
        {...threadProps}
        action={resourceAction}
        onOpen={(id) =>
          id === thread.parentThreadId ? void open(project.id, id) : showPanel(`agent:${id}`)
        }
      />
    );
  if (panel === "usage") return <ConversationUsage thread={thread} />;
  if (panel === "queue")
    return queue ? (
      <Queue
        queue={queue}
        projectId={project.id}
        threadId={threadId}
        disabled={!projectUserState(project).canAct || pending || thread.desktop?.archived}
        action={action}
      />
    ) : null;
  if (isTerminalTab(panel))
    return (
      <React.Suspense
        fallback={
          <p role="status" className="p-3 text-ui-base text-foreground-subtle">
            {t("common.loading")}
          </p>
        }
      >
        <TerminalPane
          key={`${project.id}:${threadId}:${panel}`}
          {...threadProps}
          terminalId={panel}
          submitting={admitting || !!pending}
          onError={setError}
          onLink={onLink}
        />
      </React.Suspense>
    );
  return null;
}

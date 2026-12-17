import { useReadOnly } from "../PlatformReadContext.js";
import React, { useEffect, useMemo, useState } from "react";
import { TitleTooltip } from "@areal/ui";
import { BugReportDialog } from "../BugReportDialog.js";
import type { RuntimeSnapshotHints } from "../resilience/feedbackLinks.js";
import { Bug, Cloud, Route } from "lucide-react";
import {
  ApplicationRail,
  type ApplicationEntryStatus,
} from "../app-shell/ApplicationNavigation.js";
import { WorkspaceHeader } from "../app-shell/WorkbenchShell.js";
import { Button } from "../components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu.js";
import { stageComposerDraft } from "../composerDraftStorage.js";
import { ProjectFolderIcon, SidePanelIcon, TaskSummaryIcon } from "../homeChromeIcons.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { MoreOptionsIcon } from "../interfaceIcons.js";
import {
  NavBackIcon,
  NavForwardIcon,
  NavSidebarToggleIcon,
  RailBotsIcon,
  RailHomeIcon,
  RailPluginsIcon,
  RailSettingsIcon,
  RailTasksIcon,
} from "../navigationIcons.js";
import { type PlatformServices } from "../services.js";
import { useLabsFeature } from "../settings/labsFeatures.js";
import { useGuardedNavigation } from "../settings/UnsavedChanges.js";
import { projectUserState } from "../state/userStates.js";
import { useBotsRailStatus } from "../state/useBotsRailStatus.js";
import { useTaskWorkspace } from "../state/taskWorkspace.js";
import { useSessionNavigation } from "../state/useSessionNavigation.js";
import { useWorkbenchSurfaces } from "../state/useWorkbenchSurfaces.js";
import { useWorkspaceDocuments } from "../state/useWorkspaceDocuments.js";
import { useWorkspacePanels } from "../state/useWorkspacePanels.js";
import { UpdateIndicator } from "../UpdateIndicator.js";
import { TaskResourcesPopover } from "../views/TaskResourcesPopover.js";
import { WorktreeActions } from "../WorktreeStatus.js";
type Session = ReturnType<typeof useSessionNavigation>;
type Surfaces = ReturnType<typeof useWorkbenchSurfaces>;
type Panels = ReturnType<typeof useWorkspacePanels>;
type Tasks = ReturnType<typeof useTaskWorkspace>["workspace"];
type RailServices = Pick<PlatformServices, "capabilities" | "bots"> &
  React.ComponentProps<typeof UpdateIndicator>["services"];

export function WorkbenchRail({
  expanded = false,
  session,
  surfaces,
  tasks,
  taskSurface,
  services,
  requestNavigation,
  setSidebar,
  showPanel,
}: {
  expanded?: boolean;
  session: Session;
  surfaces: Surfaces;
  tasks: Tasks;
  taskSurface: ReturnType<typeof useTaskWorkspace>["surface"];
  services: RailServices;
  requestNavigation: ReturnType<typeof useGuardedNavigation>;
  setSidebar: (show: boolean) => void;
  showPanel: (name: string) => void;
}) {
  const { t } = useI18n();
  const { project, threadId, summaries, recordWorkspaceLocation } = session;
  const { settingsOpen, pluginsOpen, botsOpen, rememberPluginTask } = surfaces;
  const readOnly = useReadOnly();
  const botsEnabled = useLabsFeature("bots");
  const botsVisible = botsEnabled && (!readOnly || Boolean(services.capabilities?.bots));
  const taskCenterOpen = taskSurface !== null;
  const homeStatus = useMemo<ApplicationEntryStatus>(() => {
    let hasFailed = false;
    let hasWorking = false;
    let hasUnread = false;
    for (const row of summaries ?? []) {
      if (row.archived) continue;
      if (row.attention) return "attention";
      if (row.failed && row.unread) hasFailed = true;
      else if (row.running) hasWorking = true;
      else if (row.unread) hasUnread = true;
    }
    if (hasFailed) return "failed";
    if (hasWorking) return "working";
    if (hasUnread) return "unread";
    return "none";
  }, [summaries]);
  const botsServiceGeneration =
    typeof project?.core?.connectionGeneration === "string"
      ? project.core.connectionGeneration
      : "";
  const botsStatus = useBotsRailStatus({
    bots: services.bots,
    enabled: botsVisible,
    serviceGeneration: botsServiceGeneration,
  });
  const railStatusLabel = (status: ApplicationEntryStatus) =>
    status === "none" ? undefined : t(`common.navigation.railStatus.${status}`);
  return (
    <ApplicationRail
      expanded={expanded}
      activeId={
        settingsOpen
          ? "settings"
          : pluginsOpen
            ? "plugins"
            : botsOpen
              ? "bots"
              : (taskSurface ?? "home")
      }
      items={[
        {
          id: "home",
          label: t("common.navigation.home"),
          status: homeStatus,
          statusLabel: railStatusLabel(homeStatus),
          icon: (
            <RailHomeIcon filled={!pluginsOpen && !botsOpen && !settingsOpen && !taskCenterOpen} />
          ),
          onSelect: () =>
            requestNavigation(() => {
              if (taskCenterOpen)
                recordWorkspaceLocation({ projectId: project?.id ?? "", threadId });
              surfaces.leavePlugins();
              surfaces.leaveBots();
              tasks.close();
              surfaces.leaveSettings();
            }),
        },
        // 暂时隐藏 Inbox 入口（恢复时同时把 InboxIcon 加回 import）
        // { id: "inbox", label: "Inbox", icon: <InboxIcon />, onSelect: () => requestNavigation(() => { surfaces.leaveSettings(); setTaskSurface("inbox"); if (matchMedia("(max-width: 640px)").matches) setSidebar(false); }) },
        {
          id: "tasks",
          label: t("operations.schedules.title"),
          icon: <RailTasksIcon size={expanded ? 16 : undefined} filled={taskCenterOpen} />,
          onSelect: () =>
            requestNavigation(() => {
              surfaces.leavePlugins();
              surfaces.leaveBots();
              surfaces.leaveSettings();
              tasks.openCatalog();
              if (matchMedia("(max-width: 640px)").matches) setSidebar(false);
            }),
        },
        {
          id: "plugins",
          label: t("settings.plugins.title"),
          icon: (
            <RailPluginsIcon className={expanded ? "scale-115" : undefined} filled={pluginsOpen} />
          ),
          onSelect: () =>
            requestNavigation(() => {
              rememberPluginTask();
              surfaces.leaveBots();
              surfaces.leaveSettings();
              tasks.close();
              surfaces.openMarketplace();
              if (matchMedia("(max-width: 640px)").matches) setSidebar(false);
            }),
        },
        {
          id: "bots",
          label: t("bots.title"),
          status: botsStatus,
          statusLabel: railStatusLabel(botsStatus),
          icon: <RailBotsIcon className={expanded ? "scale-115" : undefined} filled={botsOpen} />,
          onSelect: () =>
            requestNavigation(() => {
              surfaces.leavePlugins();
              surfaces.leaveSettings();
              tasks.close();
              surfaces.openBots();
              if (matchMedia("(max-width: 640px)").matches) setSidebar(false);
            }),
        },
      ].filter((item) => {
        if (expanded && item.id === "home") return false;
        if (item.id === "bots") {
          return botsVisible;
        }
        return (
          !readOnly ||
          item.id === "home" ||
          (item.id === "tasks" && services.capabilities?.taskCatalog)
        );
      })}
      footer={
        expanded ? null : (
          <WorkbenchRailFooter services={services} surfaces={surfaces} showPanel={showPanel} />
        )
      }
    />
  );
}

export function WorkbenchRailFooter({
  services,
  surfaces: { settingsOpen, trajectoryAttention },
  showPanel,
  expanded = false,
}: {
  services: RailServices;
  surfaces: Pick<Surfaces, "settingsOpen" | "trajectoryAttention">;
  showPanel: (name: string) => void;
  expanded?: boolean;
}) {
  const { t } = useI18n();
  const readOnly = useReadOnly();
  if (readOnly && !services.capabilities?.settings?.length) return null;
  const update = <UpdateIndicator services={services} />;
  return (
    <>
      {!expanded && update}
      <Button
        variant={expanded ? "ghost" : "ghost-subtle"}
        size={expanded ? undefined : "rail"}
        align={expanded ? "start" : undefined}
        data-kubai-trigger
        active={settingsOpen}
        className={expanded ? "relative min-w-0 flex-1 gap-2" : "relative"}
        aria-label={t("settings.title")}
        title={
          trajectoryAttention ? t("settings.attention") : expanded ? undefined : t("settings.title")
        }
        aria-current={settingsOpen ? "page" : undefined}
        onClick={() => showPanel("settings")}
      >
        <RailSettingsIcon size={expanded ? 16 : undefined} filled={settingsOpen} />
        {expanded && <span className="truncate">{t("settings.title")}</span>}
        {trajectoryAttention && (
          <span
            className={
              expanded
                ? "ml-auto -mr-px flex w-(--icon-size-control) shrink-0 justify-center"
                : "absolute top-1 right-1"
            }
          >
            <span
              data-layout-role="badge-anchor"
              aria-label={t("settings.trajectory.attention")}
              role="img"
              className="block size-2 rounded-full bg-[var(--color-settings-attention-indicator)]"
            />
          </span>
        )}
      </Button>
      {expanded && update}
    </>
  );
}
export function WorkspaceNavigation({
  workspaceHistory,
  taskCenterOpen,
  sidebar,
  setSidebar,
  traverseWorkspaceHistory,
}: {
  workspaceHistory: Session["workspaceHistory"];
  taskCenterOpen: boolean;
  sidebar: boolean;
  setSidebar: (show: boolean) => void;
  traverseWorkspaceHistory: (delta: -1 | 1) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="workspace-navigation">
      <Button
        variant="ghost-subtle"
        size="icon"
        data-kubai-trigger
        data-sidebar-toggle="true"
        aria-label={
          sidebar ? t("common.navigation.collapseSidebar") : t("common.navigation.expandSidebar")
        }
        aria-expanded={sidebar}
        aria-controls="areal-sidebar"
        onClick={() => setSidebar(!sidebar)}
      >
        <NavSidebarToggleIcon />
      </Button>
      <div className="workspace-history-controls">
        <Button
          variant="ghost-subtle"
          size="icon"
          data-kubai-trigger
          aria-label={t("common.navigation.back")}
          title={t("common.navigation.backShortcut")}
          disabled={taskCenterOpen || workspaceHistory.index <= 0}
          onClick={() => traverseWorkspaceHistory(-1)}
        >
          <NavBackIcon size={16} />
        </Button>
        <Button
          variant="ghost-subtle"
          size="icon"
          data-kubai-trigger
          aria-label={t("common.navigation.forward")}
          title={t("common.navigation.forwardShortcut")}
          disabled={taskCenterOpen || workspaceHistory.index >= workspaceHistory.entries.length - 1}
          onClick={() => traverseWorkspaceHistory(1)}
        >
          <NavForwardIcon size={16} />
        </Button>
      </div>
    </div>
  );
}
export function WorkspaceTaskActions({
  session,
  workspacePanels,
  services,
  runtime,
}: {
  session: Session;
  workspacePanels: Panels;
  services: PlatformServices;
  runtime?: RuntimeSnapshotHints;
}) {
  const { t } = useI18n();
  const { project, thread } = session;
  const [bugReportOpen, setBugReportOpen] = useState(false);
  const readOnly = useReadOnly();
  if (readOnly) return null;
  return (
    <>
      <BugReportDialog
        open={bugReportOpen}
        onClose={() => setBugReportOpen(false)}
        services={services}
        runtime={runtime}
      />
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost-subtle"
              size="icon"
              aria-label={t("common.navigation.taskActions")}
            >
              <MoreOptionsIcon size={16} />
            </Button>
          }
        />
        <DropdownMenuContent align="end">
          <DropdownMenuItem onClick={() => setBugReportOpen(true)}>
            <Bug size={16} aria-hidden="true" />
            {t("bugReport.title")}
          </DropdownMenuItem>
          {thread && project && (
            <DropdownMenuItem
              onClick={() => {
                workspacePanels.selectPanel("trajectory");
                workspacePanels.exposePanel();
              }}
            >
              <Route size={16} aria-hidden="true" />
              {t("common.navigation.viewTrajectory")}
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}
export function ConversationHeader({
  session,
  surfaces,
  workspacePanels,
  documents,
  tasks,
  sidebar,
  empty,
  currentTitle,
  mainPane,
  contextReturn,
  onLink,
  showPanel,
  hidePanel,
  rememberPanelTrigger,
  workspaceNavigation,
  taskActions,
}: {
  session: Session;
  surfaces: Surfaces;
  workspacePanels: Panels;
  documents: ReturnType<typeof useWorkspaceDocuments>;
  tasks: Tasks;
  sidebar: boolean;
  empty: boolean;
  currentTitle: string;
  mainPane: React.RefObject<HTMLElement | null>;
  contextReturn: React.RefObject<(() => void) | null>;
  onLink: (url: string) => void;
  showPanel: (name: string) => void;
  hidePanel: () => void;
  rememberPanelTrigger: () => void;
  workspaceNavigation: React.ReactNode;
  taskActions: React.ReactNode;
}) {
  const { t } = useI18n();
  const { project, thread, threadId, resourceAction } = session;
  const { pluginsOpen, settingsOpen } = surfaces;
  const taskCenterOpen = false;
  const readOnly = useReadOnly();
  const { panel, panelTabs } = workspacePanels.view;
  const panelOwner = `${project?.id ?? ""}:${threadId}`;
  const { requestReview: setReviewRequest, openFile } = documents;
  const [persistedSideIds, setPersistedSideIds] = useState<string[]>([]);
  const sideTabCount = panelTabs.filter((tabId) => tabId.startsWith("side:")).length;
  const projectCanAct = project ? projectUserState(project).canAct : false;
  useEffect(() => {
    if (
      !project?.id ||
      !thread?.id ||
      !projectCanAct ||
      thread.parentThreadId ||
      thread.conversation?.kind === "side"
    ) {
      setPersistedSideIds([]);
      return;
    }
    let active = true;
    void resourceAction("side", {
      projectId: project.id,
      operation: "list",
      sourceThreadId: thread.id,
      includeArchived: false,
    })
      .then((page) => {
        if (!active) return;
        const ids = (page?.data ?? [])
          .filter((item) => Boolean(item?.id) && !item?.desktop?.archived)
          .map((item) => item.id);
        setPersistedSideIds(ids);
      })
      .catch(() => {
        if (active) setPersistedSideIds([]);
      });
    return () => {
      active = false;
    };
  }, [
    project?.id,
    projectCanAct,
    project?.core?.connectionGeneration,
    thread?.id,
    thread?.parentThreadId,
    thread?.conversation?.kind,
    sideTabCount,
    resourceAction,
  ]);
  // 统计当前会话下已持久化的未归档侧边聊天与活动标签，侧栏收起时给出克制的角标提示。
  const sideChatIds = new Set<string>(persistedSideIds);
  if (project && thread) {
    for (const candidate of [
      ...Object.values(project.state?.threads ?? {}),
      ...(project.summaries ?? []),
    ]) {
      if (
        candidate?.id &&
        candidate.conversation?.kind === "side" &&
        !candidate.desktop?.archived &&
        (candidate.parentThreadId === thread.id ||
          candidate.conversation?.origin?.sourceThreadId === thread.id)
      ) {
        sideChatIds.add(candidate.id);
      }
    }
    for (const tabId of panelTabs) {
      if (tabId.startsWith("side:")) sideChatIds.add(tabId.slice("side:".length));
    }
  }
  const sideChatCount = sideChatIds.size;
  return (
    <WorkspaceHeader>
      {!sidebar && !settingsOpen && workspaceNavigation}
      {!pluginsOpen && !settingsOpen && !taskCenterOpen && (!empty || (!thread && !!threadId)) && (
        <div className="header-context">
          {thread?.cloud ? (
            <TitleTooltip title={t("resources.cloud")}>
              <span
                className="inline-flex shrink-0 items-center text-foreground-subtle"
                aria-label={t("resources.cloud")}
                data-testid="header-cloud-badge"
              >
                <Cloud className="size-4" aria-hidden="true" />
              </span>
            </TitleTooltip>
          ) : (
            <ProjectFolderIcon />
          )}
          <strong className="header-task">{currentTitle}</strong>
        </div>
      )}
      <div className="header-tools">
        {!readOnly && !pluginsOpen && !settingsOpen && !taskCenterOpen && (
          <>
            {thread && project && !empty ? (
              <TaskResourcesPopover
                fileOpen={session.contextualFileOpen}
                key={panelOwner}
                onLink={onLink}
                onAddSource={() =>
                  mainPane.current?.querySelector<HTMLInputElement>('input[type="file"]')?.click()
                }
                onReadAgents={(restore) => {
                  contextReturn.current = restore;
                  showPanel("subagents");
                }}
                project={project}
                thread={thread}
                action={resourceAction}
                onAddSchedule={() => {
                  stageComposerDraft(
                    {
                      kind: "thread",
                      projectId: project.id,
                      threadId: thread.id,
                    },
                    t("operations.schedules.creationIntent"),
                    true,
                  );
                }}
                onOpenSchedule={(task) => {
                  tasks.revealResource({
                    projectId: project.id,
                    taskId: task.id,
                  });
                }}
                onPanel={(name) => {
                  if (name === "changes")
                    setReviewRequest({ owner: panelOwner, scope: "unstaged" });
                  showPanel(name);
                }}
                onAgent={(id) => showPanel(`agent:${id}`)}
                onFile={openFile}
              />
            ) : (
              project &&
              !thread &&
              !!threadId && (
                /* 加载态保留等宽占位，避免顶栏右移 */
                <Button
                  variant="ghost-subtle"
                  size="icon"
                  type="button"
                  disabled
                  aria-label={t("chat.resources.trigger")}
                >
                  <TaskSummaryIcon />
                </Button>
              )
            )}
            <Button
              variant="ghost-subtle"
              size="icon"
              active={Boolean(panel)}
              className="relative"
              aria-label={t("common.navigation.expandPanel")}
              title={
                !panel && sideChatCount > 0
                  ? t("common.navigation.expandPanelWithSideChats", { count: sideChatCount })
                  : undefined
              }
              aria-pressed={Boolean(panel)}
              disabled={!project}
              onClick={() => {
                if (panel) {
                  hidePanel();
                  return;
                }
                rememberPanelTrigger();
                workspacePanels.restoreLastPanel(panelOwner);
              }}
            >
              <SidePanelIcon />
              {!panel && sideChatCount > 0 && (
                <span
                  aria-hidden="true"
                  data-testid="header-side-chat-indicator"
                  data-side-chat-count={sideChatCount}
                  className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-[var(--color-brand)]"
                />
              )}
            </Button>
            {thread?.worktree && project && (
              <WorktreeActions
                key={`worktree:${panelOwner}`}
                projectId={project.id}
                threadId={thread.id}
                worktree={thread.worktree}
                action={resourceAction}
              />
            )}
            {taskActions}
          </>
        )}
      </div>
    </WorkspaceHeader>
  );
}

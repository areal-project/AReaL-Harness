import {
  useReadOnly,
  useLibraryReadOnly,
  useConversationCreateReadOnly,
} from "../PlatformReadContext.js";
import { EmptyState, observeVisibleAnimation } from "@areal/ui";
import { useI18n } from "../i18n/IntlProvider.js";
import { errorText } from "../errors/errorCopy.js";
import { Input } from "../components/ui/input.js";
import { DndContext, DragOverlay } from "@dnd-kit/core";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  SidebarSectionToggle,
  SidebarWorkspaceHeader,
} from "../app-shell/ApplicationNavigation.js";
import { NavigationSidebar } from "../app-shell/WorkbenchShell.js";
import { Button } from "../components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "../components/ui/dropdown-menu.js";
import { HoverActions } from "../components/ui/hover-actions.js";
import {
  ProjectFolderIcon,
  ProjectNewChatIcon,
  ProjectOpenFolderIcon,
} from "../homeChromeIcons.js";
import { DismissIcon, MoreOptionsIcon, SearchIcon } from "../interfaceIcons.js";
import { NavAddProjectIcon } from "../navigationIcons.js";
import { NewTaskButtonGroup } from "../NewTaskButtonGroup.js";
import type { Data, Snapshot } from "../services.js";
import { useReducedMotion } from "../settings/applicationPreferences.js";
import { SidebarDragSurface, type SidebarDropResolver } from "../sidebarDrag.js";
import type {
  ConversationStageKind,
  ConversationStageToolCategory,
} from "../state/conversationStage.js";
import { formatRelativeTimestamp, useMinuteTick } from "../state/useMinuteTick.js";
import {
  authoritativeThreadGroup,
  sidebarKey,
  useSidebarNavigation,
  type CatalogRow,
  type SidebarNavigationProps,
} from "../state/useSidebarNavigation.js";
import { MemoTaskItem } from "../TaskListItem.js";
import { ProjectMigrationNotice } from "./ProjectMigrationNotice.js";
import { SidebarScope, useSidebarActions, useSidebarContext } from "./SidebarScope.js";
import { useArchiveConfirm } from "../ArchiveConfirm.js";

const EMPTY_ROWS: readonly CatalogRow[] = [];

export const ConversationNavigation = memo(function ConversationNavigation(
  props: SidebarNavigationProps,
) {
  const archive = useArchiveConfirm();
  const model = useSidebarNavigation(props, archive.confirm);
  return (
    <SidebarScope model={model} confirmArchive={archive.confirm}>
      {/* 切到 Bots / 设置等自有侧栏视图时 visible 为 false，必须卸载对话侧栏，不能挂成悬停浮层盖住目标侧栏。 */}
      {props.visible && <SidebarContent onUpgradeHistory={props.onUpgradeHistory} />}
      <SidebarSearch />
      {archive.dialog}
    </SidebarScope>
  );
});

export type SidebarTaskRowProps = {
  ownerId: string;
  threadId: string;
  instanceId?: string;
  title: string;
  isUntitledFallback: boolean;
  nested: boolean;
  active: boolean;
  pinned: boolean;
  projectless: boolean;
  archived: boolean;
  disabled: boolean;
  running: boolean;
  attention: boolean;
  failed: boolean;
  unread: boolean;
  statePending: boolean;
  cloud: boolean;
  worktreeBranch?: string;
  worktreeDirectory?: string;
  worktreeState?: string;
  stageKind: ConversationStageKind;
  stageStepDone?: number;
  stageStepTotal?: number;
  stageToolCategory?: ConversationStageToolCategory;
  stageErrorCode?: string;
  metaText?: string;
  locale: string;
  groupKey: string;
  rank: number;
  sortIsManual: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  moveUpBefore: string | null;
  moveDownBefore: string | null;
  moveUpExpandTo?: number;
  moveDownExpandTo?: number;
  dragDisabled: boolean;
  dropPosition?: string;
};

export const SidebarTaskRow = memo(function SidebarTaskRow({
  ownerId,
  threadId,
  instanceId,
  title,
  isUntitledFallback,
  nested,
  active,
  pinned,
  projectless,
  archived,
  disabled,
  running,
  attention,
  failed,
  unread,
  statePending,
  cloud,
  worktreeBranch,
  worktreeDirectory,
  worktreeState,
  stageKind,
  stageStepDone,
  stageStepTotal,
  stageToolCategory,
  stageErrorCode,
  metaText,
  groupKey,
  sortIsManual,
  canMoveUp,
  canMoveDown,
  moveUpBefore,
  moveDownBefore,
  moveUpExpandTo,
  moveDownExpandTo,
  dragDisabled,
  dropPosition,
}: SidebarTaskRowProps) {
  const actions = useSidebarActions();
  const { t } = useI18n();

  const onSelect = useCallback(() => {
    actions.selectThread(ownerId, threadId);
  }, [actions, ownerId, threadId]);

  const onRename = useCallback(() => {
    actions.renameThread(
      ownerId,
      threadId,
      isUntitledFallback ? t("common.navigation.newConversation") : title,
    );
  }, [actions, ownerId, threadId, isUntitledFallback, title, t]);

  const onPin = useCallback(() => {
    actions.togglePinThread(ownerId, threadId, pinned);
  }, [actions, ownerId, threadId, pinned]);

  const onArchive = useCallback(() => {
    actions.archiveThread(ownerId, threadId);
  }, [actions, ownerId, threadId]);

  const onUnarchive = useCallback(() => {
    actions.unarchiveThread(ownerId, threadId);
  }, [actions, ownerId, threadId]);

  const onToggleRead = useCallback(() => {
    actions.toggleReadThread(ownerId, threadId, unread);
  }, [actions, ownerId, threadId, unread]);

  const onMoveUp = useCallback(() => {
    actions.moveThread(ownerId, threadId, moveUpBefore, moveUpExpandTo);
  }, [actions, ownerId, threadId, moveUpBefore, moveUpExpandTo]);

  const onMoveDown = useCallback(() => {
    actions.moveThread(ownerId, threadId, moveDownBefore, moveDownExpandTo);
  }, [actions, ownerId, threadId, moveDownBefore, moveDownExpandTo]);

  const onResolveDrop = useCallback<SidebarDropResolver>(
    (source, edge) =>
      actions.resolveThreadDrop(ownerId, threadId, pinned, projectless, source, edge),
    [actions, ownerId, threadId, pinned, projectless],
  );

  return (
    <MemoTaskItem
      id={threadId}
      ownerId={ownerId}
      instanceId={instanceId}
      nested={nested}
      title={title}
      isUntitledFallback={isUntitledFallback}
      worktreeBranch={worktreeBranch}
      worktreeDirectory={worktreeDirectory}
      worktreeState={worktreeState}
      stageKind={stageKind}
      stageStepDone={stageStepDone}
      stageStepTotal={stageStepTotal}
      stageToolCategory={stageToolCategory}
      stageErrorCode={stageErrorCode}
      metaText={metaText}
      cloud={cloud}
      active={active}
      pinned={pinned}
      running={running}
      attention={attention}
      failed={failed}
      unread={unread}
      statePending={statePending}
      archived={archived}
      disabled={disabled}
      dragGroup={groupKey}
      dragDisabled={dragDisabled}
      dropTargetId={`thread:${ownerId}:${threadId}`}
      dropPosition={dropPosition}
      onResolveDrop={onResolveDrop}
      onSelect={onSelect}
      onRename={onRename}
      onPin={onPin}
      onArchive={onArchive}
      onUnarchive={onUnarchive}
      onToggleRead={onToggleRead}
      onMoveUp={onMoveUp}
      onMoveDown={onMoveDown}
      canMoveUp={sortIsManual && canMoveUp}
      canMoveDown={sortIsManual && canMoveDown}
    />
  );
});

const isExemptPaginationRow = (row: CatalogRow) =>
  Boolean(row.attention || row.running || row.failed);

export function selectDisplayedRows(fullRows: readonly CatalogRow[], limit: number | undefined) {
  if (limit === undefined) {
    return {
      entries: fullRows.map((row, fullIndex) => ({ row, fullIndex })),
      hiddenCount: 0,
    };
  }
  const entries: Array<{ row: CatalogRow; fullIndex: number }> = [];
  for (let fullIndex = 0; fullIndex < fullRows.length; fullIndex += 1) {
    const row = fullRows[fullIndex];
    if (fullIndex < limit || isExemptPaginationRow(row)) {
      entries.push({ row, fullIndex });
    }
  }
  return {
    entries,
    hiddenCount: fullRows.length - entries.length,
  };
}

/**
 * 基于未分页视觉列表位置 `fullIndex` 计算单步上/下移的 `before` 目标与可见条数扩展量（Round 3 N6）。
 */
export function computeVisualMoveTargets(
  rows: readonly CatalogRow[],
  fullIndex: number,
  limit: number | undefined,
) {
  const moveUpBefore = fullIndex > 0 ? sidebarKey(rows[fullIndex - 1]) : null;
  const moveDownBefore = fullIndex + 2 < rows.length ? sidebarKey(rows[fullIndex + 2]) : null;
  const moveUpExpandTo =
    limit !== undefined && fullIndex > 0 && (fullIndex >= limit || fullIndex - 1 >= limit)
      ? Math.max(limit, Math.max(fullIndex, fullIndex - 1) + 1)
      : undefined;
  const moveDownExpandTo =
    limit !== undefined &&
    fullIndex + 1 < rows.length &&
    (fullIndex >= limit || fullIndex + 1 >= limit)
      ? Math.max(limit, Math.max(fullIndex, fullIndex + 1) + 1)
      : undefined;
  return { moveUpBefore, moveDownBefore, moveUpExpandTo, moveDownExpandTo };
}

function renderTaskRows(
  rows: readonly CatalogRow[],
  options: {
    library: NonNullable<Snapshot["library"]>;
    sortIsManual: boolean;
    projectId: string | undefined;
    threadId: string;
    locale: string;
    minuteTick: number;
    search: string;
    dragBusy: boolean;
    over: { key: string; position: string } | null;
    limit?: number;
  },
) {
  const {
    library,
    sortIsManual,
    projectId,
    threadId,
    locale,
    minuteTick,
    search,
    dragBusy,
    over,
    limit,
  } = options;
  const { entries } = selectDisplayedRows(rows, limit);
  return entries.map(({ row, fullIndex }) => {
    const ownerId = row.owner.id as string;
    const rowThreadId = row.summary.id as string;
    const key = `${ownerId}:${rowThreadId}`;
    const dropKey = `thread:${key}`;
    const pending = Boolean(
      row.owner.pending?.some((entry: Data) => entry.params?.threadId === rowThreadId),
    );
    const worktree = row.summary.worktree as
      | { branch?: string; directory?: string; state?: string }
      | undefined;
    const { moveUpBefore, moveDownBefore, moveUpExpandTo, moveDownExpandTo } =
      computeVisualMoveTargets(rows, fullIndex, limit);
    const dragGroup = authoritativeThreadGroup(
      ownerId,
      rowThreadId,
      row.pinned,
      Boolean(row.owner.projectless),
      library,
    );
    const metaText = formatRelativeTimestamp(row.updatedAt, minuteTick, locale) || undefined;
    return (
      <SidebarTaskRow
        key={key}
        ownerId={ownerId}
        threadId={rowThreadId}
        title={row.title}
        isUntitledFallback={Boolean(row.isUntitledFallback)}
        nested={!row.pinned}
        active={projectId === ownerId && threadId === rowThreadId}
        pinned={row.pinned}
        projectless={Boolean(row.owner.projectless)}
        archived={Boolean(row.archived)}
        disabled={pending}
        running={row.running}
        attention={row.attention}
        failed={Boolean(row.failed)}
        unread={row.unread}
        statePending={row.statePending}
        cloud={Boolean(row.summary.cloud)}
        worktreeBranch={worktree?.branch}
        worktreeDirectory={worktree?.directory}
        worktreeState={worktree?.state}
        stageKind={row.stageKind ?? "none"}
        stageStepDone={row.stageStepDone}
        stageStepTotal={row.stageStepTotal}
        stageToolCategory={row.stageToolCategory}
        stageErrorCode={row.stageErrorCode}
        metaText={metaText}
        locale={locale}
        groupKey={dragGroup}
        rank={fullIndex}
        sortIsManual={sortIsManual}
        canMoveUp={fullIndex > 0}
        canMoveDown={fullIndex + 1 < rows.length}
        moveUpBefore={moveUpBefore}
        moveDownBefore={moveDownBefore}
        moveUpExpandTo={moveUpExpandTo}
        moveDownExpandTo={moveDownExpandTo}
        dragDisabled={dragBusy || pending || !!search}
        dropPosition={over?.key === dropKey ? over.position : undefined}
      />
    );
  });
}

const SidebarProjectGroup = memo(function SidebarProjectGroup({
  owner,
  minuteTick,
}: {
  owner: Data;
  minuteTick: number;
}) {
  const conversationCreateReadOnly = useConversationCreateReadOnly();
  const libraryReadOnly = useLibraryReadOnly();
  const reducedMotion = useReducedMotion();
  const { intl, t, locale } = useI18n();
  const activeLocale = intl.locale || locale;
  const {
    services,
    setError,
    library,
    projects,
    projectId,
    threadId,
    taskCenterOpen,
    collapsedProjects,
    setCollapsedProjects,
    search,
    archived,
    newTask,
    sortMode,
    sortedGroups,
    organize,
    sidebarDrag,
    projectPlacement,
    placementKey,
    dropRequest,
    startRename,
    projectVisibleCounts,
    setProjectVisibleCounts,
  } = useSidebarContext();
  const rows = sortedGroups.get(owner.id) ?? EMPTY_ROWS;
  const collapsed = collapsedProjects[owner.id] ?? false;
  const visibleCount = projectVisibleCounts[owner.id] ?? 5;
  const projectDisplayName = library.projects?.[owner.id]?.title || owner.root.split("/").pop();
  const sortIsManual = sortMode("Projects") === "manual";
  const rollup = useMemo(() => {
    if (archived || !collapsed) return null;
    let needsYouCount = 0;
    let workingCount = 0;
    let failedCount = 0;
    for (const row of rows) {
      if (row.archived || row.pinned) continue;
      if (row.attention) needsYouCount += 1;
      else if (row.running) workingCount += 1;
      else if (row.failed) failedCount += 1;
    }
    if (needsYouCount === 0 && workingCount === 0 && failedCount === 0) return null;
    return { needsYouCount, workingCount, failedCount };
  }, [archived, collapsed, rows]);
  const rollupAriaLabel = useMemo(() => {
    if (!rollup) return undefined;
    const parts: string[] = [];
    if (rollup.needsYouCount > 0) {
      parts.push(t("common.navigation.rollup.needsYou", { count: rollup.needsYouCount }));
    }
    if (rollup.workingCount > 0) {
      parts.push(t("common.navigation.rollup.working", { count: rollup.workingCount }));
    }
    if (rollup.failedCount > 0) {
      parts.push(t("common.navigation.rollup.failed", { count: rollup.failedCount }));
    }
    return parts.join(activeLocale.startsWith("zh") ? "、" : ", ");
  }, [rollup, activeLocale, t]);
  const { hiddenCount } = useMemo(
    () => (collapsed ? { hiddenCount: 0 } : selectDisplayedRows(rows, visibleCount)),
    [collapsed, rows, visibleCount],
  );
  return (
    <section className="project-group" key={owner.id} data-sidebar-project={owner.id}>
      <SidebarDragSurface
        className="project-row group/project"
        {...sidebarDrag.source(
          {
            type: "project",
            id: owner.id,
            group: placementKey(projectPlacement(owner.id)),
          },
          !!search,
        )}
        {...sidebarDrag.target(`project:${owner.id}`, (source, edge) =>
          source.type === "thread"
            ? dropRequest(source, { type: "project", id: owner.id }, edge)
            : source.type === "project"
              ? dropRequest(source, projectPlacement(owner.id), edge, owner.id)
              : null,
        )}
      >
        <Button
          variant="row"
          size="sm"
          align="start"
          className="h-full min-w-0 flex-1 gap-2"
          aria-current={!taskCenterOpen && projectId === owner.id && !threadId ? "page" : undefined}
          aria-expanded={!collapsed}
          aria-controls={`project-threads-${owner.id}`}
          onClick={() => {
            setCollapsedProjects((current) => ({
              ...current,
              [owner.id]: !current[owner.id],
            }));
            setProjectVisibleCounts((current) => ({ ...current, [owner.id]: 5 }));
          }}
        >
          {collapsed ? (
            <ProjectFolderIcon className="size-4" />
          ) : (
            <ProjectOpenFolderIcon className="size-4" />
          )}
          <span className="min-w-0 flex-1 truncate">{projectDisplayName}</span>
        </Button>
        {rollup && (
          <span
            className="project-row-rollup"
            data-testid={`project-rollup-${owner.id}`}
            aria-label={rollupAriaLabel}
          >
            {rollup.needsYouCount > 0 && (
              <span className="project-row-rollup-item">
                <span
                  ref={observeVisibleAnimation}
                  data-status="needsYou"
                  className={
                    reducedMotion
                      ? "project-row-rollup-dot"
                      : "project-row-rollup-dot areal-visible-pulse"
                  }
                  aria-hidden="true"
                />
                <span>{rollup.needsYouCount}</span>
              </span>
            )}
            {rollup.workingCount > 0 && (
              <span className="project-row-rollup-item">
                <svg
                  ref={observeVisibleAnimation}
                  viewBox="0 0 16 16"
                  fill="none"
                  aria-hidden="true"
                  className={
                    reducedMotion
                      ? "project-row-rollup-arc"
                      : "project-row-rollup-arc areal-visible-spin"
                  }
                >
                  <path
                    d="M 8 2 A 6 6 0 1 1 2 8"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                  />
                </svg>
                <span>{rollup.workingCount}</span>
              </span>
            )}
            {rollup.failedCount > 0 && (
              <span className="project-row-rollup-item">
                <span data-status="failed" className="project-row-rollup-dot" aria-hidden="true" />
                <span>{rollup.failedCount}</span>
              </span>
            )}
          </span>
        )}
        {!libraryReadOnly && (
          <HoverActions className="absolute right-[calc(var(--spacing-inline)/2)] top-1/2 -translate-y-1/2 z-10 gap-2">
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost-subtle"
                    size="icon-xs"
                    className="shrink-0"
                    aria-label={t("common.navigation.projectActions", {
                      project: projectDisplayName,
                    })}
                  >
                    <MoreOptionsIcon className="size-3.5" />
                  </Button>
                }
              />
              <DropdownMenuContent>
                <DropdownMenuItem
                  onClick={() =>
                    startRename(
                      { operation: "renameProject", projectId: owner.id },
                      projectDisplayName,
                    )
                  }
                >
                  {t("common.navigation.rename")}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!services.fileOpen}
                  onClick={() =>
                    void services
                      .fileOpen?.({
                        operation: "open",
                        projectId: owner.id,
                        path: ".",
                      })
                      .catch((cause) => setError(errorText(t, cause)))
                  }
                >
                  {t("common.navigation.openDefault")}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!services.fileOpen}
                  onClick={() =>
                    void services
                      .fileOpen?.({
                        operation: "reveal",
                        projectId: owner.id,
                        path: ".",
                      })
                      .catch((cause) => setError(errorText(t, cause)))
                  }
                >
                  {t("common.navigation.reveal")}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() =>
                    void organize({
                      operation: "pinProject",
                      projectId: owner.id,
                      pinned: !library.projects?.[owner.id]?.pinned,
                    })
                  }
                >
                  {library.projects?.[owner.id]?.pinned
                    ? t("common.navigation.unpinProject")
                    : t("common.navigation.pinProject")}
                </DropdownMenuItem>
                {(
                  [
                    [-1, "common.navigation.moveUp"],
                    [1, "common.navigation.moveDown"],
                  ] as const
                ).map(([direction, label]) => {
                  const siblings = projects.filter(
                    (candidate) =>
                      !!library.projects?.[candidate.id]?.pinned ===
                      !!library.projects?.[owner.id]?.pinned,
                  );
                  const index = siblings.findIndex((candidate) => candidate.id === owner.id);
                  return (
                    <DropdownMenuItem
                      key={label}
                      disabled={
                        (library.projects?.[owner.id]?.pinned && sortMode("Pinned") !== "manual") ||
                        index + direction < 0 ||
                        index + direction >= siblings.length
                      }
                      onClick={() =>
                        void organize({
                          operation: "orderProject",
                          projectId: owner.id,
                          before:
                            direction < 0
                              ? siblings[index - 1].id
                              : (siblings[index + 2]?.id ?? null),
                        })
                      }
                    >
                      {t(label)}
                    </DropdownMenuItem>
                  );
                })}
                <DropdownMenuItem
                  onClick={() =>
                    void organize({ operation: "hideProject", projectId: owner.id, hidden: true })
                  }
                >
                  {t("common.navigation.hideProject")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            {!conversationCreateReadOnly && (
              <Button
                variant="ghost-subtle"
                size="icon-xs"
                type="button"
                className="shrink-0"
                aria-label={t("common.navigation.newProjectChat", {
                  project: projectDisplayName,
                })}
                title={t("common.navigation.newProjectChat", {
                  project: projectDisplayName,
                })}
                onClick={() => newTask(owner.id)}
              >
                <ProjectNewChatIcon className="size-3.5" />
              </Button>
            )}
          </HoverActions>
        )}
      </SidebarDragSurface>
      <ProjectMigrationNotice project={owner} />
      <div id={`project-threads-${owner.id}`} hidden={collapsed}>
        {!collapsed && (
          <>
            {rows.length > 0 ? (
              <ul>
                {renderTaskRows(rows, {
                  library,
                  sortIsManual,
                  projectId,
                  threadId,
                  locale: activeLocale,
                  minuteTick,
                  search,
                  dragBusy: sidebarDrag.busy,
                  over: sidebarDrag.over,
                  limit: visibleCount,
                })}
              </ul>
            ) : (
              !archived && (
                <div className="sidebar-project-empty" data-testid={`project-empty-${owner.id}`}>
                  <span>{t("common.navigation.noProjectConversations")}</span>
                  {!conversationCreateReadOnly && (
                    <Button
                      variant="ghost-subtle"
                      size="xs"
                      type="button"
                      onClick={() => newTask(owner.id)}
                    >
                      {t("common.navigation.newConversationAction")}
                    </Button>
                  )}
                </div>
              )
            )}
            {hiddenCount > 0 && (
              <Button
                variant="ghost-subtle"
                size="sm"
                align="start"
                type="button"
                className="w-full gap-2"
                onClick={() =>
                  setProjectVisibleCounts((current) => ({
                    ...current,
                    [owner.id]: (current[owner.id] ?? 5) + 5,
                  }))
                }
              >
                {/* 占位对齐上方会话行的 16px 状态图标列，使“显示更多”与会话标题左对齐。 */}
                <span className="size-4 shrink-0" aria-hidden="true" />
                <span>{t("common.navigation.showMore")}</span>
              </Button>
            )}
          </>
        )}
      </div>
    </section>
  );
});

function SidebarContent({ onUpgradeHistory }: { onUpgradeHistory?: () => void }) {
  const readOnly = useReadOnly();
  const conversationCreateReadOnly = useConversationCreateReadOnly();
  const libraryReadOnly = useLibraryReadOnly();
  const { intl, locale } = useI18n();
  const activeLocale = intl.locale || locale;
  const minuteTick = useMinuteTick();
  const {
    library,
    projects,
    hiddenProjects,
    hasAnyUnknownCatalog,
    projectId,
    threadId,
    taskCenterOpen,
    pluginsOpen,
    sidebar,
    sidebarWidth,
    setSidebarWidth,
    collapsedProjects,
    toggleSidebarGroup,
    workspaceNavigation,
    applicationRail,
    search,
    archived,
    setSearchOpen,
    toggleArchive,
    t,
    requestNavigation,
    choose,
    newTask,
    sortMode,
    sortedGroups,
    organize,
    restoreHiddenProject,
    sidebarDrag,
    dropRequest,
    visibleRows,
    pinnedProjects,
    dragSource,
    dragTitle,
  } = useSidebarContext();
  const pinnedRows = sortedGroups.get("pinned") ?? EMPTY_ROWS;
  const chatRows = sortedGroups.get("chats") ?? EMPTY_ROWS;
  const pinnedCollapsed = !!collapsedProjects["sidebar:pinned"];
  const projectsCollapsed = !!collapsedProjects["sidebar:projects"];
  const chatsCollapsed = !!collapsedProjects["sidebar:chats"];
  const visibleProjectList = projects.filter(
    (owner) => !owner.projectless && !library.projects?.[owner.id]?.pinned,
  );
  const hasNonProjectlessProject = projects.some((owner) => !owner.projectless);
  const showArchivedEmpty = archived && visibleRows.length === 0;

  return (
    <NavigationSidebar
      id="areal-sidebar"
      data-testid="areal-sidebar"
      data-collapsed={pluginsOpen || !sidebar}
      railOnly={taskCenterOpen || pluginsOpen || !sidebar}
      width={sidebarWidth}
      onWidthChange={setSidebarWidth}
      chrome={workspaceNavigation}
      rail={applicationRail}
      footer={null}
    >
      <>
        <SidebarWorkspaceHeader title="AReaL Harness" onSearch={() => setSearchOpen(true)} />
        {!conversationCreateReadOnly && (
          <div className="sidebar-tools">
            <NewTaskButtonGroup onCreateTask={() => void newTask()} />
          </div>
        )}
        <DndContext {...sidebarDrag.context}>
          <div className="sidebar-scroll">
            {(pinnedRows.length > 0 ||
              pinnedProjects.length > 0 ||
              (sidebarDrag.active && sidebarDrag.active.type !== "section")) && (
              <section className="project-group" data-sidebar-pinned>
                <SidebarDragSurface
                  className="section-heading"
                  data-sidebar-drop-zone="pinned"
                  {...sidebarDrag.target("pinned", (source, edge) =>
                    dropRequest(source, { type: "pinned" }, edge),
                  )}
                >
                  <SidebarSectionToggle
                    label={t("common.navigation.pinned")}
                    ariaLabel={t("common.navigation.pinnedSection")}
                    controls="sidebar-pinned"
                    expanded={!pinnedCollapsed}
                    onToggle={() => toggleSidebarGroup("sidebar:pinned")}
                  />
                </SidebarDragSurface>
                <div id="sidebar-pinned" hidden={pinnedCollapsed}>
                  {!pinnedCollapsed && (
                    <>
                      {/* 置顶会话排在置顶项目之前，避免紧贴折叠项目正下方时被误看成该项目的子会话。 */}
                      {pinnedRows.length > 0 && (
                        <ul
                          className={
                            pinnedProjects.length > 0 ? "sidebar-pinned-threads" : undefined
                          }
                          data-sidebar-pinned-threads
                        >
                          {renderTaskRows(pinnedRows, {
                            library,
                            sortIsManual: sortMode("Pinned") === "manual",
                            projectId,
                            threadId,
                            locale: activeLocale,
                            minuteTick,
                            search,
                            dragBusy: sidebarDrag.busy,
                            over: sidebarDrag.over,
                          })}
                        </ul>
                      )}
                      {pinnedProjects.map((owner) => (
                        <SidebarProjectGroup key={owner.id} owner={owner} minuteTick={minuteTick} />
                      ))}
                    </>
                  )}
                </div>
              </section>
            )}
            <section className="project-group" data-sidebar-projects>
              <SidebarDragSurface
                className="section-heading"
                data-sidebar-drop-zone="projects"
                {...sidebarDrag.target("projects", (source, edge) =>
                  dropRequest(source, { type: "projects" }, edge),
                )}
              >
                <SidebarSectionToggle
                  label={archived ? t("common.navigation.archived") : t("worktree.project")}
                  ariaLabel={t("common.navigation.projectSection")}
                  controls="sidebar-projects"
                  expanded={!projectsCollapsed}
                  onToggle={() => toggleSidebarGroup("sidebar:projects")}
                />
                {archived && (
                  <Button
                    type="button"
                    variant="ghost-subtle"
                    size="xs"
                    data-testid="sidebar-exit-archive"
                    onClick={toggleArchive}
                  >
                    {t("common.navigation.backToActive")}
                  </Button>
                )}
                {!archived && !libraryReadOnly && !readOnly && (
                  <Button
                    type="button"
                    variant="ghost-subtle"
                    size="icon-sm"
                    data-kubai-trigger
                    aria-label={t("settings.openProject")}
                    title={t("settings.openProject")}
                    onClick={() => void requestNavigation(() => void choose())}
                  >
                    <NavAddProjectIcon className="size-3.5" />
                  </Button>
                )}
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        variant="ghost-subtle"
                        size="icon-sm"
                        aria-label={t("common.navigation.organize")}
                      >
                        <MoreOptionsIcon className="size-3.5" />
                      </Button>
                    }
                  />
                  <DropdownMenuContent>
                    {!libraryReadOnly && (
                      <>
                        {!readOnly && (
                          <>
                            <DropdownMenuItem
                              onClick={() => void requestNavigation(() => void choose())}
                            >
                              {t("chat.newProject")}
                            </DropdownMenuItem>
                            <DropdownMenuSeparator />
                          </>
                        )}
                        {(
                          [
                            ["Chats", "common.navigation.sortChats"],
                            ["Projects", "common.navigation.sortProjects"],
                            ["Pinned", "common.navigation.sortPinned"],
                          ] as const
                        ).map(([area, labelKey]) => (
                          <DropdownMenuSub key={area}>
                            <DropdownMenuSubTrigger>{t(labelKey)}</DropdownMenuSubTrigger>
                            <DropdownMenuSubContent>
                              <DropdownMenuRadioGroup
                                value={sortMode(area)}
                                onValueChange={(value) =>
                                  void organize({
                                    operation: "settings",
                                    key: `sidebarSort${area}`,
                                    value,
                                    order: visibleRows.map(sidebarKey),
                                  })
                                }
                              >
                                {(
                                  [
                                    ["updated_at", "common.navigation.sortUpdatedAt"],
                                    ["priority", "common.navigation.sortPriority"],
                                    ["manual", "common.navigation.sortManual"],
                                  ] as const
                                ).map(([value, titleKey]) => (
                                  <DropdownMenuRadioItem key={value} value={value}>
                                    {t(titleKey)}
                                  </DropdownMenuRadioItem>
                                ))}
                              </DropdownMenuRadioGroup>
                            </DropdownMenuSubContent>
                          </DropdownMenuSub>
                        ))}
                        {hiddenProjects.length > 0 && (
                          <DropdownMenuSub>
                            <DropdownMenuSubTrigger data-testid="sidebar-hidden-projects-trigger">
                              {t("common.navigation.hiddenProjects", {
                                count: hiddenProjects.length,
                              })}
                            </DropdownMenuSubTrigger>
                            <DropdownMenuSubContent>
                              {hiddenProjects.map((project) => {
                                const projectName =
                                  library.projects?.[project.id]?.title ||
                                  project.root.split("/").pop() ||
                                  project.id;
                                return (
                                  <DropdownMenuItem
                                    key={project.id}
                                    onClick={() =>
                                      void restoreHiddenProject(project.id, projectName)
                                    }
                                  >
                                    {projectName}
                                  </DropdownMenuItem>
                                );
                              })}
                            </DropdownMenuSubContent>
                          </DropdownMenuSub>
                        )}
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          onClick={() => void organize({ operation: "markAllRead" })}
                        >
                          {t("common.navigation.markAllRead")}
                        </DropdownMenuItem>
                      </>
                    )}
                    {!libraryReadOnly && <DropdownMenuSeparator />}
                    <DropdownMenuItem
                      data-testid="sidebar-toggle-archive-item"
                      onClick={toggleArchive}
                    >
                      {archived
                        ? t("common.navigation.backToActive")
                        : t("common.navigation.viewArchive")}
                    </DropdownMenuItem>
                    {onUpgradeHistory && (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem onClick={onUpgradeHistory}>
                          {t("upgrade.history")}
                        </DropdownMenuItem>
                      </>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              </SidebarDragSurface>
              <div id="sidebar-projects" hidden={projectsCollapsed}>
                {!projectsCollapsed && (
                  <>
                    {showArchivedEmpty ? (
                      hasAnyUnknownCatalog ? (
                        <div
                          className="sidebar-archived-notice"
                          data-testid="sidebar-archived-unloaded"
                        >
                          <p>{t("common.navigation.archivedUnloaded")}</p>
                          <Button variant="outline" size="xs" type="button" onClick={toggleArchive}>
                            {t("common.navigation.backToActive")}
                          </Button>
                        </div>
                      ) : (
                        <EmptyState
                          size="compact"
                          data-testid="sidebar-archived-empty"
                          title={t("common.navigation.archivedEmpty")}
                          action={
                            <Button
                              variant="outline"
                              size="xs"
                              type="button"
                              onClick={toggleArchive}
                            >
                              {t("common.navigation.backToActive")}
                            </Button>
                          }
                        />
                      )
                    ) : (
                      <>
                        {visibleProjectList.map((owner) => (
                          <SidebarProjectGroup
                            key={owner.id}
                            owner={owner}
                            minuteTick={minuteTick}
                          />
                        ))}
                        {!archived && !hasNonProjectlessProject && (
                          <p className="empty-tasks" data-testid="sidebar-empty-projects">
                            {t("common.navigation.openProject")}
                          </p>
                        )}
                      </>
                    )}
                  </>
                )}
              </div>
            </section>
            {chatRows.length > 0 && (
              <section className="project-group" data-sidebar-chats>
                <SidebarDragSurface
                  className="section-heading"
                  data-sidebar-drop-zone="chats"
                  {...sidebarDrag.target("chats", (source, edge) =>
                    source.type === "thread"
                      ? dropRequest(source, { type: "projects" }, edge)
                      : null,
                  )}
                >
                  <SidebarSectionToggle
                    label={t("common.navigation.tasks")}
                    ariaLabel={t("common.navigation.taskSection")}
                    controls="sidebar-chats"
                    expanded={!chatsCollapsed}
                    onToggle={() => toggleSidebarGroup("sidebar:chats")}
                  />
                </SidebarDragSurface>
                <div id="sidebar-chats" hidden={chatsCollapsed}>
                  {!chatsCollapsed && (
                    <ul>
                      {renderTaskRows(chatRows, {
                        library,
                        sortIsManual: sortMode("Chats") === "manual",
                        projectId,
                        threadId,
                        locale: activeLocale,
                        minuteTick,
                        search,
                        dragBusy: sidebarDrag.busy,
                        over: sidebarDrag.over,
                      })}
                    </ul>
                  )}
                </div>
              </section>
            )}
          </div>
          <DragOverlay dropAnimation={null}>
            {dragSource && <div className="sidebar-drag-preview">{dragTitle}</div>}
          </DragOverlay>
        </DndContext>
      </>
    </NavigationSidebar>
  );
}

function SidebarSearch() {
  const { t } = useI18n();
  const { searchOpen, setSearchOpen, open, summaries, library, archived } = useSidebarContext();
  // 搜索词独立留在弹框本地状态，避免输入时触发表层侧栏重渲染或影响拖拽。
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const optionRefs = useRef<Array<HTMLElement | null>>([]);

  useEffect(() => {
    if (!searchOpen) {
      setQuery("");
      setActiveIndex(0);
    }
  }, [searchOpen]);

  const results = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const fallbackTitle = t("common.navigation.newConversation");
    return [...summaries]
      .filter((row) => !!row.archived === archived)
      .sort(
        (a, b) =>
          b.updatedAt - a.updatedAt ||
          a.activityRank - b.activityRank ||
          (b.summary.createdAt ?? 0) - (a.summary.createdAt ?? 0) ||
          a.summary.id.localeCompare(b.summary.id),
      )
      .map((row) => {
        const displayTitle = row.isUntitledFallback ? fallbackTitle : row.title;
        const projectTitle =
          library.projects?.[row.owner.id]?.title || row.owner.root.split("/").pop() || "";
        return { row, displayTitle, projectTitle };
      })
      .filter(({ row, displayTitle, projectTitle }) => {
        if (!needle) return true;
        return `${displayTitle} ${projectTitle} ${row.owner.root}`.toLowerCase().includes(needle);
      });
  }, [summaries, archived, query, library.projects, t]);

  const clampedIndex = results.length === 0 ? -1 : Math.min(activeIndex, results.length - 1);

  useEffect(() => {
    if (searchOpen && clampedIndex >= 0) {
      optionRefs.current[clampedIndex]?.scrollIntoView?.({ block: "nearest" });
    }
  }, [searchOpen, clampedIndex]);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setQuery("");
    setActiveIndex(0);
  }, [setSearchOpen]);

  const selectResult = useCallback(
    (entry: (typeof results)[number]) => {
      closeSearch();
      void open(entry.row.owner.id, entry.row.summary.id);
    },
    [closeSearch, open],
  );

  const activeOptionId = clampedIndex >= 0 ? `sidebar-search-option-${clampedIndex}` : undefined;

  return (
    <>
      {searchOpen && (
        <div
          role="presentation"
          className="dialog-backdrop search-backdrop"
          onClick={closeSearch}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              closeSearch();
            }
          }}
        >
          <section
            role="dialog"
            aria-modal="true"
            aria-label={t("common.navigation.searchTasks")}
            className="search-dialog"
            onClick={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                closeSearch();
              }
            }}
          >
            <div className="search">
              <SearchIcon size={18} />
              <Input
                unstyled
                autoFocus
                role="combobox"
                aria-expanded={results.length > 0}
                aria-controls="sidebar-search-listbox"
                aria-activedescendant={activeOptionId}
                aria-autocomplete="list"
                aria-label={t("common.navigation.searchTasks")}
                placeholder={t("common.navigation.searchTasks")}
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setActiveIndex(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    if (results.length > 0) {
                      setActiveIndex((index) => (index + 1) % results.length);
                    }
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    if (results.length > 0) {
                      setActiveIndex((index) => (index - 1 + results.length) % results.length);
                    }
                  } else if (e.key === "Home") {
                    e.preventDefault();
                    if (results.length > 0) setActiveIndex(0);
                  } else if (e.key === "End") {
                    e.preventDefault();
                    if (results.length > 0) setActiveIndex(results.length - 1);
                  } else if (e.key === "Enter") {
                    if (clampedIndex >= 0 && results[clampedIndex]) {
                      e.preventDefault();
                      selectResult(results[clampedIndex]);
                    }
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    e.stopPropagation();
                    closeSearch();
                  }
                }}
              />
              <Button
                variant="ghost-subtle"
                size="icon"
                aria-label={t("common.navigation.closeSearch")}
                onClick={closeSearch}
              >
                <DismissIcon size={14} />
              </Button>
            </div>
            <div
              id="sidebar-search-listbox"
              role="listbox"
              aria-label={t("common.navigation.searchTasks")}
              className="search-results"
            >
              {results.length ? (
                results.map((entry, index) => {
                  const isActive = index === clampedIndex;
                  return (
                    <Button
                      ref={(node) => {
                        optionRefs.current[index] = node;
                      }}
                      id={`sidebar-search-option-${index}`}
                      role="option"
                      aria-selected={isActive}
                      data-search-active={isActive ? "true" : undefined}
                      unstyled
                      key={`${entry.row.owner.id}:${entry.row.summary.id}`}
                      onMouseEnter={() => setActiveIndex(index)}
                      onClick={() => selectResult(entry)}
                    >
                      <i aria-hidden="true" className="size-4 shrink-0" />
                      <span>{entry.displayTitle}</span>
                      <small>{entry.projectTitle}</small>
                    </Button>
                  );
                })
              ) : (
                <p>{t("common.navigation.noMatches")}</p>
              )}
            </div>
          </section>
        </div>
      )}
    </>
  );
}

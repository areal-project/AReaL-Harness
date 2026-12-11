import {
  useReadOnly,
  useLibraryReadOnly,
  useConversationCreateReadOnly,
} from "../PlatformReadContext.js";
import { EmptyState, observeVisibleAnimation } from "@areal/ui";
import { useI18n } from "../i18n/IntlProvider.js";
import { Input } from "../components/ui/input.js";
import { DndContext, DragOverlay } from "@dnd-kit/core";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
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
import { SidebarDragHandle, SidebarDragSurface, type SidebarDropResolver } from "../sidebarDrag.js";
import type {
  ConversationStageKind,
  ConversationStageToolCategory,
} from "../state/conversationStage.js";
import { formatRelativeTimestamp, useMinuteTick } from "../state/useMinuteTick.js";
import {
  authoritativeProjectGroup,
  authoritativeThreadGroup,
  sidebarKey,
  useSidebarNavigation,
  type CatalogRow,
  type SidebarNavigationProps,
  type SidebarSection,
} from "../state/useSidebarNavigation.js";
import { MemoTaskItem } from "../TaskListItem.js";
import { FeedbackNotice } from "../FeedbackNotice.js";
import { projectUserState } from "../state/userStates.js";
import { SidebarScope, useSidebarActions, useSidebarContext } from "./SidebarScope.js";
import { useArchiveConfirm } from "../ArchiveConfirm.js";

const EMPTY_ROWS: readonly CatalogRow[] = [];
const EMPTY_PROJECTS: readonly Data[] = [];

export const ConversationNavigation = memo(function ConversationNavigation(
  props: SidebarNavigationProps,
) {
  const archive = useArchiveConfirm();
  const model = useSidebarNavigation(props, archive.confirm);
  const visibleRowsRef = useRef(model.visibleRows);
  visibleRowsRef.current = model.visibleRows;
  const getVisibleOrder = useCallback(() => visibleRowsRef.current.map(sidebarKey), []);
  const hasNonProjectlessProject = model.projects.some((owner) => !owner.projectless);
  const hasVisibleRows = model.visibleRows.length > 0;
  const sortChats = model.sortMode("Chats");
  const sortProjects = model.sortMode("Projects");
  const sortPinned = model.sortMode("Pinned");
  const canFileOpen = Boolean(model.services.fileOpen);
  const dragActiveType = model.sidebarDrag.active?.type;
  const dragBusy = model.sidebarDrag.busy;
  const overKey = model.sidebarDrag.over?.key;
  const overPosition = model.sidebarDrag.over?.position;
  const treeProps = useMemo<Parameters<typeof SidebarScrollTree>[0]>(
    () => ({
      library: model.library,
      hasNonProjectlessProject,
      hiddenProjects: model.hiddenProjects,
      hasAnyUnknownCatalog: model.hasAnyUnknownCatalog,
      projectId: model.projectId,
      threadId: model.threadId,
      taskCenterOpen: model.taskCenterOpen,
      collapsedProjects: model.collapsedProjects,
      projectVisibleCounts: model.projectVisibleCounts,
      toggleSidebarGroup: model.toggleSidebarGroup,
      search: model.search,
      archived: model.archived,
      toggleArchive: model.toggleArchive,
      requestNavigation: model.requestNavigation,
      choose: model.choose,
      canFileOpen,
      sortChats,
      sortProjects,
      sortPinned,
      sortedGroups: model.sortedGroups,
      organize: model.organize,
      restoreHiddenProject: model.restoreHiddenProject,
      dragActiveType,
      dragBusy,
      overKey,
      overPosition,
      sections: model.sections,
      existingSectionIds: model.existingSectionIds,
      unsectionedProjects: model.unsectionedProjects,
      sectionProjectsMap: model.sectionProjectsMap,
      openCreateSection: model.openCreateSection,
      hasVisibleRows,
      pinnedProjects: model.pinnedProjects,
      getVisibleOrder,
      onUpgradeHistory: props.onUpgradeHistory,
    }),
    [
      model.library,
      hasNonProjectlessProject,
      model.hiddenProjects,
      model.hasAnyUnknownCatalog,
      model.projectId,
      model.threadId,
      model.taskCenterOpen,
      model.collapsedProjects,
      model.projectVisibleCounts,
      model.toggleSidebarGroup,
      model.search,
      model.archived,
      model.toggleArchive,
      model.requestNavigation,
      model.choose,
      canFileOpen,
      sortChats,
      sortProjects,
      sortPinned,
      model.sortedGroups,
      model.organize,
      model.restoreHiddenProject,
      dragActiveType,
      dragBusy,
      overKey,
      overPosition,
      model.sections,
      model.existingSectionIds,
      model.unsectionedProjects,
      model.sectionProjectsMap,
      model.openCreateSection,
      hasVisibleRows,
      model.pinnedProjects,
      getVisibleOrder,
      props.onUpgradeHistory,
    ],
  );
  return (
    <SidebarScope model={model} confirmArchive={archive.confirm}>
      {/* 切到 Bots / 设置等自有侧栏视图时 visible 为 false，必须卸载对话侧栏，不能挂成悬停浮层盖住目标侧栏。 */}
      {props.visible && (
        <SidebarContent
          sidebar={model.sidebar}
          taskCenterOpen={model.taskCenterOpen}
          pluginsOpen={model.pluginsOpen}
          sidebarWidth={model.sidebarWidth}
          setSidebarWidth={model.setSidebarWidth}
          workspaceNavigation={model.workspaceNavigation}
          applicationRail={model.applicationRail}
          dndContext={model.sidebarDrag.context}
          setSearchOpen={model.setSearchOpen}
          newTask={model.newTask}
          dragSource={model.dragSource}
          dragTitle={model.dragTitle}
          treeProps={treeProps}
        />
      )}
      {model.searchOpen && <SidebarSearch />}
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
    libraryThreads: NonNullable<Snapshot["library"]>["threads"];
    sortIsManual: boolean;
    activeThreadId: string | undefined;
    activeProjectId?: string | undefined;
    locale: string;
    minuteTick: number;
    search: string;
    dragBusy: boolean;
    overKey: string | undefined;
    overPosition: string | undefined;
    limit?: number;
  },
) {
  const {
    libraryThreads,
    sortIsManual,
    activeThreadId,
    activeProjectId,
    locale,
    minuteTick,
    search,
    dragBusy,
    overKey,
    overPosition,
    limit,
  } = options;
  const librarySlice = { threads: libraryThreads };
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
      librarySlice,
    );
    const metaText = formatRelativeTimestamp(row.updatedAt, minuteTick, locale) || undefined;
    const isActive =
      activeProjectId !== undefined
        ? activeProjectId === ownerId && activeThreadId === rowThreadId
        : activeThreadId === rowThreadId;
    return (
      <SidebarTaskRow
        key={key}
        ownerId={ownerId}
        threadId={rowThreadId}
        title={row.title}
        isUntitledFallback={Boolean(row.isUntitledFallback)}
        nested={!row.pinned}
        active={isActive}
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
        dropPosition={overKey === dropKey ? overPosition : undefined}
      />
    );
  });
}

type SidebarProjectGroupProps = {
  ownerId: string;
  needsUpgrade: boolean;
  rows: readonly CatalogRow[];
  libraryThreads: NonNullable<Snapshot["library"]>["threads"];
  projectDisplayName: string;
  isPinned: boolean;
  currentValidSectionId: string | null;
  authoritativeGroup: string;
  sections: readonly SidebarSection[];
  canFileOpen: boolean;
  sortIsManual: boolean;
  pinnedSortIsManual: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  moveUpBefore: string | null;
  moveDownBefore: string | null;
  collapsed: boolean;
  visibleCount: number;
  isCurrentProjectPage: boolean;
  activeThreadId: string | undefined;
  search: string;
  archived: boolean;
  dragBusy: boolean;
  projectDropPosition: string | undefined;
  threadOverKey: string | undefined;
  threadOverPosition: string | undefined;
  minuteTick: number;
};

const SidebarProjectActions = memo(function SidebarProjectActions({
  ownerId,
  projectDisplayName,
  isPinned,
  currentValidSectionId,
  sections,
  canFileOpen,
  pinnedSortIsManual,
  canMoveUp,
  canMoveDown,
  moveUpBefore,
  moveDownBefore,
  conversationCreateReadOnly,
}: {
  ownerId: string;
  projectDisplayName: string;
  isPinned: boolean;
  currentValidSectionId: string | null;
  sections: readonly SidebarSection[];
  canFileOpen: boolean;
  pinnedSortIsManual: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
  moveUpBefore: string | null;
  moveDownBefore: string | null;
  conversationCreateReadOnly: boolean;
}) {
  const { t } = useI18n();
  const actions = useSidebarActions();
  return (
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
          <DropdownMenuItem onClick={() => actions.renameProject(ownerId, projectDisplayName)}>
            {t("common.navigation.rename")}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={!canFileOpen}
            onClick={() => actions.openProjectDefault(ownerId)}
          >
            {t("common.navigation.openDefault")}
          </DropdownMenuItem>
          <DropdownMenuItem disabled={!canFileOpen} onClick={() => actions.revealProject(ownerId)}>
            {t("common.navigation.reveal")}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => actions.togglePinProject(ownerId, isPinned)}>
            {isPinned ? t("common.navigation.unpinProject") : t("common.navigation.pinProject")}
          </DropdownMenuItem>
          {sections.length > 0 && (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger data-testid={`project-move-section-${ownerId}`}>
                {t("common.navigation.moveToSection")}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuItem
                  disabled={!isPinned && currentValidSectionId === null}
                  onClick={() => actions.moveProjectToSection(ownerId, null)}
                >
                  {t("common.navigation.unsectionedProjects")}
                </DropdownMenuItem>
                {sections.map((section) => (
                  <DropdownMenuItem
                    key={section.id}
                    disabled={!isPinned && currentValidSectionId === section.id}
                    onClick={() => actions.moveProjectToSection(ownerId, section.id)}
                  >
                    {section.title}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )}
          <DropdownMenuItem
            disabled={(isPinned && !pinnedSortIsManual) || !canMoveUp}
            onClick={() => actions.moveProjectOrder(ownerId, moveUpBefore)}
          >
            {t("common.navigation.moveUp")}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={(isPinned && !pinnedSortIsManual) || !canMoveDown}
            onClick={() => actions.moveProjectOrder(ownerId, moveDownBefore)}
          >
            {t("common.navigation.moveDown")}
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => actions.hideProject(ownerId)}>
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
          onClick={() => actions.newProjectChat(ownerId)}
        >
          <ProjectNewChatIcon className="size-3.5" />
        </Button>
      )}
    </HoverActions>
  );
});

/**
 * 项目分组容器严格通过标量与按组稳定的行引用接收状态，不订阅高频变动的 SidebarViewContext；
 * 流式输出期间仅当前活跃项目重渲染，其余展开项目分组整组命中 React.memo。
 */
const SidebarProjectGroup = memo(function SidebarProjectGroup({
  ownerId,
  needsUpgrade,
  rows,
  libraryThreads,
  projectDisplayName,
  isPinned,
  currentValidSectionId,
  authoritativeGroup,
  sections,
  canFileOpen,
  sortIsManual,
  pinnedSortIsManual,
  canMoveUp,
  canMoveDown,
  moveUpBefore,
  moveDownBefore,
  collapsed,
  visibleCount,
  isCurrentProjectPage,
  activeThreadId,
  search,
  archived,
  dragBusy,
  projectDropPosition,
  threadOverKey,
  threadOverPosition,
  minuteTick,
}: SidebarProjectGroupProps) {
  const conversationCreateReadOnly = useConversationCreateReadOnly();
  const libraryReadOnly = useLibraryReadOnly();
  const reducedMotion = useReducedMotion();
  const { intl, t, locale } = useI18n();
  const activeLocale = intl.locale || locale;
  const actions = useSidebarActions();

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
  const dragSource = useMemo(
    () => ({
      type: "project" as const,
      id: ownerId,
      group: authoritativeGroup,
    }),
    [ownerId, authoritativeGroup],
  );
  const resolveDrop = useCallback<SidebarDropResolver>(
    (source, edge) => actions.resolveProjectDrop(ownerId, source, edge),
    [actions, ownerId],
  );
  const dropTarget = useMemo(
    () => ({ id: `project:${ownerId}`, resolve: resolveDrop }),
    [ownerId, resolveDrop],
  );

  return (
    <section className="project-group" key={ownerId} data-sidebar-project={ownerId}>
      <SidebarDragSurface
        className="project-row group/project"
        dragSource={dragSource}
        dragDisabled={dragBusy || !!search}
        dropTarget={dropTarget}
        data-sidebar-drop-position={projectDropPosition}
      >
        <Button
          variant="row"
          size="sm"
          align="start"
          className="h-full min-w-0 flex-1 gap-2"
          aria-current={isCurrentProjectPage ? "page" : undefined}
          aria-expanded={!collapsed}
          aria-controls={`project-threads-${ownerId}`}
          onClick={() => actions.toggleProjectCollapsed(ownerId)}
        >
          {collapsed ? (
            <ProjectFolderIcon className="size-4" />
          ) : (
            <ProjectOpenFolderIcon className="size-4" />
          )}
          <span className="min-w-0 flex-1 truncate">{projectDisplayName}</span>
        </Button>
        {!libraryReadOnly && (
          <SidebarDragHandle
            label={t("common.navigation.dragToReorder", { title: projectDisplayName })}
          />
        )}
        {rollup && (
          <span
            className="project-row-rollup"
            data-testid={`project-rollup-${ownerId}`}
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
          <SidebarProjectActions
            ownerId={ownerId}
            projectDisplayName={projectDisplayName}
            isPinned={isPinned}
            currentValidSectionId={currentValidSectionId}
            sections={sections}
            canFileOpen={canFileOpen}
            pinnedSortIsManual={pinnedSortIsManual}
            canMoveUp={canMoveUp}
            canMoveDown={canMoveDown}
            moveUpBefore={moveUpBefore}
            moveDownBefore={moveDownBefore}
            conversationCreateReadOnly={conversationCreateReadOnly}
          />
        )}
      </SidebarDragSurface>
      {needsUpgrade && (
        <FeedbackNotice
          tone="warning"
          message={t("common.navigation.migrationPending")}
          detail={t("common.navigation.migrationRecovery")}
        />
      )}
      <div id={`project-threads-${ownerId}`} hidden={collapsed}>
        {!collapsed && (
          <>
            {rows.length > 0 ? (
              <ul>
                {renderTaskRows(rows, {
                  libraryThreads,
                  sortIsManual,
                  activeThreadId,
                  locale: activeLocale,
                  minuteTick,
                  search,
                  dragBusy,
                  overKey: threadOverKey,
                  overPosition: threadOverPosition,
                  limit: visibleCount,
                })}
              </ul>
            ) : (
              !archived && (
                <div className="sidebar-project-empty" data-testid={`project-empty-${ownerId}`}>
                  <span>{t("common.navigation.noProjectConversations")}</span>
                  {!conversationCreateReadOnly && (
                    <Button
                      variant="ghost-subtle"
                      size="xs"
                      type="button"
                      onClick={() => actions.newProjectChat(ownerId)}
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
                onClick={() => actions.showMoreProjectRows(ownerId)}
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

function renderProjectGroups(
  owners: readonly Data[],
  ctx: {
    library: NonNullable<Snapshot["library"]>;
    existingSectionIds: ReadonlySet<string>;
    sections: readonly SidebarSection[];
    canFileOpen: boolean;
    sortIsManual: boolean;
    pinnedSortIsManual: boolean;
    sortedGroups: ReadonlyMap<string, readonly CatalogRow[]>;
    collapsedProjects: Record<string, boolean>;
    projectVisibleCounts: Record<string, number>;
    taskCenterOpen: boolean;
    projectId: string | undefined;
    threadId: string;
    search: string;
    archived: boolean;
    dragBusy: boolean;
    overKey: string | undefined;
    overPosition: string | undefined;
  },
  minuteTick: number,
) {
  const { sortIsManual, pinnedSortIsManual, canFileOpen, overKey, overPosition } = ctx;
  return owners.map((owner, index) => {
    const ownerId = owner.id as string;
    const isPinned = Boolean(ctx.library.projects?.[ownerId]?.pinned);
    const storedSectionId = ctx.library.projects?.[ownerId]?.sectionId;
    const currentValidSectionId =
      !isPinned &&
      typeof storedSectionId === "string" &&
      storedSectionId.length > 0 &&
      ctx.existingSectionIds.has(storedSectionId)
        ? storedSectionId
        : null;
    const projectDisplayName =
      ctx.library.projects?.[ownerId]?.title || owner.root.split("/").pop() || ownerId;
    const threadOverPrefix = `thread:${ownerId}:`;
    const hasThreadOver = Boolean(overKey && overKey.startsWith(threadOverPrefix));
    return (
      <SidebarProjectGroup
        key={ownerId}
        ownerId={ownerId}
        needsUpgrade={projectUserState(owner).kind === "needsUpgrade"}
        rows={ctx.sortedGroups.get(ownerId) ?? EMPTY_ROWS}
        libraryThreads={ctx.library.threads}
        projectDisplayName={projectDisplayName}
        isPinned={isPinned}
        currentValidSectionId={currentValidSectionId}
        authoritativeGroup={authoritativeProjectGroup(ownerId, ctx.library)}
        sections={ctx.sections}
        canFileOpen={canFileOpen}
        sortIsManual={sortIsManual}
        pinnedSortIsManual={pinnedSortIsManual}
        canMoveUp={index > 0}
        canMoveDown={index + 1 < owners.length}
        moveUpBefore={index > 0 ? (owners[index - 1].id as string) : null}
        moveDownBefore={index + 2 < owners.length ? (owners[index + 2].id as string) : null}
        collapsed={ctx.collapsedProjects[ownerId] ?? false}
        visibleCount={ctx.projectVisibleCounts[ownerId] ?? 5}
        isCurrentProjectPage={!ctx.taskCenterOpen && ctx.projectId === ownerId && !ctx.threadId}
        activeThreadId={ctx.projectId === ownerId ? ctx.threadId : undefined}
        search={ctx.search}
        archived={ctx.archived}
        dragBusy={ctx.dragBusy}
        projectDropPosition={overKey === `project:${ownerId}` ? overPosition : undefined}
        threadOverKey={hasThreadOver ? overKey : undefined}
        threadOverPosition={hasThreadOver ? overPosition : undefined}
        minuteTick={minuteTick}
      />
    );
  });
}

const SidebarCustomSection = memo(function SidebarCustomSection({
  section,
  memberProjects,
  collapsed,
  archived,
  search,
  dragBusy,
  dropPosition,
  canMoveUp,
  canMoveDown,
  prevSectionId,
  nextAfterSectionId,
  rollupNeedsYou,
  rollupWorking,
  rollupFailed,
  children,
}: {
  section: SidebarSection;
  memberProjects: readonly Data[];
  collapsed: boolean;
  archived: boolean;
  search: string;
  dragBusy: boolean;
  dropPosition: string | undefined;
  canMoveUp: boolean;
  canMoveDown: boolean;
  prevSectionId: string | null;
  nextAfterSectionId: string | null;
  rollupNeedsYou: number;
  rollupWorking: number;
  rollupFailed: number;
  children: ReactNode;
}) {
  const libraryReadOnly = useLibraryReadOnly();
  const reducedMotion = useReducedMotion();
  const { intl, t, locale } = useI18n();
  const activeLocale = intl.locale || locale;
  const actions = useSidebarActions();
  const hasRollup =
    !archived && collapsed && (rollupNeedsYou > 0 || rollupWorking > 0 || rollupFailed > 0);
  const rollupAriaLabel = useMemo(() => {
    if (!hasRollup) return undefined;
    const parts: string[] = [];
    if (rollupNeedsYou > 0) {
      parts.push(t("common.navigation.rollup.needsYou", { count: rollupNeedsYou }));
    }
    if (rollupWorking > 0) {
      parts.push(t("common.navigation.rollup.working", { count: rollupWorking }));
    }
    if (rollupFailed > 0) {
      parts.push(t("common.navigation.rollup.failed", { count: rollupFailed }));
    }
    return parts.join(activeLocale.startsWith("zh") ? "、" : ", ");
  }, [hasRollup, rollupNeedsYou, rollupWorking, rollupFailed, activeLocale, t]);
  const dragSource = useMemo(() => ({ type: "section" as const, id: section.id }), [section.id]);
  const resolveDrop = useCallback<SidebarDropResolver>(
    (source, edge) => actions.resolveSectionDrop(section.id, source, edge),
    [actions, section.id],
  );
  const dropTarget = useMemo(
    () => ({ id: `section:${section.id}`, resolve: resolveDrop }),
    [section.id, resolveDrop],
  );

  return (
    <section className="project-group" data-sidebar-section={section.id}>
      <SidebarDragSurface
        className="section-heading sidebar-custom-section-heading"
        data-sidebar-drop-zone={`section:${section.id}`}
        dragSource={dragSource}
        dragDisabled={dragBusy || !!search}
        dropTarget={dropTarget}
        data-sidebar-drop-position={dropPosition}
      >
        <SidebarSectionToggle
          label={section.title}
          ariaLabel={t("common.navigation.customSectionToggle", { section: section.title })}
          controls={`section-projects-${section.id}`}
          expanded={!collapsed}
          onToggle={() => actions.toggleSectionCollapsed(section.id)}
        />
        {hasRollup && (
          <span
            className="project-row-rollup"
            data-testid={`section-rollup-${section.id}`}
            aria-label={rollupAriaLabel}
          >
            {rollupNeedsYou > 0 && (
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
                <span>{rollupNeedsYou}</span>
              </span>
            )}
            {rollupWorking > 0 && (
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
                <span>{rollupWorking}</span>
              </span>
            )}
            {rollupFailed > 0 && (
              <span className="project-row-rollup-item">
                <span data-status="failed" className="project-row-rollup-dot" aria-hidden="true" />
                <span>{rollupFailed}</span>
              </span>
            )}
          </span>
        )}
        {!libraryReadOnly && (
          <SidebarDragHandle
            label={t("common.navigation.dragToReorder", { title: section.title })}
          />
        )}
        {!libraryReadOnly && (
          <HoverActions
            className="absolute right-[calc(var(--spacing-inline)/2)] top-1/2 -translate-y-1/2 z-10"
            onClick={(e) => e.stopPropagation()}
            onPointerDown={(e) => e.stopPropagation()}
          >
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost-subtle"
                    size="icon-xs"
                    className="shrink-0"
                    aria-label={t("common.navigation.sectionActions", {
                      section: section.title,
                    })}
                  >
                    <MoreOptionsIcon className="size-3.5" />
                  </Button>
                }
              />
              <DropdownMenuContent>
                <DropdownMenuItem onClick={() => actions.renameSection(section.id, section.title)}>
                  {t("common.navigation.renameSection")}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!canMoveUp}
                  onClick={() => prevSectionId && actions.orderSection(section.id, prevSectionId)}
                >
                  {t("common.navigation.moveSectionUp")}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!canMoveDown}
                  onClick={() => actions.orderSection(section.id, nextAfterSectionId)}
                >
                  {t("common.navigation.moveSectionDown")}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => actions.deleteSection(section)}>
                  {t("common.navigation.deleteSection")}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </HoverActions>
        )}
      </SidebarDragSurface>
      <div id={`section-projects-${section.id}`} hidden={collapsed}>
        {!collapsed &&
          (memberProjects.length > 0
            ? children
            : !archived && (
                <p className="sidebar-section-empty" data-testid={`section-empty-${section.id}`}>
                  {t("common.navigation.sectionEmptyHint")}
                </p>
              ))}
      </div>
    </section>
  );
});

const SidebarOrganizeMenu = memo(function SidebarOrganizeMenu({
  libraryReadOnly,
  readOnly,
  archived,
  hiddenProjects,
  libraryProjects,
  sortChats,
  sortProjects,
  sortPinned,
  requestNavigation,
  choose,
  openCreateSection,
  organize,
  restoreHiddenProject,
  toggleArchive,
  onUpgradeHistory,
  getVisibleOrder,
}: {
  libraryReadOnly: boolean;
  readOnly: boolean;
  archived: boolean;
  hiddenProjects: readonly Data[];
  libraryProjects: NonNullable<Snapshot["library"]>["projects"];
  sortChats: string;
  sortProjects: string;
  sortPinned: string;
  requestNavigation: SidebarNavigationProps["requestNavigation"];
  choose: SidebarNavigationProps["choose"];
  openCreateSection: () => void;
  organize: ReturnType<typeof useSidebarNavigation>["organize"];
  restoreHiddenProject: ReturnType<typeof useSidebarNavigation>["restoreHiddenProject"];
  toggleArchive: () => void;
  onUpgradeHistory?: () => void;
  getVisibleOrder: () => string[];
}) {
  const { t } = useI18n();
  const sortValues: Record<"Chats" | "Projects" | "Pinned", string> = {
    Chats: sortChats,
    Projects: sortProjects,
    Pinned: sortPinned,
  };
  return (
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
              <DropdownMenuItem onClick={() => void requestNavigation(() => void choose())}>
                {t("chat.newProject")}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem data-testid="sidebar-new-section-item" onClick={openCreateSection}>
              {t("common.navigation.newSection")}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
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
                    value={sortValues[area]}
                    onValueChange={(value) =>
                      void organize({
                        operation: "settings",
                        key: `sidebarSort${area}`,
                        value,
                        order: getVisibleOrder(),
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
                      libraryProjects?.[project.id]?.title ||
                      project.root.split("/").pop() ||
                      project.id;
                    return (
                      <DropdownMenuItem
                        key={project.id}
                        onClick={() => void restoreHiddenProject(project.id, projectName)}
                      >
                        {projectName}
                      </DropdownMenuItem>
                    );
                  })}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => void organize({ operation: "markAllRead" })}>
              {t("common.navigation.markAllRead")}
            </DropdownMenuItem>
          </>
        )}
        {!libraryReadOnly && <DropdownMenuSeparator />}
        <DropdownMenuItem data-testid="sidebar-toggle-archive-item" onClick={toggleArchive}>
          {archived ? t("common.navigation.backToActive") : t("common.navigation.viewArchive")}
        </DropdownMenuItem>
        {onUpgradeHistory && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={onUpgradeHistory}>{t("upgrade.history")}</DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
});

const SidebarDndShell = memo(function SidebarDndShell({
  dndContext,
  children,
}: {
  dndContext: ReturnType<typeof useSidebarNavigation>["sidebarDrag"]["context"];
  children: ReactNode;
}) {
  return <DndContext {...dndContext}>{children}</DndContext>;
});

const SidebarDragPreviewOverlay = memo(function SidebarDragPreviewOverlay({
  dragSource,
  dragTitle,
}: {
  dragSource: ReturnType<typeof useSidebarNavigation>["dragSource"];
  dragTitle: string;
}) {
  return (
    <DragOverlay dropAnimation={null}>
      {dragSource && <div className="sidebar-drag-preview">{dragTitle}</div>}
    </DragOverlay>
  );
});

const SidebarHeaderAndTools = memo(function SidebarHeaderAndTools({
  conversationCreateReadOnly,
  onSearch,
  onCreateTask,
}: {
  conversationCreateReadOnly: boolean;
  onSearch: () => void;
  onCreateTask: () => void;
}) {
  return (
    <>
      <SidebarWorkspaceHeader title="AReaL Harness" onSearch={onSearch} />
      {!conversationCreateReadOnly && (
        <div className="sidebar-tools">
          <NewTaskButtonGroup onCreateTask={onCreateTask} />
        </div>
      )}
    </>
  );
});

const SidebarScrollTree = memo(function SidebarScrollTree({
  library,
  hasNonProjectlessProject,
  hiddenProjects,
  hasAnyUnknownCatalog,
  projectId,
  threadId,
  taskCenterOpen,
  collapsedProjects,
  projectVisibleCounts,
  toggleSidebarGroup,
  search,
  archived,
  toggleArchive,
  requestNavigation,
  choose,
  canFileOpen,
  sortChats,
  sortProjects,
  sortPinned,
  sortedGroups,
  organize,
  restoreHiddenProject,
  dragActiveType,
  dragBusy,
  overKey,
  overPosition,
  sections,
  existingSectionIds,
  unsectionedProjects,
  sectionProjectsMap,
  openCreateSection,
  hasVisibleRows,
  pinnedProjects,
  getVisibleOrder,
  onUpgradeHistory,
}: {
  library: NonNullable<Snapshot["library"]>;
  hasNonProjectlessProject: boolean;
  hiddenProjects: readonly Data[];
  hasAnyUnknownCatalog: boolean;
  projectId: string | undefined;
  threadId: string;
  taskCenterOpen: boolean;
  collapsedProjects: Record<string, boolean>;
  projectVisibleCounts: Record<string, number>;
  toggleSidebarGroup: (id: string) => void;
  search: string;
  archived: boolean;
  toggleArchive: () => void;
  requestNavigation: SidebarNavigationProps["requestNavigation"];
  choose: SidebarNavigationProps["choose"];
  canFileOpen: boolean;
  sortChats: string;
  sortProjects: string;
  sortPinned: string;
  sortedGroups: ReadonlyMap<string, readonly CatalogRow[]>;
  organize: ReturnType<typeof useSidebarNavigation>["organize"];
  restoreHiddenProject: ReturnType<typeof useSidebarNavigation>["restoreHiddenProject"];
  dragActiveType: string | undefined;
  dragBusy: boolean;
  overKey: string | undefined;
  overPosition: string | undefined;
  sections: readonly SidebarSection[];
  existingSectionIds: ReadonlySet<string>;
  unsectionedProjects: readonly Data[];
  sectionProjectsMap: ReadonlyMap<string, readonly Data[]>;
  openCreateSection: () => void;
  hasVisibleRows: boolean;
  pinnedProjects: readonly Data[];
  getVisibleOrder: () => string[];
  onUpgradeHistory?: () => void;
}) {
  const readOnly = useReadOnly();
  const libraryReadOnly = useLibraryReadOnly();
  const { intl, locale, t } = useI18n();
  const activeLocale = intl.locale || locale;
  const minuteTick = useMinuteTick();
  const actions = useSidebarActions();
  const pinnedRows = sortedGroups.get("pinned") ?? EMPTY_ROWS;
  const chatRows = sortedGroups.get("chats") ?? EMPTY_ROWS;
  const pinnedCollapsed = !!collapsedProjects["sidebar:pinned"];
  const projectsCollapsed = !!collapsedProjects["sidebar:projects"];
  const chatsCollapsed = !!collapsedProjects["sidebar:chats"];
  const visibleProjectList = unsectionedProjects;
  const showArchivedEmpty = archived && !hasVisibleRows;
  const renderGroupProps = {
    library,
    existingSectionIds,
    sections,
    canFileOpen,
    sortIsManual: sortProjects === "manual",
    pinnedSortIsManual: sortPinned === "manual",
    sortedGroups,
    collapsedProjects,
    projectVisibleCounts,
    taskCenterOpen,
    projectId,
    threadId,
    search,
    archived,
    dragBusy,
    overKey,
    overPosition,
  };
  const projectsDropTarget = useMemo(
    () => ({
      id: "projects",
      resolve: (
        source: Parameters<SidebarDropResolver>[0],
        edge: Parameters<SidebarDropResolver>[1],
      ) => actions.resolveZoneDrop("projects", source, edge),
    }),
    [actions],
  );
  const pinnedDropTarget = useMemo(
    () => ({
      id: "pinned",
      resolve: (
        source: Parameters<SidebarDropResolver>[0],
        edge: Parameters<SidebarDropResolver>[1],
      ) => actions.resolveZoneDrop("pinned", source, edge),
    }),
    [actions],
  );
  const chatsDropTarget = useMemo(
    () => ({
      id: "chats",
      resolve: (
        source: Parameters<SidebarDropResolver>[0],
        edge: Parameters<SidebarDropResolver>[1],
      ) => actions.resolveZoneDrop("chats", source, edge),
    }),
    [actions],
  );

  return (
    <div className="sidebar-scroll">
      {(pinnedRows.length > 0 ||
        pinnedProjects.length > 0 ||
        (dragActiveType !== undefined && dragActiveType !== "section")) && (
        <section className="project-group" data-sidebar-pinned>
          <SidebarDragSurface
            className="section-heading"
            data-sidebar-drop-zone="pinned"
            dropTarget={pinnedDropTarget}
            data-sidebar-drop-position={overKey === "pinned" ? overPosition : undefined}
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
                    className={pinnedProjects.length > 0 ? "sidebar-pinned-threads" : undefined}
                    data-sidebar-pinned-threads
                  >
                    {renderTaskRows(pinnedRows, {
                      libraryThreads: library.threads,
                      sortIsManual: sortPinned === "manual",
                      activeProjectId: projectId,
                      activeThreadId: threadId,
                      locale: activeLocale,
                      minuteTick,
                      search,
                      dragBusy,
                      overKey,
                      overPosition,
                    })}
                  </ul>
                )}
                {renderProjectGroups(pinnedProjects, renderGroupProps, minuteTick)}
              </>
            )}
          </div>
        </section>
      )}
      <section className="project-group" data-sidebar-projects>
        <SidebarDragSurface
          className="section-heading"
          data-sidebar-drop-zone="projects"
          dropTarget={projectsDropTarget}
          data-sidebar-drop-position={overKey === "projects" ? overPosition : undefined}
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
          <SidebarOrganizeMenu
            libraryReadOnly={libraryReadOnly}
            readOnly={readOnly}
            archived={archived}
            hiddenProjects={hiddenProjects}
            libraryProjects={library.projects}
            sortChats={sortChats}
            sortProjects={sortProjects}
            sortPinned={sortPinned}
            requestNavigation={requestNavigation}
            choose={choose}
            openCreateSection={openCreateSection}
            organize={organize}
            restoreHiddenProject={restoreHiddenProject}
            toggleArchive={toggleArchive}
            onUpgradeHistory={onUpgradeHistory}
            getVisibleOrder={getVisibleOrder}
          />
        </SidebarDragSurface>
        <div id="sidebar-projects" hidden={projectsCollapsed}>
          {!projectsCollapsed && (
            <>
              {showArchivedEmpty ? (
                hasAnyUnknownCatalog ? (
                  <div className="sidebar-archived-notice" data-testid="sidebar-archived-unloaded">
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
                      <Button variant="outline" size="xs" type="button" onClick={toggleArchive}>
                        {t("common.navigation.backToActive")}
                      </Button>
                    }
                  />
                )
              ) : (
                <>
                  {renderProjectGroups(visibleProjectList, renderGroupProps, minuteTick)}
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
      {sections.length > 0 &&
        sections.map((section, sectionIndex) => {
          const memberProjects = sectionProjectsMap.get(section.id) ?? EMPTY_PROJECTS;
          const secCollapsed = !!collapsedProjects[`section:${section.id}`];
          let rollupNeedsYou = 0;
          let rollupWorking = 0;
          let rollupFailed = 0;
          if (!archived && secCollapsed) {
            for (const owner of memberProjects) {
              const rows = sortedGroups.get(owner.id) ?? EMPTY_ROWS;
              for (const row of rows) {
                if (row.archived || row.pinned) continue;
                if (row.attention) rollupNeedsYou += 1;
                else if (row.running) rollupWorking += 1;
                else if (row.failed) rollupFailed += 1;
              }
            }
          }
          return (
            <SidebarCustomSection
              key={section.id}
              section={section}
              memberProjects={memberProjects}
              collapsed={secCollapsed}
              archived={archived}
              search={search}
              dragBusy={dragBusy}
              dropPosition={overKey === `section:${section.id}` ? overPosition : undefined}
              canMoveUp={sectionIndex > 0}
              canMoveDown={sectionIndex + 1 < sections.length}
              prevSectionId={sectionIndex > 0 ? sections[sectionIndex - 1].id : null}
              nextAfterSectionId={
                sectionIndex + 2 < sections.length ? sections[sectionIndex + 2].id : null
              }
              rollupNeedsYou={rollupNeedsYou}
              rollupWorking={rollupWorking}
              rollupFailed={rollupFailed}
            >
              {!secCollapsed && memberProjects.length > 0
                ? renderProjectGroups(memberProjects, renderGroupProps, minuteTick)
                : null}
            </SidebarCustomSection>
          );
        })}
      {chatRows.length > 0 && (
        <section className="project-group" data-sidebar-chats>
          <SidebarDragSurface
            className="section-heading"
            data-sidebar-drop-zone="chats"
            dropTarget={chatsDropTarget}
            data-sidebar-drop-position={overKey === "chats" ? overPosition : undefined}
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
                  libraryThreads: library.threads,
                  sortIsManual: sortChats === "manual",
                  activeProjectId: projectId,
                  activeThreadId: threadId,
                  locale: activeLocale,
                  minuteTick,
                  search,
                  dragBusy,
                  overKey,
                  overPosition,
                })}
              </ul>
            )}
          </div>
        </section>
      )}
    </div>
  );
});

const SidebarContent = memo(function SidebarContent({
  sidebar,
  taskCenterOpen,
  pluginsOpen,
  sidebarWidth,
  setSidebarWidth,
  workspaceNavigation,
  applicationRail,
  dndContext,
  setSearchOpen,
  newTask,
  dragSource,
  dragTitle,
  treeProps,
}: {
  sidebar: boolean;
  taskCenterOpen: boolean;
  pluginsOpen: boolean;
  sidebarWidth: number;
  setSidebarWidth: (width: number) => void;
  workspaceNavigation: ReactNode;
  applicationRail: ReactNode;
  dndContext: ReturnType<typeof useSidebarNavigation>["sidebarDrag"]["context"];
  setSearchOpen: (open: boolean) => void;
  newTask: (projectId?: string) => void;
  dragSource: ReturnType<typeof useSidebarNavigation>["dragSource"];
  dragTitle: string;
  treeProps: Parameters<typeof SidebarScrollTree>[0];
}) {
  const conversationCreateReadOnly = useConversationCreateReadOnly();
  const handleSearch = useCallback(() => setSearchOpen(true), [setSearchOpen]);
  const handleCreateTask = useCallback(() => void newTask(), [newTask]);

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
      <SidebarHeaderAndTools
        conversationCreateReadOnly={conversationCreateReadOnly}
        onSearch={handleSearch}
        onCreateTask={handleCreateTask}
      />
      <SidebarDndShell dndContext={dndContext}>
        <SidebarScrollTree {...treeProps} />
        <SidebarDragPreviewOverlay dragSource={dragSource} dragTitle={dragTitle} />
      </SidebarDndShell>
    </NavigationSidebar>
  );
});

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

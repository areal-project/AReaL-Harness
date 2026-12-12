import { useLibraryReadOnly, useConversationCreateReadOnly } from "../PlatformReadContext.js";
import { observeVisibleAnimation } from "@areal/ui";
import { useI18n } from "../i18n/IntlProvider.js";
import { memo, useCallback, useMemo } from "react";
import { Button } from "../components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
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
import { MoreOptionsIcon } from "../interfaceIcons.js";
import type { Data, Snapshot } from "../services.js";
import { useReducedMotion } from "../settings/applicationPreferences.js";
import { SidebarDragHandle, SidebarDragSurface, type SidebarDropResolver } from "../sidebarDrag.js";
import {
  authoritativeProjectGroup,
  type CatalogRow,
  type SidebarSection,
} from "../state/useSidebarNavigation.js";
import { FeedbackNotice } from "../FeedbackNotice.js";
import { projectUserState } from "../state/userStates.js";
import { useSidebarActions } from "./SidebarScope.js";
import { EMPTY_ROWS, selectDisplayedRows } from "./sidebarRows.js";
import { renderTaskRows } from "./SidebarTaskRows.js";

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

export function renderProjectGroups(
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

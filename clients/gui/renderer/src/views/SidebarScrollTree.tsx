import { EmptyState, Button } from "@areal/ui-web";
import { useReadOnly, useLibraryReadOnly } from "../PlatformReadContext.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { memo, useMemo, useLayoutEffect, useRef } from "react";
import { SidebarSectionToggle } from "../app-shell/ApplicationNavigation.js";
import { NavAddProjectIcon } from "../navigationIcons.js";
import type { Data, Snapshot } from "../services.js";
import { SidebarDragSurface, type SidebarDropResolver } from "../sidebarDrag.js";
import { useMinuteTick } from "../state/useMinuteTick.js";
import {
  type CatalogRow,
  type SidebarNavigationProps,
  type SidebarSection,
} from "../state/useSidebarNavigation.js";
import { useSidebarActions } from "./SidebarScope.js";
import { SidebarCustomSection } from "./SidebarCustomSection.js";
import { renderProjectGroups } from "./SidebarProjectGroup.js";
import { EMPTY_ROWS } from "./sidebarRows.js";
import { renderTaskRows } from "./SidebarTaskRows.js";

const EMPTY_PROJECTS: readonly Data[] = [];

export const SidebarScrollTree = memo(function SidebarScrollTree({
  library,
  hasNonProjectlessProject,
  hasAnyUnknownCatalog,
  projectId,
  threadId,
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
  dragActiveType,
  dragBusy,
  overKey,
  overPosition,
  sections,
  existingSectionIds,
  unsectionedProjects,
  sectionProjectsMap,
  hasVisibleRows,
  pinnedProjects,
}: {
  library: NonNullable<Snapshot["library"]>;
  hasNonProjectlessProject: boolean;
  hasAnyUnknownCatalog: boolean;
  projectId: string | undefined;
  threadId: string;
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
  dragActiveType: string | undefined;
  dragBusy: boolean;
  overKey: string | undefined;
  overPosition: string | undefined;
  sections: readonly SidebarSection[];
  existingSectionIds: ReadonlySet<string>;
  unsectionedProjects: readonly Data[];
  sectionProjectsMap: ReadonlyMap<string, readonly Data[]>;
  hasVisibleRows: boolean;
  pinnedProjects: readonly Data[];
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const positions = useRef({ active: 0, archived: 0 });
  const list = archived ? "archived" : "active";
  // 过滤会使浏览器把原列表的滚动位置截短。首帧绘制前恢复对应列表，搜索结果从顶部开始。
  useLayoutEffect(() => {
    if (scroll.current) scroll.current.scrollTop = search ? 0 : positions.current[list];
  }, [list, search]);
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
  const labels = useMemo(() => {
    const owners = [
      ...pinnedProjects,
      ...unsectionedProjects,
      ...Array.from(sectionProjectsMap.values()).flat(),
    ];
    const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
    const names = new Map<string, string>();
    const counts = new Map<string, number>();
    const rows = owners.map(({ id, root }) => {
      const parts = String(root ?? "")
        .split(/[\\/]/)
        .filter(Boolean);
      const leaf = parts.pop() || id;
      const temporary = uuid.test(leaf);
      const name = temporary ? t("common.navigation.temporaryProject") : leaf;
      const title = library.projects?.[id]?.title;
      counts.set(title || name, (counts.get(title || name) ?? 0) + 1);
      return { id, name, title, temporary, parts };
    });
    const used = new Set<string>();
    for (const { id, name, title, temporary, parts } of rows) {
      let label = title || name;
      if (!title && (temporary || counts.get(name)! > 1)) {
        const parent = parts.findLast((part) => !uuid.test(part));
        label += " · " + (parent || id.slice(0, 6));
        if (used.has(label)) label += " · " + id.slice(0, 6);
      }
      names.set(id, label);
      used.add(label);
    }
    return names;
  }, [library.projects, pinnedProjects, unsectionedProjects, sectionProjectsMap, t]);
  const renderGroupProps = {
    labels,
    library,
    existingSectionIds,
    sections,
    canFileOpen,
    sortIsManual: sortProjects === "manual",
    pinnedSortIsManual: sortPinned === "manual",
    sortedGroups,
    collapsedProjects,
    projectVisibleCounts,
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
    <div
      className="sidebar-scroll"
      ref={scroll}
      onScroll={(event) => {
        if (!search) positions.current[list] = event.currentTarget.scrollTop;
      }}
    >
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
                else if (row.failed && row.unread) rollupFailed += 1;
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

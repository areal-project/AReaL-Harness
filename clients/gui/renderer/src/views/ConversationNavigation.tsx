import { useConversationCreateReadOnly } from "../PlatformReadContext.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { Input } from "../components/ui/input.js";
import { DndContext, DragOverlay } from "@dnd-kit/core";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { SidebarWorkspaceHeader } from "../app-shell/ApplicationNavigation.js";
import { NavigationSidebar } from "../app-shell/WorkbenchShell.js";
import { Button } from "../components/ui/button.js";
import { DismissIcon, SearchIcon } from "../interfaceIcons.js";
import { NewTaskButtonGroup } from "../NewTaskButtonGroup.js";
import {
  sidebarKey,
  useSidebarNavigation,
  type SidebarNavigationProps,
} from "../state/useSidebarNavigation.js";
import { SidebarScope, useSidebarContext } from "./SidebarScope.js";
import { useArchiveConfirm } from "../ArchiveConfirm.js";
import { searchSidebarRows } from "./sidebarRows.js";
import { SidebarScrollTree } from "./SidebarScrollTree.js";

export { computeVisualMoveTargets, selectDisplayedRows } from "./sidebarRows.js";
export { SidebarTaskRow, type SidebarTaskRowProps } from "./SidebarTaskRows.js";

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

  const results = useMemo(
    () =>
      searchSidebarRows(
        summaries,
        library.projects,
        archived,
        query,
        t("common.navigation.newConversation"),
      ),
    [summaries, archived, query, library.projects, t],
  );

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

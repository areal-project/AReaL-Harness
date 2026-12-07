import {
  useReadOnly,
  useLibraryReadOnly,
  useConversationCreateReadOnly,
} from "../PlatformReadContext.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { errorText } from "../errors/errorCopy.js";
import { Input } from "../components/ui/input.js";
import { DndContext, DragOverlay } from "@dnd-kit/core";
import { useContext } from "react";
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
import type { Data } from "../services.js";
import { SidebarDragSurface } from "../sidebarDrag.js";
import {
  useSidebarNavigation,
  type SidebarNavigationProps,
} from "../state/useSidebarNavigation.js";
import { MemoTaskItem } from "../TaskListItem.js";
import { ProjectMigrationNotice } from "./ProjectMigrationNotice.js";
import { ArchiveConfirmContext, SidebarScope, useSidebarContext } from "./SidebarScope.js";
import { useArchiveConfirm } from "../ArchiveConfirm.js";

export function ConversationNavigation(props: SidebarNavigationProps) {
  const model = useSidebarNavigation(props);
  const archive = useArchiveConfirm();
  return (
    <SidebarScope model={model} confirmArchive={archive.confirm}>
      {/* 切到 Bots / 设置等自有侧栏视图时 visible 为 false，必须卸载对话侧栏，不能挂成悬停浮层盖住目标侧栏。 */}
      {props.visible && <SidebarContent onUpgradeHistory={props.onUpgradeHistory} />}
      <SidebarSearch />
      {archive.dialog}
    </SidebarScope>
  );
}
function SidebarTaskRow({ row }: { row: Data }) {
  const { t } = useI18n();
  const {
    projectId,
    threadId,
    search,
    open,
    action,
    sidebarKey,
    sidebarGroup,
    rowSortMode,
    sortRows,
    organize,
    sidebarDrag,
    taskPlacement,
    placementKey,
    dropRequest,
    visibleRows,
    startRename,
  } = useSidebarContext();
  const confirmArchive = useContext(ArchiveConfirmContext);
  return (
    <MemoTaskItem
      key={`${row.owner.id}:${row.summary.id}`}
      id={row.summary.id}
      nested={!row.pinned}
      title={row.title}
      worktree={row.summary.worktree}
      cloud={Boolean(row.summary.cloud)}
      active={projectId === row.owner.id && threadId === row.summary.id}
      pinned={row.pinned}
      running={row.running}
      attention={row.attention}
      unread={row.unread}
      statePending={row.statePending}
      dragProps={{
        ...sidebarDrag.source(
          {
            type: "thread",
            id: row.summary.id,
            projectId: row.owner.id,
            group: placementKey(taskPlacement(row)),
          },
          row.owner.pending.some((entry: Data) => entry.params?.threadId === row.summary.id) ||
            !!search,
        ),
        ...sidebarDrag.target(`thread:${sidebarKey(row)}`, (source, edge) =>
          source.type === "thread"
            ? dropRequest(source, taskPlacement(row), edge, sidebarKey(row))
            : null,
        ),
      }}
      organizationActions={
        <>
          <DropdownMenuItem
            onClick={() =>
              organize({
                operation: "readThread",
                projectId: row.owner.id,
                threadId: row.summary.id,
                read: row.unread,
              })
            }
          >
            {row.unread ? t("common.navigation.markRead") : t("common.navigation.markUnread")}
          </DropdownMenuItem>
          {(
            [
              [-1, "common.navigation.moveUp"],
              [1, "common.navigation.moveDown"],
            ] as const
          ).map(([direction, label]) => {
            const siblings = sortRows(
              visibleRows.filter((candidate) => sidebarGroup(candidate) === sidebarGroup(row)),
              rowSortMode(row),
            );
            const index = siblings.findIndex(
              (candidate) => sidebarKey(candidate) === sidebarKey(row),
            );
            return (
              <DropdownMenuItem
                key={label}
                disabled={
                  rowSortMode(row) !== "manual" ||
                  index + direction < 0 ||
                  index + direction >= siblings.length
                }
                onClick={() =>
                  organize({
                    operation: "orderSidebarThread",
                    projectId: row.owner.id,
                    threadId: row.summary.id,
                    before:
                      direction < 0
                        ? sidebarKey(siblings[index - 1])
                        : siblings[index + 2]
                          ? sidebarKey(siblings[index + 2])
                          : null,
                  })
                }
              >
                {t(label)}
              </DropdownMenuItem>
            );
          })}
          <DropdownMenuSeparator />
        </>
      }
      archived={row.archived}
      disabled={row.owner.pending.some((entry: Data) => entry.params?.threadId === row.summary.id)}
      onSelect={() => void open(row.owner.id, row.summary.id)}
      onRename={() =>
        startRename(
          {
            operation: "renameThread",
            projectId: row.owner.id,
            threadId: row.summary.id,
          },
          row.title,
        )
      }
      onPin={() =>
        void action("library", {
          operation: "pinThread",
          projectId: row.owner.id,
          threadId: row.summary.id,
          pinned: !row.pinned,
        }).catch(() => {})
      }
      onArchive={() =>
        void (async () => {
          if (!(await confirmArchive())) return;
          await action("manage", {
            projectId: row.owner.id,
            threadId: row.summary.id,
            operation: "archive",
          });
        })().catch(() => {})
      }
    />
  );
}
function SidebarProjectGroup({ owner }: { owner: Data }) {
  const conversationCreateReadOnly = useConversationCreateReadOnly();
  const libraryReadOnly = useLibraryReadOnly();
  const { t } = useI18n();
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
    newTask,
    sortMode,
    sortRows,
    organize,
    sidebarDrag,
    projectPlacement,
    placementKey,
    dropRequest,
    visibleRows,
    startRename,
    projectVisibleCounts,
    setProjectVisibleCounts,
  } = useSidebarContext();
  const rows = sortRows(
    visibleRows.filter((r) => r.owner.id === owner.id && !r.pinned),
    sortMode("Projects"),
  );
  const collapsed = collapsedProjects[owner.id] ?? false;
  const visibleCount = projectVisibleCounts[owner.id] ?? 5;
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
          <span className="min-w-0 flex-1 truncate">
            {library.projects?.[owner.id]?.title || owner.root.split("/").pop()}
          </span>
        </Button>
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
                      project: library.projects?.[owner.id]?.title || owner.root.split("/").pop(),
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
                      library.projects?.[owner.id]?.title || owner.root.split("/").pop(),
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
                    organize({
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
                        organize({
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
                    organize({ operation: "hideProject", projectId: owner.id, hidden: true })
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
                  project: library.projects?.[owner.id]?.title || owner.root.split("/").pop(),
                })}
                title={t("common.navigation.newProjectChat", {
                  project: library.projects?.[owner.id]?.title || owner.root.split("/").pop(),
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
        <ul>
          {rows.slice(0, visibleCount).map((row) => (
            <SidebarTaskRow key={`${row.owner.id}:${row.summary.id}`} row={row} />
          ))}
        </ul>
        {rows.length > visibleCount && (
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
      </div>
    </section>
  );
}
function SidebarContent({ onUpgradeHistory }: { onUpgradeHistory?: () => void }) {
  const readOnly = useReadOnly();
  const conversationCreateReadOnly = useConversationCreateReadOnly();
  const libraryReadOnly = useLibraryReadOnly();
  const {
    library,
    projects,
    taskCenterOpen,
    pluginsOpen,
    sidebar,
    sidebarWidth,
    setSidebarWidth,
    collapsedProjects,
    toggleSidebarGroup,
    workspaceNavigation,
    applicationRail,
    archived,
    setSearchOpen,
    t,
    requestNavigation,
    choose,
    newTask,
    sidebarKey,
    sortMode,
    sortRows,
    organize,
    sidebarDrag,
    dropRequest,
    visibleRows,
    pinnedProjects,
    dragSource,
    dragTitle,
  } = useSidebarContext();
  const pinnedRows = sortRows(
    visibleRows.filter((r) => r.pinned),
    sortMode("Pinned"),
  );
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
        {
          <DndContext {...sidebarDrag.context}>
            <div className="sidebar-scroll">
              {(visibleRows.some((r) => r.pinned) ||
                projects.some((owner) => library.projects?.[owner.id]?.pinned) ||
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
                      expanded={!collapsedProjects["sidebar:pinned"]}
                      onToggle={() => toggleSidebarGroup("sidebar:pinned")}
                    />
                  </SidebarDragSurface>
                  <div id="sidebar-pinned" hidden={!!collapsedProjects["sidebar:pinned"]}>
                    {/* 置顶会话排在置顶项目之前，避免紧贴折叠项目正下方时被误看成该项目的子会话。 */}
                    {pinnedRows.length > 0 && (
                      <ul
                        className={pinnedProjects.length > 0 ? "sidebar-pinned-threads" : undefined}
                        data-sidebar-pinned-threads
                      >
                        {pinnedRows.map((row) => (
                          <SidebarTaskRow key={`${row.owner.id}:${row.summary.id}`} row={row} />
                        ))}
                      </ul>
                    )}
                    {pinnedProjects.map((owner) => (
                      <SidebarProjectGroup key={owner.id} owner={owner} />
                    ))}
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
                    expanded={!collapsedProjects["sidebar:projects"]}
                    onToggle={() => toggleSidebarGroup("sidebar:projects")}
                  />
                  {!libraryReadOnly && !readOnly && (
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
                  {(!libraryReadOnly || onUpgradeHistory) && (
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
                                ["Chats", "独立任务排序"],
                                ["Projects", "项目内任务排序"],
                                ["Pinned", "置顶项排序"],
                              ] as const
                            ).map(([area, label]) => (
                              <DropdownMenuSub key={area}>
                                <DropdownMenuSubTrigger>{label}</DropdownMenuSubTrigger>
                                <DropdownMenuSubContent>
                                  <DropdownMenuRadioGroup
                                    value={sortMode(area)}
                                    onValueChange={(value) =>
                                      organize({
                                        operation: "settings",
                                        key: `sidebarSort${area}`,
                                        value,
                                        order: visibleRows.map(sidebarKey),
                                      })
                                    }
                                  >
                                    {(
                                      [
                                        ["updated_at", "最近更新"],
                                        ["priority", "优先处理"],
                                        ["manual", "手动排序"],
                                      ] as const
                                    ).map(([value, title]) => (
                                      <DropdownMenuRadioItem key={value} value={value}>
                                        {title}
                                      </DropdownMenuRadioItem>
                                    ))}
                                  </DropdownMenuRadioGroup>
                                </DropdownMenuSubContent>
                              </DropdownMenuSub>
                            ))}
                            <DropdownMenuSeparator />
                            <DropdownMenuItem
                              onClick={() => organize({ operation: "markAllRead" })}
                            >
                              {t("common.navigation.markAllRead")}
                            </DropdownMenuItem>
                          </>
                        )}
                        {onUpgradeHistory && (
                          <>
                            {!libraryReadOnly && <DropdownMenuSeparator />}
                            <DropdownMenuItem onClick={onUpgradeHistory}>
                              {t("upgrade.history")}
                            </DropdownMenuItem>
                          </>
                        )}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                </SidebarDragSurface>
                <div id="sidebar-projects" hidden={!!collapsedProjects["sidebar:projects"]}>
                  {projects
                    .filter((owner) => !owner.projectless && !library.projects?.[owner.id]?.pinned)
                    .map((owner) => (
                      <SidebarProjectGroup key={owner.id} owner={owner} />
                    ))}
                  {!projects.length && (
                    <p className="empty-tasks">{t("common.navigation.openProject")}</p>
                  )}
                </div>
              </section>
              {visibleRows.some((row) => row.owner.projectless && !row.pinned) && (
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
                      expanded={!collapsedProjects["sidebar:chats"]}
                      onToggle={() => toggleSidebarGroup("sidebar:chats")}
                    />
                  </SidebarDragSurface>
                  <div id="sidebar-chats" hidden={!!collapsedProjects["sidebar:chats"]}>
                    <ul>
                      {sortRows(
                        visibleRows.filter((row) => row.owner.projectless && !row.pinned),
                        sortMode("Chats"),
                      ).map((row) => (
                        <SidebarTaskRow key={`${row.owner.id}:${row.summary.id}`} row={row} />
                      ))}
                    </ul>
                  </div>
                </section>
              )}
            </div>
            <DragOverlay dropAnimation={null}>
              {dragSource && <div className="sidebar-drag-preview">{dragTitle}</div>}
            </DragOverlay>
          </DndContext>
        }
      </>
    </NavigationSidebar>
  );
}
function SidebarSearch() {
  const { t } = useI18n();
  const { search, searchOpen, setSearch, setSearchOpen, open, visibleRows } = useSidebarContext();
  return (
    <>
      {searchOpen && (
        <div
          role="presentation"
          className="dialog-backdrop search-backdrop"
          onClick={() => {
            setSearchOpen(false);
            setSearch("");
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              setSearchOpen(false);
              setSearch("");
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
                setSearchOpen(false);
                setSearch("");
              }
            }}
          >
            <div className="search">
              <SearchIcon size={18} />
              <Input
                unstyled
                autoFocus
                aria-label={t("common.navigation.searchTasks")}
                placeholder={t("common.navigation.searchTasks")}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              <Button
                variant="ghost-subtle"
                size="icon"
                aria-label={t("common.navigation.closeSearch")}
                onClick={() => {
                  setSearchOpen(false);
                  setSearch("");
                }}
              >
                <DismissIcon size={14} />
              </Button>
            </div>
            <div className="search-results">
              {visibleRows.length ? (
                visibleRows.map((row) => (
                  <Button
                    unstyled
                    key={`${row.owner.id}:${row.summary.id}`}
                    onClick={() => {
                      setSearchOpen(false);
                      setSearch("");
                      void open(row.owner.id, row.summary.id);
                    }}
                  >
                    <i aria-hidden="true" className="size-4 shrink-0" />
                    <span>{row.title}</span>
                    <small>{row.owner.root.split("/").pop()}</small>
                  </Button>
                ))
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

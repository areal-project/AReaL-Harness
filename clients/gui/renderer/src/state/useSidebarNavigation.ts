import {
  useCallback,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { toast } from "../components/ui/toast.js";
import { errorText } from "../errors/errorCopy.js";
import { useI18n } from "../i18n/IntlProvider.js";
import type {
  Action,
  CommandParams,
  Data,
  PlatformServices,
  SidebarItem,
  Snapshot,
} from "../services.js";
import type { useGuardedNavigation } from "../settings/UnsavedChanges.js";
import { useSidebarDrag, type SidebarDragSource } from "../sidebarDrag.js";
import type { conversationCatalog } from "./conversationCatalog.js";
import type { createNavigationWorkspace } from "./navigationWorkspace.js";
import type { useWorkbenchAppearance } from "./useWorkbenchAppearance.js";

export type CatalogRow = ReturnType<typeof conversationCatalog>[number];

export type SidebarNavigationProps = {
  snapshot: Snapshot;
  services: Pick<PlatformServices, "fileOpen">;
  setError: (message: string) => void;
  projects: Data[];
  hiddenProjects?: Data[];
  summaries: ReturnType<typeof conversationCatalog>;
  projectId: string | undefined;
  threadId: string;
  taskCenterOpen: boolean;
  pluginsOpen: boolean;
  sidebar: boolean;
  visible: boolean;
  appearance: Pick<
    ReturnType<typeof useWorkbenchAppearance>,
    | "sidebarWidth"
    | "setSidebarWidth"
    | "collapsedProjects"
    | "setCollapsedProjects"
    | "toggleSidebarGroup"
  >;
  workspaceNavigation: ReactNode;
  applicationRail: ReactNode;
  navigation: ReturnType<typeof createNavigationWorkspace>;
  action: Action;
  requestNavigation: ReturnType<typeof useGuardedNavigation>;
  choose: () => Promise<void>;
  newTask: (projectId?: string) => void;
  open: (projectId: string, threadId: string) => Promise<void>;
  onOpenProjectTasks: (projectId: string) => void;
  closePanels: () => void;
  onUpgradeHistory?: () => void;
  /** 仅用于测试按项目显式覆盖展开行数，不影响生产默认 5 行分页。 */
  initialProjectVisibleCounts?: Record<string, number>;
};

export type SidebarActions = {
  selectThread: (ownerId: string, threadId: string) => void;
  renameThread: (ownerId: string, threadId: string, currentTitle: string) => void;
  togglePinThread: (ownerId: string, threadId: string, pinned: boolean) => void;
  archiveThread: (ownerId: string, threadId: string) => void;
  unarchiveThread: (ownerId: string, threadId: string) => void;
  toggleReadThread: (ownerId: string, threadId: string, unread: boolean) => void;
  moveThread: (
    ownerId: string,
    threadId: string,
    before: string | null,
    expandVisibleCount?: number,
  ) => void;
  resolveThreadDrop: (
    ownerId: string,
    threadId: string,
    pinned: boolean,
    projectless: boolean,
    source: SidebarDragSource,
    edge: "before" | "after",
  ) => Omit<
    Extract<CommandParams<"library">, { operation: "dropSidebar" }>,
    "expectedSidebarRevision"
  > | null;
};

const EMPTY_LIBRARY: NonNullable<Snapshot["library"]> = {};
const EMPTY_ROWS: readonly CatalogRow[] = [];

const compareActivity = (a: CatalogRow, b: CatalogRow) =>
  b.updatedAt - a.updatedAt ||
  a.activityRank - b.activityRank ||
  (b.summary.createdAt ?? 0) - (a.summary.createdAt ?? 0) ||
  a.summary.id.localeCompare(b.summary.id);

const rowPriorityRank = (row: CatalogRow) =>
  row.attention ? 4 : row.failed ? 3 : row.unread ? 2 : row.running ? 1 : 0;

export function sidebarKey(row: Pick<CatalogRow, "owner" | "summary">) {
  return `${row.owner.id}:${row.summary.id}`;
}

export function sidebarGroup(row: Pick<CatalogRow, "owner" | "pinned">) {
  return row.pinned ? "pinned" : row.owner.projectless ? "chats" : row.owner.id;
}

/**
 * 与 Host `library_commands.rs:407-423` 完全一致的线程权威分组标识：
 * 置顶优先于任意非空 `sectionId`；非置顶且带有历史 `sectionId` 的会话属于 `section:<id>`，
 * 其余按项目或独立任务归入 `project:<ownerId>` / `chats`。
 */
export function authoritativeThreadGroup(
  ownerId: string,
  threadId: string,
  pinned: boolean,
  projectless: boolean,
  library: NonNullable<Snapshot["library"]>,
): string {
  if (pinned) return "pinned";
  const sectionId = library.threads?.[`${ownerId}:${threadId}`]?.sectionId;
  if (typeof sectionId === "string" && sectionId.length > 0) {
    return `section:${sectionId}`;
  }
  return projectless ? "chats" : `project:${ownerId}`;
}

export function isSectionedThread(
  ownerId: string,
  threadId: string,
  pinned: boolean,
  library: NonNullable<Snapshot["library"]>,
): boolean {
  if (pinned) return false;
  const sectionId = library.threads?.[`${ownerId}:${threadId}`]?.sectionId;
  return typeof sectionId === "string" && sectionId.length > 0;
}

export function useSidebarNavigation(
  props: SidebarNavigationProps,
  confirmArchive: () => Promise<boolean>,
) {
  const { snapshot, projects, summaries, action, setError } = props;

  const { t } = useI18n();
  const view = useSyncExternalStore(
    props.navigation.subscribe,
    props.navigation.getSnapshot,
    props.navigation.getSnapshot,
  );
  const search = view.query;
  const archived = view.archived;
  const searchOpen = view.searchOpen;
  const setSearch = props.navigation.search;
  const setSearchOpen = useCallback(
    (open: boolean) => (open ? props.navigation.openSearch() : props.navigation.hideSearch()),
    [props.navigation],
  );
  const toggleArchive = props.navigation.toggleArchive;
  const library = snapshot.library ?? EMPTY_LIBRARY;
  const [projectVisibleCounts, setProjectVisibleCounts] = useState<Record<string, number>>(
    () => props.initialProjectVisibleCounts ?? {},
  );
  type Rename = {
    [O in "renameProject" | "renameThread" | "renameSection"]: Omit<
      Extract<CommandParams<"library">, { operation: O }>,
      "title"
    >;
  }["renameProject" | "renameThread" | "renameSection"];
  const [rename, setRename] = useState<Rename | null>(null);
  const [renameText, setRenameText] = useState("");
  const startRename = useCallback(
    (values: Rename, current: string) => {
      props.closePanels();
      setRename(values);
      setRenameText(current);
    },
    [props.closePanels],
  );
  const sortMode = useCallback(
    (area: "Chats" | "Projects" | "Pinned") =>
      library.settings?.[`sidebarSort${area}`] ?? library.settings?.sidebarSort ?? "updated_at",
    [library.settings],
  );
  const rowSortMode = useCallback(
    (row: CatalogRow) =>
      sortMode(row.pinned ? "Pinned" : row.owner.projectless ? "Chats" : "Projects"),
    [sortMode],
  );
  const sortRows = useCallback(
    (rows: readonly CatalogRow[], mode: string) => {
      const order: string[] = library.sidebarThreadOrder ?? [];
      const orderIndex =
        mode === "manual" && order.length > 0
          ? new Map(order.map((key, index) => [key, index]))
          : undefined;
      return [...rows].sort((a, b) => {
        if (mode === "manual") {
          const difference =
            (orderIndex?.get(sidebarKey(a)) ?? order.length) -
            (orderIndex?.get(sidebarKey(b)) ?? order.length);
          if (difference) return difference;
        }
        if (mode === "priority") {
          const difference = rowPriorityRank(b) - rowPriorityRank(a);
          if (difference) return difference;
        }
        return compareActivity(a, b);
      });
    },
    [library.sidebarThreadOrder],
  );
  const organize = useCallback(
    async (request: CommandParams<"library">): Promise<boolean> => {
      try {
        await action("library", request);
        return true;
      } catch (cause) {
        setError(errorText(t, cause));
        return false;
      }
    },
    [action, setError, t],
  );
  const restoreHiddenProject = useCallback(
    async (projectId: string, projectName: string): Promise<boolean> => {
      const ok = await organize({ operation: "hideProject", projectId, hidden: false });
      if (ok) {
        toast(t("common.navigation.projectRestored", { project: projectName }), "success");
      }
      return ok;
    },
    [organize, t],
  );
  const sidebarDrag = useSidebarDrag(
    (request) => action("library", request),
    library.sidebarRevision ?? 0,
  );
  const taskPlacement = useCallback(
    (row: Pick<CatalogRow, "owner" | "pinned">): SidebarItem =>
      row.pinned
        ? { type: "pinned" }
        : row.owner.projectless
          ? { type: "chats" }
          : { type: "project", id: row.owner.id },
    [],
  );
  const projectPlacement = useCallback(
    (id: string): SidebarItem =>
      library.projects?.[id]?.pinned ? { type: "pinned" } : { type: "projects" },
    [library.projects],
  );
  const placementKey = useCallback(
    (target: SidebarItem) => (target.id ? `${target.type}:${target.id}` : target.type),
    [],
  );
  const visibleRows = useMemo(
    () =>
      [...summaries]
        .sort(compareActivity)
        .filter(
          (r) =>
            !!r.archived === archived &&
            (!search || `${r.title} ${r.owner.root}`.toLowerCase().includes(search.toLowerCase())),
        ),
    [summaries, archived, search],
  );
  // 预计算每个侧栏分组的有序行列表，彻底消除单行渲染内 O(R × N log N) 重复过滤排序。
  const sortedGroups = useMemo(() => {
    const buckets = new Map<string, CatalogRow[]>();
    for (const row of visibleRows) {
      const group = sidebarGroup(row);
      let list = buckets.get(group);
      if (!list) {
        list = [];
        buckets.set(group, list);
      }
      list.push(row);
    }
    const result = new Map<string, readonly CatalogRow[]>();
    for (const [group, list] of buckets) {
      const mode =
        group === "pinned"
          ? sortMode("Pinned")
          : group === "chats"
            ? sortMode("Chats")
            : sortMode("Projects");
      result.set(group, sortRows(list, mode));
    }
    return result;
  }, [visibleRows, sortMode, sortRows]);
  const pinnedProjects = useMemo(() => {
    const mode =
      library.settings?.sidebarSortPinned ?? library.settings?.sidebarSort ?? "updated_at";
    return projects
      .filter((owner) => !owner.projectless && library.projects?.[owner.id]?.pinned)
      .sort((a, b) => {
        if (mode === "manual") return 0;
        const rows = (owner: Data) => visibleRows.filter((row) => row.owner.id === owner.id);
        if (mode === "priority") {
          const priority = (owner: Data) =>
            Math.max(0, ...rows(owner).map((row) => rowPriorityRank(row)));
          const difference = priority(b) - priority(a);
          if (difference) return difference;
        }
        return (
          Math.max(0, ...rows(b).map((row) => row.updatedAt)) -
          Math.max(0, ...rows(a).map((row) => row.updatedAt))
        );
      });
  }, [projects, library, visibleRows]);
  const hiddenProjects = useMemo(
    () =>
      props.hiddenProjects ??
      snapshot.projects.filter((p) => !p.projectless && library.projects?.[p.id]?.hidden === true),
    [props.hiddenProjects, snapshot.projects, library.projects],
  );
  const hasAnyUnknownCatalog = useMemo(
    () =>
      snapshot.projects.some(
        (owner) =>
          owner.hasUnknownMemberSummaries === true ||
          (owner.summariesLoaded === false && owner.summariesFreshness === "unknown"),
      ),
    [snapshot.projects],
  );
  const dropRequest = useCallback(
    (
      source: SidebarDragSource,
      target: SidebarItem,
      edge: "before" | "after",
      anchor: string | null = null,
    ): Omit<
      Extract<CommandParams<"library">, { operation: "dropSidebar" }>,
      "expectedSidebarRevision"
    > | null => {
      if (source.type === "section") return null;
      if (source.type === "thread" && target.type === "projects")
        target = snapshot.projects.find((p) => p.id === source.projectId)?.projectless
          ? { type: "chats" }
          : { type: "project", id: source.projectId };
      if (source.type === "thread" && target.type === "project" && target.id !== source.projectId)
        return null;
      if (source.type === "project" && target.type === "project") return null;
      const key = source.type === "thread" ? `${source.projectId}:${source.id}` : source.id;
      if (anchor === key) return null;
      const targetGroup =
        target.type === "pinned"
          ? "pinned"
          : target.type === "chats"
            ? "chats"
            : target.type === "project" && target.id
              ? target.id
              : "";
      const targetAuthoritativeGroup =
        target.type === "pinned"
          ? "pinned"
          : target.type === "chats"
            ? "chats"
            : target.type === "project" && target.id
              ? `project:${target.id}`
              : "";
      const order =
        source.type === "thread"
          ? (sortedGroups.get(targetGroup) ?? EMPTY_ROWS)
              .filter(
                (row) =>
                  authoritativeThreadGroup(
                    row.owner.id,
                    row.summary.id,
                    row.pinned,
                    Boolean(row.owner.projectless),
                    library,
                  ) === targetAuthoritativeGroup,
              )
              .map(sidebarKey)
          : (target.type === "pinned" ? pinnedProjects : projects)
              .filter((owner) => placementKey(projectPlacement(owner.id)) === placementKey(target))
              .map((owner) => owner.id);
      if (source.type === "thread" && anchor !== null && !order.includes(anchor)) {
        return null;
      }
      return { operation: "dropSidebar", source, target, anchor, edge, order };
    },
    [
      snapshot.projects,
      sortedGroups,
      library,
      pinnedProjects,
      projects,
      placementKey,
      projectPlacement,
    ],
  );

  // 通过 ref 保持叶子行动作上下文引用永恒稳定，避免任意流式帧导致未变兄弟行重渲染。
  const latestRef = useRef({
    open: props.open,
    startRename,
    action,
    organize,
    confirmArchive,
    dropRequest,
    library,
    setProjectVisibleCounts,
  });
  latestRef.current = {
    open: props.open,
    startRename,
    action,
    organize,
    confirmArchive,
    dropRequest,
    library,
    setProjectVisibleCounts,
  };
  const actions = useMemo<SidebarActions>(
    () => ({
      selectThread: (ownerId, threadId) => {
        void latestRef.current.open(ownerId, threadId);
      },
      renameThread: (ownerId, threadId, currentTitle) => {
        latestRef.current.startRename(
          { operation: "renameThread", projectId: ownerId, threadId },
          currentTitle,
        );
      },
      togglePinThread: (ownerId, threadId, pinned) => {
        void latestRef.current
          .action("library", {
            operation: "pinThread",
            projectId: ownerId,
            threadId,
            pinned: !pinned,
          })
          .catch(() => {});
      },
      archiveThread: (ownerId, threadId) => {
        void (async () => {
          if (!(await latestRef.current.confirmArchive())) return;
          await latestRef.current.action("manage", {
            projectId: ownerId,
            threadId,
            operation: "archive",
          });
        })().catch(() => {});
      },
      unarchiveThread: (ownerId, threadId) => {
        void latestRef.current
          .action("manage", {
            projectId: ownerId,
            threadId,
            operation: "unarchive",
          })
          .catch(() => {});
      },
      toggleReadThread: (ownerId, threadId, unread) => {
        void latestRef.current.organize({
          operation: "readThread",
          projectId: ownerId,
          threadId,
          read: unread,
        });
      },
      moveThread: (ownerId, threadId, before, expandVisibleCount) => {
        if (typeof expandVisibleCount === "number") {
          latestRef.current.setProjectVisibleCounts((current) => {
            const existing = current[ownerId] ?? 5;
            if (existing >= expandVisibleCount) return current;
            return { ...current, [ownerId]: expandVisibleCount };
          });
        }
        void latestRef.current.organize({
          operation: "orderSidebarThread",
          projectId: ownerId,
          threadId,
          before,
        });
      },
      resolveThreadDrop: (ownerId, threadId, pinned, projectless, source, edge) => {
        if (source.type !== "thread") return null;
        // 带 sectionId 的非置顶会话权威归属为 section:<S>，禁止作为普通分组落点锚点。
        if (isSectionedThread(ownerId, threadId, pinned, latestRef.current.library)) {
          return null;
        }
        const target: SidebarItem = pinned
          ? { type: "pinned" }
          : projectless
            ? { type: "chats" }
            : { type: "project", id: ownerId };
        return latestRef.current.dropRequest(source, target, edge, `${ownerId}:${threadId}`);
      },
    }),
    [],
  );

  const dragSource = sidebarDrag.active;
  const dragRow =
    dragSource?.type === "thread"
      ? summaries.find(
          (row) => row.summary.id === dragSource.id && row.owner.id === dragSource.projectId,
        )
      : undefined;
  const dragTitle = !dragSource
    ? ""
    : dragSource.type === "thread"
      ? dragRow
        ? dragRow.isUntitledFallback
          ? t("common.navigation.newConversation")
          : dragRow.title
        : ""
      : dragSource.type === "section"
        ? ""
        : library.projects?.[dragSource.id]?.title ||
          projects
            .find((owner) => owner.id === dragSource.id)
            ?.root.split("/")
            .pop();

  return {
    services: props.services,
    setError: props.setError,
    library,
    projects,
    hiddenProjects,
    hasAnyUnknownCatalog,
    summaries,
    projectId: props.projectId,
    threadId: props.threadId,
    taskCenterOpen: props.taskCenterOpen,
    pluginsOpen: props.pluginsOpen,
    sidebar: props.sidebar,
    sidebarWidth: props.appearance.sidebarWidth,
    setSidebarWidth: props.appearance.setSidebarWidth,
    collapsedProjects: props.appearance.collapsedProjects,
    setCollapsedProjects: props.appearance.setCollapsedProjects,
    toggleSidebarGroup: props.appearance.toggleSidebarGroup,
    workspaceNavigation: props.workspaceNavigation,
    applicationRail: props.applicationRail,
    search,
    archived,
    searchOpen,
    setSearch,
    setSearchOpen,
    toggleArchive,
    t,
    requestNavigation: props.requestNavigation,
    choose: props.choose,
    newTask: props.newTask,
    open: props.open,
    action,
    sidebarKey,
    sidebarGroup,
    sortMode,
    rowSortMode,
    sortRows,
    sortedGroups,
    organize,
    restoreHiddenProject,
    sidebarDrag,
    taskPlacement,
    projectPlacement,
    placementKey,
    dropRequest,
    visibleRows,
    pinnedProjects,
    dragSource,
    dragTitle,
    startRename,
    projectVisibleCounts,
    setProjectVisibleCounts,
    rename,
    setRename,
    renameText,
    setRenameText,
    onOpenProjectTasks: props.onOpenProjectTasks,
    actions,
  };
}

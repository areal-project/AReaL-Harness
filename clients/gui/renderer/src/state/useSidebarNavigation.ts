import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { toast } from "../state/toastBus.js";
import { errorText } from "../errors/errorCopy.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { safeReadPreferenceJson, safeWritePreference } from "../resilience/safeStorage.js";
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
import {
  DEFAULT_PROJECT_VISIBLE_COUNT,
  SIDEBAR_VISIBLE_COUNTS_KEY,
  sanitizeProjectVisibleCounts,
  type useWorkbenchAppearance,
} from "./useWorkbenchAppearance.js";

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
  conversationActive: boolean;
  sidebar: boolean;
  visible: boolean;
  appearance: Pick<
    ReturnType<typeof useWorkbenchAppearance>,
    | "sidebarWidth"
    | "setSidebarWidth"
    | "collapsedProjects"
    | "setCollapsedProjects"
    | "toggleSidebarGroup"
  > &
    Partial<
      Pick<
        ReturnType<typeof useWorkbenchAppearance>,
        "projectVisibleCounts" | "setProjectVisibleCounts"
      >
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
  toggleProjectCollapsed: (ownerId: string) => void;
  showMoreProjectRows: (ownerId: string) => void;
  newProjectChat: (ownerId: string) => void;
  renameProject: (ownerId: string, currentTitle: string) => void;
  openProjectDefault: (ownerId: string) => void;
  revealProject: (ownerId: string) => void;
  togglePinProject: (ownerId: string, pinned: boolean) => void;
  moveProjectToSection: (ownerId: string, sectionId: string | null) => void;
  moveProjectOrder: (ownerId: string, before: string | null) => void;
  hideProject: (ownerId: string) => void;
  resolveProjectDrop: (
    ownerId: string,
    source: SidebarDragSource,
    edge: "before" | "after",
  ) => Omit<
    Extract<CommandParams<"library">, { operation: "dropSidebar" }>,
    "expectedSidebarRevision"
  > | null;
  toggleSectionCollapsed: (sectionId: string) => void;
  renameSection: (sectionId: string, currentTitle: string) => void;
  orderSection: (sectionId: string, before: string | null) => void;
  deleteSection: (section: SidebarSection) => void;
  resolveSectionDrop: (
    sectionId: string,
    source: SidebarDragSource,
    edge: "before" | "after",
  ) => Omit<
    Extract<CommandParams<"library">, { operation: "dropSidebar" }>,
    "expectedSidebarRevision"
  > | null;
  resolveZoneDrop: (
    zone: "pinned" | "projects" | "chats",
    source: SidebarDragSource,
    edge: "before" | "after",
  ) => Omit<
    Extract<CommandParams<"library">, { operation: "dropSidebar" }>,
    "expectedSidebarRevision"
  > | null;
};

const EMPTY_LIBRARY: NonNullable<Snapshot["library"]> = {};
const EMPTY_ROWS: readonly CatalogRow[] = [];
const EMPTY_PROJECTS: readonly Data[] = [];

const compareActivity = (a: CatalogRow, b: CatalogRow) =>
  b.updatedAt - a.updatedAt ||
  a.activityRank - b.activityRank ||
  (b.summary.createdAt ?? 0) - (a.summary.createdAt ?? 0) ||
  a.summary.id.localeCompare(b.summary.id);

const rowPriorityRank = (row: CatalogRow) =>
  row.attention ? 4 : row.failed && row.unread ? 3 : row.unread ? 2 : row.running ? 1 : 0;

function sameSidebarRow(a: CatalogRow, b: CatalogRow): boolean {
  if (a === b) return true;
  if (
    a.owner.id !== b.owner.id ||
    a.summary.id !== b.summary.id ||
    a.title !== b.title ||
    a.isUntitledFallback !== b.isUntitledFallback ||
    a.pinned !== b.pinned ||
    a.archived !== b.archived ||
    a.running !== b.running ||
    a.attention !== b.attention ||
    a.failed !== b.failed ||
    a.unread !== b.unread ||
    a.statePending !== b.statePending ||
    a.stageKind !== b.stageKind ||
    a.stageStepDone !== b.stageStepDone ||
    a.stageStepTotal !== b.stageStepTotal ||
    a.stageToolCategory !== b.stageToolCategory ||
    a.stageErrorCode !== b.stageErrorCode ||
    a.updatedAt !== b.updatedAt ||
    a.activityRank !== b.activityRank ||
    Boolean(a.owner.projectless) !== Boolean(b.owner.projectless) ||
    Boolean(a.summary.cloud) !== Boolean(b.summary.cloud)
  ) {
    return false;
  }
  const wa = a.summary.worktree as
    | { branch?: string; directory?: string; state?: string }
    | undefined;
  const wb = b.summary.worktree as
    | { branch?: string; directory?: string; state?: string }
    | undefined;
  if (
    wa !== wb &&
    (wa?.branch !== wb?.branch || wa?.directory !== wb?.directory || wa?.state !== wb?.state)
  ) {
    return false;
  }
  const pa = a.owner.pending;
  const pb = b.owner.pending;
  const paLen = pa?.length ?? 0;
  const pbLen = pb?.length ?? 0;
  if (paLen !== pbLen) return false;
  if (paLen > 0 && pa !== pb) return false;
  return true;
}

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

/**
 * 与 Host `library_commands.rs:407-423` 完全一致的项目权威分组标识：
 * 置顶优先于任意非空（含悬空）`sectionId`；非置顶且存储了非空 `sectionId` 时原样输出 `section:<id>`，
 * 以便用户能将悬空分组中的项目拖出到有效分组。
 */
export function authoritativeProjectGroup(
  projectId: string,
  library: NonNullable<Snapshot["library"]>,
): string {
  const metadata = library.projects?.[projectId];
  if (metadata?.pinned) return "pinned";
  const sectionId = metadata?.sectionId;
  if (typeof sectionId === "string" && sectionId.length > 0) {
    return `section:${sectionId}`;
  }
  return "projects";
}

export type SidebarSection = {
  id: string;
  title: string;
};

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
  const [fallbackVisibleCounts, setFallbackVisibleCounts] = useState<Record<string, number>>(
    () =>
      props.initialProjectVisibleCounts ??
      sanitizeProjectVisibleCounts(safeReadPreferenceJson<unknown>(SIDEBAR_VISIBLE_COUNTS_KEY, {})),
  );
  const usesExternalVisibleCounts = Boolean(
    props.appearance.projectVisibleCounts && props.appearance.setProjectVisibleCounts,
  );
  const projectVisibleCounts = usesExternalVisibleCounts
    ? props.appearance.projectVisibleCounts!
    : fallbackVisibleCounts;
  const setProjectVisibleCounts = usesExternalVisibleCounts
    ? props.appearance.setProjectVisibleCounts!
    : setFallbackVisibleCounts;
  useEffect(() => {
    if (usesExternalVisibleCounts || props.initialProjectVisibleCounts) return;
    safeWritePreference(SIDEBAR_VISIBLE_COUNTS_KEY, JSON.stringify(fallbackVisibleCounts));
  }, [usesExternalVisibleCounts, props.initialProjectVisibleCounts, fallbackVisibleCounts]);
  // 懒清理已删除项目的分页条数记录（启动期项目尚未加载时跳过）。
  useEffect(() => {
    if (snapshot.projects.length === 0) return;
    const validIds = new Set(snapshot.projects.map((p) => p.id as string));
    setProjectVisibleCounts((current) => {
      const keys = Object.keys(current);
      if (keys.every((key) => validIds.has(key))) return current;
      const next: Record<string, number> = {};
      for (const key of keys) {
        if (validIds.has(key)) next[key] = current[key];
      }
      return next;
    });
  }, [snapshot.projects, setProjectVisibleCounts]);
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
  const [createSectionOpen, setCreateSectionOpen] = useState(false);
  const [createSectionTitle, setCreateSectionTitle] = useState("");
  const openCreateSection = useCallback(() => {
    props.closePanels();
    setCreateSectionTitle("");
    setCreateSectionOpen(true);
  }, [props.closePanels]);
  const [deletingSection, setDeletingSection] = useState<SidebarSection | null>(null);
  const [deletingSectionPending, setDeletingSectionPending] = useState(false);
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
  const sidebarDrag = useSidebarDrag((request) => organize(request), library.sidebarRevision ?? 0);
  const confirmDeleteSection = useCallback(async () => {
    if (!deletingSection || deletingSectionPending) return;
    setDeletingSectionPending(true);
    try {
      const ok = await organize({ operation: "removeSection", sectionId: deletingSection.id });
      if (ok) {
        setDeletingSection(null);
      }
    } finally {
      setDeletingSectionPending(false);
    }
  }, [deletingSection, deletingSectionPending, organize]);
  const sections = useMemo<readonly SidebarSection[]>(
    () =>
      Array.isArray(library.sections)
        ? library.sections.filter((section): section is SidebarSection =>
            Boolean(
              section &&
              typeof section.id === "string" &&
              section.id.length > 0 &&
              typeof section.title === "string",
            ),
          )
        : [],
    [library.sections],
  );
  const existingSectionIds = useMemo(
    () => new Set(sections.map((section) => section.id)),
    [sections],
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
    (id: string): SidebarItem => {
      const meta = library.projects?.[id];
      if (meta?.pinned) return { type: "pinned" };
      const sectionId = meta?.sectionId;
      if (
        typeof sectionId === "string" &&
        sectionId.length > 0 &&
        existingSectionIds.has(sectionId)
      ) {
        return { type: "section", id: sectionId };
      }
      return { type: "projects" };
    },
    [library.projects, existingSectionIds],
  );
  const projectDropTarget = useCallback(
    (id: string): SidebarItem | null => {
      const meta = library.projects?.[id];
      if (meta?.pinned) return { type: "pinned" };
      const sectionId = meta?.sectionId;
      if (typeof sectionId === "string" && sectionId.length > 0) {
        return existingSectionIds.has(sectionId) ? { type: "section", id: sectionId } : null;
      }
      return { type: "projects" };
    },
    [library.projects, existingSectionIds],
  );
  const placementKey = useCallback(
    (target: SidebarItem) => (target.id ? `${target.type}:${target.id}` : target.type),
    [],
  );
  const visibleRows = useMemo(
    () =>
      summaries.filter(
        (r) =>
          !!r.archived === archived &&
          (!search || `${r.title} ${r.owner.root}`.toLowerCase().includes(search.toLowerCase())),
      ),
    [summaries, archived, search],
  );
  // 预计算每个侧栏分组的有序行列表，并按组复用未变数组引用，让未流式更新的项目分组整组命中 React.memo。
  const sortedGroupCacheRef = useRef<{
    map: Map<string, readonly CatalogRow[]>;
    entries: Map<
      string,
      {
        mode: string;
        orderRef: readonly string[] | undefined;
        raw: readonly CatalogRow[];
        sorted: readonly CatalogRow[];
      }
    >;
  }>({ map: new Map(), entries: new Map() });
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
    const prevCache = sortedGroupCacheRef.current.entries;
    const prevMap = sortedGroupCacheRef.current.map;
    const nextCache = new Map<
      string,
      {
        mode: string;
        orderRef: readonly string[] | undefined;
        raw: readonly CatalogRow[];
        sorted: readonly CatalogRow[];
      }
    >();
    const orderRef = library.sidebarThreadOrder;
    const result = new Map<string, readonly CatalogRow[]>();
    let anyGroupChanged = prevMap.size !== buckets.size;
    for (const [group, list] of buckets) {
      const mode =
        group === "pinned"
          ? sortMode("Pinned")
          : group === "chats"
            ? sortMode("Chats")
            : sortMode("Projects");
      const cached = prevCache.get(group);
      if (
        cached &&
        cached.mode === mode &&
        cached.orderRef === orderRef &&
        cached.raw.length === list.length &&
        cached.raw.every((row, index) => row === list[index])
      ) {
        nextCache.set(group, cached);
        result.set(group, cached.sorted);
      } else {
        const sorted = sortRows(list, mode);
        if (
          cached &&
          cached.sorted.length === sorted.length &&
          cached.sorted.every((row, index) => sameSidebarRow(row, sorted[index]))
        ) {
          nextCache.set(group, { mode, orderRef, raw: list, sorted: cached.sorted });
          result.set(group, cached.sorted);
        } else {
          anyGroupChanged = true;
          nextCache.set(group, { mode, orderRef, raw: list, sorted });
          result.set(group, sorted);
        }
      }
    }
    if (!anyGroupChanged) {
      sortedGroupCacheRef.current = { map: prevMap, entries: nextCache };
      return prevMap;
    }
    sortedGroupCacheRef.current = { map: result, entries: nextCache };
    return result;
  }, [visibleRows, sortMode, sortRows, library.sidebarThreadOrder]);
  const pinnedProjectsCacheRef = useRef<readonly Data[]>(EMPTY_PROJECTS);
  const pinnedProjects = useMemo(() => {
    const mode =
      library.settings?.sidebarSortPinned ?? library.settings?.sidebarSort ?? "updated_at";
    const list = projects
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
    if (list.length === 0) {
      pinnedProjectsCacheRef.current = EMPTY_PROJECTS;
      return EMPTY_PROJECTS;
    }
    const prev = pinnedProjectsCacheRef.current;
    if (prev.length === list.length && prev.every((item, idx) => item === list[idx])) {
      return prev;
    }
    pinnedProjectsCacheRef.current = list;
    return list;
  }, [projects, library, visibleRows]);
  const hiddenProjectsCacheRef = useRef<readonly Data[]>(EMPTY_PROJECTS);
  const hiddenProjects = useMemo(() => {
    if (props.hiddenProjects) return props.hiddenProjects;
    const list = snapshot.projects.filter(
      (p) => !p.projectless && library.projects?.[p.id]?.hidden === true,
    );
    if (list.length === 0) {
      hiddenProjectsCacheRef.current = EMPTY_PROJECTS;
      return EMPTY_PROJECTS;
    }
    const prev = hiddenProjectsCacheRef.current;
    if (prev.length === list.length && prev.every((item, idx) => item === list[idx])) {
      return prev;
    }
    hiddenProjectsCacheRef.current = list;
    return list;
  }, [props.hiddenProjects, snapshot.projects, library.projects]);
  const hasAnyUnknownCatalog = useMemo(
    () =>
      snapshot.projects.some(
        (owner) =>
          owner.hasUnknownMemberSummaries === true ||
          (owner.summariesLoaded === false && owner.summariesFreshness === "unknown"),
      ),
    [snapshot.projects],
  );
  const unsectionedProjectsCacheRef = useRef<readonly Data[]>(EMPTY_PROJECTS);
  const unsectionedProjects = useMemo(() => {
    const list = projects.filter((owner) => {
      if (owner.projectless || library.projects?.[owner.id]?.pinned) return false;
      const sectionId = library.projects?.[owner.id]?.sectionId;
      return !(
        typeof sectionId === "string" &&
        sectionId.length > 0 &&
        existingSectionIds.has(sectionId)
      );
    });
    const prev = unsectionedProjectsCacheRef.current;
    if (
      prev.length === list.length &&
      prev.every(
        (item, idx) =>
          item.id === list[idx].id &&
          item.root === list[idx].root &&
          item.migration === list[idx].migration &&
          item.state?.connected === list[idx].state?.connected,
      )
    ) {
      return prev;
    }
    unsectionedProjectsCacheRef.current = list;
    return list;
  }, [projects, library.projects, existingSectionIds]);
  const sectionProjectsMap = useMemo(() => {
    const map = new Map<string, Data[]>();
    for (const section of sections) {
      map.set(section.id, []);
    }
    for (const owner of projects) {
      if (owner.projectless || library.projects?.[owner.id]?.pinned) continue;
      const sectionId = library.projects?.[owner.id]?.sectionId;
      if (typeof sectionId === "string" && sectionId.length > 0 && map.has(sectionId)) {
        map.get(sectionId)!.push(owner);
      }
    }
    return map;
  }, [sections, projects, library.projects]);
  // 按分组复用成员项目数组与 Map 引用：流式输出未改分组归属时，所有自定义分组与树容器整组命中 React.memo。
  const sectionProjectsCacheRef = useRef<Map<string, readonly Data[]>>(new Map());
  const stableSectionProjectsMap = useMemo(() => {
    const prev = sectionProjectsCacheRef.current;
    const next = new Map<string, readonly Data[]>();
    let changed = prev.size !== sectionProjectsMap.size;
    for (const [id, list] of sectionProjectsMap) {
      const cached = prev.get(id);
      if (
        cached &&
        cached.length === list.length &&
        cached.every(
          (owner, index) =>
            owner.id === list[index].id &&
            owner.root === list[index].root &&
            owner.migration === list[index].migration &&
            owner.state?.connected === list[index].state?.connected,
        )
      ) {
        next.set(id, cached);
      } else {
        changed = true;
        next.set(id, list);
      }
    }
    if (!changed) return prev;
    sectionProjectsCacheRef.current = next;
    return next;
  }, [sectionProjectsMap]);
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
      if (source.type === "section") {
        if (
          target.type !== "section" ||
          !target.id ||
          target.id === source.id ||
          !existingSectionIds.has(source.id) ||
          !existingSectionIds.has(target.id)
        ) {
          return null;
        }
        // 分组重排严禁携带 order 和 anchor，严格对齐 Host library_commands.rs:446-463。
        return { operation: "dropSidebar", source, target, edge };
      }
      if (source.type === "project") {
        if (target.type === "project" || target.type === "chats") return null;
        if (snapshot.projects.find((p) => p.id === source.id)?.projectless) return null;
        if (target.type === "section" && (!target.id || !existingSectionIds.has(target.id))) {
          return null;
        }
        if (anchor === source.id) return null;
        const targetAuthoritativeGroup =
          target.type === "pinned"
            ? "pinned"
            : target.type === "section" && target.id
              ? `section:${target.id}`
              : "projects";
        const pool = target.type === "pinned" ? pinnedProjects : projects;
        const order = pool
          .filter(
            (owner) =>
              !owner.projectless &&
              authoritativeProjectGroup(owner.id, library) === targetAuthoritativeGroup,
          )
          .map((owner) => owner.id);
        if (anchor !== null && !order.includes(anchor)) return null;
        return anchor === null
          ? { operation: "dropSidebar", source, target, anchor: null, order }
          : { operation: "dropSidebar", source, target, anchor, edge, order };
      }
      // 会话不拖入项目分组，保持归属于项目、置顶或独立任务。
      if (target.type === "section") return null;
      if (target.type === "projects") {
        target = snapshot.projects.find((p) => p.id === source.projectId)?.projectless
          ? { type: "chats" }
          : { type: "project", id: source.projectId };
      }
      if (target.type === "project" && target.id !== source.projectId) return null;
      const key = `${source.projectId}:${source.id}`;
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
      const order = (sortedGroups.get(targetGroup) ?? EMPTY_ROWS)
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
        .map(sidebarKey);
      if (anchor !== null && !order.includes(anchor)) {
        return null;
      }
      return { operation: "dropSidebar", source, target, anchor, edge, order };
    },
    [snapshot.projects, sortedGroups, library, pinnedProjects, projects, existingSectionIds],
  );

  const open = async (projectId: string, threadId: string) => {
    await props.requestNavigation(() => void props.open(projectId, threadId));
  };

  // 通过 ref 保持叶子行与项目分组动作上下文引用永恒稳定，避免任意流式帧导致未变项目或兄弟行重渲染。
  const latestRef = useRef({
    open,
    newTask: props.newTask,
    services: props.services,
    setError: props.setError,
    setCollapsedProjects: props.appearance.setCollapsedProjects,
    toggleSidebarGroup: props.appearance.toggleSidebarGroup,
    setDeletingSection,
    t,
    startRename,
    action,
    organize,
    confirmArchive,
    dropRequest,
    projectDropTarget,
    library,
    setProjectVisibleCounts,
  });
  latestRef.current = {
    open,
    newTask: props.newTask,
    services: props.services,
    setError: props.setError,
    setCollapsedProjects: props.appearance.setCollapsedProjects,
    toggleSidebarGroup: props.appearance.toggleSidebarGroup,
    setDeletingSection,
    t,
    startRename,
    action,
    organize,
    confirmArchive,
    dropRequest,
    projectDropTarget,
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
          .catch((cause) => latestRef.current.setError(errorText(latestRef.current.t, cause)));
      },
      archiveThread: (ownerId, threadId) => {
        void (async () => {
          if (!(await latestRef.current.confirmArchive())) return;
          await latestRef.current.action("manage", {
            projectId: ownerId,
            threadId,
            operation: "archive",
          });
        })().catch((cause) => latestRef.current.setError(errorText(latestRef.current.t, cause)));
      },
      unarchiveThread: (ownerId, threadId) => {
        void latestRef.current
          .action("manage", {
            projectId: ownerId,
            threadId,
            operation: "unarchive",
          })
          .catch((cause) => latestRef.current.setError(errorText(latestRef.current.t, cause)));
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
            const existing = current[ownerId] ?? DEFAULT_PROJECT_VISIBLE_COUNT;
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
      toggleProjectCollapsed: (ownerId) => {
        latestRef.current.setCollapsedProjects((current) => ({
          ...current,
          [ownerId]: !current[ownerId],
        }));
      },
      showMoreProjectRows: (ownerId) => {
        latestRef.current.setProjectVisibleCounts((current) => ({
          ...current,
          [ownerId]: (current[ownerId] ?? DEFAULT_PROJECT_VISIBLE_COUNT) + 5,
        }));
      },
      newProjectChat: (ownerId) => {
        latestRef.current.newTask(ownerId);
      },
      renameProject: (ownerId, currentTitle) => {
        latestRef.current.startRename(
          { operation: "renameProject", projectId: ownerId },
          currentTitle,
        );
      },
      openProjectDefault: (ownerId) => {
        void latestRef.current.services
          .fileOpen?.({ operation: "open", projectId: ownerId, path: "." })
          .catch((cause) => latestRef.current.setError(errorText(latestRef.current.t, cause)));
      },
      revealProject: (ownerId) => {
        void latestRef.current.services
          .fileOpen?.({ operation: "reveal", projectId: ownerId, path: "." })
          .catch((cause) => latestRef.current.setError(errorText(latestRef.current.t, cause)));
      },
      togglePinProject: (ownerId, pinned) => {
        void latestRef.current.organize({
          operation: "pinProject",
          projectId: ownerId,
          pinned: !pinned,
        });
      },
      moveProjectToSection: (ownerId, sectionId) => {
        void latestRef.current.organize({
          operation: "moveProject",
          projectId: ownerId,
          sectionId,
        });
      },
      moveProjectOrder: (ownerId, before) => {
        void latestRef.current.organize({
          operation: "orderProject",
          projectId: ownerId,
          before,
        });
      },
      hideProject: (ownerId) => {
        void latestRef.current.organize({
          operation: "hideProject",
          projectId: ownerId,
          hidden: true,
        });
      },
      resolveProjectDrop: (ownerId, source, edge) => {
        if (source.type === "thread") {
          return latestRef.current.dropRequest(source, { type: "project", id: ownerId }, edge);
        }
        if (source.type === "project") {
          const destination = latestRef.current.projectDropTarget(ownerId);
          return destination
            ? latestRef.current.dropRequest(source, destination, edge, ownerId)
            : null;
        }
        return null;
      },
      toggleSectionCollapsed: (sectionId) => {
        latestRef.current.toggleSidebarGroup(`section:${sectionId}`);
      },
      renameSection: (sectionId, currentTitle) => {
        latestRef.current.startRename({ operation: "renameSection", sectionId }, currentTitle);
      },
      orderSection: (sectionId, before) => {
        void latestRef.current.organize({ operation: "orderSection", sectionId, before });
      },
      deleteSection: (section) => {
        latestRef.current.setDeletingSection(section);
      },
      resolveSectionDrop: (sectionId, source, edge) =>
        source.type === "project"
          ? latestRef.current.dropRequest(source, { type: "section", id: sectionId }, edge, null)
          : source.type === "section"
            ? latestRef.current.dropRequest(source, { type: "section", id: sectionId }, edge)
            : null,
      resolveZoneDrop: (zone, source, edge) => {
        if (zone === "chats") {
          return source.type === "thread"
            ? latestRef.current.dropRequest(source, { type: "projects" }, edge)
            : null;
        }
        return latestRef.current.dropRequest(source, { type: zone }, edge);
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
        ? (sections.find((section) => section.id === dragSource.id)?.title ?? "")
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
    projectId: props.conversationActive ? props.projectId : undefined,
    threadId: props.conversationActive ? props.threadId : "",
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
    open,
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
    projectDropTarget,
    placementKey,
    sections,
    existingSectionIds,
    unsectionedProjects,
    sectionProjectsMap: stableSectionProjectsMap,
    dropRequest,
    visibleRows,
    pinnedProjects,
    dragSource,
    dragTitle,
    startRename,
    createSectionOpen,
    setCreateSectionOpen,
    createSectionTitle,
    setCreateSectionTitle,
    openCreateSection,
    deletingSection,
    setDeletingSection,
    deletingSectionPending,
    confirmDeleteSection,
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

import { displayThreadTitle, tr } from "../../shared/i18n";
import { sidebarMove, sidebarPage, sidebarSearch } from "../../../client-ts/src/session/navigation.ts";
import { computeProjectLabels, isTemporaryProjectLeaf } from "./projectLabels";
export type Target = { projectId: string; threadId: string };
export const keyOf = (target: Target) => JSON.stringify([target.projectId, target.threadId]);

export type Summary = {
  id: string;
  name?: string;
  preview?: string;
  activity?: string;
  desktop?: { archived?: boolean };
  createdAt?: number;
  updatedAt?: number;
  parentThreadId?: string;
  cloud?: unknown;
  conversation?: { kind: string };
};
export type ShellProjectRow = {
  logicalProjectId?: string;
  kind?: string;
  executionReady?: boolean;
  projectId: string;
  name?: string;
  workspace?: string;
  state?: string;
  serviceGeneration?: string;
  modelCatalogRevision?: string;
  scheduleActivationSuppressed?: boolean;
  alias?: { sourceId: string; projectId: string };
  summaries?: { state?: string; items?: Summary[] };
};
export type Navigation = {
  sourceId: string;
  projects?: Record<string, { name?: string; hidden?: boolean; threadOrder?: string[] }>;
  threads?: Record<string, { title?: string; pinned?: boolean }>;
  sidebarThreadOrder?: string[];
  projectOrder?: string[];
  preferences?: { sidebarSort?: Sort; sidebarSortProjects?: Sort };
  settings?: Record<string, unknown>;
};
export type Sort = "manual" | "updated_at" | "priority";

// A1 只导出 projects，导航元数据在同一帧通过 Rust 校验后才同步。
export function navigationAfter(
  previous: Navigation[],
  snapshot?: Record<string, unknown>,
  delta?: Record<string, unknown>,
) {
  if (snapshot) return (snapshot.navigation ?? []) as Navigation[];
  const patch = delta?.navigation as { remove: string[]; upsert: Navigation[] };
  const map = new Map(previous.map((n) => [n.sourceId, n]));
  for (const key of patch.remove) map.delete(key);
  for (const entry of patch.upsert) map.set(entry.sourceId, entry);
  return Array.from(map.values());
}

export function projectIndex(projects: ShellProjectRow[], navigation: Navigation[]) {
  const labelOwners = projects.map((project) => {
    const ownerId = project.alias?.projectId ?? project.projectId;
    const nav = navigation.find((n) => n.sourceId === project.alias?.sourceId);
    const meta = nav?.projects?.[ownerId];
    return {
      id: ownerId,
      root: project.workspace,
      name: project.name,
      title: meta?.name,
    };
  });
  const labels = computeProjectLabels(labelOwners);
  const groups = projects
    .map((project) => {
      const owner = { id: project.alias?.projectId ?? project.projectId };
      const nav = navigation.find((n) => n.sourceId === project.alias?.sourceId);
      const meta = nav?.projects?.[owner.id];
      const name =
        labels.get(owner.id) || meta?.name || project.name || project.workspace?.split("/").pop() || owner.id;
      const temporary =
        !meta?.name &&
        (isTemporaryProjectLeaf(project.workspace) || isTemporaryProjectLeaf(project.name));
      const order = new Map(nav?.sidebarThreadOrder?.map((key, i) => [key, i]));
      const rank = new Map(meta?.threadOrder?.map((key, i) => [key, i]));
      const rows = (project.summaries?.items ?? [])
        .filter((s) => !s.parentThreadId && s.conversation?.kind !== "side")
        .map((summary) => {
          const target = { projectId: project.projectId, threadId: summary.id };
          const key = owner.id + ":" + summary.id;
          const info = nav?.threads?.[key];
          const rawTitle =
            info?.title?.trim() || summary.name?.trim() || summary.preview?.trim() || tr("New conversation");
          const title = displayThreadTitle(rawTitle);
          return {
            target,
            id: keyOf(target),
            key,
            title,
            owner,
            summary,
            pinned: !!info?.pinned,
            running: summary.activity === "working",
            attention: summary.activity === "needsYou",
            failed: summary.activity === "failed",
            archived: !!summary.desktop?.archived,
            activityRank: rank.get(summary.id) ?? Number.MAX_SAFE_INTEGER,
            updatedAt: Math.floor(summary.updatedAt ?? summary.createdAt ?? 0),
            createdAt: Math.floor(summary.createdAt ?? 0),
            manual: order.get(key) ?? Number.MAX_SAFE_INTEGER,
            normalizedSearch: [name, title, summary.preview, summary.id].join(" ").toLowerCase(),
          };
        });
      const position = nav?.projectOrder?.indexOf(owner.id) ?? -1;
      // Swarm worktree member threads are filtered out by Host navigation; hide empty worktree rows in the sidebar
      // while keeping the underlying ShellProject entry in AppShell.projects() for Files/Review/LandingBar.
      const hiddenEmptyWorktree = Boolean(
        project.logicalProjectId &&
          project.logicalProjectId !== project.projectId &&
          rows.length === 0,
      );
      return {
        project,
        temporary,
        name,
        rows,
        hidden: meta?.hidden || hiddenEmptyWorktree,
        position: position < 0 ? Infinity : position,
        sort:
          nav?.preferences?.sidebarSortProjects ?? nav?.preferences?.sidebarSort ?? "updated_at",
      };
    })
    .sort((a, b) => a.position - b.position);
  return groups;
}
export type Group = ReturnType<typeof projectIndex>[number];
export type Row = Group["rows"][number];


export function search(rows: Row[], archived: boolean, query: string): Row[] {
  const ranks = new Map(
    rows
      .map((r) => r.id)
      .sort((a, b) => a.localeCompare(b))
      .map((id, i) => [id, i]),
  );
  const input = rows.map(
    ({ archived, updatedAt, activityRank, createdAt, normalizedSearch, id }) => ({
      archived,
      updatedAt,
      activityRank,
      createdAt,
      normalizedSearch,
      idTieRank: ranks.get(id)!,
    }),
  );
  const indices = sidebarSearch(input, archived, query.trim().toLowerCase());
  return indices.map((i) => rows[i]);
}
export function ordered(rows: Row[], archived: boolean, sort: Sort) {
  const priority = (r: Row) => (r.attention ? 0 : r.failed ? 1 : r.running ? 2 : 3);
  return search(rows, archived, "").sort(
    (a, b) =>
      Number(b.pinned) - Number(a.pinned) ||
      (sort === "manual"
        ? a.manual - b.manual
        : sort === "priority"
          ? priority(a) - priority(b)
          : 0),
  );
}
export function page(rows: Row[], limit: number) {
  const { indices } = sidebarPage(rows, limit);
  return indices.map((i) => rows[i]);
}
export function move(rows: Row[], row: Row, limit: number, direction: "up" | "down") {
  const i = rows.indexOf(row);
  const adjacent = rows[i + (direction === "up" ? -1 : 1)];
  if (!adjacent || adjacent.pinned !== row.pinned) return null;
  const result = sidebarMove(rows, i, limit);
  if ("errorCode" in result) return null;
  return {
    before: (direction === "up" ? result.moveUpBefore : result.moveDownBefore) as string | null,
    expand: (direction === "up" ? result.moveUpExpandTo : result.moveDownExpandTo) as
      | number
      | undefined,
  };
}
export function locate(groups: Group[], target: Target | null) {
  return target
    ? groups
        .find((g) => g.project.projectId === target.projectId)
        ?.rows.find((r) => r.summary.id === target.threadId)
    : undefined;
}

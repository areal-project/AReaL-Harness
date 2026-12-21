import {
  selectDisplayedRows as selectRows,
  computeVisualMoveTargets as moveTargets,
  searchSidebarRows as search,
  sidebarKey,
} from "@areal/client";
import type { Snapshot } from "../services.js";
import { conversationTitleSource } from "../state/conversationCatalog.js";
import type { CatalogRow } from "../state/useSidebarNavigation.js";

export const EMPTY_ROWS: readonly CatalogRow[] = [];
export function selectDisplayedRows(
  rows: readonly CatalogRow[],
  limit?: number,
  activeThreadId?: string,
  activeProjectId?: string,
) {
  return selectRows(
    rows,
    limit,
    (row) =>
      (activeThreadId === row.summary.id &&
        (!activeProjectId || activeProjectId === row.owner.id)) ||
      row.owner.pending?.some(
        (request: { params?: { threadId?: string } }) =>
          request.params?.threadId === row.summary.id,
      ),
  );
}
export function computeVisualMoveTargets(
  rows: readonly CatalogRow[],
  fullIndex: number,
  limit: number | undefined,
) {
  return moveTargets(rows, fullIndex, limit, (row) => sidebarKey(row.owner.id, row.summary.id));
}

export function searchSidebarRows(
  summaries: readonly CatalogRow[],
  projects: NonNullable<Snapshot["library"]>["projects"],
  archived: boolean,
  query: string,
  fallbackTitle: string,
) {
  const entries = summaries
    .filter((row) => !!row.archived === archived)
    .map((row) => {
      const displayTitle = row.isUntitledFallback ? fallbackTitle : row.title;
      const projectTitle = projects?.[row.owner.id]?.title || row.owner.root.split("/").pop() || "";
      return { row, displayTitle, projectTitle };
    });
  // 排序规则由平台决定，纯核仅比较显式排名，保留等价字符串的输入顺序。
  const ranks = new Map(
    [...entries]
      .sort((a, b) => a.row.summary.id.localeCompare(b.row.summary.id))
      .map((entry, i) => [entry, i]),
  );
  const rows = entries.map((entry) => ({
    archived,
    updatedAt: entry.row.updatedAt,
    activityRank: entry.row.activityRank,
    createdAt: entry.row.summary.createdAt ?? 0,
    idTieRank: ranks.get(entry)!,
    normalizedSearch:
      `${entry.displayTitle} ${entry.projectTitle} ${entry.row.owner.root} ${conversationTitleSource(entry.row.owner, entry.row.summary)}`.toLowerCase(),
  }));
  return search(rows, archived, query.trim().toLowerCase()).map((i) => entries[i]);
}

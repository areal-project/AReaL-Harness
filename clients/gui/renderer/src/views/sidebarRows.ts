import type { Snapshot } from "../services.js";
import { sidebarKey, type CatalogRow } from "../state/useSidebarNavigation.js";

export const EMPTY_ROWS: readonly CatalogRow[] = [];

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

export function searchSidebarRows(
  summaries: readonly CatalogRow[],
  projects: NonNullable<Snapshot["library"]>["projects"],
  archived: boolean,
  query: string,
  fallbackTitle: string,
) {
  const needle = query.trim().toLowerCase();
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
      const projectTitle = projects?.[row.owner.id]?.title || row.owner.root.split("/").pop() || "";
      return { row, displayTitle, projectTitle };
    })
    .filter(({ row, displayTitle, projectTitle }) => {
      if (!needle) return true;
      return `${displayTitle} ${projectTitle} ${row.owner.root}`.toLowerCase().includes(needle);
    });
}

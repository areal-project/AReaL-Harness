type Flags = { attention?: unknown; running?: unknown; failed?: unknown };
export const isExemptPaginationRow = (row: Flags) =>
  Boolean(row.attention || row.running || row.failed);
export function selectDisplayedRows<T extends Flags>(
  rows: readonly T[],
  limit?: number,
  retain?: (row: T) => boolean,
) {
  const entries: Array<{ row: T; fullIndex: number }> = [];
  rows.forEach((row, fullIndex) => {
    if (limit === undefined || fullIndex < limit || isExemptPaginationRow(row) || retain?.(row))
      entries.push({ row, fullIndex });
  });
  return { entries, hiddenCount: rows.length - entries.length };
}
export function sidebarKey(ownerId: string, summaryId: string) {
  return ownerId + ":" + summaryId;
}
export function computeVisualMoveTargets<T>(
  rows: readonly T[],
  i: number,
  limit: number | undefined,
  key: (row: T) => string,
) {
  if (!Number.isInteger(i) || i < 0 || i >= rows.length) throw new RangeError("invalidIndex");
  return {
    moveUpBefore: i > 0 ? key(rows[i - 1]) : null,
    moveDownBefore: i + 2 < rows.length ? key(rows[i + 2]) : null,
    moveUpExpandTo: limit !== undefined && i > 0 && i >= limit ? i + 1 : undefined,
    moveDownExpandTo:
      limit !== undefined && i + 1 < rows.length && i + 1 >= limit ? i + 2 : undefined,
  };
}
export type SearchRow = {
  archived: boolean;
  updatedAt: number;
  activityRank: number;
  createdAt: number;
  idTieRank: number;
  normalizedSearch: string;
};
export function searchSidebarRows(rows: readonly SearchRow[], archived: boolean, needle: string) {
  return rows
    .map((_, i) => i)
    .filter((i) => rows[i].archived === archived && rows[i].normalizedSearch.includes(needle))
    .sort((i, j) => {
      const a = rows[i],
        b = rows[j];
      return (
        b.updatedAt - a.updatedAt ||
        a.activityRank - b.activityRank ||
        b.createdAt - a.createdAt ||
        a.idTieRank - b.idTieRank
      );
    });
}

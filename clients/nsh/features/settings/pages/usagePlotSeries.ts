import type { WorkbenchAnalyticsSummary } from "../../../../gui/packages/client/generated/host-protocol";

type UsageDays = Pick<WorkbenchAnalyticsSummary, "days"> & { today?: string };

function validDay(date?: string): date is string {
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const ms = Date.parse(date + "T00:00:00Z");
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === date;
}

export function buildUsagePlotSeries(summary: UsageDays | undefined, rangeDays: 14 | 30) {
  if (!summary) return [];
  const { days, today } = summary;
  const end = validDay(today) ? today : Object.keys(days).filter(validDay).sort().pop();
  if (!end) return [];
  // Host 已按用户日历聚合，UTC 仅用于日期运算，避免本地夏令时导致跳日。
  const anchor = Date.parse(end + "T00:00:00Z");
  return Array.from({ length: rangeDays }, (_, i) => {
    const date = new Date(anchor - (rangeDays - 1 - i) * 86400000).toISOString().slice(0, 10);
    const entry = days[date];
    return {
      date, label: date.slice(5), tokens: entry?.tokens ?? 0,
      activeMinutes: (entry?.activeMs ?? 0) / 60000, skillCalls: entry?.skillCalls ?? 0,
    };
  });
}

export function usageReadoutDay(rows: ReturnType<typeof buildUsagePlotSeries>, hover: number | null, selected: number) {
  return (hover == null ? undefined : rows[hover]) ?? rows[selected];
}

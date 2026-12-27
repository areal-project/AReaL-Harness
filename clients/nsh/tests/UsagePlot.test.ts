import { expect, test } from "nsh/test";
import { buildUsagePlotSeries } from "../features/settings/pages/usagePlotSeries";

const day = { activeMs: 90000, tokens: 4000, skillCalls: 2 };

test("usage spans leap day, fills gaps and drops dates after the Host's today", () => {
  const summary = { today: "2024-03-01", days: { "2024-02-28": day, "2024-03-02": day } };
  const series = buildUsagePlotSeries(summary, 14);
  expect(series.length).toBe(14);
  expect(series[0].date).toBe("2024-02-17");
  expect(series[11]).toEqual({ date: "2024-02-28", label: "02-28", tokens: 4000, activeMinutes: 1.5, skillCalls: 2 });
  expect(series[12]).toEqual({ date: "2024-02-29", label: "02-29", tokens: 0, activeMinutes: 0, skillCalls: 0 });
  expect(series[13].date).toBe(summary.today);
});

test("usage handles missing anchors and 30 zero days across a year boundary", () => {
  expect(buildUsagePlotSeries(undefined, 14)).toEqual([]);
  expect(buildUsagePlotSeries({ today: "", days: {} }, 14)).toEqual([]);
  const series = buildUsagePlotSeries({ today: "2026-01-02", days: {} }, 30);
  expect(series.length).toBe(30);
  expect(series[0].date).toBe("2025-12-04");
  expect(series.every(d => !d.tokens && !d.activeMinutes && !d.skillCalls)).toBe(true);
  expect(buildUsagePlotSeries({ days: { "2026-02-30": day, "2026-01-02": day } }, 14)[13].date).toBe("2026-01-02");
});

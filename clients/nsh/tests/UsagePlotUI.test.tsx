import { expect, open, test } from "nsh/test";
import { buildUsagePlotSeries, usageReadoutDay } from "../features/settings/pages/usagePlotSeries";

test("usage keeps daily values visible during sync errors and switches chart metrics and range", async () => {
  const app = await open("./visual/UsageErrorApp.tsx", { platform: "macos", width: 1120, height: 860 });
  await app.waitFor("id:settings.usage.skill.Review");
  expect(app.texts()).toContain("Usage sync is offline");
  const plot = "id:settings.usage.plot";
  await app.waitFor(plot);
  expect(app.accessibility(plot)?.label).toBe("Tokens · 14d");
  await app.press("id:settings.usage.range.30");
  for (const [key, title, tick] of [["activeMinutes", "Active time", "80m"], ["skillCalls", "Skills", "3"], ["tokens", "Tokens", "20k"]]) {
    await app.press("id:settings.usage.metric." + key);
    expect(app.accessibility(plot)?.label).toBe(title + " · 30d");
    expect(app.texts()).toContain(tick);
    expect(app.texts()).toContain("12-04");
  }
  await app.press("id:settings.usage.range.14");
  expect(app.texts()).toContain("2026-01-02 · 24,800 tokens · 1h 30m · 4 skills");
  await app.press("id:settings.usage.previous");
  const yesterday = "2026-01-01 · 0 tokens · 0m · 0 skills";
  expect(app.texts()).toContain(yesterday);
  await app.hover(plot);
  await app.waitUntil(() => app.texts().some(t => /^2025-12-2[67] · 0 tokens/.test(t)));
  await app.hover("id:settings.usage.refresh");
  await app.waitUntil(() => app.texts().includes(yesterday));
});

async function openRollover() {
  const app = await open("./visual/UsageRolloverApp.tsx", { platform: "macos", width: 1120, height: 860 });
  await app.waitFor("id:settings.usage.plot");
  return app;
}

test("usage changes units on a zero domain", async () => {
  const app = await openRollover();
  expect(app.texts()).toContain("0");
  await app.press("id:settings.usage.metric.activeMinutes");
  expect(app.texts()).toContain("0m");
  await app.press("id:settings.usage.metric.tokens");
  expect(app.texts().includes("0m")).toBe(false);
  expect(app.texts()).toContain("0");
});

test("usage switches units at matching four-minute and four-skill peaks", async () => {
  const app = await openRollover();
  await app.press("id:settings.usage.refresh");
  await app.waitUntil(() => app.texts().some(t => t.startsWith("2026-01-03 ·")));
  await app.press("id:settings.usage.metric.activeMinutes");
  expect(app.texts()).toContain("4m");
  await app.press("id:settings.usage.metric.skillCalls");
  expect(app.texts().includes("4m")).toBe(false);
  expect(app.texts()).toContain("4");
});

test("usage refresh shifts both date ticks without changing range", async () => {
  const app = await openRollover();
  expect(app.texts()).toContain("12-20");
  expect(app.texts()).toContain("01-02");
  await app.press("id:settings.usage.refresh");
  await app.waitUntil(() => app.texts().some(t => t.startsWith("2026-01-03 ·")));
  expect(app.texts()).toContain("12-21");
  expect(app.texts()).toContain("01-03");
  expect(app.count("id:settings.usage.error")).toBe(0);
});

test("usage retains the selected day when shrinking past the hovered row", async () => {
  const app = await openRollover();
  await app.press("id:settings.usage.range.30");
  await app.press("id:settings.usage.previous");
  await app.hover("id:settings.usage.plot");
  await app.waitUntil(() => app.texts().some(t => /^2025-12-1[89] ·/.test(t)));
  await app.press("id:settings.usage.range.14");
  expect(app.texts()).toContain("2026-01-01 · 0 tokens · 0m · 0 skills");
});

test("usage falls back to selection before the native hover clear arrives", () => {
  const rows = buildUsagePlotSeries({ today: "2026-01-02", days: {} }, 14);
  expect(usageReadoutDay(rows, 15, 12)).toEqual(rows[12]);
  expect(usageReadoutDay(rows, 0, 12)).toEqual(rows[0]);
});

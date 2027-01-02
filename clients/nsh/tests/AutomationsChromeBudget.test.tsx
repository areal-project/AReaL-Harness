/**
 * Permanent NSH Chrome Budget Runtime Structural Gate (Anti-Bloat CI Guardrail).
 *
 * General NSH Chrome Budget Contract for ALL management / list pages
 * (`Automations`, `Plugins`, `Settings`, and any future list workspace):
 *   1. H1 === Sidebar nav label: Page H1 must match its sidebar navigation
 *      entry 100% in every locale (`Automations` / `自动化`); divergent titles
 *      such as `"Scheduled tasks"` are forbidden.
 *   2. Strictly <= 1 filter/tab bar row above the list: Never stack double tab
 *      bars (e.g. `Inbox | Rules` above `Active | Completed | This project`).
 *      All filter controls must live on a single horizontal row.
 *   3. Zero redundant filter funnel icon beside Search: Never place a
 *      standalone funnel dropdown button (`ListFilter` / `tasks.list.filter`)
 *      next to the Search box.
 *   4. Inline unread folding: Unread postbacks surface directly on task rows
 *      (blue unread dot + single-line preview) and clear cleanly when opening
 *      the right-side Run History inspector.
 *
 * Violations fail headless NSH tests & CI immediately.
 */

import { expect, open, test } from "nsh/test";

async function openAutomations(dataset: "empty" | "single" | "multi-unread", locale: "en" | "zh-CN" = "en") {
  const app = await open("./AutomationsChromeBudgetProbe.tsx", {
    platform: "macos",
    width: 1360,
    height: 900,
    colorScheme: "dark",
    storage: { dataset, locale },
  });
  await app.waitFor("id:surface.tasks");
  await app.press("id:surface.tasks");
  await app.waitFor("id:tasks.list.title");
  return app;
}

for (const [locale, expectedTitle, forbiddenTitle] of [
  ["en", "Automations", "Scheduled tasks"],
  ["zh-CN", "自动化", "定时任务"],
] as const) {
  test(`Chrome Budget (${locale}): H1 matches sidebar nav label, <= 1 single-row filter bar, and 0 funnel icon`, async () => {
    const app = await openAutomations("multi-unread", locale);
    await app.waitFor("id:tasks.filterBar");

    // 1. Page H1 === sidebar nav label; old divergent H1 is strictly forbidden.
    const h1Text = app.texts("id:tasks.list.title").join("").trim();
    const sidebarText = app.texts("id:surface.tasks").join(" ");
    expect(h1Text).toBe(expectedTitle);
    expect(sidebarText).toContain(expectedTitle);
    expect(h1Text).not.toBe(forbiddenTitle);

    // 2. Strictly <= 1 filter/tab bar row; Inbox | Rules top tabs do NOT exist.
    expect(app.count("id:tasks.filterBar")).toBe(1);
    expect(app.count("id:tasks.inbox")).toBe(0);
    expect(app.count("id:tasks.rules")).toBe(0);
    for (const bannedTab of ["Inbox", "Rules", "待阅进展", "规则库"]) {
      expect(app.texts().some((t) => t.trim() === bannedTab)).toBe(false);
    }

    // Geometry check: Active, Completed, and This project share one horizontal row.
    const activeLayout = app.layout("id:tasks.active")!;
    const completedLayout = app.layout("id:tasks.completed")!;
    const projectLayout = app.layout("id:tasks.currentProject")!;
    expect(Math.abs(activeLayout.y - completedLayout.y)).toBeLessThanOrEqual(2);
    expect(Math.abs(activeLayout.y - projectLayout.y)).toBeLessThanOrEqual(2);
    expect(projectLayout.x).toBeGreaterThan(completedLayout.x + completedLayout.width);

    // 3. Zero standalone filter funnel button alongside Search.
    expect(app.count("id:tasks.list.filter")).toBe(0);
    expect(app.count("id:tasks.list.filter.activeDot")).toBe(0);
    expect(app.count("id:tasks.filter.all")).toBe(0);
    expect(app.count("id:tasks.filter.enabled")).toBe(0);
    expect(app.count("id:tasks.filter.paused")).toBe(0);
  });
}

test("Chrome Budget: unread postback preview renders inline on task rows, highlights Run History, and clears on inspection", async () => {
  const app = await openAutomations("multi-unread", "en");
  await app.waitFor("id:tasks.row.t-ci");

  // Header shows subtle muted unread count only when unread > 0.
  expect(app.texts("id:tasks.list.unreadSummary").join("")).toBe("2 unread updates");

  // Unread task row renders blue unread dot + concise inline preview line.
  expect(app.count("id:tasks.row.unreadDot.t-ci")).toBe(1);
  expect(app.texts("id:tasks.row.preview.t-ci").join("")).toContain("0 flakes this week");
  expect(app.count("id:tasks.completed.unreadDot")).toBe(1);

  // This project toggle narrows to current project cleanly and toggles back.
  expect(app.count("id:tasks.row.t-relay")).toBe(1);
  await app.press("id:tasks.currentProject");
  await app.waitUntil(() => app.count("id:tasks.row.t-relay") === 0);
  expect(app.count("id:tasks.row.t-ci")).toBe(1);
  await app.press("id:tasks.currentProject");
  await app.waitFor("id:tasks.row.t-relay");

  // Clicking unread task row opens right-side Run History inspector, highlights unread run, and marks read.
  await app.press("id:tasks.row.t-ci");
  await app.waitFor("id:tasks.inspector.root");
  await app.waitFor("id:tasks.inspector.findingCard");
  await app.waitFor("id:tasks.run.unread.run-ci-1");
  await app.waitUntil(() => app.count("id:tasks.row.unreadDot.t-ci") === 0);
  expect(app.texts("id:tasks.list.unreadSummary").join("")).toBe("1 unread update");
  expect(JSON.parse(app.texts("id:budget.markReadLog").join(""))).toContain("t-ci:2");

  // Switching to Completed shows unread completed task inline; clicking marks read and clears header unread count.
  await app.press("id:tasks.completed");
  await app.waitFor("id:tasks.row.t-done");
  expect(app.count("id:tasks.row.unreadDot.t-done")).toBe(1);
  expect(app.texts("id:tasks.row.preview.t-done").join("")).toContain("PR merged");
  await app.press("id:tasks.row.t-done");
  await app.waitUntil(() => app.count("id:tasks.row.unreadDot.t-done") === 0);
  await app.waitUntil(() => app.count("id:tasks.list.unreadSummary") === 0);
  expect(app.count("id:tasks.completed.unreadDot")).toBe(0);
});

test("Chrome Budget: Empty (0 tasks) and Single (1 completed task) states stay calm and uncluttered", async () => {
  // Empty state: 0 filter rows, 0 funnel button, 0 unread summary, calm templates.
  const emptyApp = await openAutomations("empty", "en");
  await emptyApp.waitFor("id:tasks.empty");
  expect(emptyApp.texts("id:tasks.list.title").join("")).toBe("Automations");
  expect(emptyApp.count("id:tasks.filterBar")).toBe(0);
  expect(emptyApp.count("id:tasks.list.filter")).toBe(0);
  expect(emptyApp.count("id:tasks.list.unreadSummary")).toBe(0);

  // Single completed task state: 1 filter row with Active 0 / Completed 1, zero unread noise.
  const singleApp = await openAutomations("single", "en");
  await singleApp.waitFor("id:tasks.filterBar");
  expect(singleApp.count("id:tasks.filterBar")).toBe(1);
  expect(singleApp.count("id:tasks.list.filter")).toBe(0);
  expect(singleApp.count("id:tasks.list.unreadSummary")).toBe(0);
  expect(singleApp.texts("id:tasks.active").join(" ")).toContain("0");
  expect(singleApp.texts("id:tasks.completed").join(" ")).toContain("1");
  await singleApp.press("id:tasks.completed");
  await singleApp.waitFor("id:tasks.row.t-single");
  expect(singleApp.texts("id:tasks.row.preview.t-single").join("")).toContain("Greeting sent cleanly.");
});

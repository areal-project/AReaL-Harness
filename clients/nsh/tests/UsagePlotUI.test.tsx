import { expect, open, test } from "nsh/test";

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

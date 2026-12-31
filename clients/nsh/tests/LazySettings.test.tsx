import { expect, open, test } from "nsh/test";

const SECONDARY_PAGES = new Set(["cloud", "trajectory", "mobile"]);

async function settings(page: string, setup?: string) {
  const app = await open("./LazySettingsProbe.tsx", { platform: "macos", width: 1120, height: 920 });
  if (setup) await app.press("id:probe." + setup);
  if (page === "diagnostics") {
    await app.press("id:settings.nav.general");
    await app.press("id:settings.general.openDiagnostics");
  } else {
    if (SECONDARY_PAGES.has(page)) {
      await app.press("id:settings.nav.more");
    }
    await app.press("id:settings.nav." + page);
  }
  await app.waitFor("id:settings.page." + page);
  return app;
}

type SettingsTarget =
  | { scope: "user"; projectId?: never }
  | { scope: "project"; projectId: string; state: "stopped" }
  | { scope: "provider"; providerId: string };

const targets: SettingsTarget[] = [
  { scope: "user" },
  { scope: "project", projectId: "project", state: "stopped" },
  { scope: "provider", providerId: "openai" },
];

for (const target of targets) {
  const label = target.scope === "project" ? target.state + " " + target.projectId : target.scope;
  test("Settings keeps transient access scoped to " + label, async () => {
    if (target.scope === "provider") {
      const app = await open("./visual/ProdSettingsR1ModelsApp.tsx", { platform: "macos", width: 1180, height: 900 });
      const key = "id:settings.models.editor.apiKey";
      await app.waitFor("id:settings.models.provider." + target.providerId);
      await app.press("id:settings.models.provider." + target.providerId);
      await app.waitFor("id:settings.models.configure");
      await app.press("id:settings.models.configure");
      await app.waitFor("id:settings.models.editor.revealKey");
      await app.press("id:probe.enableNativeDesktop");
      await app.press("id:settings.models.editor.revealKey");
      await app.waitFor("id:settings.models.keyPreview");
      expect(app.value(key)).toBe("");
      await app.type(key, "replacement");
      expect(app.count("id:settings.models.keyPreview")).toBe(0);
      expect(app.value(key)).toBe("replacement");
      await app.press("id:probe.fireWindowBlur");
      expect(app.value(key)).toBe("");
      expect(app.count("id:settings.models.dirtyBadge")).toBe(0);
      expect(app.accessibility("id:settings.models.saveProvider")?.disabled).toBe(true);
      return;
    }
    const app = await open("./LazySettingsProbe.tsx", { platform: "macos", width: 1120, height: 920 });
    if (target.scope === "user") await app.press("id:probe.empty");
    await app.press("id:settings.nav.general");
    const requests = () => app.texts().find(t => t.includes("projectless.summary"))?.split("|") ?? [];
    const start = requests().length;
    await app.press("id:settings.general.openDiagnostics");
    await app.waitFor("id:settings.page.diagnostics");
    const reads = () => requests().slice(start);
    await app.waitUntil(() => reads().includes("status"));
    expect(reads()).toContain("diagnostics.healthSummary");
    expect(reads().includes("plugins")).toBe(target.scope === "project");
    expect(reads().includes("server")).toBe(false);
    expect(reads().some(op => op.startsWith("activate:"))).toBe(false);
    expect(app.count("id:settings.diagnostics.ctrl.error")).toBe(0);
    for (const op of ["drain", "gc"]) expect(app.accessibility("id:settings.diagnostics." + op)?.disabled).toBe(true);
  });
}

test("stopped session activates before inspection and renders editable configuration", async () => {
  const app = await settings("session");
  await app.waitUntil(() => app.texts().join(" ").includes("inspect"));
  expect(app.texts().join(" ").includes("activate:project|inspect")).toBe(true);
  await app.waitFor("id:settings.session.maxRounds.input");
  expect(app.count("id:settings.session.ctrl.error")).toBe(0);
});

test("session activation failure keeps the original Host error and skips inspect", async () => {
  const app = await settings("session", "fail");
  await app.waitFor("id:settings.session.ctrl.error");
  expect(app.texts().includes("Project folder missing. Restore the folder and try again.")).toBe(true);
  expect(app.texts().join(" ").includes("|inspect")).toBe(false);
});

test("diagnostics keeps idle projects asleep and still surfaces Host failures", async () => {
  for (const fail of [false, true]) {
    const app = await settings("diagnostics", fail ? "fail" : undefined);
    await app.waitUntil(() => app.texts().join(" ").includes("diagnostics.healthSummary"));
    expect(app.texts().join(" ").includes("|server")).toBe(false);
    expect(app.texts().includes("Project idle — no active Core process")).toBe(true);
    expect(app.count("id:settings.diagnostics.ctrl.error")).toBe(fail ? 1 : 0);
    expect(app.accessibility("id:settings.diagnostics.drain")?.disabled).toBe(true);
    if (fail) expect(app.texts().includes("Permission denied by Host.")).toBe(true);
  }
});

for (const empty of [false, true]) {
  test("browser runtime loads with " + (empty ? "zero projects" : "a stopped project"), async () => {
    const app = await settings("browser", empty ? "empty" : undefined);
    expect(app.count("id:settings.browser.noProjectNotice")).toBe(empty ? 1 : 0);
    expect(app.accessibility("id:settings.browser.install")?.disabled).toBe(false);
    expect(app.accessibility("id:settings.browser.prune")?.disabled).toBe(false);
    expect(app.accessibility("id:settings.browser.clearAll")?.disabled).toBe(empty);
    expect(app.accessibility("id:settings.browser.clearCache")?.disabled).toBe(empty);
    await app.waitFor("id:settings.browser.runtimeProgress");
    expect(app.texts().join(" ").includes("activate:")).toBe(false);
    expect(app.accessibility("id:settings.browser.profile.refresh")?.disabled).toBe(empty);
    if (!empty) {
      await app.press("id:settings.browser.profile.refresh");
      await app.waitUntil(() => app.texts().join(" ").includes("browser.profile.query"));
      expect(app.texts().join(" ").includes("activate:project")).toBe(true);
      expect(app.accessibility("id:settings.browser.clearCache")?.disabled).toBe(false);
      await app.press("id:settings.browser.clearCache");
      await app.waitUntil(() => app.texts().join(" ").includes("browser.profile.command"));
    }
  });
}

test("stopped plugins show loading, catalog and upload independently of MCP reads", async () => {
  const app = await settings("plugins");
  expect(app.texts().includes("Loading plugins…")).toBe(true);
  await app.press("id:probe.catalog");
  await app.waitFor("id:settings.plugins.item.review");
  expect(app.accessibility("id:settings.plugins.uploadZip")?.disabled).toBe(false);
  expect(/pluginMcp|pluginHooks|pluginComponents/.test(app.texts().join(" "))).toBe(false);
  await app.press("id:probe.fail");
  await app.press("id:settings.plugins.refresh");
  await app.waitFor("id:settings.plugins.loadError");
  expect(app.texts().includes("Permission denied by Host.")).toBe(true);
  expect(app.accessibility("id:settings.plugins.uploadZip")?.disabled).toBe(true);
});

test("trajectory shows distinct short UUID and hex labels while scrubbing error text", async () => {
  const app = await settings("trajectory");
  await app.waitFor("id:settings.trajectory.row.aabbccdd22334455");
  expect(app.texts().includes("01234567")).toBe(true);
  expect(app.texts().includes("aabbccdd")).toBe(true);
  expect(app.texts().join(" ").includes("abcdef1234567890")).toBe(false);
});

test("enabled but disconnected mobile gateway offers Disable and hides raw unknown", async () => {
  const app = await settings("mobile");
  await app.waitUntil(() => app.texts().includes("Disable"));
  expect(app.texts().includes("Disconnected")).toBe(true);
  expect(app.texts().some(text => text.includes("Phone access status unknown"))).toBe(true);
  expect(app.texts().includes("unknown")).toBe(false);
});

test("clearing a stopped profile queries its generation first and requires confirmation", async () => {
  const app = await settings("browser");
  await app.press("id:settings.browser.clearAll");
  await app.waitFor("id:settings.browser.clearAllConfirm");
  expect(app.texts().join(" ").includes("activate:")).toBe(false);
  await app.press("id:settings.browser.clearAllConfirm");
  await app.waitUntil(() => app.texts().join(" ").includes("browser.profile.command"));
  expect(/activate:project.*browser.profile.query.*browser.profile.command/.test(app.texts().join(" "))).toBe(true);
});

test("browser shows genuine runtime failures even without an active project", async () => {
  const app = await settings("browser", "fail");
  await app.waitFor("id:settings.browser.ctrl.error");
  expect(app.texts().includes("Permission denied by Host.")).toBe(true);
});

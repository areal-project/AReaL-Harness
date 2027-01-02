import { expect, open, test } from "nsh/test";
import { modelTrajectory } from "../features/chat/advancedProjection";

const desktop = {platform: "macos" as const, width: 1280, height: 900};

test("a paused empty queue stays absent before and after queued work", async () => {
  const app = await open("./DefaultIdleProbe.tsx", desktop);
  await app.waitFor("id:toggle");
  expect(app.count("id:composer.queueBar")).toBe(0);
  await app.press("id:toggle");
  await app.waitFor("id:composer.queue.item.sample");
  expect(app.count("id:composer.queue.pauseToggle")).toBe(0);
  expect(app.count("id:composer.queue.pausedBadge")).toBe(0);
  expect(app.texts().some((t) => t.startsWith("Queued ("))).toBe(false);
  await app.press("id:toggle");
  await app.waitUntil(() => app.count("id:composer.queueBar") === 0);
});

test("completed turns show one token trigger and details only while expanded", async () => {
  const app = await open("./DefaultIdleProbe.tsx", desktop);
  await app.waitFor("id:chat.usage.trigger.sample");
  expect(app.count("id:turn.meta.sample")).toBe(0);
  expect(app.count("id:turn.meta.recovered")).toBe(0);
  expect(app.texts().some((t) => t.includes("Retry recovered"))).toBe(false);
  const trajectory = modelTrajectory({
    id: "recovered",
    status: "completed",
    items: [],
    trace: {
      activities: [
        { id: "m1", kind: "model", status: "failed", logicalId: "req-1", error: "busy" },
        { id: "w1", kind: "retryWait", status: "completed", logicalId: "req-1", retryDelayMs: 300 },
        { id: "m2", kind: "model", status: "completed", logicalId: "req-1" },
      ],
    },
  });
  expect(trajectory.steps.some((step) => step.activity?.kind === "retryWait")).toBe(true);
  expect(app.texts().filter(t => t.includes("19.4k"))).toEqual(["19.4k tok"]);
  expect(app.count("id:chat.usage.popover.sample")).toBe(0);
  await app.press("id:chat.usage.trigger.sample");
  await app.waitFor("id:chat.usage.popover.sample");
  for (const metric of ["Input", "Output", "Duration"]) expect(app.texts()).toContain(metric);
  await app.press("id:chat.usage.close.sample");
  await app.waitUntil(() => app.count("id:chat.usage.popover.sample") === 0);
});

test("model picker stays closed at idle and excludes send preferences", async () => {
  const app = await open("./ComposerUIProbe.tsx", desktop);
  await app.waitFor("id:composer.modelMenu");
  expect(app.count("id:composer.modelPopover")).toBe(0);
  await app.press("id:composer.modelMenu");
  await app.waitFor("id:composer.modelGroup.openai");
  expect(app.count("id:composer.sendShortcutGroup")).toBe(0);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:composer.modelPopover") === 0);
});

test("service notices never expose project or request identifiers", async () => {
  const app = await open("./RestartNoticeProbe.tsx", desktop);
  await app.waitFor("id:host.upgrade.message");
  await app.press("id:host.upgrade.restart-when-idle");
  await app.waitUntil(() => app.texts().some(t => t.includes("Earlier project")));
  expect(app.texts().some(t => /[0-9a-f]{8}/i.test(t))).toBe(false);
  await app.press("id:host.upgrade.dismiss");
  await app.waitUntil(() => app.count("id:host.upgrade") === 0);
});

test("writable plugins do not show a read-only banner", async () => {
  const app = await open("./visual/ProdSettingsPluginsApp.tsx", desktop);
  await app.waitFor("id:settings.plugins.uploadZip");
  await app.waitUntil(() => !app.accessibility("id:settings.plugins.uploadZip")?.disabled);
  expect(app.texts().some(t => t.includes("Plugin and MCP state is read-only"))).toBe(false);
  expect(app.count("id:settings.plugins.readOnly")).toBe(0);
});

test("display name identical to model id appears once", async () => {
  const app = await open("./visual/ProdSettingsModelsApp.tsx", desktop);
  await app.waitFor("id:settings.models.provider.openai");
  await app.press("id:settings.models.provider.openai");
  await app.waitFor("id:settings.models.modelRow.gpt-5.4-mini");
  expect(app.texts().includes("gpt-5.4-mini")).toBe(true);
  expect(app.texts().includes("gpt-5.4-mini (gpt-5.4-mini)")).toBe(false);
});

test("the General language selector updates both windows in both directions", async () => {
  const app = await open("./visual/ProdNativeTasksApp.tsx", desktop);
  await app.waitFor("id:surface.settings");
  await app.press("id:surface.settings");
  await app.waitUntil(() => app.windowIds().includes("native-settings"));
  await app.press("id:settings.general.locale.select");
  await app.press("text:简体中文");
  await app.waitFor("text:新会话");
  await app.waitFor("text:供应商");
  await app.press("id:settings.nav.more");
  await app.waitFor("id:settings.nav.cloud");
  for (const page of ["常规", "外观", "使用情况", "插件", "Snapshots", "浏览器", "工作树", "钩子",
    "供应商", "会话配置", "云端", "数据飞轮", "手机连接"]) {
    expect(app.texts()).toContain(page);
  }
  expect(app.texts()).not.toContain("Labs");
  await app.press("id:settings.general.openDiagnostics");
  await app.waitFor("text:高级诊断");
  expect(app.texts()).toContain("返回常规");
  await app.press("id:settings.diagnostics.backToGeneral");
  await app.waitFor("id:settings.general.locale.select");
  expect(app.texts().includes("New conversation")).toBe(false);
  expect(app.texts().includes("Providers")).toBe(false);
  await app.press("id:settings.general.locale.select");
  await app.press("text:English");
  await app.waitFor("text:New conversation");
  await app.waitFor("text:Providers");
  expect(app.texts().includes("新会话")).toBe(false);
  expect(app.texts().includes("供应商")).toBe(false);
});

test("plugin banner follows confirmed write methods and clears on recovery", async () => {
  const app = await open("./PluginAuthorityProbe.tsx", desktop);
  await app.waitFor("id:settings.plugins.connecting");
  expect(app.count("id:settings.plugins.uploadZip")).toBe(0);
  expect(app.count("id:settings.plugins.readOnly")).toBe(0);
  await app.press("id:read");
  await app.waitFor("id:settings.plugins.readOnly");
  expect(app.enabled("id:settings.plugins.uploadZip")).toBe(false);
  await app.press("id:write");
  await app.waitUntil(() => app.enabled("id:settings.plugins.uploadZip"));
  expect(app.count("id:settings.plugins.readOnly")).toBe(0);
});

test("Chinese model editor and all four plugin tabs use the shell locale", async () => {
  const app = await open("./visual/ProdSettingsModelsApp.tsx", desktop);
  await app.waitFor("id:settings.models.workbench");
  await app.press("id:settings.nav.general");
  await app.press("id:settings.general.locale.select");
  await app.press("text:简体中文");
  await app.press("id:settings.nav.models");
  await app.waitFor("id:settings.models.provider.openai");
  await app.press("id:settings.models.provider.openai");
  await app.waitFor("id:settings.models.modelRow.gpt-5.4");
  for (const label of ["获取模型", "测试连接", "添加模型"]) {
    expect(app.texts()).toContain(label);
  }
  await app.press("id:settings.models.advancedToggle");
  await app.waitFor("id:settings.models.editor.name");
  expect(app.texts()).toContain("供应商名称");
  await app.press("id:settings.nav.plugins");
  await app.waitFor("id:settings.plugins.uploadZip");
  for (const label of ["插件", "MCP 服务", "技能", "市场", "上传 ZIP"]) {
    expect(app.texts()).toContain(label);
  }
  expect(app.count("id:settings.plugins.readOnly")).toBe(0);
  for (const label of ["Provider Name", "Test connection", "Configure", "Upload ZIP", "Plugins", "Marketplaces"]) {
    expect(app.texts().includes(label)).toBe(false);
  }
});

test("unstructured service failures keep the explanation without hash fragments", async () => {
  const app = await open("./DefaultIdleProbe.tsx", desktop);
  await app.waitFor("id:host.upgrade.message");
  expect(app.texts().some(t => t.includes("Host stopped"))).toBe(true);
  expect(app.texts().some(t => /[0-9a-f]{8}/i.test(t))).toBe(false);
});

test("service notice has its own space between scrollable projects and settings", async () => {
  const app = await open("./SidebarNoticeProbe.tsx", { ...desktop, height: 680 });
  await app.waitFor("id:host.upgrade");
  await app.waitFor("id:workspace.project");
  const list = app.layout("id:sidebar.projects")!;
  const notice = app.layout("id:host.upgrade")!;
  const footer = app.layout("id:sidebar.footer")!;
  expect(list.height > 0 && list.y + list.height <= notice.y).toBe(true);
  expect(notice.height > 0 && notice.y + notice.height <= footer.y).toBe(true);
  expect(app.texts().some(t => t.includes("d38a50dc") || t.includes("27303dff"))).toBe(false);
  await app.press("id:host.upgrade.dismiss");
  await app.waitUntil(() => app.count("id:host.upgrade") === 0);
  expect(app.layout("id:sidebar.projects")!.height > list.height).toBe(true);
});

test("inactive Plan and Goal pills stay hidden in default idle composer bars and remain accessible via mode menu", async () => {
  const app = await open("./ComposerUIProbe.tsx", desktop);
  // Active fixture starts in Plan mode: exit Plan to enter default idle
  await app.waitFor("id:composer.mode.planExit");
  await app.press("id:composer.mode.planExit");
  await app.waitUntil(() => app.count("id:composer.mode.planExit") === 0);

  // ChatFeature idle: zero visible inactive Plan / Goal buttons
  expect(app.count("id:composer.mode.planToggle")).toBe(0);
  expect(app.count("id:composer.mode.goalToggle")).toBe(0);
  expect(app.count("id:composer.mode.goalExit")).toBe(0);
  expect(app.texts().includes("Plan")).toBe(false);
  expect(app.texts().includes("Goal")).toBe(false);

  // Mode menu opens cleanly, activates Goal, shows active exit pill, and exits back to idle
  await app.press("id:composer.modeMenu");
  await app.waitFor("id:composer.modePopover");
  await app.press("id:composer.mode.goalToggle");
  await app.waitUntil(() => app.count("id:composer.modePopover") === 0);
  await app.waitFor("id:composer.mode.goalExit");
  await app.press("id:composer.mode.goalExit");
  await app.waitUntil(() => app.count("id:composer.mode.goalExit") === 0);
  expect(app.count("id:composer.mode.planToggle")).toBe(0);
  expect(app.count("id:composer.mode.goalToggle")).toBe(0);

  // DraftComposerView idle: zero visible inactive Plan / Goal buttons, activatable via mode menu
  await app.press("id:probe.mode.draftUnknown");
  await app.waitFor("id:draft.composer.view");
  await app.waitFor("id:composer.modeMenu");
  expect(app.count("id:composer.mode.planToggle")).toBe(0);
  expect(app.count("id:composer.mode.goalToggle")).toBe(0);
  expect(app.count("id:composer.mode.planExit")).toBe(0);
  expect(app.count("id:composer.mode.goalExit")).toBe(0);
  expect(app.texts().includes("Plan")).toBe(false);
  expect(app.texts().includes("Goal")).toBe(false);

  await app.press("id:composer.modeMenu");
  await app.waitFor("id:composer.modePopover");
  await app.press("id:composer.mode.planToggle");
  await app.waitUntil(() => app.count("id:composer.modePopover") === 0);
  await app.waitFor("id:composer.mode.planExit");
  await app.press("id:composer.mode.planExit");
  await app.waitUntil(() => app.count("id:composer.mode.planExit") === 0);
  expect(app.count("id:composer.mode.planToggle")).toBe(0);
});

import { expect, open, test } from "nsh/test";

const OUT = ".nsh/visual/item204-s3-capture";

for (const theme of ["light", "dark"] as const) {
  test(`offscreen Slice 3 Models dual-pane, ModelEditor & ChatGPT (${theme})`, async () => {
    const app = await open("./ProdSettingsModelsApp.tsx", {
      width: 1180,
      height: 1020,
      colorScheme: theme,
    });

    await app.waitFor("id:settings.page.models");
    await app.waitFor("id:settings.models.workbench");
    await app.waitFor("id:settings.models.provider.openai");
    await app.waitFor("id:settings.models.credentialDiagnostics");
    await app.press("id:settings.models.provider.openai");
    await app.waitFor("id:settings.models.modelRow.gpt-5.4");

    // 触发一次探活，使“Connected · 42ms”实时探活状态可见
    await app.press("id:settings.models.probe");
    await app.waitFor("id:settings.models.probePopover");
    await app.press("id:settings.models.probeModel.gpt-5.4");
    await app.waitFor("id:settings.models.probeResult");

    // 视图 (a)：Models 双栏工作台（Provider 分组 + 详情表单 + 模型列表 + 诊断/探活结果）
    await app.screenshot(`${OUT}/settings-models-workbench-${theme}.png`);

    // 视图 (b1)：ModelEditor 弹窗（7 档推理强度 + 能力开关 + Token 限额）
    await app.press("id:settings.models.modelEdit.gpt-5.4");
    await app.waitFor("id:settings.models.modelEditor");
    await app.waitFor("id:settings.models.modelEditor.effort.xhigh");
    await app.screenshot(`${OUT}/settings-models-editor-${theme}.png`);
    await app.press("id:settings.models.modelEditor.cancel");

    // 视图 (b2)：ChatGPT 订阅面板
    await app.press("id:settings.models.chatgptEntry");
    await app.waitFor("id:settings.models.chatgptPanel");
    await app.waitFor("id:settings.models.chatgpt.statusRow");
    expect(app.texts().some((t) => t.includes("dev@areal-labs.ai"))).toBe(true);
    await app.screenshot(`${OUT}/settings-models-chatgpt-${theme}.png`);
  });

  test(`offscreen Slice 3 Plugins detail, MCP editor, Skills detail & Marketplaces (${theme})`, async () => {
    const app = await open("./ProdSettingsPluginsApp.tsx", {
      width: 1180,
      height: 1180,
      colorScheme: theme,
    });

    await app.waitFor("id:settings.page.plugins");
    await app.waitFor("id:settings.plugins.item.github-review@areal-official");

    await app.screenshot(`${OUT}/settings-plugins-list-${theme}.png`);

    // 视图 (c)：Plugins 详情（动态配置字段、组件开关、18 态连接与诊断面板、Hooks）
    await app.press("id:settings.plugins.open.github-review@areal-official");
    await app.waitFor("id:settings.plugins.detailPanel");
    await app.waitFor("id:settings.plugins.connection.server.github-actions");
    expect(app.texts().some((t) => t.includes("Sign in required"))).toBe(true);
    expect(app.texts().some((t) => t === "authRequired")).toBe(false);
    await app.screenshot(`${OUT}/settings-plugins-detail-${theme}.png`);

    // 视图 (d)：MCP 统一列表 + Form/JSON 编辑器
    await app.press("id:settings.plugins.tab.mcp");
    await app.waitFor("id:settings.mcp.item.filesystem@local-mcp");
    await app.waitFor("id:settings.mcp.item.github-review@areal-official");
    await app.screenshot(`${OUT}/settings-mcp-inspector-${theme}.png`);
    await app.press("id:settings.mcp.edit.filesystem");
    await app.waitFor("id:settings.mcp.editorDialog");
    await app.screenshot(`${OUT}/settings-mcp-editor-${theme}.png`);
    await app.press("id:settings.mcp.editor.mode.json");
    await app.waitFor("id:settings.mcp.editor.json");
    await app.screenshot(`${OUT}/settings-mcp-json-${theme}.png`);
    await app.press("id:settings.mcp.editor.cancel");

    // 视图 (e1)：Skills 多域列表 + 详情抽屉（含 Markdown 预览、禁用就地编辑/删除提示与 Read more）
    await app.press("id:settings.plugins.tab.skills");
    await app.waitFor("id:settings.skills.item.user.tdd-guard");
    await app.waitFor("id:settings.skills.overridden.tdd-guard");
    await app.screenshot(`${OUT}/settings-skills-list-${theme}.png`);
    await app.press("id:settings.skills.view.user.tdd-guard");
    await app.waitFor("id:settings.skills.detailSheet");
    await app.waitFor("id:settings.skills.detail.body");
    await app.screenshot(`${OUT}/settings-skills-detail-${theme}.png`);
    await app.press("id:settings.skills.detail.close");

    // 视图 (e2)：Marketplaces 源管理
    await app.press("id:settings.plugins.tab.marketplaces");
    await app.waitFor("id:settings.marketplaces.item.areal-official");
    await app.waitFor("id:settings.marketplaces.item.team-local");
    await app.screenshot(`${OUT}/settings-marketplaces-${theme}.png`);
  });
}

for (const theme of ["light", "dark"] as const) {
  test(`offscreen Appearance selected segments (${theme})`, async () => {
    const app = await open("./ProdNativeSettingsModelsApp.tsx", { width: 1080, height: 900, colorScheme: theme });
    await app.waitFor("id:settings.nav.appearance");
    await app.press("id:settings.nav.appearance");
    await app.waitFor("id:settings.appearance.theme.dark");
    await app.press("id:settings.appearance.theme." + theme);
    await app.waitUntil(() => app.accessibility("id:settings.appearance.theme." + theme)?.checked === "true");
    await app.screenshot(`${OUT}/settings-appearance-${theme}.png`);
  });
}

import { expect, open, test } from "nsh/test";
import { contrastRatio, surfacePalette } from "../ui-kit/desktopTokens";
import { elevatedTabPillColors, settingsIndicators } from "../components/settings-kit/SettingsControls";

test("ModelsPage single-column: groups, diagnostics, key reveal/hide, probe, discover, ModelEditor, TemplatePicker, ChatGPT subscription", async () => {
  const app = await open("./visual/ProdSettingsModelsApp.tsx", {
    platform: "macos",
    width: 1160,
    height: 820,
    colorScheme: "light",
  });

  await app.waitFor("id:settings.page.models");
  await app.waitFor("id:settings.models.workbench");
  expect(app.texts()).toContain("Subscriptions");
  expect(app.count("id:settings.models.scope")).toBe(0);
  await app.waitFor("id:settings.models.provider.openai");
  await app.waitFor("id:settings.models.provider.anthropic");
  await app.waitFor("id:settings.models.provider.local-ollama");
  await app.waitFor("id:settings.models.credentialDiagnostics");
  await app.waitFor("id:settings.models.overridesNotice");

  // Initial load starts calmly collapsed; clicking a Ready provider expands Connection Summary + Models FIRST
  expect(app.count("id:settings.models.connectionSummary")).toBe(0);
  await app.press("id:settings.models.provider.openai");
  await app.waitFor("id:settings.models.connectionSummary");
  await app.waitFor("id:settings.models.modelRow.gpt-5.4");
  expect(app.texts().some((t) => t.includes("GPT-5.4 Flagship"))).toBe(true);

  // Open Configure -> Reveal API key -> shows transient value, Hide clears it
  await app.press("id:settings.models.configure");
  await app.waitFor("id:settings.models.providerEditorCard");
  await app.press("id:settings.models.editor.revealKey");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("Hide")),
  );
  await app.press("id:settings.models.editor.revealKey");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("Reveal")),
  );

  // Test connection (probe) displays direct route
  await app.press("id:settings.models.probe");
  await app.waitFor("id:settings.models.probeResult");
  expect(app.texts().some((t) => t.includes("Connected (direct)"))).toBe(true);

  // Discover models in focused Dialog -> select and batch add -> auto-saves cleanly
  await app.press("id:settings.models.discover");
  await app.waitFor("id:settings.models.discoveredPanel");
  await app.press("id:settings.models.addDiscovered");
  await app.waitFor("id:settings.models.modelRow.gpt-5.4-pro");

  // ModelEditor dialog: open on gpt-5.4, verify 7 reasoning levels + reorder/remove controls
  await app.press("id:settings.models.modelEdit.gpt-5.4");
  await app.waitFor("id:settings.models.modelEditor");
  await app.waitFor("id:settings.models.modelEditor.effort.xhigh");
  await app.waitFor("id:settings.models.modelEditor.effort.max");
  await app.waitFor("id:settings.models.modelEditor.remove");
  await app.press("id:settings.models.modelEditor.cancel");

  // Dirty draft switch guard: editing name then switching to Anthropic opens AlertDialog
  await app.type("id:settings.models.editor.name", " Edited");
  await app.waitFor("id:settings.models.dirtyBadge");
  await app.press("id:settings.models.provider.anthropic");
  await app.waitFor("id:settings.models.dirtySwitchDialog");
  await app.press("id:settings.models.dirtySwitchConfirm");
  await app.waitFor("id:settings.models.modelRow.claude-sonnet-4");

  // Add Provider template picker Dialog
  await app.press("id:settings.models.addProvider");
  await app.waitFor("id:settings.models.templatePicker");
  await app.press("id:settings.models.template.custom-compatible");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("Custom OpenAI-Compatible")),
  );

  // Subscription section: signed-in status, model list, refresh catalog
  await app.press("id:settings.models.chatgptEntry");
  await app.waitFor("id:settings.models.chatgptPanel");
  await app.waitFor("id:settings.models.chatgpt.statusRow");
  expect(app.texts().some((t) => t.includes("dev@areal-labs.ai"))).toBe(true);
  await app.press("id:settings.models.chatgpt.refreshCatalog");
  await app.waitFor("id:settings.models.chatgpt.notice");
});

test("PluginsMcpPage 4 segments: Plugins detail/config/components/connections/hooks, MCP Form<->JSON CRUD, Multi-scope Skills + zero-thread + Try in chat, Marketplaces", async () => {
  const app = await open("./visual/ProdSettingsPluginsApp.tsx", {
    platform: "macos",
    width: 1160,
    height: 820,
    colorScheme: "light",
  });

  await app.waitFor("id:settings.page.plugins");
  await app.waitFor("id:settings.plugins.tabs");

  // Segment 1: Plugins installed view + blocked badge + open PluginDetail
  await app.waitFor("id:settings.plugins.item.github-review@areal-official");
  await app.waitFor("id:settings.plugins.item.legacy-sync@team-local");
  expect(app.texts().some((t) => t.includes("Blocked"))).toBe(true);

  await app.press("id:settings.plugins.open.github-review@areal-official");
  await app.waitFor("id:settings.plugins.detailPanel");
  await app.waitFor("id:settings.plugins.component.skill.pr-checklist");
  await app.waitFor("id:settings.plugins.config.field.orgSlug");
  await app.waitFor("id:settings.plugins.config.secret.webhookSecret");
  const files = "id:settings.plugins.config.input.maxFiles";
  const secret = "id:settings.plugins.config.secret.webhookSecret";
  await app.clear(files);
  await app.type(files, "-");
  await app.type(secret, "draft");
  expect(app.value(files)).toBe("-");
  await app.press("id:settings.plugins.config.save");
  await app.waitFor("id:settings.plugins.detail.error");
  await app.clear(files);
  await app.type(files, "1.");
  await app.type("id:settings.plugins.config.input.orgSlug", "-dev");
  expect(app.value(files)).toBe("1.");
  expect(app.value(secret)).toBe("draft");
  await app.type(files, "5");
  expect(app.value(files)).toBe("1.5");
  await app.waitFor("id:settings.plugins.connection.server.github-api");
  await app.waitFor("id:settings.plugins.connection.server.github-actions");
  await app.waitFor("id:settings.plugins.auth.start.github-actions");
  await app.waitFor("id:settings.plugins.hook.github-review@areal-official");
  // Ensure 18-state human-readable labels, no raw enums like "authRequired" or "mcpServers"
  expect(app.texts().some((t) => t.includes("Sign in required"))).toBe(true);
  expect(app.texts().some((t) => t === "authRequired")).toBe(false);
  expect(app.texts().some((t) => t.includes("mcpServers"))).toBe(false);
  expect(app.texts().some((t) => t.includes("Skills, MCP Servers, Hooks"))).toBe(true);

  // Back to list and check Public Market
  await app.press("id:settings.plugins.detail.back");
  await app.press("id:settings.plugins.view.public");
  await app.waitFor("id:settings.plugins.item.linear-triage@areal-official");
  expect(app.texts()).toContain("Linear Triage");

  // Segment 2: MCP Servers unified Direct + Plugin list + Form <-> JSON editor
  await app.press("id:settings.plugins.tab.mcp");
  await app.waitFor("id:settings.plugins.section.mcp");
  await app.waitFor("id:settings.mcp.item.filesystem@local-mcp");
  await app.waitFor("id:settings.mcp.item.docs-search@local-mcp");
  await app.waitFor("id:settings.mcp.item.github-review@areal-official");

  await app.press("id:settings.mcp.addServer");
  await app.waitFor("id:settings.mcp.editorDialog");
  await app.type("id:settings.mcp.editor.name", "sqlite-local");
  await app.type("id:settings.mcp.editor.command", "uvx");
  await app.press("id:settings.mcp.editor.mode.json");
  await app.waitFor("id:settings.mcp.editor.json");
  await app.press("id:settings.mcp.editor.mode.form");
  await app.press("id:settings.mcp.editor.save");
  await app.waitFor("id:settings.mcp.item.sqlite-local@local-mcp");

  // Segment 3: Multi-scope Skills + overridden badge + detail sheet + Read more + read-only caption + Try in chat
  await app.press("id:settings.plugins.tab.skills");
  await app.waitFor("id:settings.plugins.section.skills");
  await app.waitFor("id:settings.skills.item.user.tdd-guard");
  await app.waitFor("id:settings.skills.overridden.tdd-guard");
  await app.waitFor("id:settings.skills.item.project.broken-link");
  await app.waitFor("id:settings.skills.item.plugin.pr-checklist");
  await app.waitFor("id:settings.skills.item.task.nightly-triage");

  await app.press("id:settings.skills.view.user.tdd-guard");
  await app.waitFor("id:settings.skills.detailSheet");
  await app.waitFor("id:settings.skills.detail.body");
  await app.waitFor("id:settings.skills.standaloneCapabilitiesNotice");
  expect(app.count("id:settings.skills.editDisabled")).toBe(0);
  expect(app.count("id:settings.skills.removeDisabled")).toBe(0);
  expect(app.texts().includes("Skill files are read-only here.")).toBe(true);
  expect(app.texts().some((t) => t.includes("Host protocol unsupported"))).toBe(false);

  // Overridden user skill explicitly reports unavailable instead of binding shadowed skill
  await app.press("id:settings.skills.tryInChat");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("Skill unavailable")),
  );
  await app.press("id:settings.skills.detail.close");

  // Active project skill binds cleanly into DraftComposer without auto-sending
  await app.press("id:settings.skills.view.project.tdd-guard");
  await app.waitFor("id:settings.skills.detailSheet");
  await app.press("id:settings.skills.tryInChat");
  await app.waitFor("id:probe.triedSkill");
  expect(
    app.texts().some((t) => t.includes("TDD Red-Green Guard (Project)") && t.includes("skill")),
  ).toBe(true);
  await app.press("id:settings.skills.detail.close");

  // Also test paginated Read more on managed task skill
  await app.press("id:settings.skills.view.task.nightly-triage");
  await app.waitFor("id:settings.skills.detailSheet");
  await app.waitFor("id:settings.skills.detail.readMore");
  await app.press("id:settings.skills.detail.readMore");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("Extended Reference (Page 2)")),
  );
  await app.press("id:settings.skills.detail.close");

  // Segment 4: Marketplaces
  await app.press("id:settings.plugins.tab.marketplaces");
  await app.waitFor("id:settings.marketplaces.item.areal-official");
  await app.waitFor("id:settings.marketplaces.item.team-local");
  await app.press("id:settings.marketplaces.add");
  await app.waitFor("id:settings.marketplaces.addDialog");
  await app.press("id:settings.marketplaces.add.git");
  await app.waitFor("id:settings.marketplaces.add.gitUrl");
});

test("Zero-thread project Skills browsing/creation + UNKNOWN submission lock and Check receipt recovery", async () => {
  const app = await open("./visual/ProdSettingsZeroThreadUnknownApp.tsx", {
    platform: "macos",
    width: 1160,
    height: 820,
    colorScheme: "light",
  });

  await app.waitFor("id:settings.page.plugins");

  // Zero-thread project STILL loads user + project skills without needing any conversation thread!
  await app.press("id:settings.plugins.tab.skills");
  await app.waitFor("id:settings.skills.item.user.tdd-guard");
  await app.waitFor("id:settings.skills.item.project.tdd-guard");
  await app.press("id:settings.skills.create");
  await app.waitFor("id:settings.skills.createDialog");
  await app.type("id:settings.skills.create.id", "zero-thread-skill");
  await app.type("id:settings.skills.create.name", "Zero Thread Skill");
  await app.press("id:settings.skills.create.submit");
  await app.waitFor("id:settings.skills.item.user.zero-thread-skill");

  // Trigger UNKNOWN lock on plugins.command (e.g. marketplaceUpdate) -> shows pendingLock + Check button -> settles on Check!
  await app.press("id:settings.plugins.tab.marketplaces");
  await app.waitFor("id:settings.marketplaces.updateAll");
  await app.press("id:settings.marketplaces.updateAll");
  await app.waitFor("id:settings.plugins.pendingLock");
  await app.waitFor("id:settings.plugins.checkPending");
  // Buttons are locked while UNKNOWN pending
  expect(app.accessibility("id:settings.marketplaces.updateAll")?.disabled).toBe(true);
  await app.press("id:settings.plugins.checkPending");
  await app.waitUntil(() => app.count("id:settings.plugins.pendingLock") === 0);
});

test("[R1 P1-2 & P1-3] Reveal disabled without nativeDesktop, in-flight reveal invalidated on window blur, and ChatGPT OAuth receipt states + external launch counts", async () => {
  const app = await open("./visual/ProdSettingsR1ModelsApp.tsx", {
    platform: "macos",
    width: 1180,
    height: 900,
    colorScheme: "light",
  });

  await app.waitFor("id:settings.page.models");
  await app.waitFor("id:settings.models.provider.openai");
  await app.press("id:settings.models.provider.openai");
  await app.waitFor("id:settings.models.configure");
  await app.press("id:settings.models.configure");
  await app.waitFor("id:settings.models.editor.revealKey");

  // [P1-2] 无可信 nativeDesktop 时 Reveal 严格禁用
  expect(app.accessibility("id:settings.models.editor.revealKey")?.disabled).toBe(true);

  // 开启可信 nativeDesktop 后 Reveal 启用，并验证在途 revealKey 遭遇 window blur 后回包被彻底丢弃
  await app.press("id:probe.enableNativeDesktop");
  await app.waitUntil(
    () => app.accessibility("id:settings.models.editor.revealKey")?.disabled === false,
  );
  await app.press("id:probe.armSlowReveal");
  await app.press("id:settings.models.editor.revealKey");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("slow=true")),
  );
  // 在 revealKey 尚未返回前触发窗口失焦
  await app.press("id:probe.fireWindowBlur");
  await app.press("id:probe.resolveSlowReveal");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("slow=false")),
  );
  // 晚到的明文绝不展示：按钮保持 Reveal，且输入文本不含明文
  expect(app.texts().some((t) => t.includes("slow-revealed-secret-value"))).toBe(false);
  expect(app.texts().some((t) => t.includes("Hide"))).toBe(false);

  // 正常显密后切换 Provider 立即隐藏并清空
  await app.press("id:settings.models.editor.revealKey");
  await app.waitUntil(() => app.texts().some((t) => t.includes("Hide")));
  await app.press("id:settings.models.provider.anthropic");
  await app.waitFor("id:settings.models.modelRow.claude-sonnet-4");
  expect(app.texts().some((t) => t.includes("Hide"))).toBe(false);

  // [P1-3] ChatGPT OAuth：blocked 回执不得误报成功且 0 次外跳
  await app.press("id:settings.models.chatgptEntry");
  await app.waitFor("id:settings.models.chatgptPanel");
  await app.waitFor("id:settings.models.chatgpt.beginLogin");
  await app.press("id:probe.subModeBlocked");
  await app.press("id:settings.models.chatgpt.beginLogin");
  await app.waitFor("id:settings.models.chatgpt.error");
  expect(app.texts().some((t) => t.includes("opens=0"))).toBe(true);
  expect(app.texts().some((t) => t.toLowerCase().includes("blocked"))).toBe(true);

  // acceptedPending 回执展示等待提示与 Open Sign-in Page：点 Cancel -> 0 次外跳并清除暂存 URL
  await app.press("id:probe.subModePending");
  await app.press("id:settings.models.chatgpt.beginLogin");
  await app.waitFor("id:settings.models.chatgpt.notice");
  expect(app.texts().some((t) => t.includes("awaiting Host completion"))).toBe(true);
  await app.waitFor("id:settings.models.chatgpt.openAuthUrl");
  await app.press("id:settings.models.chatgpt.openAuthUrl");
  await app.waitFor("id:settings.models.chatgpt.authConfirm");
  await app.press("id:settings.models.chatgpt.authConfirmCancel");
  await app.waitUntil(() => app.count("id:settings.models.chatgpt.authConfirm") === 0);
  expect(app.texts().some((t) => t.includes("opens=0"))).toBe(true);

  // 再次点 Open Sign-in Page 并确认 -> 精确 1 次安全外跳
  await app.press("id:settings.models.chatgpt.openAuthUrl");
  await app.waitFor("id:settings.models.chatgpt.authConfirm");
  await app.press("id:settings.models.chatgpt.authConfirmOk");
  await app.waitUntil(() =>
    app.texts("id:settings.models.chatgpt.notice").includes("Opened ChatGPT sign-in page in your browser."),
  );
  await app.waitFor("id:settings.models.chatgpt.authConfirm", { state: "gone" });
  expect(app.texts("id:probe.externalMeta").join(" ")).toContain("opens=1 url=https://auth.openai.com/");
  expect(app.count("id:settings.models.chatgpt.error")).toBe(0);
});

test("[R1 P1-1, P1-3, P1-4, P2-1, P2-2, P2-5] Plugin cred invalidation, Plugin OAuth states, Skills scope generation isolation, multibyte UTF-8 + Markdown preview, and Try-in-Draft structured chip", async () => {
  const app = await open("./visual/ProdSettingsR1PluginsApp.tsx", {
    platform: "macos",
    width: 1180,
    height: 1500,
    colorScheme: "light",
  });

  await app.waitFor("id:settings.page.plugins");
  await app.waitFor("id:settings.plugins.open.github-review@areal-official");
  await app.press("id:settings.plugins.open.github-review@areal-official");
  await app.waitFor("id:settings.plugins.detailPanel");

  // [P2-5] 无裸 mcpServers 枚举
  expect(app.texts().some((t) => t.includes("mcpServers"))).toBe(false);
  expect(app.texts().some((t) => t.includes("Skills, MCP Servers, Hooks"))).toBe(true);

  // [P1-1] 双服务器凭据切换 + 失败后换目标：均立即清空输入并禁用提交直到重新输入
  await app.waitFor("id:settings.plugins.auth.credValue");
  expect(app.accessibility("id:settings.plugins.auth.credSave")?.disabled).toBe(true);
  await app.type("id:settings.plugins.auth.credValue", "server-a-secret");
  await app.waitUntil(
    () => app.accessibility("id:settings.plugins.auth.credSave")?.disabled === false,
  );
  // 切换到第二个服务器 github-actions -> 输入清空、提交禁用
  await app.press("id:settings.plugins.auth.serverSelect");
  await app.press("text:github-actions");
  await app.waitUntil(
    () => app.accessibility("id:settings.plugins.auth.credSave")?.disabled === true,
  );
  // 武装失败后输入并提交 -> 显式报错，再切回 github-api -> 仍立刻清空并禁用提交
  await app.press("id:probe.armFailCred");
  await app.type("id:settings.plugins.auth.credValue", "failing-secret-b");
  await app.waitUntil(
    () => app.accessibility("id:settings.plugins.auth.credSave")?.disabled === false,
  );
  await app.press("id:settings.plugins.auth.credSave");
  await app.waitFor("id:settings.plugins.detail.error");
  await app.press("id:settings.plugins.auth.serverSelect");
  await app.press("text:github-api");
  await app.waitUntil(
    () => app.accessibility("id:settings.plugins.auth.credSave")?.disabled === true,
  );

  // [P1-3] Plugin OAuth：failed 分态显式报错且 0 次外跳
  await app.press("id:settings.plugins.auth.start.github-actions");
  await app.waitFor("id:settings.plugins.detail.error");
  expect(app.texts().some((t) => t.includes("opens=0"))).toBe(true);
  expect(app.texts().some((t) => t.includes("OAuth provider rejected"))).toBe(true);

  // pending 分态：先 Cancel（0 次外跳），再 Confirm（1 次外跳），随后触发 Status 与 Cancel
  await app.press("id:probe.oauthPending");
  await app.press("id:settings.plugins.auth.start.github-actions");
  await app.waitFor("id:settings.plugins.auth.openUrlDialog");
  await app.press("id:settings.plugins.auth.openUrlCancel");
  await app.waitUntil(() => app.count("id:settings.plugins.auth.openUrlDialog") === 0);
  expect(app.texts().some((t) => t.includes("opens=0"))).toBe(true);

  await app.press("id:settings.plugins.auth.start.github-actions");
  await app.waitFor("id:settings.plugins.auth.openUrlDialog");
  await app.press("id:settings.plugins.auth.openUrlConfirm");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("opens=1") && t.includes("github.com/login/oauth")),
  );
  await app.press("id:settings.plugins.auth.status.github-actions");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("status:github-actions")),
  );
  await app.press("id:settings.plugins.auth.cancel.github-actions");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("cancel:github-actions")),
  );

  // [P1-4] Skills 跨项目代际隔离：先武装 Project A 慢回再进入 Skills 切到 Project B，晚到的 Project A 绝不污染 Project B
  await app.press("id:settings.plugins.detail.back");
  await app.press("id:probe.armSlowProjA");
  await app.press("id:settings.plugins.tab.skills");
  await app.waitFor("id:settings.plugins.section.skills");
  // 立刻切到 Project B (Zero-Thread Sandbox)
  await app.press("id:settings.plugins.project.select");
  await app.press("text:Zero-Thread Sandbox");
  await app.waitUntil(() => app.texts().some((t) => t.includes("Beta Skill B")));
  // 释放 Project A 慢回响应
  await app.press("id:probe.resolveSlowProjA");
  // 验证 Alpha Skill A 未污染 Project B，且切换开关发送的是 Project B 的 revision=20
  expect(app.texts().some((t) => t.includes("Alpha Skill A"))).toBe(false);
  await app.press("id:settings.skills.toggle.project.tdd-guard");
  await app.waitUntil(() =>
    app.texts().some((t) => t.includes("project=proj-empty") && t.includes("rev=20")),
  );

  // [P2-1 R2] Project A 写开关在途时切到 Project B：Project B 开关绝不卡死禁用，A 迟到完成也不破坏 B
  await app.press("id:settings.plugins.project.select");
  await app.press("text:AReaL-Harness");
  await app.waitFor("id:settings.skills.toggle.project.tdd-guard");
  await app.press("id:probe.armSlowToggle");
  await app.press("id:settings.skills.toggle.project.tdd-guard");
  // 在 A 的 skillToggle 尚未返回前切到 Project B（此时共享 skills 锁仍在途）
  await app.press("id:settings.plugins.project.select");
  await app.press("text:Zero-Thread Sandbox");
  await app.waitUntil(() => app.texts().some((t) => t.includes("Beta Skill B")));
  // 释放 A 的在途写使共享锁结算后，Project B 的技能开关必须立刻恢复可用（绝不被旧范围 busy 卡死）
  await app.press("id:probe.resolveSlowToggle");
  await app.waitUntil(
    () => app.accessibility("id:settings.skills.toggle.project.tdd-guard")?.disabled === false,
  );

  // [P2-2 & P2-3 R2] 跨页多字节 UTF-8（中文🚀）：点击 Read more 前首屏预览与源码均无 \uFFFD，点 Read more 后无损合并
  await app.press("id:settings.plugins.project.select");
  await app.press("text:AReaL-Harness");
  await app.waitFor("id:settings.skills.view.task.multibyte-skill");
  await app.press("id:settings.skills.view.task.multibyte-skill");
  await app.waitFor("id:settings.skills.detailSheet");
  await app.waitFor("id:settings.skills.detail.readMore");
  // 点击 Read more 前：首屏预览与源码均剥离尾部不完整 UTF-8 字节，绝无 U+FFFD 乱码
  await app.waitFor("id:settings.skills.detail.markdown");
  expect(app.texts().some((t) => t.includes("\uFFFD"))).toBe(false);
  await app.press("id:settings.skills.detail.source");
  await app.waitUntil(() => app.texts().some((t) => t.includes("#")));
  expect(app.texts().some((t) => t.includes("\uFFFD"))).toBe(false);
  await app.press("id:settings.skills.detail.preview");
  await app.press("id:settings.skills.detail.readMore");
  await app.waitUntil(() => app.count("id:settings.skills.detail.readMore") === 0);
  // Preview 模式使用原生 TextView Markdown 渲染（无原始 # 前缀），且多字节中文+emoji 零 U+FFFD 乱码
  await app.waitFor("id:settings.skills.detail.markdown");
  expect(app.texts().some((t) => t.includes("测试中文🚀与分页拼接完整性"))).toBe(true);
  expect(app.texts().some((t) => t.includes("\uFFFD"))).toBe(false);
  expect(app.texts().some((t) => t.includes("# 多字节标题"))).toBe(false);
  // 切换至 Source 模式展示原始 `# 多字节标题` 标记
  await app.press("id:settings.skills.detail.source");
  await app.waitUntil(() => app.texts().some((t) => t.includes("# 多字节标题")));
  await app.press("id:settings.skills.detail.close");

  // [P2-2 R2] 同项目内慢速 binding() 途中关闭并换选其他技能 -> 取消在途 Try 交接（0 次 handoff 且新详情不被抢走）
  await app.press("id:probe.armSlowBinding");
  await app.waitFor("id:settings.skills.view.plugin.pr-checklist");
  await app.press("id:settings.skills.view.plugin.pr-checklist");
  await app.waitFor("id:settings.skills.detailSheet");
  await app.press("id:settings.skills.tryInChat");
  // 在 pluginReadiness 尚在途时关闭详情并在同项目内打开另一条技能（触发 skillRead 时自动释放先前慢回包）
  await app.press("id:settings.skills.detail.close");
  await app.press("id:settings.skills.view.project.tdd-guard");
  await app.waitFor("id:settings.skills.detailSheet");
  await app.waitFor("id:settings.skills.detail.markdown");
  expect(app.texts().some((t) => t.includes("handoffs=0"))).toBe(true);
  await app.press("id:settings.skills.detail.close");

  // 跨项目慢速 binding() 途中切项目同样取消交接（0 次 handoff）
  await app.press("id:probe.armSlowBinding");
  await app.press("id:settings.skills.view.plugin.pr-checklist");
  await app.waitFor("id:settings.skills.detailSheet");
  await app.press("id:settings.skills.tryInChat");
  await app.press("id:settings.skills.detail.close");
  await app.press("id:settings.plugins.project.select");
  await app.press("text:Zero-Thread Sandbox");
  await app.waitUntil(() => app.texts().some((t) => t.includes("Beta Skill B")));
  await app.press("id:probe.resolveSlowBinding");
  expect(app.texts().some((t) => t.includes("handoffs=0"))).toBe(true);

  // 正常点击 Try in new conversation -> 挂载真实 DraftComposerView，展示结构化技能芯片且 command/composerSend/sendTurn 全部为 0
  await app.press("id:settings.skills.view.project.tdd-guard");
  await app.waitFor("id:settings.skills.detailSheet");
  await app.press("id:settings.skills.tryInChat");
  await app.waitFor("id:probe.draftComposerHost");
  await app.waitFor("id:composer.chipStrip");
  await app.waitFor("id:composer.refChip.skill.tdd-guard");
  expect(app.texts().some((t) => t.includes("Beta Skill B"))).toBe(true);
  expect(
    app
      .texts()
      .some(
        (t) =>
          t.includes("handoffs=1") &&
          t.includes("sends=0") &&
          t.includes("cmdSends=0") &&
          t.includes("composerSends=0"),
      ),
  ).toBe(true);
});

const providerProbe = () => open("./ProviderLifecycleProbe.tsx", {
  platform: "macos", width: 1280, height: 900,
});

test("disabling provider drops checked discovery results even after enable", async () => {
  const app = await providerProbe();
  await app.waitFor("id:settings.models.provider.openai");
  await app.press("id:settings.models.provider.openai");
  await app.waitFor("id:settings.models.configure");
  await app.press("id:settings.models.configure");
  await app.press("id:settings.models.advancedToggle");
  await app.waitFor("id:settings.models.editor.enabled");
  await app.press("id:settings.models.discover");
  await app.waitFor("id:settings.models.addDiscovered");
  expect(app.accessibility("id:settings.models.addDiscovered")?.disabled).toBe(false);
  await app.press("text:Dismiss");
  await app.press("id:settings.models.editor.enabled");
  await app.waitFor("id:settings.models.clearDefault");
  expect(app.count("id:settings.models.addDiscovered")).toBe(0);
  await app.press("id:settings.models.editor.enabled");
  expect(app.count("id:settings.models.discoveredPanel")).toBe(0);
  expect(app.count("id:settings.models.modelRow.gpt-5.4-pro")).toBe(0);
});

test("late discovery belongs to the previous provider editor", async () => {
  const app = await providerProbe();
  await app.waitFor("id:settings.models.provider.openai");
  await app.press("id:settings.models.provider.openai");
  await app.waitFor("id:settings.models.discover");
  await app.press("id:hold");
  await app.press("id:settings.models.discover");
  await app.press("id:settings.models.provider.anthropic");
  await app.waitFor("id:settings.models.modelRow.claude-sonnet-4");
  await app.press("id:release");
  await app.waitUntil(() => app.accessibility("id:settings.models.discover")?.disabled === false);
  expect(app.count("id:settings.models.addDiscovered")).toBe(0);
  expect(app.count("id:settings.models.dirtyBadge")).toBe(0);
});

test("R2 discard restores API Key before clearing the default and disabling the provider", async () => {
  const app = await providerProbe();
  await app.waitFor("id:settings.models.provider.openai");
  await app.press("id:settings.models.provider.openai");
  await app.waitFor("id:settings.models.configure");
  await app.press("id:settings.models.configure");
  await app.press("id:settings.models.advancedToggle");
  await app.waitFor("id:settings.models.editor.auth.none");
  await app.press("id:settings.models.editor.auth.none");
  await app.waitFor("id:settings.models.discard");
  await app.press("id:settings.models.discard");
  expect(app.count("id:settings.models.dirtyBadge")).toBe(0);
  await app.press("id:settings.models.editor.enabled");
  await app.waitFor(modelId("clearDefault"));
  await app.press(modelId("clearDefault"));
  await app.waitFor("prov-rev-13|none|true|gpt-5.4,gpt-5.4-mini|-");
  await app.press(modelId("saveProvider"));
  await app.waitFor("prov-rev-14|none|false|gpt-5.4,gpt-5.4-mini|-");
  expect(app.texts()).toContain("save:false:apiKey");
});

test("Installed plugins can be inspected without a project and show readable reasons and scope", async () => {
  const app = await open("./ProdSettingsUserPluginsApp.tsx", { platform: "macos", width: 1160, height: 820 });
  const inspect = "id:settings.plugins.open.github-review@areal-official";
  await app.waitFor(inspect);
  expect(app.texts().includes("Installed")).toBe(true);
  expect(app.texts().includes("Inspect")).toBe(true);
  expect(app.count("id:settings.plugins.toggle.github-review@areal-official")).toBe(0);
  expect(app.texts().includes("No description")).toBe(true);
  expect(app.texts().includes("Skills, MCP Servers, Hooks")).toBe(true);
  const checkReasons = () => {
    const content = app.texts().join(" ");
    expect(content.includes("Requires a newer app version")).toBe(true);
    expect(content.includes("Missing required component: Skills")).toBe(true);
    expect(content.includes("Unsupported plugin requirements")).toBe(true);
    expect(/host_protocol_too_old|missing_sandbox_capability|requiredKindMissing|future_reason/.test(content)).toBe(false);
  };
  checkReasons();
  await app.press(inspect);
  await app.waitFor("id:settings.plugins.detailPanel");
  expect(app.accessibility("id:settings.plugins.detail.enableSwitch")?.disabled).toBe(true);
  expect(app.accessibility("id:settings.plugins.detail.uninstall")?.disabled).toBe(true);
  await app.press("id:settings.plugins.detail.back");
  await app.press("id:settings.plugins.open.legacy-sync@team-local");
  await app.waitFor("id:settings.plugins.detail.blocked");
  checkReasons();
  await app.press("id:settings.plugins.tab.skills");
  await app.waitFor("id:settings.skills.item.user.release-notes");
  expect(app.texts().includes("No description")).toBe(true);
  expect(app.texts().includes("User")).toBe(true);
});

test("New MCP JSON mode accepts a snippet from a blank form and blocks inline values before saving", async () => {
  const app = await open("./visual/ProdSettingsPluginsApp.tsx", { platform: "macos", width: 1160, height: 820 });
  await app.waitFor("id:settings.plugins.tab.mcp");
  await app.press("id:settings.plugins.tab.mcp");
  await app.waitFor("id:settings.mcp.addServer");
  const editor = "id:settings.mcp.editor.";
  for (const [name, server, field, inline, ref] of [
    ["github", { command: "npx", args: ["-y", "server"] }, "command", { env: { TOKEN: "inline" } }, "env_vars"],
    ["docs", { url: "https://example.com/mcp" }, "url", { headers: { Authorization: "Bearer inline" } }, "bearer_token_env_var"],
  ] as const) {
    await app.press("id:settings.mcp.addServer");
    await app.waitFor(editor + "mode.json");
    await app.press(editor + "mode.json");
    await app.waitFor(editor + "json");
    await app.type(editor + "json", JSON.stringify({ mcpServers: { [name]: { ...server, ...inline } } }));
    await app.press(editor + "save");
    await app.waitFor(editor + "error");
    expect(app.texts().some((t) => t.includes(ref))).toBe(true);
    expect(app.count("id:settings.mcp.item." + name + "@local-mcp")).toBe(0);
    await app.clear(editor + "json");
    await app.type(editor + "json", JSON.stringify({ mcpServers: { [name]: server } }));
    await app.press(editor + "mode.form");
    await app.waitFor(editor + field);
    expect(app.value(editor + "name")).toBe(name);
    expect(app.value(editor + field)).toBe(field === "url" ? "https://example.com/mcp" : "npx");
    if (field === "command") {
      expect(app.value(editor + "args")).toBe("-y\nserver");
    } else {
      await app.press(editor + "mode.json");
      await app.clear(editor + "json");
      await app.clear(editor + "name");
      await app.type(editor + "json", JSON.stringify({ mcpServers: { [name]: server } }));
    }
    await app.press(editor + "save");
    await app.waitFor("id:settings.mcp.item." + name + "@local-mcp");
  }
});

test("a late MCP deletion leaves the next project untouched", async () => {
  const app = await open("./visual/ProdSettingsR1PluginsApp.tsx", { platform: "macos", width: 1180, height: 1500 });
  await app.waitFor("id:settings.plugins.tab.mcp");
  await app.press("id:settings.plugins.tab.mcp");
  const edit = "id:settings.mcp.edit.filesystem";
  await app.waitFor(edit);
  await app.press("id:probe.armSlowToggle");
  await app.press("id:settings.mcp.delete.filesystem");
  await app.press("id:settings.mcp.deleteConfirm");
  await app.press("id:settings.plugins.project.select");
  await app.press("text:Zero-Thread Sandbox");
  expect(app.accessibility(edit)?.disabled).toBe(true);
  await app.press("id:probe.resolveSlowToggle");
  await app.waitUntil(() => app.accessibility(edit)?.disabled === false);
  expect(app.count("id:settings.mcp.error")).toBe(0);
  expect(app.count("id:settings.mcp.notice")).toBe(0);
  expect(app.count("id:settings.mcp.deleteDialog")).toBe(0);
});

test("A named snippet cannot redirect an edit to a different server", async () => {
  const app = await open("./visual/ProdSettingsPluginsApp.tsx", { platform: "macos", width: 1160, height: 820 });
  await app.waitFor("id:settings.plugins.tab.mcp");
  await app.press("id:settings.plugins.tab.mcp");
  await app.waitFor("id:settings.mcp.edit.filesystem");
  expect(app.count("id:settings.mcp.openPlugin.filesystem@local-mcp")).toBe(0);
  await app.press("id:settings.mcp.edit.filesystem");
  await app.press("id:settings.mcp.editor.mode.json");
  await app.clear("id:settings.mcp.editor.json");
  await app.type("id:settings.mcp.editor.json", '{"mcpServers":{"other":{"command":"node"}}}');
  await app.press("id:settings.mcp.editor.save");
  await app.waitFor("id:settings.mcp.editor.error");
  expect(app.texts().some((t) => t.includes("must match the server"))).toBe(true);
  expect(app.value("id:settings.mcp.editor.name")).toBe("filesystem");
});

const modelId = (id: string) => 'id:settings.models.' + id;

test("inspecting a stored key is read-only and clears on hide, window blur and provider switch", async () => {
  const app = await open("./visual/ProdSettingsR1ModelsApp.tsx", { platform: "macos", width: 1180, height: 900 });
  await app.waitFor(modelId("provider.openai"));
  await app.press(modelId("provider.openai"));
  await app.waitFor(modelId("configure"));
  await app.press(modelId("configure"));
  await app.waitFor(modelId("editor.revealKey"));
  await app.press("id:probe.enableNativeDesktop");
  const visible = () => app.texts().includes("fixture-revealed-key-value");
  for (const action of [modelId("editor.revealKey"), "id:probe.fireWindowBlur", modelId("provider.anthropic")]) {
    await app.press(modelId("editor.revealKey"));
    await app.waitUntil(() => app.texts().includes("Hide"));
    expect(app.count(modelId("dirtyBadge"))).toBe(0);
    expect(app.accessibility(modelId("saveProvider"))?.disabled).toBe(true);
    expect(visible()).toBe(true);
    await app.press(action);
    await app.waitUntil(() => !visible());
  }
  await app.waitFor(modelId("modelRow.claude-sonnet-4"));
  expect(app.count(modelId("dirtySwitchDialog"))).toBe(0);
});

for (const action of ["disable", "replace"]) {
  for (const pending of [false, true]) {
    test(action + " clears " + (pending ? "pending" : "visible") + " stored key preview", async () => {
      const app = await open("./visual/ProdSettingsR1ModelsApp.tsx", { platform: "macos", width: 1180, height: 900 });
      await app.waitFor(modelId("provider.openai"));
      await app.press(modelId("provider.openai"));
      await app.waitFor(modelId("configure"));
      await app.press(modelId("configure"));
      if (action === "disable") await app.press(modelId("advancedToggle"));
      await app.waitFor(modelId("editor.revealKey"));
      await app.press("id:probe.enableNativeDesktop");
      if (pending) await app.press("id:probe.armSlowReveal");
      await app.press(modelId("editor.revealKey"));
      if (pending) await app.waitUntil(() => app.texts().some(t => t.includes("slow=true")));
      else await app.waitFor(modelId("keyPreview"));
      if (action === "disable") await app.press(modelId("editor.enabled"));
      else await app.type(modelId("editor.apiKey"), "replacement");
      if (pending) {
        // 点击回包按钮会触发输入框失焦，先确认输入时已取消显密。
        if (action === "replace") expect(app.accessibility(modelId("editor.revealKey"))?.disabled).toBe(false);
        await app.press("id:probe.resolveSlowReveal");
        await app.waitUntil(() => app.texts().some(t => t.includes("slow=false")));
      }
      expect(app.count(modelId("keyPreview"))).toBe(0);
      if (action === "disable") {
        await app.press(modelId("editor.enabled"));
        expect(app.count(modelId("keyPreview"))).toBe(0);
      } else {
        expect(app.value(modelId("editor.apiKey"))).toBe("replacement");
        expect(app.count(modelId("dirtyBadge"))).toBe(1);
      }
    });
  }
}

test("provider errors appear by the actions and a replacement key switches Test to Save & Test", async () => {
  const app = await providerProbe();
  await app.waitFor(modelId("provider.openai"));
  await app.press(modelId("provider.openai"));
  await app.waitFor(modelId("configure"));
  await app.press(modelId("configure"));
  await app.waitFor(modelId("probe"));
  await app.press("id:fail");
  for (const op of ["probe", "discover", "save"]) {
    if (op === "save") {
      await app.type(modelId("editor.apiKey"), "replacement");
      expect(app.accessibility(modelId("probe"))?.disabled).toBe(false);
      expect(app.texts(modelId("probe")).join(" ")).toContain("Save & Test");
    }
    await app.press(modelId(op === "save" ? "saveProvider" : op));
    await app.waitUntil(() => app.texts().some(t => t.includes("Failed operation " + op)));
    const error = app.layout(modelId("error"))!;
    expect(error.y).toBeGreaterThan(app.layout(modelId("providerEditorCard"))!.y);
    expect(error.y).toBeLessThan(app.layout(modelId("editorActions"))!.y);
  }
  expect(app.texts()).toContain("replacement received");
});

test("calm low-density Models view omits default-model card, pendingApply badge, and model badge soup", async () => {
  const app = await providerProbe();
  await app.waitFor(modelId("provider.openai"));
  await app.press(modelId("provider.openai"));
  await app.waitFor(modelId("modelRow.gpt-5.4-mini"));
  expect(app.count(modelId("defaultRow"))).toBe(0);
  expect(app.count(modelId("pendingApply"))).toBe(0);
  expect(app.texts().some((t) => t.includes("400k · Reasoning · Vision · Tools"))).toBe(true);
  expect(app.count(modelId("modelSearch"))).toBe(0);
  expect(app.count(modelId("modelDefault.gpt-5.4-mini"))).toBe(0);
});

test("custom endpoint is localized and pinned ahead of subscriptions and API presets", async () => {
  const app = await providerProbe();
  await app.waitFor(modelId("addProvider"));
  await app.press(modelId("addProvider"));
  await app.waitFor(modelId("template.custom-compatible"));
  expect(app.texts()).toContain("Custom OpenAI-Compatible");
  expect(app.texts().includes("自定义供应商")).toBe(false);
  const top = (id: string) => app.layout(modelId("template." + id))!.y;
  expect(top("custom-compatible")).toBeLessThan(top("chatgpt-siwc"));
  expect(top("chatgpt-siwc")).toBeLessThan(top("openai"));
  await app.type(modelId("templatePicker.search"), "compatible");
  await app.waitUntil(() => app.count(modelId("template.chatgpt-siwc")) === 0);
  expect(app.count(modelId("template.custom-compatible"))).toBe(1);
});

test("discovery bulk actions affect only filtered matches", async () => {
  const app = await providerProbe();
  await app.waitFor(modelId("provider.openai"));
  await app.press(modelId("provider.openai"));
  await app.waitFor(modelId("discover"));
  await app.press(modelId("discover"));
  await app.waitFor(modelId("discoveredPanel"));
  await app.type(modelId("discoverySearch"), "PRO");
  await app.waitUntil(() => app.count(modelId("discovered.gpt-5.4-nano")) === 0);
  expect(app.count(modelId("discovered.gpt-5.4-nano"))).toBe(0);
  await app.press(modelId("toggleDiscovered"));
  expect(app.texts()).toContain("Add Selected (1)");
  await app.press(modelId("toggleDiscovered"));
  expect(app.texts()).toContain("Add Selected (2)");
  await app.press(modelId("toggleDiscovered"));
  await app.press(modelId("addDiscovered"));
  await app.waitFor(modelId("modelRow.gpt-5.4-nano"));
  expect(app.count(modelId("modelRow.gpt-5.4-pro"))).toBe(0);
});

test("empty subscription starts ChatGPT sign-in without a migration ID", async () => {
  const app = await open("./FreshSubscription.tsx", { platform: "macos", width: 1080, height: 820 });
  await app.press("id:settings.models.chatgptEntry");
  await app.waitFor("id:settings.models.chatgpt.statusRow");
  expect(app.count("id:settings.models.chatgpt.handoffRow")).toBe(0);
  await app.press("id:settings.models.chatgpt.beginLogin");
  await app.waitFor("id:settings.models.chatgpt.openAuthUrl");
});

test("ChatGPT sign-in reports browser launch failure after sign-in has started", async () => {
  const app = await open("./FreshSubscription.tsx", { platform: "macos", width: 1080, height: 820 });
  await app.failOpenUrls("https://auth.openai.com/*");
  await app.press("id:settings.models.chatgptEntry");
  await app.waitFor("id:settings.models.chatgpt.beginLogin");
  await app.press("id:settings.models.chatgpt.beginLogin");
  await app.waitFor("id:settings.models.chatgpt.openAuthUrl");
  expect(app.texts("id:settings.models.chatgpt.notice")).toContain("Sign-in started.");
  await app.press("id:settings.models.chatgpt.openAuthUrl");
  await app.waitFor("id:settings.models.chatgpt.authConfirm");
  await app.press("id:settings.models.chatgpt.authConfirmOk");
  await app.waitFor("id:settings.models.chatgpt.error");
  expect(app.texts("id:settings.models.chatgpt.error").join(" ")).toContain(
    "Failed to open sign-in link in system browser.",
  );
  expect(app.openedUrls()).toEqual(["https://auth.openai.com/oauth/authorize?state=fixture"]);
});

test("imported subscription starts collapsed and discloses migration fields behind Migrate trigger", async () => {
  const app = await open("./ImportedSubscription.tsx", { platform: "macos", width: 1080, height: 820 });
  await app.waitFor("id:settings.models.chatgptEntry");
  expect(app.count("id:settings.models.chatgptPanel")).toBe(0);
  expect(app.texts().join(" ").includes("Confirmed migration ID")).toBe(false);
  expect(app.texts().join(" ").includes("Native V1")).toBe(false);
  await app.press("id:settings.models.chatgptEntry");
  await app.waitFor("id:settings.models.chatgpt.handoffRow");
  expect(app.count("id:settings.models.chatgpt.beginLogin")).toBe(0);
  expect(app.count("id:settings.models.chatgpt.migrationId")).toBe(0);
  expect(app.texts().join(" ").includes("Native V1")).toBe(false);
  await app.press("id:settings.models.chatgpt.migrateToggle");
  await app.waitFor("id:settings.models.chatgpt.migrationId");
  for (const id of ["migrationId", "proxyUrl"]) {
    expect(app.layout("id:settings.models.chatgpt." + id)!.width).toBeGreaterThan(210);
  }
  await app.type("id:settings.models.chatgpt.migrationId", "confirmed-import");
  await app.press("id:settings.models.chatgpt.handoff");
  await app.waitFor("id:settings.models.chatgpt.beginLogin");
});


for (const width of [800, 1180]) test(`Extension rows and flat MCP list at ${width}pt`, async () => {
  const app = await open("./visual/ProdSettingsPluginsApp.tsx", { platform: "macos", width, height: 1000 });
  const top = (id: string) => app.layout("id:settings." + id)!.y;
  const git = "github-review@areal-official";
  await app.waitFor("id:settings.plugins.item." + git);
  expect(app.texts()).toContain("GitHub PR & Issue Suite");
  expect(app.texts().join(" ").includes(git)).toBe(false);
  expect(top("plugins.item.legacy-sync@team-local")).toBeGreaterThan(top("plugins.item." + git));
  const toggle = "id:settings.plugins.toggle." + git;
  await app.press(toggle);
  await app.waitUntil(() => app.accessibility(toggle)?.checked === "false");
  await app.press(toggle);
  await app.waitUntil(() => app.accessibility(toggle)?.checked === "true");
  await app.press("id:settings.plugins.tab.skills");
  await app.waitFor("id:settings.skills.item.user.tdd-guard");
  expect(app.count("id:settings.skills.refresh")).toBe(0);
  expect(app.count("id:settings.skills.scopeFilter")).toBe(0);
  await app.waitFor("id:settings.skills.item.project.tdd-guard");
  await app.press("id:settings.plugins.tab.mcp");
  await app.waitFor("id:settings.mcp.edit.filesystem");
  expect(app.texts()).toContain("Changes not applied");
  expect(app.texts()).toContain("Connection failed");
  expect(app.texts()).toContain("HTTP · https://mcp.areal.internal");
  expect(app.texts()).toContain("Allowed tools · 1");
  await app.press("id:settings.mcp.edit.docs-search");
  await app.waitFor("id:settings.mcp.error");
  expect(app.count("id:settings.mcp.editorDialog")).toBe(0);
  expect(app.texts().join(" ").includes("private-marker")).toBe(false);
  expect(app.texts()).toContain("Connected");
  expect(app.texts()).toContain("Sign in required");
  expect(app.texts()).toContain("Authentication problem");
  await app.press("id:settings.mcp.connect.github-actions");
  await app.waitUntil(() => app.texts().filter((t) => t === "Connected").length >= 2);
  await app.press("id:settings.mcp.openPlugin." + git + " >> nth=0");
  await app.waitFor("id:settings.plugins.detailPanel");
});

test("a credential write timeout stays locked after dismissing the safe sign-in notice", async () => {
  const app = await open("./visual/ProdSettingsR1ModelsApp.tsx", { platform: "macos", width: 1180, height: 900 });
  await app.waitFor(modelId("chatgptEntry"));
  await app.press(modelId("chatgptEntry"));
  await app.waitFor(modelId("chatgpt.beginLogin"));
  await app.press("id:probe.subModeUnknown");
  await app.press(modelId("chatgpt.beginLogin"));
  await app.waitFor(modelId("chatgpt.error"));
  expect(app.texts().some(t => /read-header|Some\(9\)|outcomeUnknown/.test(t))).toBe(false);
  expect(app.texts().some(t => /Reference: [\da-f-]{36}/.test(t))).toBe(true);
  await app.press(modelId("chatgpt.dismiss"));
  await app.waitUntil(() => !app.count(modelId("chatgpt.error")));
  expect(app.accessibility(modelId("chatgpt.beginLogin"))?.disabled).toBe(true);
  expect(app.count(modelId("chatgpt.checkPending"))).toBe(1);
});

test("Save reports a deferred project even if the aggregate says applied", async () => {
  const app = await open("./ProviderLifecycleProbe.tsx", { platform: "macos", width: 1160, height: 820 });
  await app.waitFor(modelId("provider.openai"));
  await app.press(modelId("provider.openai"));
  await app.waitFor(modelId("configure"));
  await app.press(modelId("configure"));
  await app.waitFor(modelId("saveProvider"));
  await app.type(modelId("editor.name"), " Edited");
  await app.press(modelId("saveProvider"));
  await app.waitFor(modelId("saved"));
  expect(app.texts()).toContain("Provider saved. Application to this project is pending.");
});

for (const theme of ["light", "dark"] as const) {
  test(`Active settings switch contrast in ${theme}`, () => {
    const { thumb, track } = settingsIndicators(theme);
    expect(contrastRatio(thumb, track)).toBeGreaterThanOrEqual(4.5);
  });
  test(`Appearance uses the selected fill on each independent group in ${theme}`, async () => {
    const app = await open("./visual/ProdNativeSettingsModelsApp.tsx", { platform: "macos", width: 1080, height: 900, colorScheme: theme });
    await app.waitFor("id:settings.nav.appearance");
    await app.press("id:settings.nav.appearance");
    const id = (key: string) => "id:settings.appearance." + key;
    await app.waitFor(id("theme.system"));
    const fill = (key: string) => app.viewStyle(id(key))?.backgroundColor?.slice(0, 7).toLowerCase();
    const active = theme === "dark" ? "#3a3a40" : "#eef0f4";
    expect(app.accessibility(id("theme.system"))?.checked).toBe("true");
    expect(contrastRatio(app.viewStyle(id("theme.system"))!.borderColors![0], surfacePalette(theme).bg)).toBeGreaterThanOrEqual(4.5);
    expect(app.texts()).toContain("Reading sample. Morning light filters through the leaves.");
    await app.press(id("theme.dark"));
    await app.waitUntil(() => app.accessibility(id("theme.dark"))?.checked === "true");
    await app.press(id("customizeColors.toggle"));
    for (const key of ["diffMarkers.signs", "variant.dark"]) {
      await app.press(id(key));
      await app.waitUntil(() => fill(key) === active);
    }
    for (const key of ["diffMarkers.color", "variant.light"])
      expect(fill(key) === active).toBe(false);
  });
}

for (const edit of ["disable", "rename", "remove"]) test("R2 resolve default before model " + edit, async () => {
  const app = await providerProbe();
  await app.waitFor("prov-rev-12|gpt-5.4|true|gpt-5.4,gpt-5.4-mini|-");
  await app.press(modelId("provider.openai"));
  await app.waitFor(modelId("modelRow.gpt-5.4"));
  if (edit === "rename") {
    await app.press(modelId("modelEdit.gpt-5.4"));
    await app.clear(modelId("modelEditor.id"));
    await app.type(modelId("modelEditor.id"), "renamed");
    await app.press(modelId("modelEditor.save"));
  } else if (edit === "remove") {
    await app.press(modelId("modelEdit.gpt-5.4"));
    await app.waitFor(modelId("modelEditor.remove"));
    await app.press(modelId("modelEditor.remove"));
  } else {
    await app.press(modelId("modelToggle.gpt-5.4"));
  }
  expect(app.accessibility(modelId("saveProvider"))?.disabled).toBe(true);
  expect(app.texts()).toContain("ops");
  await app.press(modelId("clearDefault"));
  await app.waitFor("prov-rev-13|none|true|gpt-5.4,gpt-5.4-mini|-");
  await app.waitFor(modelId("dirtyBadge"));
  await app.press(modelId("saveProvider"));
  await app.waitFor("prov-rev-14|none|true|" + (edit === "rename" ? "renamed," : "") + "gpt-5.4-mini|-");
  expect(app.texts()).toContain("ops default save");
  expect(app.count(modelId("modelRow.gpt-5.4"))).toBe(edit === "disable" ? 1 : 0);
});

test("R2 new empty provider saves and rereads without discovery", async () => {
  const app = await providerProbe();
  await app.waitFor(modelId("addProvider"));
  await app.press(modelId("addProvider"));
  await app.press(modelId("template.custom-compatible"));
  await app.clear(modelId("editor.name"));
  await app.type(modelId("editor.name"), "Offline");
  await app.clear(modelId("editor.baseUrl"));
  await app.type(modelId("editor.baseUrl"), "https://offline.example/v1");
  await app.press(modelId("advancedToggle"));
  await app.press(modelId("editor.auth.none"));
  await app.press(modelId("saveProvider"));
  expect(app.texts()).toContain("ops save");
  await app.waitFor("prov-rev-13|gpt-5.4|true|gpt-5.4,gpt-5.4-mini|0");
  await app.waitFor(modelId("provider.offline"));
  expect(app.texts()).toContain("offline.example · Chat Completions · No auth");
  expect(app.texts()).toContain("Provider saved. Application to this project is pending.");
});

test("R2 model ordering via ModelEditorDialog auto-saves without clearing the default", async () => {
  const app = await providerProbe();
  await app.waitFor(modelId("provider.openai"));
  await app.press(modelId("provider.openai"));
  await app.waitFor(modelId("modelRow.gpt-5.4-mini"));
  await app.press(modelId("modelEdit.gpt-5.4-mini"));
  await app.waitFor(modelId("modelEditor.moveUp"));
  await app.press(modelId("modelEditor.moveUp"));
  await app.waitFor("prov-rev-13|gpt-5.4|true|gpt-5.4-mini,gpt-5.4|-");
  expect(app.texts()).toContain("ops save");
});

const pluginsProbe = (entry = "./visual/ProdSettingsPluginsApp.tsx", colorScheme: "light" | "dark" = "light") =>
  open(entry, { platform: "macos", width: 1160, height: 900, colorScheme });

test("R2 MCP inventory hides argv and URL credentials from text and accessibility", async () => {
  const app = await pluginsProbe();
  await app.press("id:settings.plugins.tab.mcp");
  await app.waitFor("id:settings.mcp.item.private-url@local-mcp");
  const visible = app.texts().join(" ");
  const accessible = JSON.stringify(app.accessibility());
  expect([visible.includes("private-marker"), accessible.includes("private-marker")]).toEqual([false, false]);
  expect(app.texts()).toContain("stdio · npx");
  expect(app.texts()).toContain("HTTP · https://mcp.areal.internal");
});

test("R2 bundled MCP connection names its plugin scope", async () => {
  const app = await pluginsProbe();
  await app.press("id:settings.plugins.tab.mcp");
  await app.waitFor("id:settings.mcp.connect.github-actions");
  expect(app.accessibility("id:settings.mcp.connect.github-actions")?.name).toBe("Connect plugin");
});

test("R2 Manage plugin opens the owner while Details remains separate", async () => {
  const app = await pluginsProbe();
  await app.press("id:settings.plugins.tab.skills");
  await app.waitFor("id:settings.skills.view.plugin.pr-checklist");
  expect(app.accessibility("id:settings.skills.view.plugin.pr-checklist")?.name).toBe("Details");
  await app.press("text:Manage plugin");
  await app.waitFor("id:settings.plugins.component.skill.pr-checklist");
  expect(app.count("id:settings.skills.detailSheet")).toBe(0);
});

for (const theme of ["light", "dark"] as const) test("R2 Plugins active tab in " + theme, async () => {
  const app = await pluginsProbe(undefined, theme);
  const tabs = ["plugins", "mcp", "skills", "marketplaces"];
  for (const tab of tabs) {
    await app.press("id:settings.plugins.tab." + tab);
    for (const id of tabs) {
      const selector = "id:settings.plugins.tab." + id;
      const fill = app.viewStyle(selector)?.backgroundColor?.slice(0, 7).toLowerCase();
      expect(fill === elevatedTabPillColors(theme, true).bg.toLowerCase()).toBe(id === tab);
      expect(app.accessibility(selector)?.selected).toBe(id === tab);
    }
  }
});

const delayedSkills = async () => {
  const app = await pluginsProbe("./SkillsRefreshProbe.tsx");
  await app.waitFor("id:settings.plugins.item.github-review@areal-official");
  await app.press("id:settings.plugins.tab.skills");
  await app.waitFor("reads 1/1/1/1");
  return app;
};

test("R2 delayed standalone read updates the Installed count with the rows", async () => {
  const app = await delayedSkills();
  await app.press("id:release");
  await app.waitFor("id:settings.skills.item.user.standalone-1");
  expect(app.texts()).toContain("Installed  5");
});

for (const late of [false, true]) test("R2 same-scope Refresh rereads catalog and all skill scopes, late=" + late, async () => {
  const app = await delayedSkills();
  if (!late) {
    await app.press("id:release");
    await app.waitFor("id:settings.skills.item.user.standalone-1");
  }
  await app.press("id:settings.plugins.refresh");
  expect(app.texts()).toContain("reads 2/2/2/2");
  await app.waitFor("id:settings.skills.item.user.standalone-2");
  if (late) await app.press("id:release");
  expect(app.count("id:settings.skills.item.user.standalone-1")).toBe(0);
  expect(app.count("id:settings.skills.item.user.standalone-2")).toBe(1);
});

test("R2 rejected default change leaves the provider draft unsaved", async () => {
  const app = await providerProbe();
  await app.waitFor(modelId("provider.openai"));
  await app.press(modelId("provider.openai"));
  await app.waitFor(modelId("modelRow.gpt-5.4"));
  await app.press(modelId("modelEdit.gpt-5.4"));
  await app.waitFor(modelId("modelEditor.remove"));
  await app.press(modelId("modelEditor.remove"));
  await app.press("id:fail");
  await app.press(modelId("clearDefault"));
  await app.waitUntil(() => app.texts().some(t => t.includes("Failed operation default")));
  expect(app.count(modelId("dirtyBadge"))).toBe(1);
  expect(app.count(modelId("modelRow.gpt-5.4"))).toBe(0);
  expect(app.accessibility(modelId("saveProvider"))?.disabled).toBe(true);
  expect(app.texts()).toContain("prov-rev-12|gpt-5.4|true|gpt-5.4,gpt-5.4-mini|-");
});

for (const [operation, tab, title] of [
  ["pluginHooks", "plugins", "Plugin hooks"],
  ["pluginMcp", "mcp", "MCP connections"],
  ["mcp", "mcp", "MCP servers"],
  ["skills", "skills", "Managed skills"],
]) test(operation + " load failure stays in its own tab and clears on retry", async () => {
  const app = await open("./visual/ProdSettingsPluginsApp.tsx", {
    platform: "macos", width: 1160, height: 820, storage: { failReadOnce: operation },
  });
  await app.waitFor("id:settings.plugins.item.github-review@areal-official");
  if (tab !== "plugins") await app.press("id:settings.plugins.tab." + tab);
  await app.waitFor("Command failed on Host.");
  expect(app.texts()).toContain(title);
  if (tab === "skills") await app.waitFor("id:settings.skills.item.user.tdd-guard");
  await app.press("id:settings.plugins.retryRead");
  await app.waitFor("Command failed on Host.", { state: "gone" });
  if (tab === "skills") await app.waitFor("id:settings.skills.item.task.nightly-triage");
  else await app.waitFor(tab === "plugins" ? "id:settings.plugins.item.github-review@areal-official" : "id:settings.mcp.item.filesystem@local-mcp");
  expect(app.count("id:settings.plugins.readError")).toBe(0);
});

test("plugin hooks error leaves healthy MCP and Skills tabs usable and can be dismissed", async () => {
  const app = await open("./visual/ProdSettingsPluginsApp.tsx", {
    platform: "macos", width: 1160, height: 820, storage: { failReadOnce: "pluginHooks" },
  });
  await app.waitFor("Command failed on Host.");
  await app.press("id:settings.plugins.tab.mcp");
  await app.waitFor("id:settings.mcp.item.filesystem@local-mcp");
  expect(app.texts().includes("Command failed on Host.")).toBe(false);
  await app.press("id:settings.plugins.tab.skills");
  await app.waitFor("id:settings.skills.item.user.tdd-guard");
  expect(app.texts().includes("Command failed on Host.")).toBe(false);
  await app.press("id:settings.plugins.tab.plugins");
  await app.waitFor("Command failed on Host.");
  await app.press("id:settings.plugins.dismissRead");
  expect(app.texts().includes("Command failed on Host.")).toBe(false);
});

test("Cold stopped project with threads skips manage.read skills, renders User skills cleanly with zero Managed skills banner, and uses agentProfile once warm without activeTarget", async () => {
  const app = await open("./ColdProjectSkillsProbe.tsx", {
    platform: "macos",
    width: 1160,
    height: 820,
    colorScheme: "light",
  });
  await app.waitFor("id:settings.page.plugins");
  await app.press("id:settings.plugins.tab.skills");
  await app.waitFor("id:settings.skills.item.user.tdd-guard");

  // Cold/stopped project must NEVER dispatch manage.read { operation: "skills" } or show Managed skills error banner.
  expect(app.texts("id:probe.managedSkillsMeta")).toContain("managed=0 last=none");
  expect(app.count("id:settings.plugins.readError")).toBe(0);
  expect(app.texts().some((t) => t.includes("Managed skills"))).toBe(false);
  expect(app.texts().some((t) => t.includes("The requested resource is unavailable."))).toBe(false);

  // Explicit Refresh on cold project keeps managed skills gated off with zero banner.
  await app.press("id:settings.plugins.refresh");
  await app.waitFor("id:settings.skills.item.user.tdd-guard");
  expect(app.texts("id:probe.managedSkillsMeta")).toContain("managed=0 last=none");
  expect(app.count("id:settings.plugins.readError")).toBe(0);

  // Once warm without activeTarget, SkillsSection resolves agentProfile rather than blindly passing threads[0].threadId.
  await app.press("id:probe.warmProject");
  await app.waitFor("id:settings.skills.item.task.nightly-triage");
  expect(app.texts("id:probe.managedSkillsMeta")).toContain("managed=1 last=profile:areal-standard");
  expect(app.count("id:settings.plugins.readError")).toBe(0);
});

test("Deferred composerModels on warm project A aborts silently if A stops before catalog resolves", async () => {
  const app = await open("./DeferredSkillsCatalogProbe.tsx", {
    platform: "macos",
    width: 1160,
    height: 820,
    colorScheme: "light",
  });
  await app.waitFor("id:settings.page.plugins");
  await app.press("id:settings.plugins.tab.skills");
  await app.waitUntil(() =>
    app.texts("id:probe.meta").some((t) => t.includes("pendingA=1")),
  );

  // Stop project A (serviceGeneration -> undefined) while composerModels is still in flight.
  await app.press("id:probe.stopA");
  await app.waitUntil(() =>
    app.texts("id:probe.meta").some((t) => t.includes("stateA=stopped")),
  );
  await app.waitFor("id:settings.skills.item.user.tdd-guard");

  // Resolve stale composerModels with a valid profile; must NOT dispatch manage.read(skills) or show banner.
  await app.press("id:probe.resolveAValid");
  await app.waitUntil(() =>
    app.texts("id:probe.meta").some((t) => t.includes("resolvedA=1")),
  );
  expect(app.texts("id:probe.meta").some((t) => t.includes("managedA=0"))).toBe(true);
  expect(app.count("id:settings.plugins.readError")).toBe(0);
  expect(app.texts().some((t) => t.includes("Managed skills"))).toBe(false);
});

for (const resolveMode of ["empty", "valid"] as const) {
  test(`Deferred composerModels (${resolveMode} profile) on warm project A neither dispatches managed() nor clears project B error after A -> B switch`, async () => {
    const app = await open("./DeferredSkillsCatalogProbe.tsx", {
      platform: "macos",
      width: 1160,
      height: 820,
      colorScheme: "light",
    });
    await app.waitFor("id:settings.page.plugins");
    await app.press("id:settings.plugins.tab.skills");
    await app.waitUntil(() =>
      app.texts("id:probe.meta").some((t) => t.includes("pendingA=1")),
    );

    // Switch to project B while A's composerModels is still in flight; B triggers an active Managed skills error.
    await app.press("id:settings.plugins.project.select");
    await app.press("text:Zero-Thread Sandbox");
    await app.waitFor("id:settings.plugins.readError");
    expect(app.texts()).toContain("Managed skills");

    // Resolve stale composerModels for A (empty or valid profile); must neither call managed() for A nor clear B's error.
    await app.press(
      resolveMode === "empty" ? "id:probe.resolveAEmpty" : "id:probe.resolveAValid",
    );
    await app.waitUntil(() =>
      app.texts("id:probe.meta").some((t) => t.includes("resolvedA=1")),
    );
    expect(app.texts("id:probe.meta").some((t) => t.includes("managedA=0"))).toBe(true);
    expect(app.count("id:settings.plugins.readError")).toBe(1);
    expect(app.texts()).toContain("Managed skills");
  });
}

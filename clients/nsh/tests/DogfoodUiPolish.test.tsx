import { expect, open, test } from "nsh/test";
import { displayThreadTitle, interruptionLabel, localizedStatus } from "../shared/i18n";
import { markdownViewStyles } from "../ui-kit/design";
import { formatProjectlessProviderName } from "../features/chat/ProjectlessEmptyComposer";
import { resolveDraftModel } from "../features/chat/composer/catalog";

for (const status of ["inProgress", "interrupted", "failed", "completed"]) {
  test(`assistant footer shows diagnostics only after settlement and feedback only on completion (${status})`, async () => {
    const app = await open("./DogfoodUiPolishProbe.tsx", {
      platform: "macos",
      width: 960,
      height: 760,
      host: { params: { footerStatus: status } },
    });
    await app.waitUntil(() => app.texts().some((text) => text.includes("Explored")));
    const settled = status !== "inProgress";
    const footer = "id:chat.assistantFooter.chat.turn/turn/answer";
    expect(app.count("id:chat.assistantFooter.chat.turn/turn/commentary")).toBe(0);
    expect(app.count("id:copy.chat.turn/turn/commentary")).toBe(0);
    expect(app.count(footer)).toBe(settled ? 1 : 0);
    expect(app.count("id:copy.chat.turn/turn/answer")).toBe(settled ? 1 : 0);
    expect(app.count("id:chat.usage.trigger.turn")).toBe(settled ? 1 : 0);
    expect(app.count("id:chat.trajectory.trigger.turn")).toBe(settled ? 1 : 0);
    expect(app.count("id:chat.feedback.root.answer")).toBe(status === "completed" ? 1 : 0);
    expect(app.texts().includes("2.5s")).toBe(settled);
    if (settled) {
      const thought = app.layout("id:chat.turn/turn/thought")!;
      expect(thought.y + thought.height).toBeLessThanOrEqual(app.layout(footer)!.y);
    }
    if (status === "completed") {
      const duration = app.spanStyle(footer + " >> text:2.5s");
      const trigger = "id:chat.usage.trigger.turn";
      const usage = app.spanStyle(trigger + " >> text:360 tok");
      expect(usage.fontSize).toBe(duration.fontSize);
      expect(usage.fontWeight).toBe(duration.fontWeight);
      expect(usage.color).toBe(duration.color);
      expect(app.accessibility(trigger)?.name).toBe("Inspect turn usage");
    }
  });
}

test("P2-4 & P2-7: empty agentMessage rows render zero ghost action bars and narrow 840pt table stays framed", async () => {
  const app = await open("./DogfoodUiPolishProbe.tsx", {
    platform: "macos",
    width: 460,
    height: 760,
    host: { params: { scene: "ghost-bars" } },
  });

  await app.waitFor("id:chat.assistantFooter.chat.turn/turn-1/a-real");

  // Empty agentMessage rows (both completed multi-tool turn and in-progress streaming turn) MUST NOT render ghost footers
  expect(app.count("id:chat.assistantFooter.chat.turn/turn-1/a-empty-1")).toBe(0);
  expect(app.count("id:chat.assistantFooter.chat.turn/turn-1/a-empty-2")).toBe(0);
  expect(app.count("id:chat.assistantFooter.chat.turn/turn-2/a-streaming-empty")).toBe(0);
  expect(app.count("id:chat.assistantFooter.chat.turn/turn-1/a-real")).toBe(1);

  // Markdown table styles provide a framed 100%-width horizontal scroll container and compact cell padding
  for (const scheme of ["light", "dark"] as const) {
    const styles = markdownViewStyles(scheme);
    expect(styles.table).toBeTruthy();
    expect(styles.tableScroll).toBeTruthy();
    expect((styles.tableScroll as { width?: string }).width).toBe("100%");
    expect((styles.tableCell as { paddingLeft?: number }).paddingLeft).toBeLessThanOrEqual(10);
  }
});

test("P2-5 & Nit: zero leaked Chinese strings in en-US and clean bilingual labels for interruption & side_context_read", async () => {
  // Pure i18n contract assertions in en and zh-CN
  expect(displayThreadTitle("分支 · @Please read src/pricing.ts", "en")).toBe("Fork · @Please read src/pricing.ts");
  expect(displayThreadTitle("Fork · @Please read src/pricing.ts", "zh-CN")).toBe("分支 · @Please read src/pricing.ts");
  expect(localizedStatus("打开任务查看详情", "en")).toBe("Open task for details");
  expect(localizedStatus("打开任务查看详情", "zh-CN")).toBe("打开任务查看详情");
  expect(
    localizedStatus("此 Turn/Item 无法重建完整历史版本；不会使用当前工作区替代。", "en"),
  ).toBe("Full historical file versions cannot be reconstructed for this turn; the current workspace will not be substituted.");
  expect(interruptionLabel("userPause", "en")).toBe("Paused by user");
  expect(interruptionLabel("userPause", "zh-CN")).toBe("用户已暂停");

  // Rendered UI assertions in en-US
  const app = await open("./DogfoodUiPolishProbe.tsx", {
    platform: "macos",
    width: 960,
    height: 720,
    host: { params: { scene: "locale-labels" } },
  });
  await app.waitFor("id:turn.files.unavailable.turn-zh");
  await app.waitFor("id:side.tool.st-1/stool1");

  const texts = app.texts().join("\n");
  expect(texts.includes("此 Turn/Item 无法重建")).toBe(false);
  expect(texts.includes("Full historical file versions cannot be reconstructed")).toBe(true);
  expect(texts.includes("userPause")).toBe(false);
  expect(texts.includes("Interrupted · Paused by user")).toBe(true);
  expect(texts.includes("side_context_read")).toBe(false);
  expect(texts.includes("Read conversation context · Completed")).toBe(true);
  // Empty side agentMessage MUST NOT render an orphan copy button
  expect(app.count("id:side.copy.st-1/sa-empty")).toBe(0);
  expect(app.count("id:side.copy.st-1/sa1")).toBe(1);
});

test("P2-6: Settings Session configuration long conversation dropdown stays within 1080x760 bounds with no vertical void", async () => {
  const app = await open("./DogfoodUiPolishProbe.tsx", {
    platform: "macos",
    width: 1080,
    height: 760,
    host: { params: { scene: "session-config-long" } },
  });

  await app.waitFor("id:settings.session.target");
  await app.waitFor("id:settings.session.target.select");

  const rowLayout = app.layout("id:settings.session.target")!;
  const selectLayout = app.layout("id:settings.session.target.select")!;

  expect(selectLayout.x + selectLayout.width).toBeLessThanOrEqual(1080);
  expect(selectLayout.width).toBeLessThanOrEqual(365);
  expect(rowLayout.height).toBeLessThanOrEqual(84);

  const rowTexts = app.texts("id:settings.session.target").join(" ");
  expect(rowTexts.includes("Conversation")).toBe(true);
  expect(rowTexts.includes("分支 ·")).toBe(false);
  expect(rowTexts.includes("…")).toBe(true);
});

test("P2-8: forked child thread Changes waits for threadReady instead of wedging in Changes unavailable", async () => {
  const app = await open("./DogfoodUiPolishProbe.tsx", {
    platform: "macos",
    width: 640,
    height: 720,
    host: { params: { scene: "forked-changes-race" } },
  });

  await app.waitFor("id:probe.markThreadReady");
  expect(app.texts().join("\n").includes("Changes unavailable")).toBe(false);

  await app.press("id:probe.markThreadReady");
  await app.waitUntil(() => app.texts().join("\n").includes("src/pricing.ts"));
  expect(app.texts().join("\n").includes("Changes unavailable")).toBe(false);
});

test("P2-9: scratch/projectless model picker hides raw UUIDs, shows provider display name, and honors isDefault", async () => {
  expect(formatProjectlessProviderName("app_88e7de55481e4c378ca7c1b4627491fb", "Arena")).toBe("Arena");
  expect(formatProjectlessProviderName("app_88e7de55481e4c378ca7c1b4627491fb")).toBe("");
  expect(
    resolveDraftModel(
      {
        models: [
          { providerId: "p1", modelId: "first", available: true, isDefault: false },
          { providerId: "p1", modelId: "configured-default", available: true, isDefault: true },
        ],
        lastAcceptedModel: null,
      },
      {},
    ).sendable,
  ).toEqual({ providerId: "p1", modelId: "configured-default" });

  const app = await open("./DogfoodUiPolishProbe.tsx", {
    platform: "macos",
    width: 960,
    height: 720,
    host: { params: { scene: "scratch-model-picker" } },
  });

  await app.waitFor("id:projectless.modelLabel");
  expect(app.texts("id:projectless.modelLabel").join(" ")).toContain("GPT 6.1 Terra");

  await app.press("id:projectless.modelLabel");
  await app.waitFor("id:projectless.model.app_88e7de55481e4c378ca7c1b4627491fb.gpt-6.1-terra");
  const allTexts = app.texts().join("\n");
  expect(allTexts.includes("app_88e7de55481e4c378ca7c1b4627491fb")).toBe(false);
  expect(allTexts.includes("GPT 6.1 Terra · Arena")).toBe(true);
});

test("P2-10: sidebar Search conversations button opens palette cleanly and shows localized Fork title", async () => {
  const app = await open("./DogfoodUiPolishProbe.tsx", {
    platform: "macos",
    width: 960,
    height: 720,
    host: { params: { scene: "sidebar-search" } },
  });

  await app.waitFor("id:shell.palette");
  const sidebarTexts = app.texts().join("\n");
  expect(sidebarTexts.includes("Fork · Fix discount rounding")).toBe(true);
  expect(sidebarTexts.includes("分支 ·")).toBe(false);

  await app.press("id:shell.palette");
  await app.waitFor("id:shell.search");
});

test("P2-10: Settings -> Models API key Reveal enables when typing a key and toggles Hide/Reveal", async () => {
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

  // Without nativeDesktop and empty input, Reveal stays strictly disabled (P1-2 invariant)
  expect(app.accessibility("id:settings.models.editor.revealKey")?.disabled).toBe(true);

  // Typing an API key immediately enables Reveal and toggles Hide/Reveal locally
  await app.type("id:settings.models.editor.apiKey", "sk-test-typed-key-12345");
  await app.waitUntil(
    () => app.accessibility("id:settings.models.editor.revealKey")?.disabled === false,
  );
  await app.press("id:settings.models.editor.revealKey");
  await app.waitUntil(() => app.texts("id:settings.models.editor.revealKey").join(" ").includes("Hide"));
  await app.press("id:settings.models.editor.revealKey");
  await app.waitUntil(() => app.texts("id:settings.models.editor.revealKey").join(" ").includes("Reveal"));
});

test("Downgraded P1-3: TerminalPane derives AX label from failure state and shows profile guidance without blind retry", async () => {
  const deniedApp = await open("./DogfoodUiPolishProbe.tsx", {
    platform: "macos",
    width: 800,
    height: 360,
    host: { params: { scene: "terminal-profile-denied" } },
  });

  await deniedApp.waitFor("id:terminal.failure");
  await deniedApp.waitFor("id:terminal.profile-guidance");

  const deniedAx = deniedApp.accessibility("id:terminal.pane")?.label ?? "";
  expect(deniedAx).toBe("Terminal · Unavailable");
  expect(deniedAx.includes("Ready")).toBe(false);
  expect(deniedApp.count("id:terminal.start")).toBe(0);

  const failedApp = await open("./DogfoodUiPolishProbe.tsx", {
    platform: "macos",
    width: 800,
    height: 360,
    host: { params: { scene: "terminal-generic-failure" } },
  });

  await failedApp.waitFor("id:terminal.failure");
  const failedAx = failedApp.accessibility("id:terminal.pane")?.label ?? "";
  expect(failedAx).toBe("Terminal · Failed");
  expect(failedAx.includes("Ready")).toBe(false);
  expect(failedApp.count("id:terminal.start")).toBe(1);
});

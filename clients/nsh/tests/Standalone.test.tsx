import { expect, open, test } from "nsh/test";
import { statusText, uiLocale } from "../shared/i18n";

const desktop = { platform: "macos" as const, width: 1120, height: 860 };

test("Host error summaries translate standalone and embedded wire codes in both locales", () => {
  try {
    for (const locale of ["en", "zh-CN"] as const) {
      uiLocale.set(locale);
      for (const code of ["CAPABILITY_UNAVAILABLE", "FORBIDDEN", "UNAUTHORIZED", "INVALID_PARAMS",
        "COMMAND_FAILED", "METHOD_NOT_FOUND", "RESYNC_REQUIRED", "FUTURE_HOST_ERROR"]) {
        for (const input of [code, "Host: " + code]) {
          const text = statusText(input);
          expect(text.includes(code)).toBe(false);
          expect(/[一-龥]/.test(text)).toBe(locale === "zh-CN");
        }
      }
      expect(statusText("MCP")).toBe("MCP");
    }
  } finally {
    uiLocale.set("en");
  }
});

test("an active notice and its accessible close control follow language changes", async () => {
  const app = await open("./DefaultIdleProbe.tsx", desktop);
  await app.press("id:notify");
  await app.waitFor("text:Request declined");
  await app.press("id:language");
  await app.waitFor("text:请求被拒绝");
  await app.waitUntil(() => app.accessibility("id:shell.notice.close")?.label === "关闭");
  await app.press("id:language");
  await app.waitFor("text:Request declined");
  await app.waitUntil(() => app.accessibility("id:shell.notice.close")?.label === "Close");
  await app.press("id:shell.notice.close");
  await app.waitFor("id:shell.notice", { state: "gone" });
});

test("empty catalog never displays a search for empty quotation marks", async () => {
  const app = await open("./ComposerUIProbe.tsx", desktop);
  await app.press("id:probe.mode.empty");
  await app.press("id:composer.modelMenu");
  await app.waitFor("id:composer.modelCatalog.empty");
  expect(app.texts()).toContain("No models available.");
});

test("stopped project history does not inspect a non-live subscription", async () => {
  const app = await open("./ComposerLifecycleProbe.tsx", desktop);
  await app.waitFor("text:reads:1");
  await app.press("id:stop");
  await app.waitFor("text:opens:2");
  await app.waitFor("id:composer.modelMenu");
  expect(app.count("id:chat.error")).toBe(0);
  expect(app.texts().includes("Subscription changed")).toBe(false);
});

test("project.models advertised only in writeMethods opens a draft without submitting a blank session", async () => {
  const app = await open("./StandaloneShellProbe.tsx", desktop);
  await app.waitFor("id:sidebar.newConversation");
  await app.press("id:sidebar.newConversation");
  await app.waitFor("id:draft.composer.view");
  expect(app.count("id:chat.error")).toBe(0);
  expect(app.count("id:shell.notice")).toBe(0);
});

test("a shell snapshot arriving before session.create preserves the owner through first send", async () => {
  const app = await open("./StandaloneShellProbe.tsx", desktop);
  await app.waitFor("Loaded thread thread-main");
  expect(app.count("id:chat.feedback.retryAvailability.a1")).toBe(0);
  await app.press("id:chat.trajectory.trigger.turn-1");
  await app.waitFor("id:chat.trajectory.record.upload");
  await app.press("id:chat.trajectory.close");
  await app.press("id:sidebar.projectNew/B");
  await app.waitFor("id:draft.composer.input");
  expect(app.count("id:terminal.toggle")).toBe(0);
  expect(app.enabled("id:workbench.toggle")).toBe(false);
  await app.type("id:draft.composer.input", "Hello");
  await app.waitUntil(() => app.accessibility("id:draft.composer.send")?.disabled === false);
  await app.press("id:draft.composer.send");
  await app.waitFor("text:thread-new/Hello");
  await app.waitFor("id:draft.composer.view", { state: "gone" });
  expect(app.count("id:chat.error")).toBe(0);
  await app.press("id:workbench.toggle");
  await app.waitFor("id:workbench.tab.terminal");
  await app.press("id:workbench.tab.terminal");
  await app.press("id:workbench.tab.changes");
  await app.waitFor("thread-new/Hello,start/B/thread-new,review/B/thread-new");
});

test("empty workspace offers a real folder picker without a pretend input", async () => {
  const app = await open("./StandaloneShellProbe.tsx", { ...desktop, storage: { scene: "empty" } });
  await app.waitFor("What would you like to build?");
  expect(app.texts().some(t => t.includes("Describe the task"))).toBe(false);
  await app.press("id:empty.addProject");
  await app.waitFor("picker");
});

test("terminal cleanup respects hidden and unmounted owners", async () => {
  const key = JSON.stringify(["areal:nsh", "host-native-test", "local-desktop", "terminal", "proj-areal", "thread-main"]);
  for (const close of [false, true]) {
    const app = await open("./StandaloneShellProbe.tsx", { ...desktop, storage: { [key]: "prior" } });
    await app.waitFor("Loaded thread thread-main");
    await app.press("id:workbench.toggle");
    await app.waitFor("id:workbench.tab.terminal");
    await app.press("id:workbench.tab.terminal");
    await app.waitFor("checking");
    await app.press(close ? "id:terminal.close" : "id:surface.tasks");
    await app.press("id:release");
    expect(app.texts()).toContain("checking");
    if (!close) {
      await app.waitFor("id:native.tasks.root");
      await app.press("id:sidebar.nav.back");
      await app.waitFor("id:terminal.start");
      expect(app.texts()).toContain("Cleanup confirmed");
      expect(app.texts()).toContain("checking");
      await app.press("id:terminal.start");
      await app.waitFor("checking,start/proj-areal/thread-main");
    }
  }
});

for (const shortcut of ["enter", "modifier"]) for (const library of ["steer", "queue"])
  test("library " + library + " overrides stale composer mode on " + shortcut, async () => {
    const app = await open("./StandaloneShellProbe.tsx", { ...desktop, storage: {
      scene: library, "areal:nsh:composer:sendShortcut": shortcut, "areal:nsh:composer:busy": library === "queue" ? "steer" : "queue",
    } });
    await app.waitFor("id:composer.interrupt");
    await app.type("id:composer.input", "follow up");
    await app.keyboard.press(shortcut === "enter" ? "enter" : "mod+enter");
    expect(app.texts()).toContain(library + "/turn-1");
  });

test("zh-CN renders localized tool panes, approval and settings, with nested Escape priority", async () => {
  const app = await open("./LocalizedSurfacesProbe.tsx", desktop);
  const verify = async (page: string, id: string, required: string) => {
    await app.press("id:show." + page);
    await app.waitFor("id:" + id);
    const text = app.texts().join("\n");
    expect(text.includes(required)).toBe(true);
    // 仅豁免预览代码、协议名、计量单位和产品名。
    const leaks = text.replace(/^ *(?:export function resolvePolicy\(mode: string\) \{|return mode .*;)/gm, "")
      .replace(/areal-(?:light|dark|theme-v1)/g, "").replace(/\b(?:AReaL|MCP|Host|URL|Chromium|Agent|Labs|Git|API|macOS|Bots|Skills|V2|Snapshots|WCAG|pt|px)\b/g, "")
      .match(/[a-zA-Z]{2,}/g);
    expect(leaks ?? []).toEqual([]);
  };
  await verify("side", "side.composer.input", "侧边聊天");
  expect(app.accessibility("id:side.close")?.label).toBe("关闭侧边聊天");
  await verify("review", "review.empty", "无更改");
  expect(app.accessibility("id:review.refresh")?.label).toBe("刷新更改");
  await verify("browser", "browser.toolbar", "新建标签页");
  expect(app.accessibility("id:browser.pick")?.label).toBe("选取元素");
  expect(app.accessibility("id:browser.url")?.label).toBe("浏览器地址");
  await verify("approval", "composer.permission.autoReview", "由审批模型审核额外请求");
  await verify("settings", "settings.appearance.theme.system", "外观");
  expect(app.texts()).toContain("阅读示例。清晨的阳光穿过树叶。");
  expect(app.count("id:settings.nav.search")).toBe(1);
  await app.keyboard.press("escape");
  await app.waitFor("id:closed");
});

test("AppShell routes the right worktree button to options before opening the settings window", async () => {
  const app = await open("./StandaloneShellProbe.tsx", desktop);
  await app.press("id:sidebar.projectNew/B");
  await app.press("id:draft.envSettings");
  await app.waitFor("worktree-options");
  await app.waitFor("id:draft.worktreeBranch.main");
  expect(app.windowIds().includes("native-settings")).toBe(false);
  await app.press("id:draft.worktreeConfigureEnv");
  await app.waitUntil(() => app.windowIds().includes("native-settings"));
  await app.window("native-settings").pressClose();
});

test("AppShell keeps the optimistic first message during a shell update before create resolves", async () => {
  const app = await open("./StandaloneShellProbe.tsx", { ...desktop, storage: { holdCreation: "yes" } });
  await app.press("id:sidebar.projectNew/B");
  await app.type("id:draft.composer.input", "Hello");
  await app.waitUntil(() => app.enabled("id:draft.composer.send"));
  await app.press("id:draft.composer.send");
  expect(app.count("id:draft.preview")).toBe(1);
  expect(app.count("id:draft.phase.busy")).toBe(0);
  expect(app.value("id:draft.composer.input")).toBe("");
  await app.press("id:release");
  await app.waitFor("text:thread-new/Hello");
});

test("AppShell retains a confirmed creation and Starting queue across a lagging sidebar refresh", async () => {
  const app = await open("./StandaloneShellProbe.tsx", { ...desktop, storage: { scene: "lagging", holdCreation: "yes" } });
  await app.waitFor("Loaded thread thread-main");
  await app.press("id:sidebar.projectNew/B");
  await app.type("id:draft.composer.input", "Hello");
  await app.waitUntil(() => app.enabled("id:draft.composer.send"));
  await app.press("id:draft.composer.send");
  await app.waitFor("id:draft.preview");
  await app.type("id:draft.composer.input", "Next");
  await app.press("id:draft.composer.send");
  await app.waitFor("id:composer.local.waiting");
  await app.press("id:release");
  await app.waitFor("id:draft.composer.view", { state: "gone" });
  await app.waitFor("Still running");
  await app.waitFor("text:thread-new/Hello,B/thread-new/new-turn/true/Next");
  await app.keyboard.press("x");
  expect(app.value("id:composer.input")).toBe("x");
  await app.press("id:remove");
  expect(app.texts()).toContain("Still running");
  await app.press("id:list");
  expect(app.texts()).toContain("Still running");
  await app.press("id:remove");
  await app.waitFor("Loaded thread thread-main");
});

test("AppShell rebinds a mounted cold draft when its service generation advances", async () => {
  const app = await open("./StandaloneShellProbe.tsx", { ...desktop, storage: { scene: "cold" } });
  await app.press("id:sidebar.projectNew/B");
  await app.type("id:draft.composer.input", "Keep this");
  await app.waitFor("id:draft.sendBlock");
  expect(app.enabled("id:draft.composer.send")).toBe(false);
  await app.press("id:boot");
  await app.waitFor("text:catalogs:0,1");
  // The Host can publish live metadata after activation, without changing serviceGeneration again.
  expect(app.enabled("id:draft.composer.send")).toBe(false);
  await app.press("id:publish");
  await app.waitFor("text:catalogs:0,1,1");
  await app.waitUntil(() => app.enabled("id:draft.composer.send"));
  expect(app.value("id:draft.composer.input")).toBe("Keep this");
  expect(app.count("id:draft.sendBlock")).toBe(0);
  expect(app.enabled("id:composer.effortMenu")).toBe(true);
  await app.press("id:composer.modelMenu");
  await app.waitFor("id:composer.modelOption.openai.gpt-5.4");
});

test("A late generation-zero catalog cannot overwrite a ready draft after cold boot", async () => {
  const app = await open("./StandaloneShellProbe.tsx", { ...desktop, storage: { scene: "delayed-cold" } });
  await app.press("id:sidebar.projectNew/B");
  await app.type("id:draft.composer.input", "Keep this");
  await app.waitFor("text:catalogs:0");
  expect(app.enabled("id:draft.composer.send")).toBe(false);
  await app.press("id:boot");
  await app.waitFor("text:catalogs:0,1");
  await app.waitUntil(() => app.enabled("id:draft.composer.send"));
  await app.press("id:release");
  expect(app.enabled("id:draft.composer.send")).toBe(true);
  expect(app.value("id:draft.composer.input")).toBe("Keep this");
  expect(app.count("id:draft.sendBlock")).toBe(0);
});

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
  await app.waitFor("id:sidebar.newConversation");
  await app.press("id:sidebar.newConversation");
  await app.waitFor("id:draft.composer.input");
  await app.type("id:draft.composer.input", "Hello");
  await app.waitUntil(() => app.accessibility("id:draft.composer.send")?.disabled === false);
  await app.press("id:draft.composer.send");
  await app.waitFor("text:thread-new/Hello");
  await app.waitFor("id:draft.composer.view", { state: "gone" });
  expect(app.count("id:chat.error")).toBe(0);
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
      .replace(/areal-(?:light|dark|theme-v1)/g, "").replace(/\b(?:AReaL|MCP|Host|URL|Chromium|Agent|Labs|Git|API|macOS|Bots|Skills|V2|SnapShots|WCAG|pt|px)\b/g, "")
      .match(/[a-zA-Z]{2,}/g);
    expect(leaks ?? []).toEqual([]);
  };
  await verify("side", "side.composer.input", "侧边聊天");
  expect(app.accessibility("id:side.close")?.label).toBe("关闭侧边聊天");
  await verify("review", "review.empty", "无更改");
  expect(app.accessibility("id:review.refresh")?.label).toBe("刷新更改");
  await verify("browser", "browser.toolbar", "浏览器");
  expect(app.accessibility("id:browser.hide")?.label).toBe("关闭浏览器");
  await verify("approval", "composer.permission.autoReview", "由审批模型审核额外请求");
  await verify("settings", "settings.appearance.theme.system", "外观");
  await app.type("id:settings.nav.search", "外观");
  await app.waitUntil(() => app.value("id:settings.nav.search") === "外观");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.value("id:settings.nav.search") === "");
  await app.keyboard.press("escape");
  await app.waitFor("id:closed");
});

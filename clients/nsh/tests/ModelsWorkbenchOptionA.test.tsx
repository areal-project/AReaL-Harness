import { expect, open, test } from "nsh/test";

const id = (part: string) => "id:settings.models." + part;
const settings = (entry = "./ProviderLifecycleProbe.tsx") =>
  open(entry, { platform: "macos", width: 1180, height: 900 });

test("inline presets replace only the detail and cancel restores the selected provider", async () => {
  const app = await settings();
  await app.waitFor(id("provider.anthropic"));
  await app.press(id("provider.anthropic"));
  await app.waitFor(id("modelRow.claude-sonnet-4"));
  await app.press(id("addProvider"));
  await app.waitFor(id("templatePicker"));
  expect(app.count(id("providerEditorCard"))).toBe(0);
  expect(app.layout(id("templatePicker"))!.x).toBe(app.layout(id("detailPane"))!.x);
  for (const label of ["Custom endpoint", "Subscription", "API presets"]) expect(app.texts()).toContain(label);
  expect(app.texts().includes("自定义供应商")).toBe(false);
  await app.type(id("templatePicker.search"), "compatible");
  await app.waitUntil(() => !app.count(id("template.openai")));
  await app.press(id("templatePicker.cancel"));
  await app.waitFor(id("modelRow.claude-sonnet-4"));
  expect(app.count(id("dirtySwitchDialog"))).toBe(0);
  await app.press(id("addProvider"));
  await app.press(id("template.openai"));
  await app.waitFor(id("editor.name"));
  expect(app.value(id("editor.baseUrl"))).toBe("https://api.openai.com/v1");
  await app.press(id("cancelSetup"));
  await app.waitFor(id("modelRow.claude-sonnet-4"));
});

test("Chinese preset headings and custom search use the display locale", async () => {
  const app = await settings("./ModelsChinese.tsx");
  await app.waitFor(id("addProvider"));
  await app.press(id("addProvider"));
  await app.waitFor(id("templatePicker"));
  for (const label of ["自定义端点", "订阅", "API 预设"]) expect(app.texts()).toContain(label);
  await app.type(id("templatePicker.search"), "自定义");
  await app.waitUntil(() => !app.count(id("template.openai")));
  await app.press(id("template.custom-compatible"));
  expect(app.value(id("editor.name"))).toBe("自定义供应商");
});

for (const fresh of [true, false]) {
  test("subscription preset respects account ownership, fresh=" + fresh, async () => {
    const app = await settings(fresh ? "./FreshSubscription.tsx" : "./ImportedSubscription.tsx");
    await app.waitFor(id("addProvider"));
    await app.press(id("addProvider"));
    await app.press(id("template.chatgpt-siwc"));
    await app.waitFor(id("chatgpt.statusRow"));
    if (fresh) {
      expect(app.count(id("chatgpt.handoffRow"))).toBe(0);
      await app.press(id("chatgpt.beginLogin"));
      await app.waitFor(id("chatgpt.openAuthUrl"));
    } else {
      await app.waitFor(id("chatgpt.handoffRow"));
      expect(app.count(id("chatgpt.beginLogin"))).toBe(0);
    }
  });
}

test("stored preview never becomes input or a dirty draft across detail transitions", async () => {
  const app = await settings("./visual/ProdSettingsR1ModelsApp.tsx");
  await app.press("id:probe.enableNativeDesktop");
  const reveal = id("editor.revealKey");
  for (const action of [reveal, "id:probe.fireWindowBlur", id("addProvider"), id("provider.anthropic")]) {
    await app.press(reveal);
    await app.waitFor(id("keyPreview"));
    expect(app.value(id("editor.apiKey"))).toBe("");
    expect(app.count(id("dirtyBadge"))).toBe(0);
    await app.press(action);
    await app.waitUntil(() => !app.count(id("keyPreview")));
    if (action === id("addProvider")) await app.press(id("templatePicker.cancel"));
    expect(app.count(id("keyPreview"))).toBe(0);
    expect(app.count(id("dirtySwitchDialog"))).toBe(0);
  }
});

test("rail status, calm Electron layout and filtered discovery stay tied to the current provider", async () => {
  const app = await settings();
  await app.waitFor(id("provider.openai"));
  expect(app.count(id("defaultRow"))).toBe(0);
  expect(app.count(id("setDefault"))).toBe(0);
  expect(app.count(id("pendingApply"))).toBe(0);
  expect(app.accessibility(id("provider.openai"))?.selected).toBe(true);
  expect(app.texts()).toContain("Needs setup");
  await app.type(id("search"), "gpt-5.4");
  await app.waitUntil(() => !app.count(id("provider.anthropic")));
  await app.press(id("discover"));
  await app.type(id("discoverySearch"), "nano");
  await app.waitUntil(() => !app.count(id("discovered.gpt-5.4-pro")));
  for (const action of ["Select all", "Clear"]) {
    await app.press(id("toggleDiscovered"));
    await app.waitFor(action);
  }
  await app.press(id("addDiscovered"));
  await app.waitFor(id("dirtyBadge"));
  expect(app.accessibility(id("probe"))?.disabled).toBe(true);
  await app.press("id:fail");
  await app.press(id("saveProvider"));
  await app.waitFor(id("error"));
  expect(app.layout(id("error"))!.y).toBeGreaterThan(app.layout(id("providerEditorCard"))!.y);
  await app.press(id("addProvider"));
  await app.press(id("templatePicker.cancel"));
  await app.waitFor(id("dirtyBadge"));
  expect(app.count(id("dirtySwitchDialog"))).toBe(0);
});

test("R2 ChatGPT rail uses the OpenAI image", async () => {
  const app = await settings();
  await app.waitFor(id("chatgptEntry"));
  expect(app.layout(id("chatgptEntry") + " >> " + id("openaiMark"))?.width).toBe(16);
});

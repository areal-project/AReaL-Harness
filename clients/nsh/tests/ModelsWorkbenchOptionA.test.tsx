import { expect, open, test } from "nsh/test";
import { Plus } from "nsh-icon-lucide";
import {
  providerBadgeIcon,
  providerMonogram,
  templateIcon,
} from "../features/settings/pages/ProviderConnectionEditor";
import { NAV_ICON_SPRING, animatedNavIconStyle } from "../ui-kit/AnimatedNavIcon";
import {
  SETTINGS_CARD_RADIUS,
  SETTINGS_CONTENT_MAX_WIDTH,
  SETTINGS_ROW_MIN_HEIGHT,
  SETTINGS_SECTION_TITLE_BOTTOM_GAP,
  SETTINGS_SECTION_TOP_GAP,
} from "../ui-kit/design";
import { elevationLadder } from "../ui-kit/desktopTokens";

const id = (part: string) => "id:settings.models." + part;
const settings = (entry = "./ProviderLifecycleProbe.tsx") =>
  open(entry, { platform: "macos", width: 1180, height: 900 });

test("Item 383 guardrails: 640px Cuvii measure, native AnimatedNavIcon spring + reducedMotion, and custom provider badge never uses Plus", () => {
  expect(SETTINGS_CONTENT_MAX_WIDTH).toBe(640);
  expect(SETTINGS_SECTION_TOP_GAP).toBe(22);
  expect(SETTINGS_SECTION_TITLE_BOTTOM_GAP).toBe(6);
  expect(SETTINGS_CARD_RADIUS).toBe(12);
  expect(SETTINGS_ROW_MIN_HEIGHT).toBe(48);

  const rest = animatedNavIconStyle("spin", false, false);
  expect(rest.transitionProperty).toBe("opacity, transform");
  expect(rest.transitionTimingFunction).toBe(NAV_ICON_SPRING);
  expect(rest.transform).toBe("none");

  const activeSpin = animatedNavIconStyle("spin", true, false);
  expect(activeSpin.transform).toBe("rotate(36deg)");

  const reduced = animatedNavIconStyle("spin", true, true);
  expect(reduced.transform).toBe("none");
  expect(reduced.transitionProperty).toBeUndefined();

  // Template picker keeps Plus for custom-compatible, while saved providers NEVER use Plus.
  expect(templateIcon({ id: "custom-compatible" })).toBe(Plus);
  for (const sample of [
    { id: "arena", name: "Arena", connection: { definitionId: "custom-compatible" } },
    { id: "arena-2", name: "Arena-2", connection: { definitionId: "custom-compatible" } },
    { id: "theta", name: "Theta", connection: { definitionId: "custom-compatible" } },
  ]) {
    expect(providerBadgeIcon(sample)).not.toBe(Plus);
  }
  expect(providerMonogram({ id: "arena", name: "Arena" })).toBe("AR");
  expect(providerMonogram({ id: "arena-2", name: "Arena-2" })).toBe("A2");
  expect(providerMonogram({ id: "theta", name: "Theta" })).toBe("TH");
});

test("Item 383 runtime guardrails: SettingsGroup renders elevated L2 card chrome, custom providers render monograms, and Models starts collapsed", async () => {
  for (const colorScheme of ["light", "dark"] as const) {
    const app = await open("./ImportedSubscription.tsx", {
      platform: "macos",
      width: 1080,
      height: 820,
      colorScheme,
    });
    await app.waitFor(id("subscriptionsGroup.card"));
    await app.waitFor(id("providersGroup.card"));
    await app.waitFor(id("provider.local-ollama"));

    // 1. SettingsGroup restores elevated L2 card chrome (borderWidth > 0 + L2 background)
    const cardStyle = app.viewStyle(id("providersGroup.card"));
    expect(cardStyle?.borderWidths?.[0]).toBeGreaterThan(0);
    expect(cardStyle?.backgroundColor?.slice(0, 7).toLowerCase()).toBe(
      elevationLadder(colorScheme).L2.toLowerCase(),
    );

    // 2. Saved custom-compatible providers render compact monograms, never Plus icon
    await app.waitFor(id("providerMonogram.local-ollama"));
    expect(app.texts(id("providerMonogram.local-ollama"))).toEqual(["LO"]);
    expect(app.texts(id("providerMonogram.staging-azure"))).toEqual(["SG"]);

    // 3. Initial mount starts collapsed: no Confirmed migration ID or Native V1 jargon
    expect(app.count(id("chatgptPanel"))).toBe(0);
    expect(app.count(id("chatgpt.migrationId"))).toBe(0);
    expect(app.count(id("connectionSummary"))).toBe(0);
    const allTexts = app.texts().join(" ");
    expect(allTexts.includes("Confirmed migration ID")).toBe(false);
    expect(allTexts.includes("Native V1")).toBe(false);

    // 4. Calm Alma breadcrumb header renders "Settings" / "Models"
    expect(app.texts("id:settings.shell.breadcrumb.page")).toEqual(["Models"]);
  }
});

test("template picker dialog opens over page and cancel restores the selected provider", async () => {
  const app = await settings();
  await app.waitFor(id("provider.anthropic"));
  await app.press(id("provider.anthropic"));
  await app.waitFor(id("modelRow.claude-sonnet-4"));
  await app.press(id("addProvider"));
  await app.waitFor(id("templatePicker"));
  for (const label of ["Custom endpoint", "Subscription", "API presets"]) {
    expect(app.texts()).toContain(label);
  }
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
      expect(app.count(id("chatgpt.migrationId"))).toBe(0);
      expect(app.texts().join(" ").includes("Native V1")).toBe(false);
      await app.press(id("chatgpt.migrateToggle"));
      await app.waitFor(id("chatgpt.migrationId"));
    }
  });
}

test("stored preview never becomes input or a dirty draft across detail transitions", async () => {
  const app = await settings("./visual/ProdSettingsR1ModelsApp.tsx");
  await app.press("id:probe.enableNativeDesktop");
  await app.waitFor(id("provider.openai"));
  await app.press(id("provider.openai"));
  await app.waitFor(id("configure"));
  await app.press(id("configure"));
  const reveal = id("editor.revealKey");
  await app.waitFor(reveal);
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

test("Ready provider collapses plumbing with Models first, instant toggle auto-saves, and model rows have <=2 controls", async () => {
  const app = await settings();
  await app.waitFor(id("provider.openai"));
  expect(app.count(id("defaultRow"))).toBe(0);
  expect(app.count(id("setDefault"))).toBe(0);
  expect(app.count(id("pendingApply"))).toBe(0);
  expect(app.count(id("scope"))).toBe(0);
  expect(app.count(id("leftRail"))).toBe(0);
  expect(app.count(id("connectionSummary"))).toBe(0);

  // Expand Ready provider -> shows 1-line summary strip (no always-expanded connection form) + Models FIRST
  await app.press(id("provider.openai"));
  await app.waitFor(id("connectionSummary"));
  expect(app.count(id("providerEditorCard"))).toBe(0);
  expect(app.texts(id("status.openai"))).toEqual(["Ready"]);
  expect(app.texts(id("status.local-ollama"))).toEqual(["Off"]);
  const summary = app.layout(id("connectionSummary"))!;
  const firstModel = app.layout(id("modelRow.gpt-5.4"))!;
  expect(summary.height).toBeLessThanOrEqual(48);
  expect(firstModel.y).toBeGreaterThan(summary.y);

  // Calm model rows: <=2 controls (toggle + edit), zero inline up/down/delete buttons
  expect(app.count(id("modelToggle.gpt-5.4-mini"))).toBe(1);
  expect(app.count(id("modelEdit.gpt-5.4-mini"))).toBe(1);
  expect(app.count(id("modelUp.gpt-5.4-mini"))).toBe(0);
  expect(app.count(id("modelDown.gpt-5.4-mini"))).toBe(0);
  expect(app.count(id("modelDelete.gpt-5.4-mini"))).toBe(0);

  // Instant auto-save toggle on non-default model saves without dirty Save tax
  await app.press(id("modelToggle.gpt-5.4-mini"));
  await app.waitFor("prov-rev-13|gpt-5.4|true|gpt-5.4|-");
  expect(app.count(id("dirtyBadge"))).toBe(0);

  // Unified search filters both providers and models
  await app.type(id("search"), "gpt-5.4");
  await app.waitUntil(() => !app.count(id("provider.anthropic")));

  // Focused Discovery dialog with filtered select-all/clear
  await app.press(id("discover"));
  await app.waitFor(id("discoveredPanel"));
  await app.type(id("discoverySearch"), "nano");
  await app.waitUntil(() => !app.count(id("discovered.gpt-5.4-pro")));
  for (const action of ["Select all", "Clear"]) {
    await app.press(id("toggleDiscovered"));
    await app.waitFor(action);
  }
  await app.press(id("addDiscovered"));
  await app.waitFor(id("modelRow.gpt-5.4-nano"));
});

test("Save & Test runs save then probe in 1 click when connection editor is dirty", async () => {
  const app = await settings();
  await app.waitFor(id("provider.openai"));
  await app.press(id("provider.openai"));
  await app.waitFor(id("configure"));
  await app.press(id("configure"));
  await app.waitFor(id("editor.name"));
  const url = id("editor.baseUrl");
  await app.clear(url);
  await app.type(url, "https://example.test/v1");
  await app.type(id("editor.name"), " Pro");
  await app.type(id("editor.apiKey"), "replacement");
  expect(app.value(url)).toBe("https://example.test/v1");
  expect(app.value(id("editor.name"))).toContain(" Pro");
  await app.waitFor(id("dirtyBadge"));
  expect(app.texts(id("probe")).join(" ")).toContain("Save & Test");
  expect(app.accessibility(id("probe"))?.disabled).toBe(false);
  await app.press(id("probe"));
  await app.waitFor(id("probeResult"));
  expect(app.texts()).toContain("ops save probe");
  expect(app.value(id("editor.apiKey"))).toBe("");
  expect(app.count(id("keyPreview"))).toBe(0);
});

test("R2 ChatGPT subscriptions row uses the OpenAI image", async () => {
  const app = await settings();
  await app.waitFor(id("chatgptEntry"));
  expect(app.layout(id("chatgptEntry") + " >> " + id("openaiMark"))?.width).toBe(16);
});

test("delayed refresh after instant model toggle preserves replacement API key and unsaved connection edits", async () => {
  const app = await settings();
  await app.waitFor(id("provider.openai"));
  await app.press(id("provider.openai"));
  await app.waitFor(id("configure"));
  await app.press(id("configure"));
  await app.waitFor(id("editor.apiKey"));

  // Ordering 1: replacement key entered before toggle prevents auto-save write.
  await app.type(id("editor.apiKey"), "replacement");
  await app.waitFor(id("dirtyBadge"));
  await app.press(id("modelToggle.gpt-5.4-mini"));
  expect(app.texts()).toContain("ops");
  expect(app.texts()).not.toContain("ops save");
  expect(app.value(id("editor.apiKey"))).toBe("replacement");
  await app.press(id("discard"));
  await app.waitUntil(() => !app.count(id("dirtyBadge")));

  // Ordering 2: delayed project.models after instant toggle must not overwrite newer draft edits.
  await app.press("id:holdProjectModels");
  await app.press(id("modelToggle.gpt-5.4-mini"));
  await app.waitFor("project-models-held");
  await app.type(id("editor.apiKey"), "replacement");
  await app.type(id("editor.name"), " Pro");
  await app.waitFor(id("dirtyBadge"));
  expect(app.value(id("editor.apiKey"))).toBe("replacement");
  await app.press("id:releaseProjectModels");
  await app.waitFor("project-models-released");
  expect(app.value(id("editor.apiKey"))).toBe("replacement");
  expect(app.value(id("editor.name"))).toContain(" Pro");
  expect(app.count(id("dirtyBadge"))).toBe(1);

  // Preserved draft saves cleanly on the refreshed revision.
  await app.waitUntil(() => !app.accessibility(id("saveProvider"))?.disabled);
  await app.press(id("saveProvider"));
  await app.waitFor("ops save save");
  await app.waitUntil(() => !app.count(id("dirtyBadge")));
  expect(app.texts()).toContain("ops save save");
  expect(app.value(id("editor.apiKey"))).toBe("");
});

test("Save & Test cancels probe when switching provider while save refresh is in-flight", async () => {
  const app = await settings();
  await app.waitFor(id("provider.openai"));
  await app.press(id("provider.openai"));
  await app.waitFor(id("configure"));
  await app.press(id("configure"));
  await app.waitFor(id("editor.name"));
  await app.type(id("editor.name"), " Pro");
  await app.waitFor(id("dirtyBadge"));

  await app.press("id:holdShellRefresh");
  await app.press(id("probe"));
  await app.waitFor("shell-refresh-held");

  // Switch to another provider via the enabled header while shell refresh is in-flight.
  await app.press(id("provider.anthropic"));
  await app.waitFor(id("modelRow.claude-sonnet-4"));

  await app.press("id:releaseShellRefresh");
  await app.waitFor("shell-refresh-released");
  await app.waitUntil(() => !app.accessibility(id("refresh"))?.disabled);

  expect(app.texts()).toContain("ops save");
  expect(app.texts()).not.toContain("ops save probe");
  expect(app.texts("id:probeTargets")).toEqual(["probed:"]);
  expect(app.count(id("probeResult"))).toBe(0);
});

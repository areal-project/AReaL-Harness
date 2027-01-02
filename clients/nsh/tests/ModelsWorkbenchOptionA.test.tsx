import { expect, open, test } from "nsh/test";
import { Plus } from "nsh-icon-lucide";
import {
  providerBadgeIcon,
  providerMonogram,
  templateIcon,
} from "../features/settings/pages/ProviderConnectionEditor";
import {
  PRESET_ICON_IDS,
  PROVIDER_BRAND_SVGS,
  providerBrandIcon,
} from "../features/settings/pages/providerIcons";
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

test("Option A guardrails: 17 monochrome currentColor brand SVGs, zero PNGs, 640px reading measure, and native spring motion", () => {
  expect(SETTINGS_CONTENT_MAX_WIDTH).toBe(640);
  expect(SETTINGS_SECTION_TOP_GAP).toBe(22);
  expect(SETTINGS_SECTION_TITLE_BOTTOM_GAP).toBe(6);
  expect(SETTINGS_CARD_RADIUS).toBe(12);
  expect(SETTINGS_ROW_MIN_HEIGHT).toBe(48);

  // All 17 built-in presets have monochrome currentColor SVG icons (zero PNGs, zero hex colors)
  expect(PRESET_ICON_IDS.length).toBe(17);
  for (const presetId of PRESET_ICON_IDS) {
    const uri = PROVIDER_BRAND_SVGS[presetId];
    expect(typeof uri).toBe("string");
    expect(uri.startsWith("data:image/svg+xml;utf8,")).toBe(true);
    expect(decodeURIComponent(uri).includes("currentColor")).toBe(true);
    expect(uri.includes("data:image/png")).toBe(false);
    expect(providerBrandIcon(presetId)).toBe(uri);
  }

  const rest = animatedNavIconStyle("spin", false, false);
  expect(rest.transitionProperty).toBe("opacity, transform");
  expect(rest.transitionTimingFunction).toBe(NAV_ICON_SPRING);
  expect(rest.transform).toBe("none");

  const activeSpin = animatedNavIconStyle("spin", true, false);
  expect(activeSpin.transform).toBe("rotate(36deg)");

  const reduced = animatedNavIconStyle("spin", true, true);
  expect(reduced.transform).toBe("none");
  expect(reduced.transitionProperty).toBeUndefined();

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

test("Option A 2-column shell: H1 === sidebar nav 'Providers', elevated L2 cards, and custom '*' badges", async () => {
  for (const colorScheme of ["light", "dark"] as const) {
    const app = await open("./ImportedSubscription.tsx", {
      platform: "macos",
      width: 1080,
      height: 820,
      colorScheme,
    });
    await app.waitFor(id("leftRail"));
    await app.waitFor(id("detailPane"));
    await app.waitFor(id("connectionCard.card"));
    await app.waitFor(id("provider.local-ollama"));

    // 1. SettingsGroup keeps elevated L2 card chrome
    const cardStyle = app.viewStyle(id("connectionCard.card"));
    expect(cardStyle?.borderWidths?.[0]).toBeGreaterThan(0);
    expect(cardStyle?.backgroundColor?.slice(0, 7).toLowerCase()).toBe(
      elevationLadder(colorScheme).L2.toLowerCase(),
    );

    // 2. Custom instances display subtle `*` badge in the left rail
    await app.waitFor(id("customBadge.local-ollama"));
    await app.waitFor(id("customBadge.staging-azure"));

    // 3. Breadcrumb H1 === sidebar nav label ("Providers") and zero "Native V1" jargon
    expect(app.texts("id:settings.shell.breadcrumb.page")).toEqual(["Providers"]);
    expect(app.texts("id:settings.nav.models")).toEqual(["Providers"]);
    const allTexts = app.texts().join(" ");
    expect(allTexts.includes("Native V1")).toBe(false);
    expect(allTexts.includes("More in plugins")).toBe(false);
  }
});

test("3-group sorting, atomic 1-click Use for local server & env var, Codex OAuth guidance, and rollback on failure", async () => {
  // 1. Full scene: Enabled (OpenAI, Anthropic, signed-in ChatGPT) + On this computer (Ollama, DEEPSEEK_API_KEY) + Providers
  const app = await open("./ProvidersOptionAProbe.tsx", {
    platform: "macos",
    width: 1180,
    height: 860,
    storage: { providersScene: "full" },
  });
  await app.waitFor(id("group.enabled"));
  await app.waitFor(id("group.local"));
  await app.waitFor(id("group.providers"));
  await app.waitFor(id("localUse.server:ollama"));
  await app.waitFor(id("localUse.env:DEEPSEEK_API_KEY"));

  // Signed-in ChatGPT lives in Enabled group above On this computer
  expect(app.layout(id("chatgptEntry"))!.y).toBeLessThan(app.layout(id("group.local"))!.y);

  // Atomic 1-click Use for Ollama: save (keyless) -> discover -> pickSmartDefaultModels (<= 6) -> save models
  await app.press(id("localUse.server:ollama"));
  await app.waitUntil(() => app.texts("id:probe.ops").join("").includes("providers.command:discover"));
  await app.waitFor(id("saved"));
  expect(app.texts(id("saved")).join(" ")).toContain("Ollama enabled with 6 models.");
  expect(app.count(id("localUse.server:ollama"))).toBe(0);

  // Atomic 1-click Use for DEEPSEEK_API_KEY: importLocalSource -> discover -> pickSmartDefaultModels (<= 6) -> save
  await app.press(id("localUse.env:DEEPSEEK_API_KEY"));
  await app.waitUntil(() =>
    app.texts("id:probe.ops").join("").includes("providers.command:importLocalSource"),
  );
  await app.waitUntil(() => app.texts(id("saved")).join(" ").includes("DeepSeek enabled with 6 models."));
  expect(app.count(id("localUse.env:DEEPSEEK_API_KEY"))).toBe(0);

  // 2. Rollback scene: when discover fails for Ollama, atomic Use rolls back via `remove`!
  const rollbackApp = await open("./ProvidersOptionAProbe.tsx", {
    platform: "macos",
    width: 1180,
    height: 860,
    storage: { providersScene: "local-rollback" },
  });
  await rollbackApp.waitFor(id("localUse.server:ollama"));
  await rollbackApp.press(id("localUse.server:ollama"));
  await rollbackApp.waitFor(id("error"));
  expect(rollbackApp.texts("id:probe.ops").join("")).toContain("providers.command:remove");
  expect(rollbackApp.texts(id("error")).join(" ")).toContain("Could not enable Ollama");
  // Local source remains available to retry after rollback
  await rollbackApp.waitFor(id("localUse.server:ollama"));

  // 3. Codex CLI OAuth-only detection guides cleanly to ChatGPT Subscription sign-in (never calls importLocalSource)
  const codexApp = await open("./ProvidersOptionAProbe.tsx", {
    platform: "macos",
    width: 1180,
    height: 860,
    storage: { providersScene: "codex-oauth" },
  });
  await codexApp.waitFor(id("localUse.codex-cli:chatgpt-siwc"));
  await codexApp.press(id("localUse.codex-cli:chatgpt-siwc"));
  await codexApp.waitFor(id("chatgptPanel"));
  await codexApp.waitFor(id("chatgpt.codexHint"));
  expect(codexApp.texts("id:probe.ops").join("").includes("importLocalSource")).toBe(false);

  // 4. Zero-enabled Quick Paste uses guessProviderFromApiKeyPrefix and hides empty groups
  const zeroApp = await open("./ProvidersOptionAProbe.tsx", {
    platform: "macos",
    width: 1180,
    height: 860,
    storage: { providersScene: "zero-enabled" },
  });
  await zeroApp.waitFor(id("quickPaste"));
  // Empty Enabled and On this computer groups are hidden cleanly
  expect(zeroApp.count(id("group.enabled"))).toBe(0);
  expect(zeroApp.count(id("group.local"))).toBe(0);
  await zeroApp.waitFor(id("group.providers"));

  // Zero-enabled Quick Paste uses guessProviderFromApiKeyPrefix to jump to OpenRouter with key prefilled
  await zeroApp.type(id("quickPaste.input"), "sk-or-v1-test-prefix-12345");
  await zeroApp.waitFor(id("quickPaste.match"));
  expect(zeroApp.texts(id("quickPaste.match"))).toContain("OpenRouter");
  await zeroApp.press(id("quickPaste.apply"));
  await zeroApp.waitFor(id("editor.apiKey"));
  expect(zeroApp.value(id("editor.apiKey"))).toBe("sk-or-v1-test-prefix-12345");
});

test("Frozen sort order, search-scoped bulk toggle, Fetch models preserving manual overrides, and per-model + popover Test Connection", async () => {
  const app = await open("./ProvidersOptionAProbe.tsx", {
    platform: "macos",
    width: 1180,
    height: 860,
    storage: { providersScene: "full" },
  });
  await app.waitFor(id("modelRow.gpt-5.4"));
  await app.waitFor(id("modelRow.gpt-5.4-mini"));
  await app.waitFor(id("modelRow.gpt-4.1-mini"));

  // Frozen sort order: record relative offset of gpt-5.4-mini below gpt-5.4 (and above disabled gpt-4.1-mini),
  // toggle gpt-5.4-mini OFF -> relative order and row spacing stay frozen (never jumps below gpt-4.1-mini)!
  const beforeGap = app.layout(id("modelRow.gpt-5.4-mini"))!.y - app.layout(id("modelRow.gpt-5.4"))!.y;
  expect(app.layout(id("modelRow.gpt-5.4-mini"))!.y).toBeLessThan(app.layout(id("modelRow.gpt-4.1-mini"))!.y);
  await app.press(id("modelToggle.gpt-5.4-mini"));
  await app.waitUntil(() => app.accessibility(id("modelToggle.gpt-5.4-mini"))?.checked === "false");
  const afterGap = app.layout(id("modelRow.gpt-5.4-mini"))!.y - app.layout(id("modelRow.gpt-5.4"))!.y;
  expect(afterGap).toBe(beforeGap);
  expect(app.layout(id("modelRow.gpt-5.4-mini"))!.y).toBeLessThan(app.layout(id("modelRow.gpt-4.1-mini"))!.y);

  // Add a manual model -> gets `Manual` badge
  await app.press(id("addModel"));
  await app.waitFor(id("modelEditor"));
  await app.type(id("modelEditor.id"), "custom-internal-v1");
  await app.type(id("modelEditor.displayName"), "Internal Model");
  await app.press(id("modelEditor.save"));
  await app.waitFor(id("modelRow.custom-internal-v1"));
  await app.waitFor(id("modelManual.custom-internal-v1"));

  // Fetch models appends discovered models while preserving manual models & overrides!
  await app.press(id("discover"));
  await app.waitFor(id("modelRow.deepseek-chat"));
  expect(app.count(id("modelRow.custom-internal-v1"))).toBe(1);
  expect(app.texts().some((t) => t.includes("GPT-5.4 Flagship"))).toBe(true);

  // Search-scoped bulk toggle: filter to "deepseek" -> Select all only enables matching models
  await app.type(id("modelSearch"), "deepseek");
  await app.waitUntil(() => app.count(id("modelRow.gpt-5.4")) === 0);
  await app.press(id("bulkSelectAll"));
  await app.waitUntil(() => app.accessibility(id("modelToggle.deepseek-chat"))?.checked === "true");
  await app.press(id("bulkInvert"));
  await app.waitUntil(() => app.accessibility(id("modelToggle.deepseek-chat"))?.checked === "false");
  await app.clear(id("modelSearch"));
  await app.waitFor(id("modelRow.gpt-5.4"));
  // Non-matching gpt-5.4 stayed untouched!
  expect(app.accessibility(id("modelToggle.gpt-5.4"))?.checked).toBe("true");

  // Header ⚡ Test Connection opens searchable model-picker popover when >1 models exist & displays Connected · 42ms
  await app.press(id("probe"));
  await app.waitFor(id("probePopover"));
  await app.type(id("probePopover.search"), "5.4");
  await app.press(id("probeModel.gpt-5.4"));
  await app.waitFor(id("probeResult"));
  expect(app.texts(id("probeResult")).join(" ")).toContain("Connected · 42ms");

  // Per-model ⚡ test trigger runs probe and renders inline latency without jumping rows
  await app.press(id("modelTest.gpt-5.4"));
  await app.waitFor(id("modelTestResult.gpt-5.4"));
  expect(app.texts(id("modelTestResult.gpt-5.4")).join(" ")).toContain("Connected · 42ms");
});

test("Add Custom Provider modal with live /v1 hint, Azure fields, Region selector, Duplicate instance, and Unified ChatGPT Subscription", async () => {
  const app = await open("./ProvidersOptionAProbe.tsx", {
    platform: "macos",
    width: 1180,
    height: 860,
    storage: { providersScene: "full" },
  });
  await app.waitFor(id("addProvider"));

  // 1. Add Custom Provider modal: bare origin triggers amber `/v1` hint, adding `/v1` clears it
  await app.press(id("addProvider"));
  await app.waitFor(id("addCustomDialog"));
  await app.type(id("addCustom.name"), "My Gateway");
  await app.type(id("addCustom.baseUrl"), "https://gateway.example.test");
  await app.waitFor(id("addCustom.baseUrlHint"));
  await app.type(id("addCustom.baseUrl"), "/v1");
  await app.waitUntil(() => app.count(id("addCustom.baseUrlHint")) === 0);
  await app.press(id("addCustom.protocol.responses"));
  await app.press(id("addCustom.submit"));
  await app.waitUntil(() => app.count(id("addCustomDialog")) === 0);
  await app.waitFor(id("detailCustomBadge"));

  // 2. Azure OpenAI fields: Resource Endpoint + Azure API Key + API Version (2024-08-01-preview)
  await app.press(id("preset.azure-openai"));
  await app.waitFor(id("azureEndpointRow"));
  await app.waitFor(id("azureVersionRow"));
  expect(app.value(id("editor.apiVersion"))).toBe("2024-08-01-preview");

  // 3. Regional preset (Moonshot): switching CN -> Global updates Base URL cleanly
  await app.press(id("preset.moonshot"));
  await app.waitFor(id("regionRow"));
  await app.press(id("editor.region.global"));
  await app.press(id("advancedToggle"));
  await app.waitFor(id("editor.baseUrl"));
  expect(app.value(id("editor.baseUrl"))).toBe("https://api.moonshot.ai/v1");

  // 4. Multi-instance Duplicate instance creates a clone with `*` badge
  await app.press(id("provider.openai"));
  await app.waitFor(id("dirtySwitchDialog"));
  await app.press(id("dirtySwitchConfirm"));
  await app.waitFor(id("advancedToggle"));
  await app.press(id("advancedToggle"));
  await app.waitFor(id("duplicateProvider"));
  await app.press(id("duplicateProvider"));
  await app.waitFor(id("detailCustomBadge"));
  await app.press(id("advancedToggle"));
  await app.waitFor(id("editor.name"));
  expect(app.value(id("editor.name"))).toBe("OpenAI (2)");

  // 5. Unified ChatGPT Subscription detail: account switcher, + Add account, Refresh models, Test connection
  await app.press(id("chatgptEntry"));
  await app.waitFor(id("chatgptPanel"));
  await app.waitFor(id("chatgpt.accountSelect"));
  await app.waitFor(id("chatgpt.addAccount"));
  await app.waitFor(id("chatgpt.refreshCatalog"));
  await app.waitFor(id("chatgpt.probe"));

  // Switch account via account switcher (`select`)
  await app.press(id("chatgpt.accountSelect"));
  await app.press("text:team@areal-labs.ai");
  await app.waitUntil(() => app.texts().some((t) => t.includes("team@areal-labs.ai · Team")));

  // Test connection (`probe`) via model-picker popover
  await app.press(id("chatgpt.probe"));
  await app.waitFor(id("chatgpt.probePopover"));
  await app.press(id("chatgpt.probeModel.gpt-5.4"));
  await app.waitFor(id("chatgpt.probeResult"));
  expect(app.texts(id("chatgpt.probeResult")).join(" ")).toContain("Connected");

  // + Add account (`begin` with `newAccount`)
  await app.press(id("chatgpt.addAccount"));
  await app.waitFor(id("chatgpt.openAuthUrl"));
});

test("Global Model Defaults inset row in General settings inspects, sets, and clears default model", async () => {
  const app = await open("./ProvidersOptionAProbe.tsx", {
    platform: "macos",
    width: 1180,
    height: 860,
    storage: { providersScene: "chat-defaults" },
  });
  await app.waitFor("id:settings.general.modelDefaultsGroup");
  await app.waitFor("id:settings.general.defaultModel.select");
  await app.waitFor("id:settings.general.defaultModel.clear");

  // Change default model via Select -> dispatches providers.command default
  await app.press("id:settings.general.defaultModel.select");
  await app.press("text:Claude Sonnet 4 · Anthropic");
  await app.waitUntil(() => app.texts("id:probe.ops").join("").includes("providers.command:default"));

  // Clear default model via Clear button
  await app.press("id:settings.general.defaultModel.clear");
  await app.waitUntil(() => app.count("id:settings.general.defaultModel.clear") === 0);
});

test("Chinese Providers page localizes nav, H1, groups, and Add Custom Provider modal", async () => {
  const app = await settings("./ModelsChinese.tsx");
  await app.waitFor(id("leftRail"));
  expect(app.texts("id:settings.shell.breadcrumb.page")).toEqual(["供应商"]);
  expect(app.texts("id:settings.nav.models")).toEqual(["供应商"]);
  await app.press(id("addProvider"));
  await app.waitFor(id("addCustomDialog"));
  expect(app.texts()).toContain("添加自定义供应商");
  await app.press(id("addCustom.cancel"));
});

for (const fresh of [true, false]) {
  test("subscription preset respects account ownership, fresh=" + fresh, async () => {
    const app = await settings(fresh ? "./FreshSubscription.tsx" : "./ImportedSubscription.tsx");
    await app.waitFor(id("chatgptEntry"));
    await app.press(id("chatgptEntry"));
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
  const reveal = id("editor.revealKey");
  await app.waitFor(reveal);
  for (const action of [reveal, "id:probe.fireWindowBlur", id("addProvider"), id("provider.anthropic")]) {
    await app.press(reveal);
    await app.waitFor(id("keyPreview"));
    expect(app.value(id("editor.apiKey"))).toBe("");
    expect(app.count(id("dirtyBadge"))).toBe(0);
    await app.press(action);
    await app.waitUntil(() => !app.count(id("keyPreview")));
    if (action === id("addProvider")) await app.press(id("addCustom.cancel"));
    expect(app.count(id("keyPreview"))).toBe(0);
    expect(app.count(id("dirtySwitchDialog"))).toBe(0);
  }
});

test("Save & Test runs save then probe in 1 click when connection editor is dirty", async () => {
  const app = await settings();
  await app.waitFor(id("provider.openai"));
  await app.press(id("provider.openai"));
  await app.waitFor(id("advancedToggle"));
  await app.press(id("advancedToggle"));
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

test("delayed refresh after instant model toggle preserves replacement API key and unsaved connection edits", async () => {
  const app = await settings();
  await app.waitFor(id("provider.openai"));
  await app.press(id("provider.openai"));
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
  await app.press(id("advancedToggle"));
  await app.waitFor(id("editor.name"));
  await app.type(id("editor.apiKey"), "replacement");
  await app.type(id("editor.name"), " Pro");
  await app.waitFor(id("dirtyBadge"));
  expect(app.value(id("editor.apiKey"))).toBe("replacement");
  await app.press("id:releaseProjectModels");
  await app.waitFor("project-models-released");
  expect(app.value(id("editor.apiKey"))).toBe("replacement");
  expect(app.value(id("editor.name"))).toContain(" Pro");
  expect(app.count(id("dirtyBadge"))).toBe(1);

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
  await app.press(id("advancedToggle"));
  await app.waitFor(id("editor.name"));
  await app.type(id("editor.name"), " Pro");
  await app.waitFor(id("dirtyBadge"));

  await app.press("id:holdShellRefresh");
  await app.press(id("probe"));
  await app.waitFor("shell-refresh-held");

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

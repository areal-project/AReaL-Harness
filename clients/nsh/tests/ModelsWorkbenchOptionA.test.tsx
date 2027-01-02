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

  // 2. Draft discover failure scene: for Ollama (local HTTP server), draft discover runs FIRST -> zero save, zero remove, zero persisted records!
  const rollbackApp = await open("./ProvidersOptionAProbe.tsx", {
    platform: "macos",
    width: 1180,
    height: 860,
    storage: { providersScene: "local-rollback" },
  });
  await rollbackApp.waitFor(id("localUse.server:ollama"));
  await rollbackApp.press(id("localUse.server:ollama"));
  await rollbackApp.waitFor(id("error"));
  expect(rollbackApp.texts("id:probe.ops").join("")).toBe("providers.command:discover");
  expect(
    rollbackApp
      .texts("id:probe.providers")
      .join("")
      .split(",")
      .some((entry) => entry.startsWith("ollama:")),
  ).toBe(false);
  expect(rollbackApp.texts(id("error")).join(" ")).toContain("Could not enable Ollama");
  // Local source remains available to retry after failed draft discover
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

test("[P1-1] transient discovered catalog enforces 64-total-row Host cap across 64, 65, and 512 models (Fetch, Use, toggle, manual add, bulk toggle)", async () => {
  // 1. 64 discovered models: Fetch promotes 6 smart defaults -> Select all saves 64 -> manual 65th blocked -> toggle off frees slot for manual add!
  const app64 = await open("./ProvidersOptionAProbe.tsx", {
    platform: "macos",
    width: 1180,
    height: 860,
    storage: { providersScene: "discover-64" },
  });
  await app64.waitFor(id("discover"));
  await app64.press(id("discover"));
  await app64.waitUntil(() => app64.texts(id("modelCountSummary")).join(" ").includes("6 / 64 enabled"));
  await app64.waitUntil(() => app64.texts("id:probe.lastSave").join("").includes("models=6|"));

  await app64.press(id("bulkSelectAll"));
  await app64.waitUntil(() => app64.texts(id("modelCountSummary")).join(" ").includes("64 / 64 enabled"));
  await app64.waitUntil(() => app64.texts("id:probe.lastSave").join("").includes("models=64|maxModels=64"));

  // Manual 65th model rejected cleanly inside ModelEditorDialog
  await app64.press(id("addModel"));
  await app64.waitFor(id("modelEditor"));
  await app64.type(id("modelEditor.id"), "manual-overflow-65");
  await app64.press(id("modelEditor.save"));
  await app64.waitFor(id("modelEditor.error"));
  expect(app64.texts(id("modelEditor.error")).join(" ")).toContain("64");
  await app64.press(id("modelEditor.cancel"));

  // Toggling 1 transient discovered model OFF removes it from persisted rows (63 persisted), allowing manual add (64 persisted)
  await app64.press(id("modelToggle.cap64-001"));
  await app64.waitUntil(() => app64.texts("id:probe.lastSave").join("").includes("models=63|maxModels=64"));
  expect(app64.count(id("modelRow.cap64-001"))).toBe(1);
  await app64.press(id("addModel"));
  await app64.waitFor(id("modelEditor"));
  await app64.type(id("modelEditor.id"), "manual-fits-64");
  await app64.press(id("modelEditor.save"));
  await app64.waitUntil(() => app64.count(id("modelEditor")) === 0);
  await app64.waitUntil(() => app64.texts("id:probe.lastSave").join("").includes("models=64|maxModels=64"));

  // 2. 65 discovered models on local server `Use`: single atomic save with 6 models, all 65 browsable, bulk Select all caps at 64, 65th toggle rejected
  const app65 = await open("./ProvidersOptionAProbe.tsx", {
    platform: "macos",
    width: 1180,
    height: 860,
    storage: { providersScene: "discover-65" },
  });
  await app65.waitFor(id("localUse.server:ollama"));
  await app65.press(id("localUse.server:ollama"));
  await app65.waitFor(id("saved"));
  expect(app65.texts("id:probe.ops").join("")).toBe("providers.command:discover|providers.command:save");
  expect(app65.texts("id:probe.lastSave").join("")).toContain("models=6|maxModels=6");
  await app65.waitUntil(() => app65.texts(id("modelCountSummary")).join(" ").includes("6 / 65 enabled"));

  await app65.press(id("bulkSelectAll"));
  await app65.waitUntil(() => app65.texts(id("modelCountSummary")).join(" ").includes("64 / 65 enabled"));
  await app65.waitUntil(() => app65.texts("id:probe.lastSave").join("").includes("models=64|maxModels=64"));
  // Filter to the 65th candidate and attempt to toggle ON -> blocked at 64-model cap, never sends 65 rows to Host
  await app65.type(id("modelSearch"), "cap65-065");
  await app65.waitFor(id("modelToggle.cap65-065"));
  await app65.press(id("modelToggle.cap65-065"));
  await app65.waitFor(id("error"));
  expect(app65.texts("id:probe.lastSave").join("")).toContain("maxModels=64");
  expect(app65.accessibility(id("modelToggle.cap65-065"))?.checked).toBe("false");

  // 3. 512 discovered models (530 returned, capped to 512 transient candidates): Fetch never sends >64, search-scoped Select all & Invert stay <= 64
  const app512 = await open("./ProvidersOptionAProbe.tsx", {
    platform: "macos",
    width: 1180,
    height: 860,
    storage: { providersScene: "discover-512" },
  });
  await app512.waitFor(id("discover"));
  await app512.press(id("discover"));
  await app512.waitUntil(() => app512.texts(id("modelCountSummary")).join(" ").includes("2 / 515 enabled"));
  // OpenAI already had 3 persisted models, so Fetch only added transient candidates (0 unnecessary >64 save)
  expect(app512.texts("id:probe.ops").join("")).toBe("providers.command:discover");
  await app512.press(id("bulkSelectAll"));
  await app512.waitUntil(() => app512.texts(id("modelCountSummary")).join(" ").includes("64 / 515 enabled"));
  await app512.waitUntil(() => app512.texts("id:probe.lastSave").join("").includes("models=64|maxModels=64"));
  await app512.waitUntil(() => app512.accessibility(id("refresh"))?.disabled === false);
  await app512.type(id("modelSearch"), "or512-001");
  await app512.waitUntil(() => app512.count(id("modelRow.gpt-5.4")) === 0);
  await app512.waitFor(id("modelToggle.or512-001"));
  await app512.press(id("bulkInvert"));
  await app512.waitUntil(() => app512.texts(id("modelCountSummary")).join(" ").includes("63 / 515 enabled"));
  await app512.waitUntil(() => app512.texts("id:probe.lastSave").join("").includes("models=63|maxModels=64"));
  expect(app512.texts("id:probe.lastSave").join("")).toContain("maxModels=64");
});

test("[P1-2] atomic Use handles mid-flow navigation/disposal and importLocalSource revision conflicts without stranding 0-model records or blindly deleting", async () => {
  // 1. Local HTTP server (`ollama`) navigation/disposal mid-draft-discover -> aborts before save (zero persisted records)
  const navServerApp = await open("./ProvidersOptionAProbe.tsx", {
    platform: "macos",
    width: 1180,
    height: 860,
    storage: { providersScene: "full" },
  });
  await navServerApp.waitFor(id("localUse.server:ollama"));
  await navServerApp.press("id:probe.holdDiscover");
  await navServerApp.press(id("localUse.server:ollama"));
  await navServerApp.waitUntil(() => navServerApp.texts("id:probe.discoverHeld").join("") === "discover-held");
  await navServerApp.press("id:probe.unmountSettings");
  await navServerApp.waitFor("id:probe.unmounted");
  await navServerApp.press("id:probe.releaseDiscover");
  await navServerApp.waitUntil(() => navServerApp.texts("id:probe.discoverHeld").join("") === "");
  expect(navServerApp.texts("id:probe.ops").join("")).toBe("providers.command:discover");
  expect(
    navServerApp
      .texts("id:probe.providers")
      .join("")
      .split(",")
      .some((entry) => entry.startsWith("ollama:")),
  ).toBe(false);

  // 2. importLocalSource (`DEEPSEEK_API_KEY`) disposal mid-discover -> safe compensation removes untouched 0-model record
  const navImportApp = await open("./ProvidersOptionAProbe.tsx", {
    platform: "macos",
    width: 1180,
    height: 860,
    storage: { providersScene: "full" },
  });
  await navImportApp.waitFor(id("localUse.env:DEEPSEEK_API_KEY"));
  await navImportApp.press("id:probe.holdDiscover");
  await navImportApp.press(id("localUse.env:DEEPSEEK_API_KEY"));
  await navImportApp.waitUntil(() => navImportApp.texts("id:probe.discoverHeld").join("") === "discover-held");
  expect(navImportApp.texts("id:probe.providers").join("")).toContain("deepseek_api_key");
  await navImportApp.press("id:probe.unmountSettings");
  await navImportApp.waitFor("id:probe.unmounted");
  await navImportApp.press("id:probe.releaseDiscover");
  await navImportApp.waitUntil(() => navImportApp.texts("id:probe.ops").join("").includes("providers.command:remove"));
  expect(navImportApp.texts("id:probe.providers").join("")).not.toContain("deepseek_api_key");

  // 3. importLocalSource discover fails AFTER unrelated external revision bump -> refreshes revision and safely removes 0-model record
  const conflictCompApp = await open("./ProvidersOptionAProbe.tsx", {
    platform: "macos",
    width: 1180,
    height: 860,
    storage: { providersScene: "import-rollback" },
  });
  await conflictCompApp.waitFor(id("localUse.env:DEEPSEEK_API_KEY"));
  await conflictCompApp.press("id:probe.holdDiscover");
  await conflictCompApp.press(id("localUse.env:DEEPSEEK_API_KEY"));
  await conflictCompApp.waitUntil(() => conflictCompApp.texts("id:probe.discoverHeld").join("") === "discover-held");
  await conflictCompApp.press("id:probe.bumpRevUnrelated");
  await conflictCompApp.press("id:probe.releaseDiscover");
  await conflictCompApp.waitFor(id("error"));
  await conflictCompApp.waitUntil(() => !conflictCompApp.texts("id:probe.providers").join("").includes("deepseek_api_key"));
  expect(conflictCompApp.texts("id:probe.ops").join("")).toContain("providers.command:remove");

  // 4. importLocalSource concurrent edit modifies the imported provider before Step 4 save -> NEVER blindly deletes on stale-revision conflict!
  const concurrentModApp = await open("./ProvidersOptionAProbe.tsx", {
    platform: "macos",
    width: 1180,
    height: 860,
    storage: { providersScene: "full" },
  });
  await concurrentModApp.waitFor(id("localUse.env:DEEPSEEK_API_KEY"));
  await concurrentModApp.press("id:probe.holdDiscover");
  await concurrentModApp.press(id("localUse.env:DEEPSEEK_API_KEY"));
  await concurrentModApp.waitUntil(() => concurrentModApp.texts("id:probe.discoverHeld").join("") === "discover-held");
  await concurrentModApp.press("id:probe.bumpRevModifyImported");
  await concurrentModApp.press("id:probe.releaseDiscover");
  await concurrentModApp.waitFor(id("error"));
  expect(concurrentModApp.texts("id:probe.ops").join("")).not.toContain("providers.command:remove");
  expect(concurrentModApp.texts("id:probe.providers").join("")).toContain("deepseek_api_key_13:1:true");
});

test("[P1-3] all 4 alternate entry points (Use, +, Duplicate, Quick Paste) confirm dirty draft and Stay preserves draft + key with zero RPCs", async () => {
  // 1. Test Use, +, and Duplicate on dirty API-key provider (OpenAI)
  const app = await open("./ProvidersOptionAProbe.tsx", {
    platform: "macos",
    width: 1180,
    height: 860,
    storage: { providersScene: "full" },
  });
  await app.waitFor(id("editor.apiKey"));
  await app.press(id("advancedToggle"));
  await app.waitFor(id("editor.baseUrl"));
  await app.clear(id("editor.baseUrl"));
  await app.type(id("editor.baseUrl"), "https://dirty.example.test/v1");
  await app.type(id("editor.apiKey"), "sk-dirty-secret-keep");
  await app.waitFor(id("dirtyBadge"));

  for (const trigger of [id("localUse.server:ollama"), id("addProvider"), id("duplicateProvider")]) {
    await app.press(trigger);
    await app.waitFor(id("dirtySwitchDialog"));
    await app.press(id("dirtySwitchCancel"));
    await app.waitUntil(() => app.count(id("dirtySwitchDialog")) === 0);
    expect(app.value(id("editor.baseUrl"))).toBe("https://dirty.example.test/v1");
    expect(app.value(id("editor.apiKey"))).toBe("sk-dirty-secret-keep");
    expect(app.count(id("addCustomDialog"))).toBe(0);
    expect(app.texts("id:probe.ops").join("")).toBe("");
  }

  // 2. Also test Duplicate on a keyless (`authentication: "none"`) provider with dirty edits
  await app.press(id("provider.local-ollama"));
  await app.waitFor(id("dirtySwitchDialog"));
  await app.press(id("dirtySwitchConfirm"));
  await app.waitFor(id("editor.enabled"));
  await app.press(id("editor.enabled"));
  await app.waitUntil(() => app.texts("id:probe.ops").join("") === "providers.command:save");
  await app.waitFor(id("editor.baseUrl"));
  await app.clear(id("editor.baseUrl"));
  await app.type(id("editor.baseUrl"), "http://127.0.0.1:22434/v1");
  await app.waitFor(id("dirtyBadge"));
  await app.press(id("advancedToggle"));
  await app.waitFor(id("duplicateProvider"));
  await app.press(id("duplicateProvider"));
  await app.waitFor(id("dirtySwitchDialog"));
  await app.press(id("dirtySwitchCancel"));
  await app.waitUntil(() => app.count(id("dirtySwitchDialog")) === 0);
  expect(app.value(id("editor.baseUrl"))).toBe("http://127.0.0.1:22434/v1");
  // Still only the initial enable save — Duplicate sent nothing!
  expect(app.texts("id:probe.ops").join("")).toBe("providers.command:save");

  // 3. Test Quick Paste Configure in zero-enabled scene with dirty draft + typed key
  const zeroApp = await open("./ProvidersOptionAProbe.tsx", {
    platform: "macos",
    width: 1180,
    height: 860,
    storage: { providersScene: "zero-enabled" },
  });
  await zeroApp.waitFor(id("editor.apiKey"));
  await zeroApp.press(id("advancedToggle"));
  await zeroApp.waitFor(id("editor.baseUrl"));
  await zeroApp.clear(id("editor.baseUrl"));
  await zeroApp.type(id("editor.baseUrl"), "https://custom-dirty.example.test/v1");
  await zeroApp.type(id("editor.apiKey"), "sk-stay-key-123");
  await zeroApp.waitFor(id("dirtyBadge"));

  await zeroApp.type(id("quickPaste.input"), "sk-or-v1-quick-paste-key");
  await zeroApp.waitFor(id("quickPaste.apply"));
  await zeroApp.press(id("quickPaste.apply"));
  await zeroApp.waitFor(id("dirtySwitchDialog"));
  await zeroApp.press(id("dirtySwitchCancel"));
  await zeroApp.waitUntil(() => zeroApp.count(id("dirtySwitchDialog")) === 0);
  expect(zeroApp.value(id("editor.baseUrl"))).toBe("https://custom-dirty.example.test/v1");
  expect(zeroApp.value(id("editor.apiKey"))).toBe("sk-stay-key-123");
  expect(zeroApp.value(id("quickPaste.input"))).toBe("sk-or-v1-quick-paste-key");
  expect(zeroApp.texts("id:probe.ops").join("")).toBe("");
});

test("[P1-4] Enable switch never commits unsaved connection edits (no-auth/URL) and Save respects explicit Off over replacement key", async () => {
  const app = await open("./ProvidersOptionAProbe.tsx", {
    platform: "macos",
    width: 1180,
    height: 860,
    storage: { providersScene: "full" },
  });
  await app.waitFor(id("provider.anthropic"));
  await app.press(id("provider.anthropic"));
  await app.waitFor(id("modelRow.claude-sonnet-4"));

  // Path A: Switching to No authentication (clears credentialsChanged) or editing URL then toggling Enable OFF must NOT auto-save!
  await app.press(id("advancedToggle"));
  await app.waitFor(id("editor.auth.none"));
  await app.press(id("editor.auth.none"));
  await app.waitFor(id("dirtyBadge"));
  await app.press(id("editor.enabled"));
  expect(app.texts("id:probe.ops").join("")).toBe("");
  expect(app.count(id("dirtyBadge"))).toBe(1);
  // Discard restores clean baseline without ever detaching stored keys
  await app.press(id("discard"));
  await app.waitUntil(() => app.count(id("dirtyBadge")) === 0);
  expect(app.texts("id:probe.ops").join("")).toBe("");

  // Also check editing Base URL then toggling Enable OFF does NOT auto-save
  await app.clear(id("editor.baseUrl"));
  await app.type(id("editor.baseUrl"), "https://custom-anthropic.example.test/v1");
  await app.waitFor(id("dirtyBadge"));
  await app.press(id("editor.enabled"));
  expect(app.texts("id:probe.ops").join("")).toBe("");
  await app.press(id("discard"));
  await app.waitUntil(() => app.count(id("dirtyBadge")) === 0);

  // Path B: Entering replacement API key, explicitly switching Enable OFF, and clicking Save persists enabled=false + replacement key!
  await app.type(id("editor.apiKey"), "sk-replacement-explicit-off");
  await app.waitFor(id("dirtyBadge"));
  await app.press(id("editor.enabled"));
  expect(app.texts("id:probe.ops").join("")).toBe("");
  await app.press(id("saveProvider"));
  await app.waitUntil(() => app.texts("id:probe.ops").join("") === "providers.command:save");
  expect(app.texts("id:probe.lastSave").join("")).toContain(
    "enabled=false|auth=apiKey|key=sk-replacement-explicit-off|",
  );
});

test("[P1-5] Azure hides API key input in no-auth mode and Quick Paste onto a disabled keyless preset activates apiKey auth and saves key", async () => {
  // Path A: Azure no-auth hides API key input; switching back to apiKey restores it and saves key with authentication=apiKey
  const app = await open("./ProvidersOptionAProbe.tsx", {
    platform: "macos",
    width: 1180,
    height: 860,
    storage: { providersScene: "full" },
  });
  await app.waitFor(id("preset.azure-openai"));
  await app.press(id("preset.azure-openai"));
  await app.waitFor(id("azureEndpointRow"));
  await app.waitFor(id("editor.apiKey"));

  await app.press(id("advancedToggle"));
  await app.waitFor(id("editor.auth.none"));
  await app.press(id("editor.auth.none"));
  await app.waitUntil(() => app.count(id("editor.apiKey")) === 0);

  await app.press(id("editor.auth.apiKey"));
  await app.waitFor(id("editor.apiKey"));
  await app.clear(id("editor.baseUrl"));
  await app.type(id("editor.baseUrl"), "https://demo.openai.azure.com/openai/deployments/gpt4");
  await app.type(id("editor.apiKey"), "azure-secret-key-123");
  await app.press(id("saveProvider"));
  await app.waitUntil(() => app.texts("id:probe.ops").join("") === "providers.command:save");
  expect(app.texts("id:probe.lastSave").join("")).toContain(
    "enabled=true|auth=apiKey|key=azure-secret-key-123|",
  );

  // Path B: Quick Paste onto a disabled keyless configured provider activates apiKey auth, shows key input, and persists key on Save
  const keylessApp = await open("./ProvidersOptionAProbe.tsx", {
    platform: "macos",
    width: 1180,
    height: 860,
    storage: { providersScene: "keyless-quickpaste" },
  });
  await keylessApp.waitFor(id("quickPaste.input"));
  await keylessApp.type(id("quickPaste.input"), "sk-or-v1-keyless-preset-secret");
  await keylessApp.waitFor(id("quickPaste.apply"));
  await keylessApp.press(id("quickPaste.apply"));
  await keylessApp.waitFor(id("editor.apiKey"));
  expect(keylessApp.value(id("editor.apiKey"))).toBe("sk-or-v1-keyless-preset-secret");
  expect(keylessApp.accessibility(id("editor.apiKey"))?.disabled).toBe(false);
  await keylessApp.press(id("saveProvider"));
  await keylessApp.waitUntil(() => keylessApp.texts("id:probe.ops").join("") === "providers.command:save");
  expect(keylessApp.texts("id:probe.lastSave").join("")).toContain(
    "enabled=true|auth=apiKey|key=sk-or-v1-keyless-preset-secret|",
  );
});

for (const action of ["modelToggle.cap64-001", "bulkInvert"]) {
  test(`Fetch preserves a saved parameter override through Off and On via ${action}`, async () => {
    const app = await open("./ProvidersOptionAProbe.tsx", {
      platform: "macos",
      width: 1180,
      height: 860,
      storage: { providersScene: "discover-64", modelSeed: "overrides" },
    });
    await app.waitFor(id("discover"));
    await app.press(id("discover"));
    await app.waitUntil(() => app.texts(id("modelCountSummary")).join("").includes("2 / 64 enabled"));
    const saved = () => app.texts("id:probe.providers").join("");
    expect(saved()).toContain("cap64-001=true:1234");
    if (action === "bulkInvert") {
      await app.type(id("modelSearch"), "cap64-001");
      await app.waitUntil(() => app.count(id("modelRow.cap64-002")) === 0);
    }
    await app.press(id(action));
    await app.waitUntil(() => app.texts("id:probe.lastSave").join("").includes("models="));
    expect(saved()).toContain("cap64-001=false:1234");
    await app.press(id(action));
    await app.waitUntil(() => app.texts("id:probe.ops").join("").endsWith("save|providers.command:save"));
    expect(saved()).toContain("cap64-001=true:1234");
  });
}

for (const [scene, edit, title] of [
  ["import-rollback", true, "Use skips rollback after a concurrent model toggle"],
  ["full", true, "Use skips retry after a concurrent model toggle"],
  ["full", false, "Use retries an unchanged import after an unrelated revision bump"],
] as const) {
  test(title, async () => {
    const app = await open("./ProvidersOptionAProbe.tsx", {
      platform: "macos",
      width: 1180,
      height: 860,
      storage: { providersScene: scene, modelSeed: "preset" },
    });
    await app.waitFor(id("localUse.env:DEEPSEEK_API_KEY"));
    await app.press("id:probe.holdDiscover");
    await app.press(id("localUse.env:DEEPSEEK_API_KEY"));
    await app.waitUntil(() => app.texts("id:probe.discoverHeld").join("") === "discover-held");
    const providers = () => app.texts("id:probe.providers").join("");
    expect(providers()).toContain("deepseek_api_key_13:2:true:deepseek-v4-flash=true");
    await app.press(edit ? "id:probe.bumpRevModifyImported" : "id:probe.bumpRevUnrelated");
    const edited = providers();
    if (edit) expect(edited).toContain("deepseek_api_key_13:2:true:deepseek-v4-flash=false");
    await app.press("id:probe.releaseDiscover");
    await app.waitUntil(() => app.count(id("error")) > 0 || app.count(id("saved")) > 0);
    const ops = "providers.command:importLocalSource|providers.command:discover";
    if (!edit) {
      expect(app.count(id("saved"))).toBe(1);
      expect(app.texts("id:probe.ops").join("")).toBe(ops + "|providers.command:save|providers.command:save");
      expect(providers()).toContain("deepseek_api_key_13:6:true");
      return;
    }
    expect(providers()).toBe(edited);
    expect(app.texts("id:probe.ops").join("")).toBe(
      scene === "full" ? ops + "|providers.command:save" : ops,
    );
    expect(app.count(id("error"))).toBe(1);
  });
}

test("Failed keyless Duplicate leaves a newer Quick Paste draft and key intact", async () => {
  const app = await open("./ProvidersOptionAProbe.tsx", {
    platform: "macos",
    width: 1180,
    height: 860,
    storage: { providersScene: "keyless-quickpaste" },
  });
  await app.waitFor(id("quickPaste.input"));
  await app.press(id("advancedToggle"));
  await app.waitFor(id("duplicateProvider"));
  await app.press("id:probe.holdSave");
  await app.press(id("duplicateProvider"));
  await app.waitUntil(() => app.texts("id:probe.saveHeld").join("") === "save-held");
  await app.press("id:probe.bumpRevUnrelated");
  const key = "sk-or-v1-review-fixture";
  await app.type(id("quickPaste.input"), key);
  await app.press(id("quickPaste.apply"));
  await app.waitFor(id("dirtyBadge"));
  expect(app.value(id("editor.apiKey"))).toBe(key);
  await app.press("id:probe.releaseSave");
  await app.waitUntil(() => app.count(id("error")) > 0 || app.count(id("dirtyBadge")) === 0);
  expect(app.count(id("dirtySwitchDialog"))).toBe(0);
  expect(app.count(id("dirtyBadge"))).toBe(1);
  expect(app.value(id("editor.apiKey"))).toBe(key);
  expect(app.count(id("error"))).toBe(1);
  expect(app.texts("id:probe.ops").join("")).toBe("providers.command:save");
});

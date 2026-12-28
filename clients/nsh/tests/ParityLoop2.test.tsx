import { expect, open, test } from "nsh/test";
import { elevatedTabPillColors, settingsIndicators } from "../components/settings-kit";
import { settingsCopy } from "../features/settings/copy";
import { surfacePalette } from "../ui-kit/desktopTokens";

const desktop = { platform: "macos" as const, width: 1280, height: 860 };

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace("#", "");
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fg: string, bg: string): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test("P1-1 (Owner #6): Terminal failure uses quiet inline message + Retry starting terminal inside body without amber strip", async () => {
  const app = await open("./ParityLoop2Probe.tsx", {
    ...desktop,
    storage: { scene: "seeded" },
  });
  await app.waitFor("id:terminal.toggle");
  await app.press("id:terminal.toggle");
  await app.waitFor("id:terminal.pane");
  await app.waitFor("id:terminal.diagnostic");
  await app.waitFor("id:terminal.failure");
  // No full-width amber warning strip below header
  expect(app.count("id:terminal.status")).toBe(0);
  // Quiet inline Retry starting terminal button inside body, no Start shell in header
  await app.waitFor("id:terminal.start");
  const texts = app.texts();
  expect(texts).toContain("Retry starting terminal");
  expect(texts).not.toContain("Start shell");
  const header = app.layout("id:terminal.header")!;
  const failure = app.layout("id:terminal.failure")!;
  const retryBtn = app.layout("id:terminal.start")!;
  expect(failure.y).toBeGreaterThanOrEqual(header.y + header.height - 1);
  expect(retryBtn.y).toBeGreaterThanOrEqual(header.y + header.height);
});

test("P1-2: Projectless empty workbench shows Work outside a project composer, Plugins nav, and back/forward arrows", async () => {
  const app = await open("./ParityLoop2Probe.tsx", {
    ...desktop,
    storage: { scene: "empty" },
  });
  await app.waitFor("What would you like to build?");
  await app.waitFor("id:projectless.envStrip");
  await app.waitFor("id:projectless.composer.input");
  await app.waitFor("id:surface.plugins");
  await app.waitFor("id:sidebar.nav.back");
  await app.waitFor("id:sidebar.nav.forward");
  await app.waitFor("id:sidebar.collapse");
  // Sidebar collapse button must stay clear of macOS traffic lights (x >= 72pt)
  const collapseBtn = app.layout("id:sidebar.collapse")!;
  expect(collapseBtn.x).toBeGreaterThanOrEqual(72);
  expect(app.texts()).toContain("Work outside a project");
  expect(app.texts()).toContain("Plugins");
  // Empty workbench keeps top-right utility chrome clean (no 4 disabled thread-only toggles)
  expect(app.count("id:changes.toggle")).toBe(0);
  expect(app.count("id:terminal.toggle")).toBe(0);
  expect(app.count("id:side.toggle")).toBe(0);
  expect(app.count("id:browser.toggle")).toBe(0);
});

test("P1-3: Draft composer docks environment strip cleanly and renders context ring", async () => {
  const app = await open("./ParityLoop2Probe.tsx", {
    ...desktop,
    storage: { scene: "seeded" },
  });
  await app.waitFor("id:sidebar.newConversation");
  await app.press("id:sidebar.newConversation");
  await app.waitFor("id:draft.composer.view");
  await app.waitFor("id:draft.envStrip");
  await app.waitFor("id:draft.worktreeTrigger");
  await app.waitFor("id:composer.contextRing");
  const strip = app.layout("id:draft.envStrip")!;
  const card = app.layout("id:draft.composer.card")!;
  // Docked flush directly onto the top of the draft composer card
  expect(Math.abs(strip.y + strip.height - card.y)).toBeLessThanOrEqual(4);
  expect(app.texts()).toContain("Local");
});

test("P1-4: Unconfigured Bots renders calm AReaL Bot sign-in and Configure URL card instead of Bots unavailable", async () => {
  const app = await open("./ParityLoop2Probe.tsx", {
    ...desktop,
    storage: { scene: "seeded" },
  });
  // Enable Bots entry in Labs just like real user journey
  await app.waitFor("id:surface.settings");
  await app.press("id:surface.settings");
  await app.waitFor("id:settings.nav.labs");
  await app.press("id:settings.nav.labs");
  await app.waitFor("id:settings.labs.bots.switch");
  await app.press("id:settings.labs.bots.switch");
  await app.window("native-settings").pressClose();

  await app.waitFor("id:surface.bots");
  await app.press("id:surface.bots");
  await app.waitFor("id:bots.auth.card");
  await app.waitFor("id:bots.auth.configureUrl");
  expect(app.count("id:manage.unavailable")).toBe(0);
  const texts = app.texts();
  expect(texts).toContain("AReaL Bot");
  expect(texts).toContain("Configure URL");
  expect(texts).not.toContain("Bots unavailable");
  // Submit stays disabled while Bot service URL is unconfigured (zero fake auth)
  expect(app.accessibility("id:bots.auth.submit")?.disabled).toBe(true);
  // Configure URL reveals input and dispatches real bots.command(configureGateway)
  await app.press("id:bots.auth.configureUrl");
  await app.waitFor("id:bots.auth.gatewayUrlInput");
  await app.type("id:bots.auth.gatewayUrlInput", "https://bots.example.test");
  await app.press("id:bots.auth.gatewayUrlSave");
  await app.waitFor("id:bots.auth.gatewayMissing", { state: "gone" });
  expect(app.accessibility("id:probe.calls")?.name ?? "").toContain("bots.command:configureGateway");
});

test("P2-5: Elevated tab pill and blue Switch indicators pass WCAG 2.1 AA >= 4.5:1 in Light & Dark", () => {
  for (const scheme of ["light", "dark"] as const) {
    const palette = surfacePalette(scheme);
    const active = elevatedTabPillColors(scheme, true);
    const inactive = elevatedTabPillColors(scheme, false);
    const indicators = settingsIndicators(scheme);

    expect(contrastRatio(active.fg, active.bg)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(inactive.fg, palette.surface)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(indicators.thumb, indicators.track)).toBeGreaterThanOrEqual(4.5);
  }
});

test("P2-6 & P2-8: Diagnostics has Back to General + deduplicated headings, and copy.ts removes stale Default model subtitle", async () => {
  const en = settingsCopy("en");
  const zh = settingsCopy("zh-CN");
  expect(en.subtitles.models.toLowerCase()).not.toContain("default model");
  expect(zh.subtitles.models).not.toContain("默认模型");

  const app = await open("./visual/ProdSettingsSlice5AMobileDiagApp.tsx", desktop);
  await app.waitFor("id:settings.nav.general");
  await app.press("id:settings.nav.general");
  await app.waitFor("id:settings.general.openDiagnostics");
  await app.press("id:settings.general.openDiagnostics");
  await app.waitFor("id:settings.page.diagnostics");
  await app.waitFor("id:settings.diagnostics.backToGeneral");

  // No duplicated group/row titles
  const texts = app.texts();
  expect(texts.filter((t) => t === "Diagnostics Bundle").length).toBeLessThanOrEqual(1);
  expect(texts.filter((t) => t === "Space Reclamation (Drain → GC)").length).toBeLessThanOrEqual(1);
  expect(texts.filter((t) => t === "Plugin Health & Doctor").length).toBeLessThanOrEqual(1);

  // Back to General returns to General settings
  await app.press("id:settings.diagnostics.backToGeneral");
  await app.waitFor("id:settings.page.general");
});

test("P2-7: Tasks header omits hairline border and template cards wrap multi-line descriptions cleanly", async () => {
  const app = await open("./visual/ProdTasksEmptyApp.tsx", desktop);
  await app.waitFor("id:tasks.titlebar");
  await app.waitFor("id:tasks.template.0");
  const barStyle = app.viewStyle("id:tasks.titlebar");
  expect((barStyle?.borderWidths?.[2] ?? 0)).toBe(0);
  const card = app.layout("id:tasks.template.0")!;
  expect(card.height).toBeGreaterThanOrEqual(84);
});

async function toggleBots(app: Awaited<ReturnType<typeof open>>) {
  await app.press("id:surface.settings");
  await app.waitFor("id:settings.nav.labs");
  await app.press("id:settings.nav.labs");
  await app.press("id:settings.labs.bots.switch");
  await app.window("native-settings").pressClose();
}

async function botsApp(scenario: string, scene = "seeded") {
  const app = await open("./ParityLoop2Probe.tsx", { ...desktop, storage: { scene, scenario } });
  await app.waitFor("id:surface.settings");
  await toggleBots(app);
  await app.waitFor("id:surface.bots");
  await app.press("id:surface.bots");
  await app.waitFor("id:bots.auth.card");
  return app;
}

async function credentials(app: Awaited<ReturnType<typeof open>>) {
  await app.type("id:bots.auth.username", "alex");
  await app.type("id:bots.auth.password", "test-value");
}

test("Bots status rejection blocks configuration until an authoritative retry", async () => {
  const app = await botsApp("readFail");
  expect(app.count("id:bots.auth.configureUrl")).toBe(0);
  await app.press("id:bots.auth.retry");
  await app.waitFor("https://bots.example.test");
  await app.press("id:bots.auth.configureUrl");
  await app.waitFor("id:bots.auth.gatewayUrlInput");
});

test("Bots refresh failure hides stale signed-in controls and retries", async () => {
  const app = await botsApp("refresh");
  await app.waitFor("id:bots.auth.signedIn");
  await app.press("id:bots.auth.refresh");
  await app.waitFor("id:bots.auth.retry");
  expect(app.count("id:bots.auth.signedIn")).toBe(0);
  await app.press("id:bots.auth.retry");
  await app.waitFor("Alex Doe");
});

test("Bots read-only status never offers a gateway mutation", async () => {
  const app = await botsApp("readonly");
  await app.waitFor("https://bots.example.test");
  await credentials(app);
  expect(app.accessibility("id:bots.auth.submit")?.disabled).toBe(true);
  expect(app.count("id:bots.auth.configureUrl")).toBe(0);
});

test("Bots accepted wrong-password receipt preserves input and maps the business error", async () => {
  const app = await botsApp("wrong");
  await credentials(app);
  await app.press("id:bots.auth.submit");
  await app.waitFor("Incorrect username or password.");
  expect(app.texts()).not.toContain("private detail");
  expect(app.accessibility("id:bots.auth.submit")?.disabled).toBe(false);
});

test("Bots login and logout take their status from the command receipt", async () => {
  const app = await botsApp("login");
  await credentials(app);
  await app.press("id:bots.auth.submit");
  await app.waitFor("Alex Doe");
  await app.press("Sign out");
  await app.waitFor("id:bots.auth.username");
  expect(app.accessibility("id:probe.calls")?.name?.split("bots.read:status").length).toBe(2);
});

test("Bots logout rejection remains visible while signed in", async () => {
  const app = await botsApp("logoutFail");
  await app.press("Sign out");
  await app.waitFor("id:bots.auth.error");
  expect(app.texts()).toContain("Alex Doe");
});

for (const scenario of ["unknown", "disconnect", "foreign"]) {
  test('Bots registration checks status without replay after ' + scenario, async () => {
    const app = await botsApp(scenario);
    await app.press("id:bots.auth.tab.register");
    await credentials(app);
    await app.press("id:bots.auth.submit");
    await app.waitFor("id:bots.auth.error");
    await app.press("id:bots.auth.refresh");
    expect(app.accessibility("id:bots.auth.submit")?.disabled).toBe(true);
    const log = app.accessibility("id:probe.calls")?.name ?? "";
    expect(log.split("bots.command:register").length).toBe(2);
    expect(log.split("bots.read:status").length).toBe(4);
    expect(app.texts()).not.toContain("private detail");
  });
}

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
  await app.waitFor("id:workbench.toggle");
  await app.press("id:workbench.toggle");
  await app.waitFor("id:workbench.tab.terminal");
  await app.press("id:workbench.tab.terminal");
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
  // Empty workbench keeps top-right utility chrome clean (no disabled thread-only toggles)
  expect(app.count("id:workbench.toggle")).toBe(0);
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

test("P2-7: Tasks header renders cleanly and template cards wrap multi-line descriptions cleanly", async () => {
  const app = await open("./visual/ProdTasksEmptyApp.tsx", desktop);
  await app.waitFor("id:tasks.list.header");
  await app.waitFor("id:tasks.template.0");
  const card = app.layout("id:tasks.template.0")!;
  expect(card.height).toBeGreaterThanOrEqual(84);
});

async function emptyApp(scenario: string) {
  const app = await open("./ParityLoop2Probe.tsx", { ...desktop, storage: { scene: "empty", scenario } });
  await app.waitFor("id:projectless.composer.input");
  return app;
}

const logOf = (app: Awaited<ReturnType<typeof open>>) => app.accessibility("id:probe.calls")?.name ?? "";
async function firstSend(app: Awaited<ReturnType<typeof open>>) {
  await app.type("id:projectless.composer.input", "  first message  ");
  await app.press("id:projectless.composer.send");
}

async function expectReceipt(app: Awaited<ReturnType<typeof open>>) {
  await app.waitFor("First turn received");
  const calls = logOf(app);
  expect(calls.split("session.create").length).toBe(2);
  expect(calls).not.toContain("session.send");
  expect(calls).toContain("session.create:openai:gpt-5.4:autoReview");
  expect(calls).toContain("firstMessage:[  first message  ]");
  expect(calls).toContain("root:/workspace/prepared");
}

test("Projectless catalog rejection is retryable and matches provider and model", async () => {
  const app = await emptyApp("catalogFail");
  await app.waitFor("id:projectless.catalog.error");
  expect(app.viewStyle("id:projectless.catalog.retry")?.backgroundColor?.slice(0, 7)).toBe(surfacePalette("light").accent);
  await app.press("id:projectless.catalog.retry");
  await app.waitFor("Provider two");
  expect(app.texts()).not.toContain("Provider one");
  expect(app.count("id:projectless.catalog.notice")).toBe(0);
  expect(app.count("id:projectless.modelLabel")).toBe(1);
});

for (const scenario of ["empty", "unavailable"]) {
  test("Projectless catalog prevents submission when " + scenario, async () => {
    const app = await emptyApp(scenario);
    await app.waitFor("id:projectless.catalog." + scenario);
    await app.type("id:projectless.composer.input", "wait");
    expect(app.accessibility("id:projectless.composer.send")?.disabled).toBe(true);
    await app.press("id:projectless.catalog.settings");
    await app.waitFor("id:settings.models.workbench");
    await app.waitFor("id:settings.models.provider.anthropic");
    expect(app.texts()).toContain("Needs key");
    await app.press("id:settings.models.provider.anthropic");
    await app.waitFor("id:settings.models.editor.apiKey");
  });
}

for (const locale of ["en", "zh-CN"]) {
  for (const scenario of ["empty", "unavailable", "catalogFail"]) {
    test("Narrow projectless notice and menu stay separate " + locale + " " + scenario, async () => {
      const app = await open("./ParityLoop2Probe.tsx", {
        ...desktop, width: 380, height: 650,
        storage: { scene: "empty", scenario, "areal:nsh:settings-locale": locale },
      });
      await app.waitFor("id:sidebar.collapse");
      await app.press("id:sidebar.collapse");
      await app.waitUntil(() => app.layout("id:workspace.empty")?.x === 0);
      const phase = scenario === "catalogFail" ? "error" : scenario;
      await app.waitFor("id:projectless.catalog." + phase);
      expect(app.texts()).toContain(locale === "en" ? "Work outside a project" : "不在项目中工作");
      expect(app.count("id:workspace.offline")).toBe(0);
      const strip = app.layout("id:projectless.envStrip")!;
      const actions = [phase, "settings", "retry"].map(id => app.layout("id:projectless.catalog." + id)!);
      for (const [i, box] of actions.entries()) {
        expect(!box.clipped && box.width > 0 && box.x >= 0 && box.x + box.width <= 380).toBe(true);
        expect(box.y + box.height + 8 <= strip.y).toBe(true);
        for (const other of actions.slice(i + 1)) {
          expect(box.x + box.width <= other.x || other.x + other.width <= box.x ||
            box.y + box.height <= other.y || other.y + other.height <= box.y).toBe(true);
        }
      }
      const primary = phase === "error" ? "retry" : "settings";
      expect(app.viewStyle("id:projectless.catalog." + primary)?.backgroundColor?.slice(0, 7)).toBe(surfacePalette("light").accent);
      const secondary = phase === "error" ? "settings" : "retry";
      expect(app.viewStyle("id:projectless.catalog." + secondary)?.backgroundColor?.slice(0, 7)).not.toBe(surfacePalette("light").accent);
      await app.press("id:projectless.envTrigger");
      await app.waitFor("id:projectless.stayProjectless");
    });
  }
}

test("Projectless Send prepares once and submits the first turn once", async () => {
  const app = await emptyApp("send");
  await firstSend(app);
  await expectReceipt(app);
  expect(logOf(app).split("prepare:").length).toBe(2);
});

test("Projectless edits during prepare become the next thread draft", async () => {
  const app = await emptyApp("delay");
  await firstSend(app);
  await app.type("id:projectless.composer.input", "later");
  await app.press("id:probe.release");
  await expectReceipt(app);
  await app.waitUntil(() => app.value("id:composer.input") === "later");
});

test("Projectless tab switch preserves pending draft without stealing navigation", async () => {
  const app = await emptyApp("delay");
  await firstSend(app);
  await app.press("id:surface.tasks");
  await app.waitFor("id:native.tasks.root");
  await app.press("id:probe.release");
  expect(logOf(app)).not.toContain("session.create");
  await app.press("New conversation");
  await app.waitFor("id:projectless.composer.input");
  expect(app.value("id:projectless.composer.input")).toBe("  first message  ");
  await app.press("id:projectless.composer.send");
  await expectReceipt(app);
  expect(logOf(app).split("prepare:").length).toBe(2);
});

for (const scenario of ["activateFail", "refreshFail", "disconnectPrepare"]) {
  test("Projectless retry keeps original allocation after " + scenario, async () => {
    const app = await emptyApp(scenario);
    await firstSend(app);
    if (scenario === "disconnectPrepare") {
      await app.waitFor("id:connection.reconnect");
      await app.press("id:connection.reconnect");
      await app.waitFor("id:projectless.composer.input");
    } else await app.waitFor("id:projectless.error");
    expect(app.value("id:projectless.composer.input")).toBe("  first message  ");
    expect(logOf(app)).not.toContain("session.create");
    await app.press(scenario === "disconnectPrepare" ? "id:projectless.composer.send" : "id:projectless.retry");
    await expectReceipt(app);
    const ids = logOf(app).split(",").filter(part => part.startsWith("prepare:"));
    expect(ids.length).toBe(scenario === "disconnectPrepare" ? 2 : 1);
    expect(new Set(ids).size).toBe(1);
  });
}

test("Cold-start typing hands the draft to the connected composer", async () => {
  const app = await open("./ParityLoop2Probe.tsx", { ...desktop, storage: { scene: "empty", scenario: "cold" } });
  await app.waitFor("id:workspace.startupDraft");
  await app.type("id:workspace.startupDraft", "already typing");
  await app.press("id:probe.release");
  await app.waitFor("id:projectless.composer.input");
  expect(app.value("id:projectless.composer.input")).toBe("already typing");
  expect(app.accessibility("id:projectless.composer.send")?.disabled).toBe(false);
});

test("Cold-start focus on empty startup input does not trap historical threads after connect", async () => {
  const app = await open("./ParityLoop2Probe.tsx", { ...desktop, storage: { scene: "seeded", scenario: "cold" } });
  await app.waitFor("id:workspace.startupDraft");
  await app.type("id:workspace.startupDraft", "");
  await app.press("id:probe.release");
  await app.waitFor("id:workspace.connecting", { state: "gone" });
  await app.waitFor("Loaded thread thread-main");
  await app.press("Nightly benchmark run #101");
  await app.waitFor("Loaded thread thread-task-101");
  await app.press("Native UI settings rollout");
  await app.waitFor("Loaded thread thread-main");
});

test("Cold-start non-empty startup draft is preserved after connect until Discard opens selected thread", async () => {
  const app = await open("./ParityLoop2Probe.tsx", { ...desktop, storage: { scene: "seeded", scenario: "cold" } });
  await app.waitFor("id:workspace.startupDraft");
  await app.type("id:workspace.startupDraft", "keep my startup draft");
  await app.press("id:probe.release");
  await app.waitFor("Discard");
  expect(app.count("id:workspace.connecting")).toBe(1);
  expect(app.value("id:workspace.startupDraft")).toBe("keep my startup draft");
  await app.press("Nightly benchmark run #101");
  expect(app.count("id:workspace.connecting")).toBe(1);
  expect(app.value("id:workspace.startupDraft")).toBe("keep my startup draft");
  await app.press("Discard");
  await app.waitFor("id:workspace.connecting", { state: "gone" });
  await app.waitFor("Loaded thread thread-task-101");
});

test("Cold-start IME composition pins startup draft while composing and unpins when cancelled empty", async () => {
  const app = await open("./ParityLoop2Probe.tsx", { ...desktop, storage: { scene: "seeded", scenario: "cold" } });
  await app.waitFor("id:workspace.startupDraft");
  await app.compose("id:workspace.startupDraft", "ni");
  await app.press("id:probe.release");
  await app.waitFor("Discard");
  expect(app.count("id:workspace.connecting")).toBe(1);
  expect(app.accessibility("id:workspace.startDraft")?.disabled).toBe(true);
  await app.compose("id:workspace.startupDraft", "");
  await app.waitFor("id:workspace.connecting", { state: "gone" });
  await app.waitFor("Loaded thread thread-main");
});

test("Cold-start IME composition resets across disconnect and reconnect so historical threads open cleanly", async () => {
  const app = await open("./ParityLoop2Probe.tsx", { ...desktop, storage: { scene: "seeded", scenario: "cold" } });
  await app.waitFor("id:workspace.startupDraft");
  await app.compose("id:workspace.startupDraft", "ni");
  await app.press("id:probe.release");
  await app.waitFor("Discard");
  await app.press("id:probe.disconnect");
  await app.waitFor("id:connection.reconnect");
  await app.press("id:connection.reconnect");
  await app.press("id:probe.release");
  await app.waitFor("id:workspace.connecting", { state: "gone" });
  await app.waitFor("Loaded thread thread-main");
  await app.press("Nightly benchmark run #101");
  await app.waitFor("Loaded thread thread-task-101");
});

test("Active startup IME composition blocks sidebar new conversation from opening an empty draft", async () => {
  const app = await open("./ParityLoop2Probe.tsx", { ...desktop, storage: { scene: "seeded", scenario: "cold" } });
  await app.waitFor("id:workspace.startupDraft");
  await app.compose("id:workspace.startupDraft", "ni");
  await app.press("id:probe.release");
  await app.waitFor("Discard");
  await app.press("id:sidebar.newConversation");
  expect(app.count("id:draft.composer.input")).toBe(0);
  expect(app.count("id:workspace.connecting")).toBe(1);
  await app.press("id:sidebar.projectNew/proj-areal");
  expect(app.count("id:draft.composer.input")).toBe(0);
  expect(app.count("id:workspace.connecting")).toBe(1);
});

test("Cold-start whitespace startup draft is preserved after connect while truly empty input clears", async () => {
  const app = await open("./ParityLoop2Probe.tsx", { ...desktop, storage: { scene: "seeded", scenario: "cold" } });
  await app.waitFor("id:workspace.startupDraft");
  await app.type("id:workspace.startupDraft", "   ");
  expect(app.value("id:workspace.startupDraft")).toBe("   ");
  await app.press("id:probe.release");
  await app.waitFor("Discard");
  expect(app.count("id:workspace.connecting")).toBe(1);
  expect(app.value("id:workspace.startupDraft")).toBe("   ");
  await app.clear("id:workspace.startupDraft");
  await app.waitFor("id:workspace.connecting", { state: "gone" });
  await app.waitFor("Loaded thread thread-main");
});

test("History goes back and forward from an empty workbench via Tasks", async () => {
  const app = await emptyApp("send");
  await app.press("id:surface.tasks");
  await app.waitFor("id:native.tasks.root");
  await app.press("id:sidebar.nav.back");
  await app.waitFor("id:projectless.composer.input");
  await app.press("id:sidebar.nav.forward");
  await app.waitFor("id:native.tasks.root");
  await app.press("New conversation");
  await app.waitFor("id:projectless.composer.input");
});

test("Projectless last accepted model uses both provider and model IDs", async () => {
  const app = await emptyApp("duplicateModel");
  expect(app.texts()).toContain("Provider two");
  expect(app.texts()).not.toContain("Provider one");
  expect(app.count("id:projectless.catalog.notice")).toBe(0);
  expect(app.count("id:projectless.modelLabel")).toBe(1);
});

test("Projectless model, permission and upload survive navigation and reach the submitted turn", async () => {
  const app = await emptyApp("attachment");
  await app.press("id:projectless.modelLabel");
  await app.press("id:projectless.model.anthropic.claude-opus-4-6");
  await app.press("id:projectless.permission");
  await app.press("id:projectless.permission.ask");
  await app.press("id:projectless.attach");
  await app.waitFor("id:projectless.file.0");
  await app.press("id:surface.tasks");
  await app.waitFor("id:native.tasks.root");
  await app.press("New conversation");
  await app.waitFor("id:projectless.file.0");
  await firstSend(app);
  await app.waitFor("First turn received");
  expect(logOf(app)).toContain("session.create:anthropic:claude-opus-4-6:ask,attachment.upload,session.send:[  first message  ],attachment:notes.txt");
});

import { expect, open, test } from "nsh/test";
import {
  computeContextRingArcs,
  drawContextRing,
  type ContextRingDrawContext,
  type UsageViewState,
} from "../features/chat/ComposerControls";
import {
  NATIVE_SETTINGS_PAGE_IDS,
  NATIVE_SETTINGS_WINDOW_ID,
  NATIVE_SETTINGS_WINDOW_MIN_SIZE,
  NATIVE_SETTINGS_WINDOW_TITLE_BAR,
  SETTINGS_PAGE_ICONS,
  SETTINGS_TITLEBAR_SAFE_HEIGHT,
} from "../features/settings";

const desktop = { platform: "macos" as const, width: 1280, height: 900 };

const ANCHOR_ICON_NAMES = new Set([
  "Settings",
  "Sun",
  "Gauge",
  "Plug",
  "Camera",
  "AppWindow",
  "GitFork",
  "Anchor",
  "Cpu",
  "Terminal",
  "Server",
  "Database",
  "Smartphone",
  "Activity",
]);

test("all 14 settings pages have unique, valid ANCHORS-aligned navigation icons", () => {
  expect(NATIVE_SETTINGS_PAGE_IDS.length).toBe(14);
  const names = NATIVE_SETTINGS_PAGE_IDS.map((id) => SETTINGS_PAGE_ICONS[id].name);
  const icons = NATIVE_SETTINGS_PAGE_IDS.map((id) => SETTINGS_PAGE_ICONS[id].icon);

  expect(new Set(names).size).toBe(14);
  expect(new Set(icons).size).toBe(14);
  for (const id of NATIVE_SETTINGS_PAGE_IDS) {
    const entry = SETTINGS_PAGE_ICONS[id];
    expect(ANCHOR_ICON_NAMES.has(entry.name)).toBe(true);
    expect(entry.icon.startsWith("data:image/svg+xml,")).toBe(true);
  }
});

test("settings header, scroll viewport, and sidebar search strictly clear the macOS titlebar safe height", async () => {
  const app = await open("./visual/ProdSettingsModelsApp.tsx", desktop);
  await app.waitFor("id:settings.shell.header");
  await app.waitFor("id:settings.shell.body.titlebar");
  await app.waitFor("id:settings.shell.nav.titlebar");
  await app.waitFor("id:settings.shell.nav.title");
  await app.waitFor("id:settings.shell.body.scroll");

  const navBar = app.layout("id:settings.shell.nav.titlebar")!;
  const bodyBar = app.layout("id:settings.shell.body.titlebar")!;
  const header = app.layout("id:settings.shell.header")!;
  const search = app.layout("id:settings.shell.nav.title")!;
  const scroll = app.layout("id:settings.shell.body.scroll")!;

  expect(navBar.height).toBeGreaterThanOrEqual(SETTINGS_TITLEBAR_SAFE_HEIGHT);
  expect(bodyBar.height).toBeGreaterThanOrEqual(SETTINGS_TITLEBAR_SAFE_HEIGHT);
  expect(header.y).toBeGreaterThanOrEqual(SETTINGS_TITLEBAR_SAFE_HEIGHT);
  expect(search.y).toBeGreaterThanOrEqual(SETTINGS_TITLEBAR_SAFE_HEIGHT);
  expect(scroll.y).toBeGreaterThanOrEqual(SETTINGS_TITLEBAR_SAFE_HEIGHT);
});

test("compact anchored model & effort popovers float without shifting transcript and Context uses a circular ring", async () => {
  const app = await open("./ComposerUIProbe.tsx", {
    platform: "macos",
    width: 1120,
    height: 860,
  });

  await app.waitFor("id:composer.modelMenu");
  await app.waitFor("id:composer.effortMenu");
  await app.waitFor("id:composer.contextRing");
  await app.waitFor("id:chat.list");
  await app.waitFor("id:composer.card");

  const listBefore = app.layout("id:chat.list")!;
  const cardBefore = app.layout("id:composer.card")!;
  const modelBtn = app.layout("id:composer.modelMenu")!;
  const effortBtn = app.layout("id:composer.effortMenu")!;
  const ring = app.layout("id:composer.contextRing")!;

  // Context 圆形进度环保持正方形几何尺寸，且清晰可见
  expect(ring.width).toBeGreaterThanOrEqual(16);
  expect(ring.width).toBe(ring.height);

  // 独立推理强度触发器位于模型触发器右侧
  expect(effortBtn.x).toBeGreaterThanOrEqual(modelBtn.x + modelBtn.width - 1);

  // 打开模型弹层：紧凑宽度、紧贴输入卡上方，不挤压聊天流或输入框、清晰显示选中勾选态
  await app.press("id:composer.modelMenu");
  await app.waitFor("id:composer.modelPopover");
  await app.waitFor("id:composer.modelSelected.openai.gpt-5.4");

  const popover = app.layout("id:composer.modelPopover")!;
  const listAfterModel = app.layout("id:chat.list")!;
  const cardAfterModel = app.layout("id:composer.card")!;

  expect(popover.width).toBeGreaterThanOrEqual(300);
  expect(popover.width).toBeLessThanOrEqual(380);
  expect(popover.width).toBeLessThan(cardBefore.width);
  expect(popover.y + popover.height).toBeLessThanOrEqual(cardBefore.y);
  expect(Math.abs(cardBefore.y - (popover.y + popover.height) - 8)).toBeLessThanOrEqual(1);
  expect(Math.abs(popover.x + popover.width - (cardBefore.x + cardBefore.width))).toBeLessThanOrEqual(1);
  expect(app.accessibility("id:composer.provider.openai")?.selected).toBe(true);
  expect(app.accessibility("id:composer.provider.anthropic")?.selected).toBe(false);
  const first = app.layout("id:composer.modelGroup.openai")!;
  const last = app.layout("id:composer.modelGroup.anthropic")!;
  expect(app.count("id:composer.modelColumnDivider")).toBe(1);
  const divider = app.layout("id:composer.modelColumnDivider")!;
  expect(divider.y).toBe(first.y);
  expect(divider.y + divider.height).toBe(last.y + last.height);
  expect(divider.width).toBeLessThanOrEqual(1);
  const provider = app.layout("id:composer.provider.openai")!;
  const model = app.layout("id:composer.modelOption.openai.gpt-5.4")!;
  expect(divider.x - provider.x - provider.width).toBeGreaterThanOrEqual(6);
  expect(model.x - divider.x - divider.width).toBeGreaterThanOrEqual(6);
  expect(listAfterModel.y).toBe(listBefore.y);
  expect(listAfterModel.height).toBe(listBefore.height);
  expect(cardAfterModel.y).toBe(cardBefore.y);
  expect(app.count("id:composer.sendShortcutGroup")).toBe(0);

  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:composer.modelPopover") === 0);

  // 点击独立推理强度选择器 -> Alma 垂直选项列表一键切换为 High，且同样不挤压聊天流
  await app.press("id:composer.effortMenu");
  await app.waitFor("id:composer.effortPopover");
  const listAfterEffort = app.layout("id:chat.list")!;
  expect(listAfterEffort.height).toBe(listBefore.height);
  expect(app.count("id:composer.effortOption.high")).toBe(1);
  expect(app.count("id:composer.effortOption.default")).toBe(1);
  expect(app.texts("id:composer.effortPopover").join("")).toContain("Reasoning");

  await app.press("id:composer.effortOption.high");
  await app.waitUntil(() => app.count("id:composer.effortPopover") === 0);
  await app.waitUntil(() => app.accessibility("id:composer.effortMenu")?.name.includes("High") === true);

  // 权限触发器采用紧凑图标按钮（28×28），弹层无常驻免责声明与冗余关闭按钮
  const permBtn = app.layout("id:composer.permissionMenu")!;
  expect(permBtn.width).toBeLessThanOrEqual(32);
  expect(permBtn.height).toBeLessThanOrEqual(32);
  await app.press("id:composer.permissionMenu");
  await app.waitFor("id:composer.permissionPopover");
  const permPopover = app.layout("id:composer.permissionPopover")!;
  expect(permPopover.width).toBeLessThanOrEqual(260);
  expect(app.texts("id:composer.permissionPopover").join("")).toContain("Permission mode");
  expect(app.count("id:composer.permissionLimits")).toBe(0);
  expect(app.count("id:composer.permissionPopover.close")).toBe(0);
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:composer.permissionPopover") === 0);
});

test("Fast belongs to the effort picker and preserves the selected effort across tier changes", async () => {
  const app = await open("./ComposerUIProbe.tsx", desktop);
  await app.waitFor("id:composer.modelMenu");
  await app.press("id:composer.modelMenu");
  await app.waitFor("id:composer.modelSelected.openai.gpt-5.4");
  expect(app.texts("id:composer.modelPopover").join("").includes("Fast")).toBe(false);
  expect(app.count("id:composer.effortGroup")).toBe(0);
  expect(app.count("id:composer.fastSwitch")).toBe(0);
  await app.keyboard.press("escape");
  await app.press("id:composer.effortMenu");
  await app.waitFor("id:composer.effortPopover");
  expect(app.texts("id:composer.effortPopover").join("")).toContain("GPT-5.4 · OpenAI");
  expect(app.accessibility("id:composer.fastSwitch")?.selected).toBe(false);
  await app.press("id:composer.fastSwitch");
  await app.waitUntil(() => app.accessibility("id:composer.effortMenu")?.name.includes("Fast · Medium") === true);
  expect(app.accessibility("id:composer.fastSwitch")?.selected).toBe(true);
  expect(app.texts("id:composer.modelMenu").join("").includes("Fast")).toBe(false);
  await app.press("id:composer.fastSwitch");
  await app.waitUntil(() => app.accessibility("id:composer.fastSwitch")?.selected === false);
  expect(app.accessibility("id:composer.effortMenu")?.name).toContain("Medium");
  expect(app.accessibility("id:composer.effortMenu")?.name.includes("Fast")).toBe(false);
});

test("Models settings separates utility, primary, and isolated Danger Zone actions with consistent Disabled state", async () => {
  const app = await open("./visual/ProdSettingsModelsApp.tsx", desktop);
  await app.waitFor("id:settings.models.provider.openai");
  await app.press("id:settings.models.provider.openai");
  await app.waitFor("id:settings.models.connectionSummary");
  await app.press("id:settings.models.configure");
  await app.waitFor("id:settings.models.editorActions");
  await app.press("id:settings.models.advancedToggle");
  await app.waitFor("id:settings.models.dangerZone");
  await app.waitFor("id:settings.models.deleteProvider");

  const probe = app.layout("id:settings.models.probe")!;
  const discover = app.layout("id:settings.models.discover")!;
  const save = app.layout("id:settings.models.saveProvider")!;
  const actions = app.layout("id:settings.models.editorActions")!;
  const dangerZone = app.layout("id:settings.models.dangerZone")!;
  const delBtn = app.layout("id:settings.models.deleteProvider")!;

  // 工具按钮在左、保存按钮在右；破坏性删除隔离至 Advanced 危险区（与常规操作分离）
  expect(probe.x).toBeLessThan(save.x);
  expect(discover.x).toBeLessThan(save.x);
  expect(dangerZone.y + dangerZone.height).toBeLessThan(actions.y);
  expect(delBtn.y + delBtn.height).toBeLessThan(actions.y);

  // 切换到 Off 供应商：自动展开连接编辑器与 Advanced，表单输入、连接测试、发现模型与未修改的 Save 均保持一致禁用态，
  // 启用开关与独立删除按钮仍可操作，且状态仅显示一次 Off（无 4x Disabled 噪声）
  await app.press("id:settings.models.provider.local-ollama");
  await app.waitFor("id:settings.models.editor.enabled");
  expect(app.texts("id:settings.models.status.local-ollama")).toEqual(["Off"]);
  expect(app.texts().filter((t) => t === "Disabled").length).toBe(0);

  expect(app.accessibility("id:settings.models.editor.name")?.disabled).toBe(true);
  expect(app.accessibility("id:settings.models.editor.baseUrl")?.disabled).toBe(true);
  expect(app.accessibility("id:settings.models.probe")?.disabled).toBe(true);
  expect(app.accessibility("id:settings.models.discover")?.disabled).toBe(true);
  expect(app.accessibility("id:settings.models.saveProvider")?.disabled).toBe(true);
  expect(app.accessibility("id:settings.models.editor.enabled")?.disabled).toBe(false);
  expect(app.accessibility("id:settings.models.deleteProvider")?.disabled).toBe(false);
});

test("editable user message exposes discoverable action bar and multi-turn rail stays interactive", async () => {
  const app = await open("./ComposerUIProbe.tsx", {
    platform: "macos",
    width: 1120,
    height: 860,
  });
  // 静止时保留操作区布局，悬停消息后显示编辑与复制。
  await app.waitFor("id:composer.planApprove.exit");
  await app.press("id:composer.planApprove.exit");
  await app.waitFor("id:chat.user.actions.u-c-1");
  await app.waitFor("id:chat.edit.trigger.u-c-1");
  const actionRow = app.layout("id:chat.user.actions.u-c-1")!;
  expect(actionRow.width).toBeGreaterThan(0);
  expect(actionRow.height).toBeGreaterThan(0);
  expect(app.viewStyle("id:chat.user.actions.u-c-1")?.effectiveOpacity).toBe(0);
  await app.hover("id:chat.user.bubble.u-c-1");
  await app.waitUntil(() => app.viewStyle("id:chat.user.actions.u-c-1")?.effectiveOpacity === 1);
  expect(app.layout("id:chat.user.actions.u-c-1")!.y).toBe(actionRow.y);
  await app.hover("id:probe.mode.busy");
  await app.waitUntil(() => app.viewStyle("id:chat.user.actions.u-c-1")?.effectiveOpacity === 0);
  // 单轮会话保持极简，不显示轮次导轨
  expect(app.count("id:chat.rail")).toBe(0);

  await app.press("id:probe.mode.busy");
  await app.waitFor("id:chat.turn/turn-c-running/a-c-2");
  expect(app.count("id:chat.rail")).toBe(0);
  await app.press("id:probe.mode.empty");
  await app.waitFor("id:chat.rail.item.turn-c-4");
  const dot = app.layout("id:chat.rail.dot.turn-c-1")!;
  expect(dot.width).toBe(dot.height);
  const railRect = app.layout("id:chat.rail")!;
  expect(railRect.width).toBeGreaterThan(100);
  expect(railRect.height).toBeGreaterThan(200);
});

test("computeContextRingArcs draws honest proportional arcs with zero fabricated placeholders or overlap", () => {
  const start = -Math.PI / 2;
  const full = Math.PI * 2;
  const readyState = (used: number, reserve: number, win: number): UsageViewState => ({
    kind: "ready",
    value: { kind: "ready", used, reserve, window: win, parts: [] },
  });

  // idle / loading / error / unavailable / unlimited / 0% 均只绘制底环轨道，绝无虚构弧
  expect(computeContextRingArcs({ kind: "idle" })).toEqual({ primary: null, reserve: null });
  expect(computeContextRingArcs({ kind: "loading" })).toEqual({ primary: null, reserve: null });
  expect(computeContextRingArcs({ kind: "error", error: new Error("boom") })).toEqual({
    primary: null,
    reserve: null,
  });
  expect(
    computeContextRingArcs({
      kind: "ready",
      value: {
        kind: "unavailable",
        reason: "awaitingRequest",
        basis: {
          provider: "openai",
          model: "gpt-5.4",
          configurationRevision: 1,
          defaultModelRevision: null,
          turnId: "t1",
        },
        budget: null,
      },
    }),
  ).toEqual({ primary: null, reserve: null });
  expect(computeContextRingArcs(readyState(12_000, 4_000, 0))).toEqual({
    primary: null,
    reserve: null,
  });
  expect(computeContextRingArcs(readyState(0, 10_000, 100_000))).toEqual({
    primary: null,
    reserve: null,
  });

  // 0 / 200k 保持空轨道；小占比（21.5k / 1M = 2.15%）视觉主弧下限 5% 可见，warning 仍按精确占比计算，预留弧严格接在主弧实际终点后、零重叠
  expect(computeContextRingArcs(readyState(0, 10_000, 200_000))).toEqual({
    primary: null,
    reserve: null,
  });
  const low = computeContextRingArcs(readyState(21_500, 100_000, 1_000_000));
  expect(low.primary).not.toBeNull();
  expect(low.reserve).not.toBeNull();
  expect(low.primary!.fraction).toBeGreaterThanOrEqual(0.05);
  expect(low.primary!.fraction).toBeCloseTo(0.05, 6);
  expect(low.primary!.startAngle).toBeCloseTo(start, 6);
  expect(low.primary!.endAngle).toBeCloseTo(start + 0.05 * full, 6);
  expect(low.primary!.warning).toBe(false);
  expect(low.reserve!.fraction).toBeCloseTo(0.1, 6);
  expect(low.reserve!.startAngle).toBeCloseTo(low.primary!.endAngle, 6);
  expect(low.reserve!.endAngle).toBeCloseTo(low.primary!.endAngle + 0.1 * full, 6);

  // 50% + 15% reserved
  const mid = computeContextRingArcs(readyState(50_000, 15_000, 100_000));
  expect(mid.primary!.fraction).toBeCloseTo(0.5, 6);
  expect(mid.primary!.warning).toBe(false);
  expect(mid.reserve!.fraction).toBeCloseTo(0.15, 6);
  expect(mid.reserve!.startAngle).toBeCloseTo(mid.primary!.endAngle, 6);

  // 90% + 25% reserved：总弧夹紧至 1.0，触发 warning
  const clamped = computeContextRingArcs(readyState(90_000, 25_000, 100_000));
  expect(clamped.primary!.fraction).toBeCloseTo(0.9, 6);
  expect(clamped.primary!.warning).toBe(true);
  expect(clamped.reserve!.fraction).toBeCloseTo(0.1, 6);
  expect(clamped.reserve!.startAngle).toBeCloseTo(clamped.primary!.endAngle, 6);
  expect(clamped.reserve!.endAngle).toBeCloseTo(start + full, 6);

  // >100% 夹紧至 1.0，不溢画预留弧
  const over = computeContextRingArcs(readyState(125_000, 20_000, 100_000));
  expect(over.primary!.fraction).toBe(1);
  expect(over.primary!.warning).toBe(true);
  expect(over.reserve).toBeNull();

  // 98% + 2% reserved 实际描边：所有弧段均使用 lineCap = "butt"，端帽零溢出覆盖预留弧
  const strokes: Array<{ lineCap: string; startAngle: number; endAngle: number }> = [];
  let lastArc: { startAngle: number; endAngle: number } | null = null;
  const mockCx: ContextRingDrawContext = {
    lineWidth: 1,
    lineCap: "round",
    globalAlpha: 1,
    strokeStyle: "",
    clearRect() {},
    save() {},
    restore() {},
    beginPath() {
      lastArc = null;
    },
    arc(_x, _y, _r, startAngle, endAngle) {
      lastArc = { startAngle: Number(startAngle), endAngle: Number(endAngle) };
    },
    stroke() {
      if (lastArc) {
        strokes.push({
          lineCap: mockCx.lineCap,
          startAngle: lastArc.startAngle,
          endAngle: lastArc.endAngle,
        });
      }
    },
  };
  drawContextRing(mockCx, { width: 18, height: 18 }, "light", readyState(98_000, 2_000, 100_000));
  expect(strokes.length).toBe(3);
  for (const s of strokes) {
    expect(s.lineCap).toBe("butt");
  }
  expect(strokes[1].startAngle).toBeCloseTo(strokes[2].endAngle, 6);
});

test("mode menu floats without shifting transcript, dismisses on Escape and outside click, and stays mutually exclusive across Chat and Draft", async () => {
  const app = await open("./ComposerUIProbe.tsx", {
    platform: "macos",
    width: 1120,
    height: 860,
  });

  // 退出初始 Plan 模式进入普通空闲态
  await app.waitFor("id:composer.mode.planExit");
  await app.press("id:composer.mode.planExit");
  await app.waitUntil(() => app.count("id:composer.mode.planExit") === 0);

  const listBefore = app.layout("id:chat.list")!;
  await app.press("id:composer.modeMenu");
  await app.waitFor("id:composer.modePopover");
  const listAfter = app.layout("id:chat.list")!;
  expect(listAfter.y).toBe(listBefore.y);
  expect(listAfter.height).toBe(listBefore.height);
  expect(app.count("id:composer.modePopover.close")).toBe(0);
  expect(app.layout("id:composer.modePopover")!.width).toBeLessThanOrEqual(304);

  // Escape 关闭模式菜单
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:composer.modePopover") === 0);

  // 点击外部正文区域关闭模式菜单
  await app.press("id:composer.modeMenu");
  await app.waitFor("id:composer.modePopover");
  await app.press("id:chat.fork.trigger.turn-c-1");
  await app.waitUntil(() => app.count("id:composer.modePopover") === 0);

  // 与模型弹层互斥
  await app.press("id:composer.modeMenu");
  await app.waitFor("id:composer.modePopover");
  await app.press("id:composer.modelMenu");
  await app.waitFor("id:composer.modelPopover");
  expect(app.count("id:composer.modePopover")).toBe(0);
  await app.keyboard.press("escape");

  // DraftComposerView 同样支持模式菜单激活、Escape 关闭与外点关闭
  await app.press("id:probe.mode.draftUnknown");
  await app.waitFor("id:draft.composer.view");
  await app.press("id:composer.modeMenu");
  await app.waitFor("id:composer.modePopover");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:composer.modePopover") === 0);

  await app.press("id:composer.modeMenu");
  await app.waitFor("id:composer.modePopover");
  await app.press("id:composer.mode.goalToggle");
  await app.waitUntil(() => app.count("id:composer.modePopover") === 0);
  await app.waitFor("id:composer.mode.goalExit");
  await app.press("id:composer.mode.goalExit");
  await app.waitUntil(() => app.count("id:composer.mode.goalExit") === 0);
});

test("production NativeSettingsWindow enforces hidden titleBar safe-area props and layout across page switches", async () => {
  expect(NATIVE_SETTINGS_WINDOW_TITLE_BAR).toEqual({
    style: "hidden",
    height: 46,
    controlsOffset: { x: 14, y: 15 },
  });
  expect(NATIVE_SETTINGS_WINDOW_TITLE_BAR.height).toBe(SETTINGS_TITLEBAR_SAFE_HEIGHT);
  expect(NATIVE_SETTINGS_WINDOW_MIN_SIZE).toEqual({ width: 780, height: 560 });

  const app = await open("./visual/ProdNativeTasksApp.tsx", desktop);
  await app.waitFor("id:surface.settings");
  await app.press("id:surface.settings");
  await app.waitUntil(() => app.windowIds().includes(NATIVE_SETTINGS_WINDOW_ID));

  const winState = app.window(NATIVE_SETTINGS_WINDOW_ID).state();
  expect(winState).not.toBeNull();
  expect(winState!.contentBounds.size.width).toBeGreaterThanOrEqual(
    NATIVE_SETTINGS_WINDOW_MIN_SIZE.width,
  );
  expect(winState!.contentBounds.size.height).toBeGreaterThanOrEqual(
    NATIVE_SETTINGS_WINDOW_MIN_SIZE.height,
  );

  for (const pageId of ["general", "models", "plugins"] as const) {
    await app.press(`id:settings.nav.${pageId}`);
    await app.waitFor(`id:settings.page.${pageId}`);
    const navBar = app.layout("id:settings.shell.nav.titlebar")!;
    const bodyBar = app.layout("id:settings.shell.body.titlebar")!;
    const header = app.layout("id:settings.shell.header")!;
    const search = app.layout("id:settings.shell.nav.title")!;
    const scroll = app.layout("id:settings.shell.body.scroll")!;
    expect(navBar.height).toBeGreaterThanOrEqual(SETTINGS_TITLEBAR_SAFE_HEIGHT);
    expect(bodyBar.height).toBeGreaterThanOrEqual(SETTINGS_TITLEBAR_SAFE_HEIGHT);
    expect(header.y).toBeGreaterThanOrEqual(SETTINGS_TITLEBAR_SAFE_HEIGHT);
    expect(search.y).toBeGreaterThanOrEqual(SETTINGS_TITLEBAR_SAFE_HEIGHT);
    expect(scroll.y).toBeGreaterThanOrEqual(SETTINGS_TITLEBAR_SAFE_HEIGHT);
  }
});

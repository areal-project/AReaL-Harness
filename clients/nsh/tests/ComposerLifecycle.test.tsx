import { expect, open, test } from "nsh/test";

const desktop = { platform: "macos" as const, width: 1120, height: 860 };
const probe = () => open("./ComposerLifecycleProbe.tsx", desktop);
const meter = "id:composer.contextMeter";
const panel = "id:composer.contextPopover";

test("context reads on first snapshot and turn completion without opening the meter", async () => {
  const app = await probe();
  await app.waitFor("id:composer.effortMenu");
  expect(app.texts()).toContain("reads:1");
  expect(app.accessibility(meter)?.name).toContain("42%");
  await app.press("id:unlimited");
  await app.press("id:finish");
  await app.waitUntil(() => app.count("id:composer.interrupt") === 0);
  await app.waitUntil(() => app.accessibility(meter)?.name.includes("∞") === true);
  expect(app.texts()).toContain("opens:1");
  expect(app.texts()).toContain("reads:2");
  expect(app.count(panel)).toBe(0);
});

test("new model revision supersedes an outstanding context read and closes lost effort capability", async () => {
  const app = await probe();
  await app.waitFor("id:composer.effortMenu");
  await app.press("id:hold");
  await app.press("id:composer.effortMenu");
  await app.waitFor("id:composer.effortPopover");
  await app.keyboard.press("mod+1");
  await app.waitUntil(() => app.count("id:composer.effortPopover") === 0);
  expect(app.texts()).toContain("opens:1");
  expect(app.texts()).toContain("reads:2");
  expect(app.accessibility(meter)?.name.includes("42%")).toBe(false);
  await app.press("id:unlimited");
  await app.press("id:restore");
  await app.waitUntil(() => app.accessibility(meter)?.name.includes("∞") === true);
  await app.press("id:release");
  expect(app.count("id:composer.effortPopover")).toBe(0);
  expect(app.accessibility(meter)?.name).toContain("∞");
  expect(app.texts()).toContain("reads:3");
});

test("a Fast usage refresh between pointer down and up preserves the context press", async () => {
  const app = await probe();
  await app.waitFor("id:composer.effortMenu");
  await app.press("id:hold");
  await app.press("id:composer.effortMenu");
  await app.press("id:composer.fastSwitch");
  await app.waitUntil(() => app.accessibility("id:composer.fastSwitch")?.selected === true);
  expect(app.texts()).toContain("reads:2");
  expect(app.accessibility(meter)?.name).toContain("…");
  // 用键盘放行回执，避免第二次指针操作干扰正在按下的用量按钮。
  await app.dragAndHold(meter, { x: 0, y: 0 });
  await app.keyboard.press("mod+3");
  await app.waitUntil(() => app.accessibility(meter)?.name.includes("42%") === true);
  await app.drop();
  await app.waitFor(panel);
  expect(app.count("id:composer.effortPopover")).toBe(0);
  expect(app.texts()).toContain("reads:3");
  await app.waitFor("id:composer.context.ready");
});

test("sequence gap rebinds owner, closes menus and ignores previous subscription usage", async () => {
  const app = await probe();
  await app.waitFor("id:composer.effortMenu");
  await app.press("id:hold");
  await app.press(meter);
  await app.waitFor(panel);
  await app.keyboard.press("mod+2");
  await app.waitUntil(() => app.accessibility(meter)?.name.includes("∞") === true);
  expect(app.count(panel)).toBe(0);
  expect(app.texts()).toContain("opens:2");
  await app.press("id:release");
  expect(app.accessibility(meter)?.name).toContain("∞");
});

test("context closes by transcript click, trigger, Escape and switching to model menu", async () => {
  const app = await probe();
  await app.waitFor(meter);
  for (const close of ["id:chat.fork.trigger.turn-c-1", meter, "escape", "id:composer.modelMenu"]) {
    await app.press(meter);
    await app.waitFor(panel);
    if (close === "escape") await app.keyboard.press("escape");
    else await app.press(close);
    expect(app.count(panel)).toBe(0);
  }
  await app.waitFor("id:composer.modelPopover");
});

test("context mismatch has localized summary and opt-in technical details", async () => {
  const app = await probe();
  await app.waitFor(meter);
  await app.press("id:wrong");
  await app.press(meter);
  await app.waitFor("id:composer.context.error");
  expect(app.texts()).toContain("上下文已变化，请刷新后重试。");
  expect(app.texts().includes("Context changed")).toBe(false);
  await app.press("id:composer.context.error.details");
  expect(app.texts()).toContain("Context changed");
});

test("effort configuration revision refreshes context for the same model", async () => {
  const app = await open("./ComposerUIProbe.tsx", desktop);
  await app.waitFor("id:composer.effortMenu");
  await app.press("id:probe.usage.ready");
  await app.press("id:composer.effortMenu");
  await app.drag("id:composer.effortSlider >> role:adjustable", { x: 50 });
  await app.waitUntil(() => app.accessibility(meter)?.name.includes("42%") === true);
  expect(app.count(panel)).toBe(0);
});

test("late initial inspection cannot roll back an acknowledged model configuration", async () => {
  const app = await probe();
  await app.waitFor("id:composer.effortMenu");
  await app.press("id:finish");
  await app.waitUntil(() => app.count("id:composer.interrupt") === 0);
  await app.press("id:composer.effortMenu");
  await app.drag("id:composer.effortSlider >> role:adjustable", { x: 50 });
  await app.waitUntil(() => app.accessibility("id:composer.effortMenu")?.name.includes("High") === true);
  await app.press("id:inspect");
  expect(app.accessibility("id:composer.effortMenu")?.name).toContain("High");
  expect(app.texts()).toContain("reads:3");
});

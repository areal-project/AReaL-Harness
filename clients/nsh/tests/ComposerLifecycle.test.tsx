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
  expect(app.enabled("id:composer.effortMenu")).toBe(false);
  await app.press("id:finish");
  await app.waitUntil(() => app.enabled("id:composer.effortMenu"));
  await app.press("id:hold");
  await app.press("id:composer.effortMenu");
  await app.waitFor("id:composer.effortPopover");
  await app.keyboard.press("mod+1");
  await app.waitUntil(() => app.count("id:composer.effortPopover") === 0);
  expect(app.texts()).toContain("opens:1");
  expect(app.texts()).toContain("reads:3");
  expect(app.accessibility(meter)?.name.includes("42%")).toBe(false);
  await app.press("id:unlimited");
  await app.press("id:restore");
  await app.waitUntil(() => app.accessibility(meter)?.name.includes("∞") === true);
  await app.press("id:release");
  expect(app.count("id:composer.effortPopover")).toBe(0);
  expect(app.accessibility(meter)?.name).toContain("∞");
  expect(app.texts()).toContain("reads:4");
});

test("a Fast usage refresh between pointer down and up preserves the context press", async () => {
  const app = await probe();
  await app.waitFor("id:composer.effortMenu");
  expect(app.enabled("id:composer.effortMenu")).toBe(false);
  await app.press("id:finish");
  await app.waitUntil(() => app.enabled("id:composer.effortMenu"));
  await app.press("id:hold");
  await app.press("id:composer.effortMenu");
  await app.press("id:composer.fastSwitch");
  await app.waitUntil(() => app.accessibility("id:composer.fastSwitch")?.selected === true);
  expect(app.texts()).toContain("reads:3");
  expect(app.accessibility(meter)?.name).toContain("…");
  // 用键盘放行回执，避免第二次指针操作干扰正在按下的用量按钮。
  await app.dragAndHold(meter, { x: 0, y: 0 });
  await app.keyboard.press("mod+3");
  await app.waitUntil(() => app.accessibility(meter)?.name.includes("42%") === true);
  await app.drop();
  await app.waitFor(panel);
  expect(app.count("id:composer.effortPopover")).toBe(0);
  expect(app.texts()).toContain("reads:4");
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

test("Stop holds Send after the RPC until the exact turn is terminal", async () => {
  const app = await probe();
  await app.waitFor("id:composer.interrupt");
  await app.press("id:composer.interrupt");
  await app.waitFor("text:stop:turn-c-running");
  await app.type("id:composer.input", "retain me");
  expect(app.accessibility("id:composer.send")?.disabled).toBe(true);
  await app.keyboard.press("enter");
  expect(app.value("id:composer.input")).toBe("retain me");
  await app.press("id:finish");
  await app.waitUntil(() => app.accessibility("id:composer.send")?.disabled === false);
});

test("Continue uses the interrupted turn and revision only from the empty composer", async () => {
  const app = await probe();
  await app.waitFor("id:composer.interrupt");
  await app.press("id:paused");
  await app.waitFor("id:composer.continue");
  expect(app.count("label:Continue")).toBe(1);
  await app.type("id:composer.input", "next");
  expect(app.count("id:composer.continue")).toBe(0);
  await app.clear("id:composer.input");
  await app.press("id:composer.continue");
  await app.waitFor("text:continue:turn-c-running:3");
  expect(app.count("id:composer.submissionLock")).toBe(0);
  await app.press("id:composer.interrupt");
  await app.waitFor("text:stop:resumed");
});

test("Escape during an unprojected send stops only its accepted turn", async () => {
  const app = await open("./ChatSettingsProbe.tsx", desktop);
  await app.waitFor("id:composer.input");
  await app.type("id:composer.input", "first");
  await app.keyboard.press("enter");
  await app.waitFor("sends-1");
  expect(app.texts()).toContain("Thinking…");
  expect(app.texts().includes("Working…")).toBe(false);
  await app.keyboard.press("escape");
  await app.press("id:release.first");
  await app.waitFor("text:stop:turn-sent-1");
  expect(app.count("id:composer.send")).toBe(0);
  await app.type("id:composer.input", "next");
  expect(app.accessibility("id:composer.send")?.disabled).toBe(true);
});

for (const outcome of ["missing", "accepted", "stop", "retain"]) {
  test("creation timeout checks once per connection and keeps follow-ups on " + outcome, async () => {
    const app = await open("./CreationRecoveryProbe.tsx", desktop);
    const input = "id:draft.composer.input";
    await app.type(input, "first");
    await app.waitUntil(() => app.enabled("id:draft.composer.send"));
    await app.press("id:draft.composer.send");
    await app.type(input, "later");
    if (outcome === "stop") await app.press("id:draft.composer.stop");
    await app.press("id:timeout");
    await app.waitFor("requests/1/1");
    await app.waitFor("id:draft.phase.unknown");
    if (outcome === "stop") {
      expect(app.count("id:draft.dismissCreate")).toBe(0);
      await app.press("id:miss");
      await app.waitFor("requests/1/2");
      expect(app.count("id:draft.dismissCreate")).toBe(0);
    }
    if (outcome === "accepted" || outcome === "stop") {
      await app.press("id:accept");
      await app.waitFor("created/later");
      await app.waitFor(outcome === "stop" ? "requests/1/3" : "requests/1/2");
      if (outcome === "stop") await app.waitFor("created/original/new-core");
    } else {
      await app.press(outcome === "missing" ? "id:miss" : "id:draft.dismissCreate");
      await app.waitUntil(() => app.enabled("id:draft.composer.send"));
      expect(app.value(input)).toBe("first\n\nlater");
      if (outcome === "missing") {
        await app.waitFor("requests/1/2");
        await app.press("id:draft.dismissRestored");
        expect(app.count("id:draft.restored")).toBe(0);
      }
    }
  });
}

test("Stop during activation aborts the queued message before dispatch", async () => {
  const app = await open("./ComposerUIProbe.tsx", desktop);
  await app.press("id:probe.archive.catalog");
  await app.press("id:probe.mode.persisted");
  await app.waitFor("id:composer.modelMenu");
  await app.press("id:probe.activation");
  await app.press("id:probe.archive.quote");
  await app.press("id:chat.quote.toComposer");
  await app.type("id:composer.input", "do not send");
  await app.press("id:composer.send");
  await app.waitFor("text:activating");
  await app.press("id:composer.interrupt");
  await app.press("id:probe.activation");
  await app.waitUntil(() => app.count("id:composer.local.active") === 0);
  expect(app.texts()).toContain("activating | activated");
  expect(app.count("id:composer.local.failed")).toBe(1);
  expect(app.texts()).toContain("Message not sent. Review settings and send again.");
});

test("lost Stop unlocks Stop and Send only after a new connection confirms notFound", async () => {
  const app = await probe();
  await app.waitFor("id:composer.interrupt");
  await app.keyboard.press("mod+4");
  await app.press("id:composer.interrupt");
  await app.waitFor("id:composer.checkStop");
  await app.type("id:composer.input", "later");
  await app.press("id:composer.checkStop");
  await app.waitFor("text:missing:conn-comp-1:1");
  expect(app.enabled("id:composer.interrupt")).toBe(false);
  expect(app.enabled("id:composer.send")).toBe(false);
  await app.keyboard.press("mod+5");
  await app.press("id:composer.checkStop");
  await app.waitFor("text:missing:next:1");
  expect(app.enabled("id:composer.interrupt")).toBe(true);
  expect(app.enabled("id:composer.send")).toBe(true);
  expect(app.count("id:composer.checkStop")).toBe(0);
  await app.press("id:composer.interrupt");
  await app.waitFor("text:stop:turn-c-running");
});

test("transient Context changed error recovers automatically on next snapshot without manual retry", async () => {
  const app = await probe();
  await app.waitFor("id:composer.effortMenu");
  expect(app.enabled("id:composer.effortMenu")).toBe(false);
  await app.press("id:finish");
  await app.waitUntil(() => app.enabled("id:composer.effortMenu"));
  expect(app.accessibility(meter)?.name).toContain("42%");
  // Trigger a revision change whose usage read fails once with "Context changed"
  await app.press("id:failOnce");
  await app.press("id:composer.effortMenu");
  await app.press("id:composer.fastSwitch");
  await app.waitUntil(() => app.accessibility("id:composer.fastSwitch")?.selected === true);
  await app.waitUntil(() => app.texts().includes("reads:3"));
  // Wait for error state (no 42%)
  await app.waitUntil(() => !app.accessibility(meter)?.name.includes("42%"));
  // Next snapshot arrives — must auto-retry without clicking Retry or opening meter
  await app.press("id:finish");
  await app.waitUntil(() => app.texts().includes("reads:4"));
  await app.waitUntil(() => app.accessibility(meter)?.name.includes("42%") === true);
});

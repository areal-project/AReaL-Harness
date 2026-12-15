import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { createReadingFixture } from "./conversation-reading-fixture.mjs";
import {
  assertHoldingDriftContract,
  countStableScrollWrites,
  startReadingFrameProbe,
  stopReadingFrameProbe,
} from "./support/reading-frame-probe.mjs";

const require = createRequire(new URL("../app/package.json", import.meta.url));
const { chromium } = require("playwright-core");

async function launchBrowser() {
  return chromium.launch({
    headless: true,
    ...(process.env.AREAL_GUI_TEST_BROWSER
      ? { executablePath: process.env.AREAL_GUI_TEST_BROWSER }
      : { channel: "chrome" }),
  });
}

let fixture;
let browser;

before(async () => {
  fixture = await createReadingFixture({ pageCount: 25 });
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await fixture?.close();
});

async function control(fixture, operation) {
  const response = await fetch(new URL("/__reading/control", fixture.url), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ operation }),
  });
  if (!response.ok) {
    assert.fail(`fixture control(${operation}) failed: ${await response.text()}`);
  }
  return response.json();
}

async function waitFrames(page, count = 6) {
  await page.evaluate(async (n) => {
    await document.fonts.ready;
    for (let i = 0; i < n; i += 1) await new Promise(requestAnimationFrame);
  }, count);
}

async function openReadyPage(t, currentFixture, viewport = { width: 1100, height: 800 }) {
  currentFixture.reset({ pageCount: 25 });
  const context = await browser.newContext({ viewport, serviceWorkers: "block" });
  t.after(() => context.close());
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const origin = new URL(currentFixture.url).origin;
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  await page.goto(currentFixture.url);
  await page.getByText("Live output.", { exact: true }).waitFor();
  await page.waitForFunction(() => {
    const reader = document.querySelector(".messages");
    return (
      reader &&
      !reader.querySelector("[data-reading-pending]") &&
      reader.querySelectorAll('[data-side-item-id="answer-base"] .conversation-markdown p')
        .length >= 10 &&
      reader.scrollTop > 0 &&
      reader.scrollHeight - reader.clientHeight - reader.scrollTop <= 1
    );
  });
  await waitFrames(page, 6);
  return { page, errors };
}

/** 滚动到 `answer-base` 可识别段落进入 holding，并在 `scrollTop <= clientHeight` 处挂起首个历史分页请求。 */
async function enterHoldingWithHeldOlderPage(fixture, page) {
  const messages = page.locator(".messages");
  await messages.evaluate((reader) => {
    const item = reader.querySelector('[data-side-item-id="answer-base"]');
    const root = item.querySelector(".conversation-markdown");
    const container =
      root.children.length === 1 && root.children[0].tagName === "DIV" ? root.children[0] : root;
    const paragraph = container.children[4];
    reader.scrollTop +=
      paragraph.getBoundingClientRect().top - reader.getBoundingClientRect().top - 60;
  });
  await page.waitForFunction(
    () =>
      JSON.parse(sessionStorage.getItem("areal-gui:reading-views:v1") ?? "null")?.views?.[0]
        ?.position?.kind === "reading",
  );
  await waitFrames(page, 6);

  await control(fixture, "hold");
  const box = await messages.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -40);
  await page.waitForFunction(
    () =>
      Number(document.querySelector("[data-fixture-history-calls]")?.dataset.fixtureHistoryCalls) >=
      1,
  );
  await waitFrames(page, 6);
  await page.waitForTimeout(350);

  assert.deepEqual(fixture.snapshot().held, [{ cursor: "page:0" }]);
  const anchor = await page.evaluate(
    () =>
      JSON.parse(sessionStorage.getItem("areal-gui:reading-views:v1") ?? "null")?.views?.[0]
        ?.position?.anchor,
  );
  assert.ok(anchor?.itemId, "expected a persisted holding anchor before release");
  return anchor;
}

/** 使用共享探针安装逐帧逻辑锚点与全部滚动 API（scrollTop/scrollTo/scrollBy/scrollIntoView）监听。 */
async function startFrameProbe(page, anchor, olderItemId = "answer-0") {
  return startReadingFrameProbe(page, { anchor, olderItemId });
}

async function stopFrameProbe(page) {
  return stopReadingFrameProbe(page);
}

test("P0-A (delta -> release): tail streaming while older history is held preserves holding anchor within 2px", async (t) => {
  const { page, errors } = await openReadyPage(t, fixture);
  const anchor = await enterHoldingWithHeldOlderPage(fixture, page);
  await startFrameProbe(page, anchor);

  // 先发射多条尾部流式增量使尾部正文实际换行撑高，再放行挂起的历史页。
  for (let i = 0; i < 25; i += 1) await control(fixture, "delta");
  await waitFrames(page, 4);
  await control(fixture, "release");

  await page.locator('[data-side-item-id="answer-0"]').waitFor({ state: "attached" });
  await page.waitForFunction(
    () =>
      (document.querySelector('[data-side-item-id="live-answer"]')?.textContent?.length ?? 0) > 400,
  );
  await waitFrames(page, 16);
  await page.waitForTimeout(350);

  const probe = await stopFrameProbe(page);
  assertHoldingDriftContract(probe, "P0-A (delta -> release)");
  assert.equal(
    await countStableScrollWrites(page),
    0,
    "P0-A: stable commits must not write scrollTop",
  );
  assert.deepEqual(errors, []);
});

test("P0-B (release -> delta): older page release immediately followed by tail streaming preserves holding anchor within 2px", async (t) => {
  const { page, errors } = await openReadyPage(t, fixture);
  const anchor = await enterHoldingWithHeldOlderPage(fixture, page);
  await startFrameProbe(page, anchor);

  // 反向顺序：放行挂起的历史页，并在同帧/相邻帧发射多条尾部流式增量。
  await control(fixture, "release");
  for (let i = 0; i < 25; i += 1) await control(fixture, "delta");

  await page.locator('[data-side-item-id="answer-0"]').waitFor({ state: "attached" });
  await page.waitForFunction(
    () =>
      (document.querySelector('[data-side-item-id="live-answer"]')?.textContent?.length ?? 0) > 400,
  );
  await waitFrames(page, 16);
  await page.waitForTimeout(350);

  const probe = await stopFrameProbe(page);
  assertHoldingDriftContract(probe, "P0-B (release -> delta)");
  assert.equal(
    await countStableScrollWrites(page),
    0,
    "P0-B: stable commits must not write scrollTop",
  );
  assert.deepEqual(errors, []);
});

test("P0-C (End before release): active End navigation wins over held older history and stays following on new tail deltas", async (t) => {
  const { page, errors } = await openReadyPage(t, fixture);
  const anchor = await enterHoldingWithHeldOlderPage(fixture, page);
  const messages = page.locator(".messages");
  await startFrameProbe(page, anchor);

  // 挂起历史分页期间用户按 End 返回底部，随后放行旧页并继续产生尾部增量。
  await messages.focus();
  await page.keyboard.press("End");
  await waitFrames(page, 10);
  const frameBeforeRelease = await page.evaluate(
    () => document.querySelector(".messages").scrollTop,
  );
  assert.ok(frameBeforeRelease > 0, "P0-C: expected non-zero scrollTop at tail after End");
  await control(fixture, "release");
  await waitFrames(page, 8);
  assert.deepEqual(
    fixture.snapshot().held,
    [],
    "P0-C: held olderRead RPC must settle after release",
  );
  // 单视图按 End 推进 viewIntentEpoch 后，在途旧分页在缓存提交前被跳过（不挂载旧页、不弹出失败提示）。
  assert.equal(
    await page.locator('[data-side-item-id="answer-0"]').count(),
    0,
    "P0-C: sole-demand olderRead must not commit to DOM after End",
  );
  assert.equal(
    await page.locator('[role="alert"]').count(),
    0,
    "P0-C: cancelled olderRead must not display an error alert",
  );
  for (let i = 0; i < 25; i += 1) await control(fixture, "delta");
  await page.waitForFunction(
    () =>
      (document.querySelector('[data-side-item-id="live-answer"]')?.textContent?.length ?? 0) > 400,
  );
  await waitFrames(page, 16);
  await page.waitForTimeout(350);

  const probe = await stopFrameProbe(page);
  const tailFrames = probe.frames.filter((frame) => frame.deltaLanded);
  assert.ok(tailFrames.length > 0, "P0-C: expected frames after release and tail deltas");
  for (const frame of tailFrames) {
    assert.ok(
      frame.remaining <= 1,
      `P0-C: viewport pulled away from tail after release/delta: ${JSON.stringify(frame)}`,
    );
  }
  const stabilized = probe.frames.at(-1);
  assert.equal(stabilized?.savedKind, "latest", "P0-C: expected following/latest mode after End");
  assert.ok(stabilized?.liveBottomVisible, "P0-C: new tail output must stay visible in viewport");
  assert.equal(
    await countStableScrollWrites(page),
    0,
    "P0-C: stable commits in following must not write scrollTop",
  );
  assert.deepEqual(errors, []);
});

test("P0-C (End before restore release): active End cancels held ensureAnchor restore and stays following on new tail deltas", async (t) => {
  const { page, errors } = await openReadyPage(t, fixture);
  const messages = page.locator(".messages");
  for (let i = 0; i < 2; i += 1) {
    await messages.evaluate((reader) => {
      reader.scrollTop = 0;
    });
    await messages.focus();
    await page.waitForFunction(() => document.querySelector(".messages")?.scrollTop === 0);
    await page.keyboard.press("PageUp");
    await page.locator(`[data-side-item-id="answer-${i}"]`).waitFor({ state: "attached" });
    await waitFrames(page, 4);
  }
  await messages.evaluate((reader) => {
    const answer = reader.querySelector('[data-side-item-id="answer-1"]');
    reader.scrollTop +=
      answer.getBoundingClientRect().top - reader.getBoundingClientRect().top + 100;
  });
  await waitFrames(page, 6);
  await page.waitForTimeout(350);

  await control(fixture, "hold");
  await page.reload();
  await page.locator(".messages").waitFor();
  await page.waitForFunction(() =>
    window.readingTrace.some((entry) => entry.operation === "ensureAnchor" && !entry.settled),
  );
  await waitFrames(page, 4);

  await startFrameProbe(page, null, "answer-1");
  await messages.focus();
  await page.keyboard.press("End");
  await waitFrames(page, 10);
  await control(fixture, "release");
  await page.waitForFunction(() =>
    window.readingTrace.some(
      (entry) =>
        entry.operation === "ensureAnchor" && entry.settled && entry.result === "cancelled",
    ),
  );
  for (let i = 0; i < 20; i += 1) await control(fixture, "delta");
  await page.waitForFunction(
    () =>
      (document.querySelector('[data-side-item-id="live-answer"]')?.textContent?.length ?? 0) > 300,
  );
  await waitFrames(page, 16);
  await page.waitForTimeout(350);

  const probe = await stopFrameProbe(page);
  const stabilized = probe.frames.at(-1);
  assert.ok(
    stabilized && stabilized.remaining <= 1,
    `P0-C restore: drifted from tail: ${JSON.stringify(stabilized)}`,
  );
  assert.equal(stabilized.savedKind, "latest", "P0-C restore: expected following/latest mode");
  assert.ok(stabilized.liveBottomVisible, "P0-C restore: new tail output must stay visible");
  assert.equal(
    await countStableScrollWrites(page),
    0,
    "P0-C restore: stable commits must not write scrollTop",
  );
  assert.deepEqual(errors, []);
});

test("a wheel gesture during panel expansion supersedes the previous reading anchor", async (t) => {
  const { page, errors } = await openReadyPage(t, fixture);
  await enterHoldingWithHeldOlderPage(fixture, page);
  const messages = page.locator(".messages");
  // 已达阅读宽度上限，外层仍在扩展。固定正文行数，单独检验滚轮位移是否被旧锚点拉回。
  const start = await messages.evaluate(async (reader) => {
    const host = reader.closest("main");
    const animation = host.animate([{ width: "900px" }, { width: "1080px" }], {
      duration: 600,
      fill: "forwards",
    });
    reader.addEventListener(
      "wheel",
      () => {
        reader.dataset.wheelDuringExpansion = String(animation.playState === "running");
      },
      { once: true },
    );
    await animation.ready;
    return reader.scrollTop;
  });
  assert.ok(start > 80);
  await page.mouse.wheel(0, -80);
  await messages.evaluate((reader) => reader.closest("main").getAnimations()[0].finished);
  assert.equal(await messages.getAttribute("data-wheel-during-expansion"), "true");
  await waitFrames(page);
  const end = await messages.evaluate((reader) => reader.scrollTop);
  assert.ok(Math.abs(start - end - 80) <= 1, JSON.stringify({ start, end }));
  assert.deepEqual(errors, []);
});

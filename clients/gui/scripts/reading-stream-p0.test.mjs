import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { createReadingFixture } from "./conversation-reading-fixture.mjs";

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

async function openReadyPage(browser, fixture, viewport = { width: 1100, height: 800 }) {
  const page = await browser.newPage({ viewport, serviceWorkers: "block" });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const origin = new URL(fixture.url).origin;
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  await page.goto(fixture.url);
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

/** 安装逐帧锚点漂移与 `scrollTop` 写入（含等值写入）探针。 */
async function startFrameProbe(page, anchor, olderItemId = "answer-0") {
  return page.evaluate(
    ({ anchor, olderItemId }) => {
      const reader = document.querySelector(".messages");
      const desc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
      const origScrollTo = reader.scrollTo.bind(reader);

      const resolveAnchorNode = () => {
        if (!anchor) return null;
        const item = reader.querySelector(`[data-side-item-id="${anchor.itemId}"]`);
        if (!item) return null;
        if (anchor.blockIndex == null) return item;
        const root = item.querySelector(".conversation-markdown");
        if (!root) return null;
        const children = [...root.children].filter((el) => el instanceof HTMLElement);
        const container =
          children.length === 1 && children[0].tagName === "DIV" && children[0].children.length > 0
            ? children[0]
            : root;
        return container.children[anchor.blockIndex] ?? null;
      };

      const measureAnchorTop = () => {
        const node = resolveAnchorNode();
        if (!node || !node.isConnected) return null;
        return node.getBoundingClientRect().top - reader.getBoundingClientRect().top;
      };

      const baselineTop = measureAnchorTop();
      const baselineScrollHeight = reader.scrollHeight;
      const baselineLiveText =
        reader.querySelector('[data-side-item-id="live-answer"]')?.textContent ?? "";

      const probe = {
        baselineTop,
        baselineScrollHeight,
        writes: [],
        frames: [],
        frame: 0,
        active: true,
      };

      Object.defineProperty(reader, "scrollTop", {
        configurable: true,
        get: () => desc.get.call(reader),
        set: (value) => {
          const before = desc.get.call(reader);
          desc.set.call(reader, value);
          const after = desc.get.call(reader);
          probe.writes.push({
            kind: "scrollTop",
            frame: probe.frame,
            before,
            requested: value,
            after,
            delta: after - before,
            equalWrite: after === before,
          });
        },
      });

      reader.scrollTo = (...args) => {
        const before = desc.get.call(reader);
        origScrollTo(...args);
        const after = desc.get.call(reader);
        probe.writes.push({
          kind: "scrollTo",
          frame: probe.frame,
          before,
          after,
          delta: after - before,
          equalWrite: after === before,
        });
      };

      const sample = () => {
        if (!probe.active) return;
        probe.frame += 1;
        const anchorTop = measureAnchorTop();
        const scrollTop = desc.get.call(reader);
        const scrollHeight = reader.scrollHeight;
        const clientHeight = reader.clientHeight;
        const remaining = scrollHeight - clientHeight - scrollTop;
        const olderLanded = Boolean(reader.querySelector(`[data-side-item-id="${olderItemId}"]`));
        const liveNode = reader.querySelector('[data-side-item-id="live-answer"]');
        const liveText = liveNode?.textContent ?? "";
        const deltaLanded = liveText !== baselineLiveText;
        const readerRect = reader.getBoundingClientRect();
        const liveRect = liveNode?.getBoundingClientRect();
        const liveBottomVisible =
          Boolean(liveRect) &&
          liveRect.bottom > readerRect.top &&
          liveRect.bottom <= readerRect.bottom + 2;
        const savedKind =
          JSON.parse(sessionStorage.getItem("areal-gui:reading-views:v1") ?? "null")?.views?.[0]
            ?.position?.kind ?? null;

        probe.frames.push({
          frame: probe.frame,
          anchorTop,
          drift: anchorTop != null && baselineTop != null ? anchorTop - baselineTop : null,
          scrollTop,
          scrollHeight,
          remaining,
          olderLanded,
          deltaLanded,
          liveLen: liveText.length,
          liveBottomVisible,
          savedKind,
        });
        requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);

      window.__stopStreamP0Probe = () => {
        probe.active = false;
        delete reader.scrollTop;
        reader.scrollTo = origScrollTo;
        return probe;
      };
    },
    { anchor, olderItemId },
  );
}

async function stopFrameProbe(page) {
  return page.evaluate(() => window.__stopStreamP0Probe());
}

async function countStableScrollWrites(page, commits = 10) {
  return page.locator(".messages").evaluate((reader, count) => {
    const desc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
    let writes = 0;
    Object.defineProperty(reader, "scrollTop", {
      configurable: true,
      get: () => desc.get.call(reader),
      set: (value) => {
        writes += 1;
        desc.set.call(reader, value);
      },
    });
    try {
      for (let i = 0; i < count; i += 1) window.rerenderReadingFixture();
      return writes;
    } finally {
      delete reader.scrollTop;
    }
  }, commits);
}

function assertHoldingDriftContract(probe, label) {
  const firstUpdateFrame = probe.frames.find(
    (frame) =>
      frame.olderLanded ||
      frame.deltaLanded ||
      Math.abs(frame.scrollHeight - probe.baselineScrollHeight) > 0.5,
  );
  assert.ok(firstUpdateFrame, `${label}: expected at least one update frame`);
  assert.ok(
    Math.abs(firstUpdateFrame.drift) <= 2,
    `${label}: first-update-frame drift exceeded 2px: ${JSON.stringify(firstUpdateFrame)}`,
  );

  const maxAbsDrift = Math.max(
    ...probe.frames.filter((frame) => frame.drift != null).map((frame) => Math.abs(frame.drift)),
  );
  assert.ok(maxAbsDrift <= 2, `${label}: max single-frame drift exceeded 2px (${maxAbsDrift}px)`);

  const stabilized = probe.frames.at(-1);
  assert.ok(stabilized?.olderLanded, `${label}: older page prepend did not land in DOM`);
  assert.ok(stabilized?.deltaLanded, `${label}: tail streaming delta did not land in DOM`);
  assert.ok(
    Math.abs(stabilized.drift) <= 2,
    `${label}: stabilized drift exceeded 2px: ${JSON.stringify(stabilized)}`,
  );
  assert.deepEqual(
    [...new Set(probe.frames.map((frame) => frame.savedKind))],
    ["reading"],
    `${label}: holding mode unexpectedly flipped during pagination/streaming`,
  );
  assert.equal(
    probe.writes.filter((write) => write.equalWrite).length,
    0,
    `${label}: unexpected equal-value scrollTop writes: ${JSON.stringify(probe.writes)}`,
  );
}

test("P0-A (delta -> release): tail streaming while older history is held preserves holding anchor within 2px", async (t) => {
  const fixture = await createReadingFixture({ pageCount: 25 });
  t.after(() => fixture.close());
  const browser = await launchBrowser();
  t.after(() => browser.close());

  const { page, errors } = await openReadyPage(browser, fixture);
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
  const fixture = await createReadingFixture({ pageCount: 25 });
  t.after(() => fixture.close());
  const browser = await launchBrowser();
  t.after(() => browser.close());

  const { page, errors } = await openReadyPage(browser, fixture);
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
  const fixture = await createReadingFixture({ pageCount: 25 });
  t.after(() => fixture.close());
  const browser = await launchBrowser();
  t.after(() => browser.close());

  const { page, errors } = await openReadyPage(browser, fixture);
  const anchor = await enterHoldingWithHeldOlderPage(fixture, page);
  const messages = page.locator(".messages");
  await startFrameProbe(page, anchor);

  // 挂起历史分页期间用户按 End 返回底部，随后放行旧页并继续产生尾部增量。
  await messages.focus();
  await page.keyboard.press("End");
  await waitFrames(page, 10);
  await control(fixture, "release");
  await page.locator('[data-side-item-id="answer-0"]').waitFor({ state: "attached" });
  await waitFrames(page, 6);
  for (let i = 0; i < 25; i += 1) await control(fixture, "delta");
  await page.waitForFunction(
    () =>
      (document.querySelector('[data-side-item-id="live-answer"]')?.textContent?.length ?? 0) > 400,
  );
  await waitFrames(page, 16);
  await page.waitForTimeout(350);

  const probe = await stopFrameProbe(page);
  const afterOlderFrames = probe.frames.filter((frame) => frame.olderLanded);
  assert.ok(afterOlderFrames.length > 0, "P0-C: expected frames after held older page released");
  for (const frame of afterOlderFrames) {
    assert.ok(
      frame.remaining <= 1,
      `P0-C: viewport pulled away from tail after release: ${JSON.stringify(frame)}`,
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
  const fixture = await createReadingFixture({ pageCount: 25 });
  t.after(() => fixture.close());
  const browser = await launchBrowser();
  t.after(() => browser.close());

  const { page, errors } = await openReadyPage(browser, fixture);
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

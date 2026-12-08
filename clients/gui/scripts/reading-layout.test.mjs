import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { createReadingFixture } from "./conversation-reading-fixture.mjs";

const require = createRequire(new URL("../app/package.json", import.meta.url));
const { chromium } = require("playwright-core");

test("stable conversation commits leave scrollTop alone and a shifted reading anchor is restored", async (t) => {
  const fixture = await createReadingFixture();
  t.after(() => fixture.close());
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.AREAL_GUI_TEST_BROWSER
      ? { executablePath: process.env.AREAL_GUI_TEST_BROWSER }
      : { channel: "chrome" }),
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  await page.goto(fixture.url);
  await page.getByText("Live output.", { exact: true }).waitFor();
  const messages = page.locator(".messages");
  await page.waitForFunction(() => {
    const reader = document.querySelector(".messages");
    return (
      reader.scrollTop > 0 && reader.scrollHeight - reader.clientHeight - reader.scrollTop <= 1
    );
  });
  const stableWrites = () =>
    messages.evaluate((reader) => {
      window.rerenderReadingFixture();
      const scrollTop = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
      let writes = 0;
      Object.defineProperty(reader, "scrollTop", {
        configurable: true,
        get: () => scrollTop.get.call(reader),
        set: (value) => {
          writes++;
          scrollTop.set.call(reader, value);
        },
      });
      try {
        for (let i = 0; i < 20; i++) window.rerenderReadingFixture();
        return writes;
      } finally {
        delete reader.scrollTop;
      }
    });
  assert.equal(await stableWrites(), 0, "already following the tail");
  await messages.evaluate((reader) => (reader.scrollTop /= 2));
  await page.waitForFunction(
    () =>
      JSON.parse(sessionStorage.getItem("areal-gui:reading-views:v1"))?.views[0].position.kind ===
      "reading",
  );
  assert.equal(await stableWrites(), 0, "holding the same paragraph");

  const displacement = await messages.evaluate((reader) => {
    const column = reader.querySelector(".message-column");
    const row = document.createElement("div");
    row.style.height = "32px";
    column.append(row);
    window.rerenderReadingFixture();
    const top = reader.scrollTop;
    const height = reader.scrollHeight;
    column.prepend(row);
    window.rerenderReadingFixture();
    return { scroll: reader.scrollTop - top, height: reader.scrollHeight - height };
  });
  assert.deepEqual(displacement, { scroll: 32, height: 0 });
});

test("scrolling down past the bottom stays pinned to the tail and never jumps back up", async (t) => {
  const fixture = await createReadingFixture();
  t.after(() => fixture.close());
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.AREAL_GUI_TEST_BROWSER
      ? { executablePath: process.env.AREAL_GUI_TEST_BROWSER }
      : { channel: "chrome" }),
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  await page.goto(fixture.url);
  await page.getByText("Live output.", { exact: true }).waitFor();
  const messages = page.locator(".messages");
  await page.waitForFunction(() => {
    const reader = document.querySelector(".messages");
    return (
      reader.scrollTop > 0 && reader.scrollHeight - reader.clientHeight - reader.scrollTop <= 1
    );
  });

  await page.mouse.move(550, 400);
  // 在底部持续向下滚轮（含懒加载 Markdown 落定窗口期），不能离开贴底跟随或跳回消息顶部。
  for (let i = 0; i < 4; i++) {
    await page.mouse.wheel(0, 400);
    await page.waitForTimeout(90);
    const remaining = await messages.evaluate(
      (reader) => reader.scrollHeight - reader.clientHeight - reader.scrollTop,
    );
    assert.ok(remaining <= 1, `downward wheel #${i + 1} jumped away from bottom: ${remaining}px`);
  }

  // 上滑阅读较早历史后再一路滚回底部并继续下滑，必须恢复 latest 跟随且不再回跳。
  for (let i = 0; i < 4; i++) {
    await page.mouse.wheel(0, -1000);
    await page.waitForTimeout(120);
  }
  for (let i = 0; i < 20; i++) {
    await page.mouse.wheel(0, 800);
    await page.waitForTimeout(35);
  }
  await page.waitForFunction(
    () =>
      JSON.parse(sessionStorage.getItem("areal-gui:reading-views:v1"))?.views[0].position.kind ===
      "latest",
  );
  const tailAfterReturn = await messages.evaluate(
    (reader) => reader.scrollHeight - reader.clientHeight - reader.scrollTop,
  );
  assert.ok(
    tailAfterReturn <= 1,
    `expected tail after scrolling down past bottom, got ${tailAfterReturn}px`,
  );
});

test("opening a multi-turn session does not suffer post-paint content-visibility jump on near-tail turns", async (t) => {
  const fixture = await createReadingFixture();
  t.after(() => fixture.close());
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.AREAL_GUI_TEST_BROWSER
      ? { executablePath: process.env.AREAL_GUI_TEST_BROWSER }
      : { channel: "chrome" }),
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  await page.addInitScript(() => {
    window.__turnShifts = [];
    window.__scrollHeights = [];
    try {
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          for (const source of entry.sources ?? []) {
            const node = source.node;
            if (node instanceof Element && node.closest(".messages")) {
              const dy = Math.abs((source.currentRect?.y ?? 0) - (source.previousRect?.y ?? 0));
              if (dy > 1) {
                window.__turnShifts.push({
                  dy: Math.round(dy),
                  value: Number(entry.value.toFixed(4)),
                  tag: node.tagName.toLowerCase(),
                  turnId: node.getAttribute("data-turn-id") ?? null,
                });
              }
            }
          }
        }
      }).observe({ type: "layout-shift", buffered: true });
    } catch {}
    const sample = () => {
      const reader = document.querySelector(".messages");
      const base = reader?.querySelector('section[data-turn-id="old-base"]');
      if (reader && base) {
        const h = Math.round(base.getBoundingClientRect().height);
        const prev = window.__scrollHeights.at(-1);
        if (
          !prev ||
          prev.baseHeight !== h ||
          prev.scrollHeight !== Math.round(reader.scrollHeight)
        ) {
          window.__scrollHeights.push({
            baseHeight: h,
            scrollHeight: Math.round(reader.scrollHeight),
            scrollTop: Math.round(reader.scrollTop),
          });
        }
      }
      requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await page.goto(fixture.url);
  await page.getByText("Live output.", { exact: true }).waitFor();
  await page.waitForTimeout(400);
  const { shifts, heights } = await page.evaluate(() => ({
    shifts: window.__turnShifts,
    heights: window.__scrollHeights,
  }));
  // 首帧挂载紧邻尾部的历史 Turn 时，不得先以 240px 占位再在次帧展开跳动。
  assert.deepEqual(
    shifts,
    [],
    `unexpected post-paint layout shift inside .messages: ${JSON.stringify({ shifts, heights })}`,
  );
  assert.ok(heights.length > 0, "expected to observe near-tail historical turn height");
  assert.ok(
    heights[0].baseHeight > 400,
    `near-tail historical turn painted at collapsed intrinsic placeholder height: ${JSON.stringify(heights)}`,
  );
});

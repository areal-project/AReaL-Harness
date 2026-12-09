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

test("slow downward scroll across the 120px bottom threshold does not snap scrollTop to the tail", async (t) => {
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
  await page.evaluate(async () => {
    await document.fonts.ready;
    for (let i = 0; i < 6; i++) await new Promise(requestAnimationFrame);
  });

  await page.mouse.move(550, 400);
  // 向上离开尾部约 300px，进入 holding 态。
  for (let i = 0; i < 12; i++) {
    await page.mouse.wheel(0, -25);
    await page.waitForTimeout(16);
  }
  await page.waitForTimeout(150);

  // 拦截向下慢滑跨过 120px 阈值期间的所有程序化 scrollTop 写入。
  await messages.evaluate((reader) => {
    const desc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
    window.__bottomSnapWrites = [];
    Object.defineProperty(reader, "scrollTop", {
      configurable: true,
      get: () => desc.get.call(reader),
      set: (value) => {
        const before = desc.get.call(reader);
        const remBefore = reader.scrollHeight - before - reader.clientHeight;
        desc.set.call(reader, value);
        const after = desc.get.call(reader);
        if (Math.abs(after - before) > 1) {
          window.__bottomSnapWrites.push({
            before: Math.round(before),
            after: Math.round(after),
            delta: Math.round(after - before),
            remBefore: Math.round(remBefore),
          });
        }
      },
    });
  });

  for (let i = 0; i < 22; i++) {
    await page.mouse.wheel(0, 18);
    await page.waitForTimeout(16);
  }
  await page.waitForTimeout(150);
  const writes = await messages.evaluate((reader) => {
    delete reader.scrollTop;
    return window.__bottomSnapWrites;
  });
  assert.deepEqual(
    writes,
    [],
    `unexpected programmatic scrollTop snap while scrolling down across 120px threshold: ${JSON.stringify(writes)}`,
  );
  // 真正滚到底部后，自动恢复 latest 跟随。
  await page.waitForFunction(
    () =>
      JSON.parse(sessionStorage.getItem("areal-gui:reading-views:v1"))?.views[0].position.kind ===
      "latest",
  );
});

test("continuous up/down scroll across paginated history and eviction keeps visual continuity without 240px collapse", async (t) => {
  const fixture = await createReadingFixture({ pageCount: 25 });
  t.after(() => fixture.close());
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.AREAL_GUI_TEST_BROWSER
      ? { executablePath: process.env.AREAL_GUI_TEST_BROWSER }
      : { channel: "chrome" }),
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  await page.goto(fixture.url);
  await page.getByText("Live output.", { exact: true }).waitFor();
  await page.waitForFunction(() => {
    const reader = document.querySelector(".messages");
    return (
      reader &&
      !reader.querySelector("[data-reading-pending]") &&
      reader.scrollTop > 0 &&
      reader.scrollHeight - reader.clientHeight - reader.scrollTop <= 1
    );
  });
  await page.evaluate(async () => {
    await document.fonts.ready;
    for (let i = 0; i < 8; i++) await new Promise(requestAnimationFrame);
  });

  await page.evaluate(() => {
    const el = document.querySelector(".messages");
    const desc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
    window.__scrollAudit = { jumps: [], collapses: [], progDelta: 0 };
    Object.defineProperty(el, "scrollTop", {
      configurable: true,
      get: () => desc.get.call(el),
      set: (value) => {
        const before = desc.get.call(el);
        desc.set.call(el, value);
        const after = desc.get.call(el);
        window.__scrollAudit.progDelta += after - before;
      },
    });
    const pickCenter = () => {
      const box = el.getBoundingClientRect();
      const mid = box.top + box.height * 0.5;
      let best = null;
      let bestDist = Infinity;
      for (const node of el.querySelectorAll("[data-side-item-id]")) {
        const r = node.getBoundingClientRect();
        if (r.height <= 0 || r.bottom <= box.top + 8 || r.top >= box.bottom - 8) continue;
        const dist = Math.abs((r.top + r.bottom) / 2 - mid);
        if (dist < bestDist) {
          bestDist = dist;
          best = node;
        }
      }
      return best;
    };
    let tracked = pickCenter();
    let prevTop = tracked
      ? tracked.getBoundingClientRect().top - el.getBoundingClientRect().top
      : null;
    let prevScrollTop = el.scrollTop;
    let prevHeights = new Map(
      [...el.querySelectorAll("section[data-turn-id]")].map((s) => [
        s.dataset.turnId,
        Math.round(s.getBoundingClientRect().height),
      ]),
    );
    let active = true;
    window.__stopScrollAudit = () => {
      active = false;
      delete el.scrollTop;
      return window.__scrollAudit;
    };
    const tick = () => {
      if (!active) return;
      const box = el.getBoundingClientRect();
      const curScrollTop = el.scrollTop;
      const dScrollTop = curScrollTop - prevScrollTop;
      const progDelta = window.__scrollAudit.progDelta;
      window.__scrollAudit.progDelta = 0;

      if (tracked && tracked.isConnected) {
        const r = tracked.getBoundingClientRect();
        if (r.height > 0 && prevTop !== null) {
          const actualVisDy = r.top - box.top - prevTop;
          const docShift = actualVisDy + dScrollTop;
          const netVisJump = docShift - progDelta;
          if (Math.abs(netVisJump) > 4) {
            window.__scrollAudit.jumps.push({
              id: tracked.dataset.sideItemId,
              netVisJump: Math.round(netVisJump),
              docShift: Math.round(docShift),
              progDelta: Math.round(progDelta),
            });
          }
        }
      }

      const nextHeights = new Map();
      for (const s of el.querySelectorAll("section[data-turn-id]")) {
        const id = s.dataset.turnId;
        const h = Math.round(s.getBoundingClientRect().height);
        nextHeights.set(id, h);
        const old = prevHeights.get(id);
        if (old !== undefined && old > 500 && h <= 260) {
          window.__scrollAudit.collapses.push({ id, from: old, to: h });
        }
      }
      prevHeights = nextHeights;
      tracked = pickCenter();
      prevTop = tracked ? tracked.getBoundingClientRect().top - box.top : null;
      prevScrollTop = curScrollTop;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  const box = await page.locator(".messages").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  // 连续上滑跨越分页与 16 页驱逐窗口，再连续下滑回到底部。
  for (let i = 0; i < 85; i++) {
    await page.mouse.wheel(0, -260);
    await page.waitForTimeout(16);
  }
  await page.waitForTimeout(200);
  for (let i = 0; i < 100; i++) {
    await page.mouse.wheel(0, 260);
    await page.waitForTimeout(16);
  }
  await page.waitForTimeout(200);

  const audit = await page.evaluate(() => window.__stopScrollAudit());
  assert.deepEqual(
    audit.collapses,
    [],
    `measured turns collapsed back to 240px placeholder during scroll: ${JSON.stringify(audit.collapses)}`,
  );
  assert.deepEqual(
    audit.jumps,
    [],
    `unexpected visible jumps during paginated up/down scroll: ${JSON.stringify(audit.jumps)}`,
  );
});

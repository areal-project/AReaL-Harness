import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { createReadingFixture } from "./conversation-reading-fixture.mjs";
import {
  startContinuousScrollAudit,
  stopContinuousScrollAudit,
} from "./support/reading-frame-probe.mjs";

const require = createRequire(new URL("../app/package.json", import.meta.url));
const { chromium } = require("playwright-core");

let fixture;
let browser;

before(async () => {
  fixture = await createReadingFixture({ pageCount: 12 });
  browser = await chromium.launch({
    headless: true,
    ...(process.env.AREAL_GUI_TEST_BROWSER
      ? { executablePath: process.env.AREAL_GUI_TEST_BROWSER }
      : { channel: "chrome" }),
  });
});

after(async () => {
  await browser?.close();
  await fixture?.close();
});

async function openIsolatedPage(
  t,
  { viewport = { width: 1100, height: 800 }, pageCount = 12 } = {},
) {
  fixture.reset({ pageCount });
  const context = await browser.newContext({ viewport });
  t.after(() => context.close());
  return context.newPage();
}

test("stable conversation commits leave scrollTop alone and a shifted reading anchor is restored", async (t) => {
  const page = await openIsolatedPage(t);
  await page.goto(fixture.url);
  await page.getByText("Live output.", { exact: true }).waitFor();
  const messages = page.locator(".messages");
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
    for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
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
  const page = await openIsolatedPage(t);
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
  const page = await openIsolatedPage(t);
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
  const page = await openIsolatedPage(t);
  await page.goto(fixture.url);
  await page.getByText("Live output.", { exact: true }).waitFor();
  const messages = page.locator(".messages");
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
  const page = await openIsolatedPage(t, { viewport: { width: 1280, height: 860 }, pageCount: 25 });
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

  await startContinuousScrollAudit(page);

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

  const audit = await stopContinuousScrollAudit(page);
  assert.deepEqual(
    audit.collapses,
    [],
    `measured turns collapsed back to 240px placeholder during scroll: ${JSON.stringify(audit.collapses)}`,
  );
  assert.deepEqual(
    audit.selectorMisses,
    [],
    `tracked logical anchor disappeared during paginated up/down scroll: ${JSON.stringify(audit.selectorMisses)}`,
  );
  assert.deepEqual(
    audit.disconnections,
    [],
    `tracked anchor DOM node disconnected during paginated up/down scroll: ${JSON.stringify(audit.disconnections)}`,
  );
  assert.deepEqual(
    audit.jumps,
    [],
    `unexpected visible jumps during paginated up/down scroll: ${JSON.stringify(audit.jumps)}`,
  );
});

test("delayed forkPreview capability arrival causes 0px footer height delta, 0px timestamp x/y jump, and 0px anchor shift in narrow split-view", async (t) => {
  for (const splitWidth of [440, 420, 360]) {
    const page = await openIsolatedPage(t, {
      viewport: { width: splitWidth, height: 800 },
      pageCount: 2,
    });
    await page.goto(fixture.url);
    await page.getByText("Live output.", { exact: true }).waitFor();

    // Populate completed turns with TurnUsage + MessageTime + UserFeedback AND a turn without responseMessage.
    fixture.replaceObservation({
      thread: {
        id: "reading-thread",
        status: "active",
        turns: [
          {
            id: "turn-time-only",
            status: "completed",
            durationMs: 1200,
            items: [
              {
                id: "u2",
                type: "userMessage",
                content: [{ type: "text", text: "Run check" }],
              },
              {
                id: "t2",
                type: "dynamicToolCall",
                tool: "shell",
                arguments: { command: "echo ok" },
                status: "completed",
                success: true,
                contentItems: [{ type: "inputText", text: "ok" }],
              },
              {
                id: "a2",
                type: "agentMessage",
                phase: "commentary",
                createdAt: 1765891685,
                text: "Tool finished cleanly.",
              },
            ],
          },
          {
            id: "turn-usage-feedback",
            status: "completed",
            durationMs: 2400,
            usage: {
              inputTokens: 12450,
              cachedInputTokens: 3200,
              outputTokens: 2130,
              reasoningOutputTokens: 0,
              totalTokens: 14580,
            },
            generation: {
              durationMs: 42000,
              outputTokens: 2130,
              measuredRequests: 1,
              unmeasuredRequests: 0,
              usageRequests: 1,
              missingUsageRequests: 0,
            },
            items: [
              {
                id: "u1",
                type: "userMessage",
                content: [{ type: "text", text: "Summarize recent changes" }],
              },
              {
                id: "a1",
                type: "agentMessage",
                phase: "final_answer",
                createdAt: 1765891740,
                text: "Completed summary paragraph for split-view geometry check.",
              },
            ],
          },
        ],
      },
      history: { snapshotId: "fork-jitter-snap", nextCursor: null, complete: true },
    });
    await page.getByText("Completed summary paragraph for split-view geometry check.").waitFor();

    await page.evaluate(async () => {
      window.readingFixture.setActionHandler(async (name) => {
        if (name === "feedback") return { enabled: true, connected: true, opted_in: true };
        return {};
      });
      window.readingFixture.setReadOnly(false);
      window.readingFixture.setForkCapability({ enabled: true, forkPreview: undefined });
      await document.fonts.ready;
      for (let i = 0; i < 6; i++) await new Promise(requestAnimationFrame);
    });

    // Wait for UserFeedback buttons and lazy Markdown chunks to settle while forkPreview is still undefined.
    await page.locator('[aria-label="点赞"]').first().waitFor();
    await page.waitForFunction(() => !document.querySelector("[data-reading-pending]"));
    await page.evaluate(async () => {
      for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
    });

    const measure = () =>
      page.evaluate(() => {
        const actions = Array.from(
          document.querySelectorAll("section[data-turn-id] > .message-actions"),
        ).map((el) => {
          const turnId = el.closest("section[data-turn-id]")?.getAttribute("data-turn-id") ?? "";
          const rect = el.getBoundingClientRect();
          const timeEl = el.querySelector(".message-time");
          const timeRect = timeEl?.getBoundingClientRect();
          return {
            turnId,
            height: rect.height,
            top: rect.top,
            timeX: timeRect?.x ?? null,
            timeY: timeRect?.y ?? null,
            overflow: el.scrollWidth - el.clientWidth,
            forkCount: el.querySelectorAll('[data-fork-trigger="true"]').length,
          };
        });
        const anchors = Array.from(document.querySelectorAll("section[data-turn-id]")).map(
          (el) => ({
            turnId: el.getAttribute("data-turn-id") ?? "",
            top: el.getBoundingClientRect().top,
            height: el.getBoundingClientRect().height,
          }),
        );
        return { actions, anchors };
      });

    const before = await measure();
    assert.equal(before.actions.length, 2, `width=${splitWidth}: expected 2 message-actions rows`);
    assert(
      before.actions.every((row) => row.forkCount === 0),
      `width=${splitWidth}: expected no fork buttons before capability arrives`,
    );

    // Asynchronously flip forkPreview: undefined -> true (simulating delayed project.models).
    await page.evaluate(async () => {
      window.readingFixture.setForkCapability({ enabled: true, forkPreview: true });
      for (let i = 0; i < 6; i++) await new Promise(requestAnimationFrame);
    });
    await page.locator('[data-fork-trigger="true"]').first().waitFor();
    await page.evaluate(async () => {
      for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
    });

    const after = await measure();
    assert.equal(after.actions.length, 2, `width=${splitWidth}: expected 2 message-actions rows`);
    for (let i = 0; i < before.actions.length; i++) {
      const b = before.actions[i];
      const a = after.actions[i];
      assert.equal(a.forkCount, 1, `width=${splitWidth} turn=${a.turnId}: fork button must mount`);
      assert.equal(
        Math.abs(a.height - b.height),
        0,
        `width=${splitWidth} turn=${a.turnId}: .message-actions height jumped from ${b.height} to ${a.height}`,
      );
      assert.notEqual(
        b.timeX,
        null,
        `width=${splitWidth} turn=${a.turnId}: expected .message-time before capability arrives`,
      );
      assert.equal(
        Math.abs(a.timeX - b.timeX),
        0,
        `width=${splitWidth} turn=${a.turnId}: <MessageTime> jumped horizontally from x=${b.timeX} to x=${a.timeX}`,
      );
      assert(
        Math.abs(a.timeY - b.timeY) <= 0.05,
        `width=${splitWidth} turn=${a.turnId}: <MessageTime> jumped vertically from y=${b.timeY} to y=${a.timeY}`,
      );
      assert(
        a.overflow <= 1,
        `width=${splitWidth} turn=${a.turnId}: .message-actions overflowed horizontally by ${a.overflow}px`,
      );
    }
    for (let i = 0; i < before.anchors.length; i++) {
      const b = before.anchors[i];
      const a = after.anchors[i];
      assert.equal(
        Math.abs(a.top - b.top),
        0,
        `width=${splitWidth} turn=${a.turnId}: visible message anchor shifted from ${b.top} to ${a.top}`,
      );
    }
  }
});

test("unresolved-history footer keeps 0 overflow, reachable actions, and 0px anchor shift across widths, locales, and themes", async (t) => {
  const cases = [
    { width: 360, locale: "en", dark: false },
    { width: 420, locale: "en", dark: false },
    { width: 360, locale: "zh-CN", dark: true },
    { width: 1000, locale: "en", dark: false },
  ];

  for (const { width, locale, dark } of cases) {
    const label = `width=${width} locale=${locale} dark=${dark}`;
    const page = await openIsolatedPage(t, {
      viewport: { width, height: 800 },
      pageCount: 2,
    });
    await page.goto(fixture.url);
    await page.getByText("Live output.", { exact: true }).waitFor();

    // Turn 1 carries an unresolved tool execution (outcome="unknown") plus a hook run;
    // Turn 2 inherits unresolved history and renders Copy + MessageTime + TurnHookStats +
    // TurnUsage + UserFeedback + disabled Fork + separate Inspect source / forkReason notice.
    fixture.replaceObservation({
      thread: {
        id: "reading-thread",
        status: "active",
        turns: [
          {
            id: "turn-unresolved-source",
            status: "completed",
            durationMs: 1800,
            items: [
              {
                id: "u-src",
                type: "userMessage",
                content: [{ type: "text", text: "Deploy check" }],
              },
              {
                id: "t-src",
                type: "dynamicToolCall",
                tool: "shell",
                arguments: { command: "echo pending" },
                status: "completed",
                success: false,
                execution: {
                  outcome: "unknown",
                  hooks: [
                    {
                      name: "pre-check",
                      event: "PreToolUse",
                      operationId: "op-hook-1",
                      outcome: "succeeded",
                    },
                  ],
                },
                contentItems: [{ type: "inputText", text: "unknown outcome" }],
              },
              {
                id: "a-src",
                type: "agentMessage",
                phase: "final_answer",
                createdAt: 1765891685,
                text: "Source turn with unresolved tool execution.",
              },
            ],
          },
          {
            id: "turn-unresolved-descendant",
            status: "completed",
            durationMs: 2400,
            usage: {
              inputTokens: 12450,
              cachedInputTokens: 3200,
              outputTokens: 2130,
              reasoningOutputTokens: 0,
              totalTokens: 14580,
            },
            generation: {
              durationMs: 42000,
              outputTokens: 2130,
              measuredRequests: 1,
              unmeasuredRequests: 0,
              usageRequests: 1,
              missingUsageRequests: 0,
            },
            items: [
              {
                id: "u-desc",
                type: "userMessage",
                content: [{ type: "text", text: "Summarize status" }],
              },
              {
                id: "t-desc",
                type: "dynamicToolCall",
                tool: "shell",
                arguments: { command: "echo done" },
                status: "completed",
                success: true,
                execution: {
                  outcome: "succeeded",
                  hooks: [
                    {
                      name: "post-check",
                      event: "PostToolUse",
                      operationId: "op-hook-2",
                      outcome: "succeeded",
                    },
                  ],
                },
                contentItems: [{ type: "inputText", text: "done" }],
              },
              {
                id: "a-desc",
                type: "agentMessage",
                phase: "final_answer",
                createdAt: 1765891740,
                text: "Descendant turn blocked from forking until source is inspected.",
              },
            ],
          },
        ],
      },
      history: { snapshotId: "unresolved-history-snap", nextCursor: null, complete: true },
    });
    await page
      .getByText("Descendant turn blocked from forking until source is inspected.")
      .waitFor();

    await page.evaluate(
      async ({ locale, dark }) => {
        window.readingFixture.setLocale(locale);
        window.readingFixture.setDark(dark);
        window.readingFixture.setActionHandler(async (name) => {
          if (name === "feedback") return { enabled: true, connected: true, opted_in: true };
          return {};
        });
        window.readingFixture.setReadOnly(false);
        window.readingFixture.setForkCapability({ enabled: true, forkPreview: undefined });
        await document.fonts.ready;
        for (let i = 0; i < 6; i++) await new Promise(requestAnimationFrame);
      },
      { locale, dark },
    );

    await page.locator('[aria-label="点赞"]').nth(1).waitFor({ state: "attached" });
    await page
      .getByRole("button", {
        name: locale === "en" ? "Inspect the source turn" : "查看来源轮次的核查入口",
      })
      .nth(1)
      .waitFor();
    await page.waitForFunction(() => !document.querySelector("[data-reading-pending]"));
    await page.evaluate(async () => {
      for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
    });

    const measure = () =>
      page.evaluate(() => {
        const turns = Array.from(document.querySelectorAll("section[data-turn-id]")).map((sec) => {
          const turnId = sec.getAttribute("data-turn-id") ?? "";
          const secRect = sec.getBoundingClientRect();
          const actions = sec.querySelector(":scope > .message-actions");
          const actionsRect = actions?.getBoundingClientRect();
          const notice = sec.querySelector(":scope > .message-unresolved-notice");
          const noticeRect = notice?.getBoundingClientRect();
          const timeEl = actions?.querySelector(".message-time");
          const timeRect = timeEl?.getBoundingClientRect();
          const usageEl = actions?.querySelector('[data-testid="turn-usage"]');
          const usageRect = usageEl?.getBoundingClientRect();
          const forkBtn = actions?.querySelector('[data-fork-trigger="true"]');
          const actionButtons = actions
            ? Array.from(actions.querySelectorAll("button")).map((btn) => {
                const r = btn.getBoundingClientRect();
                return {
                  label: btn.getAttribute("aria-label") || btn.textContent?.trim() || "",
                  disabled: btn.disabled,
                  width: r.width,
                  height: r.height,
                  left: r.left,
                  right: r.right,
                  clippedRight: actionsRect ? r.right - actionsRect.right : 0,
                  clippedLeft: actionsRect ? actionsRect.left - r.left : 0,
                };
              })
            : [];
          const noticeButtons = notice
            ? Array.from(notice.querySelectorAll("button")).map((btn) => {
                const r = btn.getBoundingClientRect();
                return {
                  label: btn.getAttribute("aria-label") || btn.textContent?.trim() || "",
                  width: r.width,
                  height: r.height,
                  clippedRight: noticeRect ? r.right - noticeRect.right : 0,
                  clippedLeft: noticeRect ? noticeRect.left - r.left : 0,
                };
              })
            : [];
          return {
            turnId,
            top: secRect.top,
            height: secRect.height,
            actionsHeight: actionsRect?.height ?? null,
            actionsOverflow: actions ? actions.scrollWidth - actions.clientWidth : 0,
            noticeOverflow: notice ? notice.scrollWidth - notice.clientWidth : 0,
            timeX: timeRect?.x ?? null,
            timeY: timeRect?.y ?? null,
            usageWidth: usageRect?.width ?? null,
            forkPresent: !!forkBtn,
            forkDisabled: forkBtn ? forkBtn.disabled : null,
            actionButtons,
            noticeButtons,
          };
        });
        return {
          docOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          turns,
        };
      });

    const before = await measure();
    assert.equal(before.turns.length, 2, `${label}: expected 2 turns`);
    assert(
      before.turns.every((turn) => !turn.forkPresent && turn.noticeButtons.length === 1),
      `${label}: unresolved notice + Inspect source must render synchronously before forkPreview arrives`,
    );

    // Flip forkPreview: undefined -> true (simulating delayed project.models).
    await page.evaluate(async () => {
      window.readingFixture.setForkCapability({ enabled: true, forkPreview: true });
      for (let i = 0; i < 6; i++) await new Promise(requestAnimationFrame);
    });
    await page.locator('[data-fork-trigger="true"]').first().waitFor();
    await page.evaluate(async () => {
      for (let i = 0; i < 4; i++) await new Promise(requestAnimationFrame);
    });

    const after = await measure();
    assert(after.docOverflow <= 1, `${label}: document overflowed by ${after.docOverflow}px`);
    for (let i = 0; i < before.turns.length; i++) {
      const b = before.turns[i];
      const a = after.turns[i];
      assert.equal(a.forkPresent, true, `${label} turn=${a.turnId}: disabled Fork must mount`);
      assert.equal(a.forkDisabled, true, `${label} turn=${a.turnId}: Fork must be disabled`);
      assert.equal(
        a.noticeButtons.length,
        1,
        `${label} turn=${a.turnId}: Inspect source button must remain in unresolved notice`,
      );
      assert(
        a.actionsOverflow <= 1,
        `${label} turn=${a.turnId}: .message-actions overflowed by ${a.actionsOverflow}px (${JSON.stringify(a.actionButtons)})`,
      );
      assert(
        a.noticeOverflow <= 1,
        `${label} turn=${a.turnId}: .message-unresolved-notice overflowed by ${a.noticeOverflow}px`,
      );
      for (const btn of [...a.actionButtons, ...a.noticeButtons]) {
        assert(
          btn.width > 0 && btn.height > 0,
          `${label} turn=${a.turnId} btn=${btn.label}: collapsed to ${btn.width}x${btn.height}`,
        );
        assert(
          btn.clippedRight <= 1 && btn.clippedLeft <= 1,
          `${label} turn=${a.turnId} btn=${btn.label}: clipped outside container (left=${btn.clippedLeft}, right=${btn.clippedRight})`,
        );
      }
      if (a.usageWidth !== null) {
        assert(
          a.usageWidth >= 40,
          `${label} turn=${a.turnId}: TurnUsage pinched to ${a.usageWidth}px`,
        );
      }
      assert.equal(
        Math.abs(a.actionsHeight - b.actionsHeight),
        0,
        `${label} turn=${a.turnId}: .message-actions height jumped ${b.actionsHeight} -> ${a.actionsHeight}`,
      );
      assert.equal(
        Math.abs(a.timeX - b.timeX),
        0,
        `${label} turn=${a.turnId}: <MessageTime> jumped horizontally x=${b.timeX} -> ${a.timeX}`,
      );
      assert(
        Math.abs(a.timeY - b.timeY) <= 0.05,
        `${label} turn=${a.turnId}: <MessageTime> jumped vertically y=${b.timeY} -> ${a.timeY}`,
      );
      assert.equal(
        Math.abs(a.top - b.top),
        0,
        `${label} turn=${a.turnId}: visible turn anchor shifted ${b.top} -> ${a.top}`,
      );
    }
  }
});

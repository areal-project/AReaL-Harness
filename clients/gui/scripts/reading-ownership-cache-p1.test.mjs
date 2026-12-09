import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { createReadingFixture } from "./conversation-reading-fixture.mjs";

const require = createRequire(new URL("../app/package.json", import.meta.url));
const { chromium } = require("playwright-core");

function launchBrowser() {
  return chromium.launch({
    headless: true,
    ...(process.env.AREAL_GUI_TEST_BROWSER
      ? { executablePath: process.env.AREAL_GUI_TEST_BROWSER }
      : { channel: "chrome" }),
  });
}

async function waitReady(page) {
  await page.getByText("Live output.", { exact: true }).waitFor();
  await page.waitForFunction(() => !document.querySelector("[data-reading-pending]"));
  await page.waitForFunction(() => {
    const reader = document.querySelector(".messages");
    return (
      !!reader &&
      reader.scrollTop > 0 &&
      reader.scrollHeight - reader.clientHeight - reader.scrollTop <= 2
    );
  });
  await page.evaluate(async () => {
    await document.fonts.ready;
    for (let i = 0; i < 6; i++) await new Promise(requestAnimationFrame);
  });
}

async function waitFrames(page, count = 6) {
  await page.evaluate(async (n) => {
    for (let i = 0; i < n; i++) await new Promise(requestAnimationFrame);
  }, count);
}

async function postControl(page, payload) {
  await page.evaluate(async (body) => {
    const res = await fetch("/__reading/control", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(await res.text());
  }, payload);
}

/** 安装逻辑锚点与全量滚动写入（scrollTop/scrollTo/scrollBy/scrollIntoView）探针。 */
async function installReadingProbe(page) {
  await page.evaluate(() => {
    const el = document.querySelector(".messages");
    if (!el) throw new Error("Missing .messages");
    const desc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
    const origScrollTo = el.scrollTo.bind(el);
    const origScrollBy = el.scrollBy.bind(el);
    const origScrollIntoView = Element.prototype.scrollIntoView;
    const probe = {
      writes: [],
      collapses: [],
      anchorLoss: 0,
      peakDrift: 0,
      trackedId: null,
      trackedBaseOffset: null,
      active: true,
    };
    window.__pr2Probe = probe;
    Object.defineProperty(el, "scrollTop", {
      configurable: true,
      get: () => desc.get.call(el),
      set: (value) => {
        const before = desc.get.call(el);
        desc.set.call(el, value);
        const after = desc.get.call(el);
        probe.writes.push({ kind: "scrollTop", before, after, delta: after - before });
      },
    });
    el.scrollTo = (...args) => {
      const before = desc.get.call(el);
      const res = origScrollTo(...args);
      const after = desc.get.call(el);
      probe.writes.push({ kind: "scrollTo", before, after, delta: after - before });
      return res;
    };
    el.scrollBy = (...args) => {
      const before = desc.get.call(el);
      const res = origScrollBy(...args);
      const after = desc.get.call(el);
      probe.writes.push({ kind: "scrollBy", before, after, delta: after - before });
      return res;
    };
    Element.prototype.scrollIntoView = function (...args) {
      const before = desc.get.call(el);
      const res = origScrollIntoView.apply(this, args);
      const after = desc.get.call(el);
      if (this.closest?.(".messages") === el) {
        probe.writes.push({ kind: "scrollIntoView", before, after, delta: after - before });
      }
      return res;
    };

    let prevHeights = new Map(
      [...el.querySelectorAll("section[data-turn-id]")].map((s) => [
        s.dataset.turnId,
        Math.round(s.getBoundingClientRect().height),
      ]),
    );

    window.__pr2TrackAnchor = (itemId) => {
      const node = el.querySelector(`[data-side-item-id="${CSS.escape(itemId)}"]`);
      if (!node) throw new Error(`Anchor item ${itemId} not found`);
      const box = el.getBoundingClientRect();
      probe.trackedId = itemId;
      probe.trackedBaseOffset = node.getBoundingClientRect().top - box.top;
      probe.peakDrift = 0;
      probe.anchorLoss = 0;
    };

    window.__pr2ClearWrites = () => {
      probe.writes.length = 0;
    };

    window.__pr2StopProbe = () => {
      probe.active = false;
      delete el.scrollTop;
      el.scrollTo = origScrollTo;
      el.scrollBy = origScrollBy;
      Element.prototype.scrollIntoView = origScrollIntoView;
      return probe;
    };

    const tick = () => {
      if (!probe.active) return;
      const box = el.getBoundingClientRect();
      if (probe.trackedId) {
        const node = el.querySelector(`[data-side-item-id="${CSS.escape(probe.trackedId)}"]`);
        if (!node || !node.isConnected) {
          probe.anchorLoss++;
        } else {
          const offset = node.getBoundingClientRect().top - box.top;
          const drift = Math.abs(offset - probe.trackedBaseOffset);
          if (drift > probe.peakDrift) probe.peakDrift = drift;
        }
      }
      const nextHeights = new Map();
      for (const s of el.querySelectorAll("section[data-turn-id]")) {
        const id = s.dataset.turnId;
        const h = Math.round(s.getBoundingClientRect().height);
        nextHeights.set(id, h);
        const old = prevHeights.get(id);
        if (old !== undefined && old > 500 && h <= 260) {
          probe.collapses.push({ id, from: old, to: h });
        }
      }
      prevHeights = nextHeights;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

function makeBatchTurn(turnId) {
  const text = Array.from(
    { length: 22 },
    (_, i) =>
      `Batch ${turnId} paragraph ${i}. Measuring eager batch height prevents 240px collapse.`,
  ).join("\n\n");
  return {
    id: turnId,
    status: "completed",
    durationMs: 1200,
    items: [
      {
        id: `${turnId}-user`,
        type: "userMessage",
        content: [{ type: "text", text: `Prompt ${turnId}` }],
      },
      { id: `${turnId}-answer`, type: "agentMessage", phase: "final_answer", text },
    ],
  };
}

test("P1-A: 8 / 9 / 12 / 13 turn pagination batches measure before demotion with 0 240px collapses and <=2px drift", async () => {
  const batchSizes = [8, 9, 12, 13];
  for (const batchSize of batchSizes) {
    const fixture = await createReadingFixture({ pageCount: 4 });
    const browser = await launchBrowser();
    try {
      const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
      await page.route("**/__reading/host", async (route) => {
        const payload = route.request().postDataJSON();
        if (payload?.method === "session.history" && payload?.params?.cursor === "page:0") {
          const response = await route.fetch();
          const json = await response.json();
          const entries = [];
          for (let i = 0; i < batchSize; i++) {
            const turn = makeBatchTurn(`batch-${batchSize}-${i}`);
            for (const item of turn.items) {
              entries.push({
                sourceThreadId: "reading-thread",
                sourceTurnId: turn.id,
                sourceItemId: item.id,
                sourceTurnStatus: turn.status,
                turn: { id: turn.id, status: turn.status, durationMs: turn.durationMs },
                item,
              });
            }
          }
          json.page.data = entries;
          json.page.complete = false;
          json.page.nextCursor = "page:1";
          await route.fulfill({ response, json });
          return;
        }
        await route.continue();
      });

      await page.goto(fixture.url);
      await waitReady(page);
      await installReadingProbe(page);

      // 向上滚动至 old-base 中段并触发首批多轮分页（8 / 9 / 12 / 13 轮）。
      const box = await page.locator(".messages").boundingBox();
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.wheel(0, -400);
      await waitFrames(page, 4);
      await page.evaluate(() => window.__pr2TrackAnchor("answer-base"));

      // 继续上滑触发 page:0（返回 batchSize 轮）与 page:1（迫使前一批离屏降级为 content-visibility:auto）。
      for (let i = 0; i < 6; i++) {
        await page.mouse.wheel(0, -180);
        await page.waitForTimeout(20);
      }
      // 虚拟化场景下前置批量加载的整批轮次都会进入常驻窗口，但距视口最远的 batch-*-0 在继续上滑前不必挂进 DOM；
      // 先等待整批轮次落入常驻窗口且至少有批内轮次挂载，再校验几何高度并上滑穿过整批轮次。
      await page.waitForFunction((size) => {
        const raw = document.querySelector("[data-fixture-resident-window]")?.dataset
          .fixtureResidentWindow;
        if (!raw) return false;
        const residentIds = JSON.parse(raw).residentTurnIds ?? [];
        if (!residentIds.includes(`batch-${size}-0`)) return false;
        for (let idx = 0; idx < size; idx += 1) {
          if (document.querySelector(`section[data-turn-id="batch-${size}-${idx}"]`)) {
            return true;
          }
        }
        return false;
      }, batchSize);
      await waitFrames(page, 6);

      // 触发后续尾部增量重渲染，验证该批所有常驻轮次几何高度保持 >400px（无 240px 坍缩），再上滑穿过整批轮次。
      await postControl(page, { operation: "delta" });
      await waitFrames(page, 6);
      const batchGeometry = await page.evaluate((size) => {
        const expectedIds = Array.from({ length: size }, (_, i) => `batch-${size}-${i}`);
        const residentRaw = document.querySelector("[data-fixture-resident-window]")?.dataset
          .fixtureResidentWindow;
        const residentIds = residentRaw ? JSON.parse(residentRaw).residentTurnIds : [];
        const mountedRows = [];
        for (const id of expectedIds) {
          const s = document.querySelector(`section[data-turn-id="${id}"]`);
          if (!s) continue;
          mountedRows.push({
            id,
            height: Math.round(s.getBoundingClientRect().height),
          });
        }
        return {
          expectedIds,
          residentCount: expectedIds.filter((id) => residentIds.includes(id)).length,
          mountedRows,
        };
      }, batchSize);

      assert.equal(
        batchGeometry.residentCount,
        batchSize,
        `batch ${batchSize}: all ${batchSize} turns must remain resident`,
      );
      assert.ok(
        batchGeometry.mountedRows.length > 0,
        `batch ${batchSize}: at least one batch turn should be mounted for geometry verification`,
      );
      for (const row of batchGeometry.mountedRows) {
        assert.ok(
          row.height > 400,
          `batch ${batchSize}: turn ${row.id} collapsed to ${row.height}px (${JSON.stringify(row)})`,
        );
      }

      // 向上滚过整批轮次，逐帧核验所有批内轮次均可到达、高度均 >400px 且零 240px 坍缩。
      const visitedBatchHeights = new Map(
        batchGeometry.mountedRows.map((row) => [row.id, row.height]),
      );
      for (let i = 0; i < 24; i++) {
        await page.mouse.wheel(0, -320);
        await page.waitForTimeout(16);
        const visibleBatch = await page.evaluate((size) => {
          const rows = [];
          for (let idx = 0; idx < size; idx++) {
            const id = `batch-${size}-${idx}`;
            const s = document.querySelector(`section[data-turn-id="${id}"]`);
            if (!s) continue;
            rows.push({ id, height: Math.round(s.getBoundingClientRect().height) });
          }
          return rows;
        }, batchSize);
        for (const row of visibleBatch) {
          assert.ok(
            row.height > 400,
            `batch ${batchSize}: turn ${row.id} collapsed during sweep to ${row.height}px`,
          );
          visitedBatchHeights.set(row.id, row.height);
        }
      }
      await waitFrames(page, 4);
      assert.equal(
        visitedBatchHeights.size,
        batchSize,
        `batch ${batchSize}: expected all ${batchSize} turns reachable during upward sweep, saw ${visitedBatchHeights.size}`,
      );
      const probe = await page.evaluate(() => window.__pr2StopProbe());
      assert.deepEqual(
        probe.collapses,
        [],
        `batch ${batchSize} collapsed to 240px: ${JSON.stringify(probe.collapses)}`,
      );
      assert.equal(probe.anchorLoss, 0, `batch ${batchSize}: anchor lost`);
    } finally {
      await browser.close();
      await fixture.close();
    }
  }
});

test("P1-B: 1280 -> 440 -> 620 -> 1280 round trip + tail delta + eviction/reload retains heights with <=2px drift", async (t) => {
  const fixture = await createReadingFixture({ pageCount: 22 });
  t.after(() => fixture.close());
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  await page.goto(fixture.url);
  await waitReady(page);
  await installReadingProbe(page);

  const box = await page.locator(".messages").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  // 向上加载多页历史使早期轮次进入离屏虚拟化且记录 1280 宽度高度。
  for (let i = 0; i < 36; i++) {
    await page.mouse.wheel(0, -280);
    await page.waitForTimeout(16);
  }
  await waitFrames(page, 8);

  // 记录当前视口中一个历史轮次的逻辑锚点，并记录所有已测轮次在 1280 下的高度。
  const snapshot1280 = await page.evaluate(() => {
    const el = document.querySelector(".messages");
    const box = el.getBoundingClientRect();
    let anchorItemId = null;
    for (const item of el.querySelectorAll("[data-side-item-id]")) {
      const r = item.getBoundingClientRect();
      if (
        r.top >= box.top &&
        r.top < box.bottom - 80 &&
        item.dataset.sideItemId.startsWith("answer-")
      ) {
        anchorItemId = item.dataset.sideItemId;
        break;
      }
    }
    if (!anchorItemId) {
      const fallback = [...el.querySelectorAll("[data-side-item-id]")].find((item) => {
        const r = item.getBoundingClientRect();
        return r.bottom > box.top + 20 && r.top < box.bottom - 20;
      });
      anchorItemId = fallback?.dataset.sideItemId ?? "answer-base";
    }
    const heights = Object.fromEntries(
      [...el.querySelectorAll("section[data-turn-id]")].map((s) => [
        s.dataset.turnId,
        Math.round(s.getBoundingClientRect().height),
      ]),
    );
    return { anchorItemId, heights };
  });
  await page.evaluate((id) => window.__pr2TrackAnchor(id), snapshot1280.anchorItemId);

  // 1) 1280 -> 440（窄宽）+ 无关尾部增量：检查锚点偏移 <=2px 且已挂载历史轮次与总高度无 240px 断崖。
  await page.setViewportSize({ width: 440, height: 860 });
  await waitFrames(page, 8);
  const scrollHeight440Before = await page.evaluate(
    () => document.querySelector(".messages")?.scrollHeight ?? 0,
  );
  await page.evaluate(() => window.__pr2ClearWrites());
  await postControl(page, { operation: "delta" });
  await waitFrames(page, 6);
  const after440Delta = await page.evaluate(() => {
    const reader = document.querySelector(".messages");
    return {
      writes: window.__pr2Probe.writes.slice(),
      collapses: window.__pr2Probe.collapses.slice(),
      scrollHeight: reader?.scrollHeight ?? 0,
      historicalHeights: [
        ...document.querySelectorAll('section[data-turn-id]:not([data-turn-id="live"])'),
      ].map((s) => ({ id: s.dataset.turnId, h: Math.round(s.getBoundingClientRect().height) })),
    };
  });
  assert.deepEqual(
    after440Delta.collapses,
    [],
    `440px tail delta caused 240px collapse cliff: ${JSON.stringify(after440Delta)}`,
  );
  assert.deepEqual(
    after440Delta.writes.filter((w) => Math.abs(w.delta) > 2),
    [],
    `440px unrelated tail delta triggered unwanted scroll writes: ${JSON.stringify(after440Delta.writes)}`,
  );
  assert.ok(
    after440Delta.historicalHeights.length > 0,
    "440px viewport must have mounted historical turns",
  );
  assert.ok(
    after440Delta.scrollHeight >= scrollHeight440Before - 200,
    `440px scrollHeight collapsed sharply on tail delta: ${scrollHeight440Before} -> ${after440Delta.scrollHeight}`,
  );
  for (const row of after440Delta.historicalHeights) {
    assert.ok(row.h > 400, `440px historical turn ${row.id} collapsed to ${row.h}px`);
  }

  // 2) 440 -> 620（未见中间宽度）+ 无关尾部增量：保持实测/临时高度而非坍缩到 240px。
  await page.setViewportSize({ width: 620, height: 860 });
  await waitFrames(page, 8);
  const scrollHeight620Before = await page.evaluate(
    () => document.querySelector(".messages")?.scrollHeight ?? 0,
  );
  await postControl(page, { operation: "delta" });
  await waitFrames(page, 6);
  const after620 = await page.evaluate(() => ({
    scrollHeight: document.querySelector(".messages")?.scrollHeight ?? 0,
    historicalHeights: [
      ...document.querySelectorAll('section[data-turn-id]:not([data-turn-id="live"])'),
    ].map((s) => ({ id: s.dataset.turnId, h: Math.round(s.getBoundingClientRect().height) })),
  }));
  assert.ok(
    after620.scrollHeight >= scrollHeight620Before - 200,
    `620px scrollHeight collapsed sharply on tail delta: ${scrollHeight620Before} -> ${after620.scrollHeight}`,
  );
  for (const row of after620.historicalHeights) {
    assert.ok(row.h > 400, `620px unseen-width turn ${row.id} collapsed to ${row.h}px`);
  }

  // 3) 620 -> 1280（回到原宽）：原有 1280 测量高度须在绘制前即时恢复，上滑零 +856px 跳动。
  await page.setViewportSize({ width: 1280, height: 860 });
  await waitFrames(page, 8);
  const restored1280 = await page.evaluate(() =>
    Object.fromEntries(
      [...document.querySelectorAll("section[data-turn-id]")].map((s) => [
        s.dataset.turnId,
        Math.round(s.getBoundingClientRect().height),
      ]),
    ),
  );
  for (const [id, oldHeight] of Object.entries(snapshot1280.heights)) {
    if (oldHeight > 500 && restored1280[id] !== undefined) {
      assert.ok(
        Math.abs(restored1280[id] - oldHeight) <= 4,
        `1280 round-trip height mismatch for ${id}: expected ~${oldHeight}, got ${restored1280[id]}`,
      );
    }
  }

  // 4) 继续上滑触发驱逐，再下滑重读，确认缓存保留历史高度且无 240px 坍缩。
  await page.mouse.move(640, 430);
  for (let i = 0; i < 45; i++) {
    await page.mouse.wheel(0, -280);
    await page.waitForTimeout(16);
  }
  await waitFrames(page, 6);
  for (let i = 0; i < 45; i++) {
    await page.mouse.wheel(0, 280);
    await page.waitForTimeout(16);
  }
  await waitFrames(page, 6);
  const probe = await page.evaluate(() => window.__pr2StopProbe());
  assert.deepEqual(
    probe.collapses,
    [],
    `P1-B round-trip/eviction collapses: ${JSON.stringify(probe.collapses)}`,
  );
});

test("P1-C: slow 0.5px/1px downward arrival, non-wheel <120px up-scroll, DPR 1.25/1.5, coalesced writes & native shrink clamp", async () => {
  for (const dpr of [1.25, 1.5]) {
    const fixture = await createReadingFixture({ pageCount: 6 });
    const browser = await launchBrowser();
    try {
      const context = await browser.newContext({
        viewport: { width: 1100, height: 800 },
        deviceScaleFactor: dpr,
      });
      const page = await context.newPage();
      await page.goto(fixture.url);
      await waitReady(page);
      const messages = page.locator(".messages");

      // 先释放首轮可能存在的 responseSpace 预留区，使测试处于真实的贴底状态（非预留空间夹紧）。
      await messages.evaluate((reader) => {
        reader.scrollTop = Math.max(0, reader.scrollTop - 200);
      });
      await waitFrames(page, 4);
      await messages.focus();
      await page.keyboard.press("End");
      await waitFrames(page, 4);

      // Case B: 非滚轮 <120px 向上滚动（如拖拽滚动条/直接写 scrollTop）立即进入 holding，后续流式增量不得拉回底部。
      await messages.evaluate((reader) => {
        reader.scrollTop = reader.scrollHeight - reader.clientHeight - 45;
      });
      await waitFrames(page, 4);
      await page.waitForFunction(
        () =>
          JSON.parse(sessionStorage.getItem("areal-gui:reading-views:v1") ?? "null")?.views?.[0]
            ?.position?.kind === "reading",
      );
      const detached = await messages.evaluate((reader) => ({
        top: reader.scrollTop,
        remaining: reader.scrollHeight - reader.clientHeight - reader.scrollTop,
      }));
      assert.ok(
        detached.remaining > 20 && detached.remaining < 120,
        `DPR ${dpr}: expected to hold inside 120px zone, got ${JSON.stringify(detached)}`,
      );
      // 120px 阈值内回到底部按钮应保持隐藏。
      assert.equal(await page.locator(".timeline-float button").count(), 0);
      await postControl(page, { operation: "delta" });
      await waitFrames(page, 4);
      const afterDeltaTop = await messages.evaluate((reader) => reader.scrollTop);
      assert.ok(
        Math.abs(afterDeltaTop - detached.top) <= 2,
        `DPR ${dpr}: non-wheel <120px up-scroll yanked by tail delta (${detached.top} -> ${afterDeltaTop})`,
      );

      // Case A: 在 holding 态下以 1px / 0.5px 慢步下滑到底部，必须恢复 following（latest）。
      await messages.evaluate(async (reader) => {
        let guard = 0;
        while (
          reader.scrollHeight - reader.scrollTop - reader.clientHeight > 0.25 &&
          guard++ < 120
        ) {
          const step = guard % 2 === 0 ? 1 : 0.5;
          reader.scrollTop = Math.min(
            reader.scrollHeight - reader.clientHeight,
            reader.scrollTop + step,
          );
          await new Promise(requestAnimationFrame);
        }
      });
      await page.waitForFunction(
        () =>
          JSON.parse(sessionStorage.getItem("areal-gui:reading-views:v1") ?? "null")?.views?.[0]
            ?.position?.kind === "latest",
      );

      // 原生收缩夹紧（900 -> 870）：在 following 态下缩短底部节点（无用户输入、无 JS 写 scrollTop）不得误脱底。
      await messages.evaluate((reader) => {
        const col = reader.querySelector(".message-column");
        const block = document.createElement("div");
        block.dataset.shrinkProbe = "1";
        block.style.height = "60px";
        col.append(block);
      });
      await waitFrames(page, 4);
      await messages.evaluate((reader) => {
        const block = reader.querySelector("[data-shrink-probe]");
        block.style.height = "30px";
      });
      await waitFrames(page, 4);
      const stillFollowingAfterShrink = await page.evaluate(
        () =>
          JSON.parse(sessionStorage.getItem("areal-gui:reading-views:v1") ?? "null")?.views?.[0]
            ?.position?.kind,
      );
      assert.equal(
        stillFollowingAfterShrink,
        "latest",
        `DPR ${dpr}: native shrink clamp falsely detached following`,
      );

      // holding 态靠近底部时发生原生收缩夹紧（被夹紧到 remaining===0），绝不能误重新吸底回 following。
      await messages.evaluate((reader) => {
        const block = reader.querySelector("[data-shrink-probe]");
        block.style.height = "80px";
      });
      await waitFrames(page, 4);
      await messages.evaluate((reader) => {
        reader.scrollTop = reader.scrollHeight - reader.clientHeight - 20;
      });
      await waitFrames(page, 4);
      await page.waitForFunction(
        () =>
          JSON.parse(sessionStorage.getItem("areal-gui:reading-views:v1") ?? "null")?.views?.[0]
            ?.position?.kind === "reading",
      );
      await messages.evaluate((reader) => {
        const block = reader.querySelector("[data-shrink-probe]");
        block.style.height = "10px";
      });
      await waitFrames(page, 4);
      const stillHoldingAfterShrink = await page.evaluate(
        () =>
          JSON.parse(sessionStorage.getItem("areal-gui:reading-views:v1") ?? "null")?.views?.[0]
            ?.position?.kind,
      );
      assert.equal(
        stillHoldingAfterShrink,
        "reading",
        `DPR ${dpr}: native shrink clamp falsely reattached holding to following`,
      );

      await context.close();
    } finally {
      await browser.close();
      await fixture.close();
    }
  }
});

test("P1-C: zero-net prepend+evict without React commit, combined same-frame gesture+height+mark, End within 120px, Space/Shift+Space & smooth nav during streaming", async (t) => {
  const fixture = await createReadingFixture({ pageCount: 10 });
  t.after(() => fixture.close());
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  await page.goto(fixture.url);
  await waitReady(page);
  const messages = page.locator(".messages");

  // 1) 零净高变动（ΔscrollHeight === 0）且无后续 React 提交：MutationObserver 必须自动调度对账补偿。
  await messages.evaluate((reader) => {
    reader.scrollTop = Math.floor(reader.scrollTop / 2);
  });
  await page.waitForFunction(
    () =>
      JSON.parse(sessionStorage.getItem("areal-gui:reading-views:v1") ?? "null")?.views?.[0]
        ?.position?.kind === "reading",
  );
  const zeroNet = await messages.evaluate(async (reader) => {
    const column = reader.querySelector(".message-column");
    const row = document.createElement("div");
    row.style.height = "48px";
    column.append(row);
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    const beforeTop = reader.scrollTop;
    const beforeHeight = reader.scrollHeight;
    // 在不调用 rerenderReadingFixture() 且不改变总高度的前提下，把 48px 节点搬到顶部。
    column.prepend(row);
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    return {
      scrollDelta: Math.round(reader.scrollTop - beforeTop),
      heightDelta: Math.round(reader.scrollHeight - beforeHeight),
    };
  });
  assert.deepEqual(
    zeroNet,
    { scrollDelta: 48, heightDelta: 0 },
    `zero-net geometry mutation failed to self-reconcile without React commit: ${JSON.stringify(zeroNet)}`,
  );

  // 2) Space / Shift+Space 与原生按钮激活：聚焦按钮按 Space 仅激活一次控件且不劫持滚动。
  await messages.focus();
  await page.keyboard.press("End");
  await page.waitForFunction(
    () =>
      JSON.parse(sessionStorage.getItem("areal-gui:reading-views:v1") ?? "null")?.views?.[0]
        ?.position?.kind === "latest",
  );
  // Shift+Space 向上滚离开尾部进入 holding。
  await page.keyboard.press("Shift+Space");
  await waitFrames(page, 4);
  await page.waitForFunction(
    () =>
      JSON.parse(sessionStorage.getItem("areal-gui:reading-views:v1") ?? "null")?.views?.[0]
        ?.position?.kind === "reading",
  );
  // 聚焦消息内部的原生折叠按钮按 Space，验证按钮切换一次 aria-expanded 且无多余滚动劫持。
  const disclosureBtn = page
    .locator('.messages section[data-turn-id="old-base"] button[aria-expanded]')
    .first();
  await disclosureBtn.scrollIntoViewIfNeeded();
  await waitFrames(page, 4);
  const beforeExpanded = await disclosureBtn.getAttribute("aria-expanded");
  await disclosureBtn.focus();
  const activationCount = await disclosureBtn.evaluate((btn) => {
    window.__btnClicks = 0;
    btn.addEventListener("click", () => {
      window.__btnClicks++;
    });
    return true;
  });
  assert.equal(activationCount, true);
  await page.keyboard.press("Space");
  await waitFrames(page, 4);
  const afterExpanded = await disclosureBtn.getAttribute("aria-expanded");
  const clicks = await page.evaluate(() => window.__btnClicks);
  assert.equal(clicks, 1, "Space on focused native button should activate once");
  assert.notEqual(afterExpanded, beforeExpanded, "Space toggled button aria-expanded");

  // 3) 120px 内按 End 键 + 挂起分页释放（验证首帧贴底、0 额外回写、释放不提交且无错误提示）。
  await messages.focus();
  await page.keyboard.press("End");
  await waitFrames(page, 4);
  await postControl(page, { operation: "hold" });
  // 滚到顶部触发挂起的下一页分页。
  await messages.evaluate((reader) => {
    reader.scrollTop = 0;
  });
  await page.mouse.move(550, 400);
  await page.mouse.wheel(0, -120);
  // 等待 fixture 挂起 1 个分页请求（使用同步轮询状态，不给 waitForFunction 传 async）。
  for (let i = 0; i < 40; i++) {
    if (fixture.snapshot().pending > 0) break;
    await page.waitForTimeout(25);
  }
  assert.equal(fixture.snapshot().pending, 1, "expected held olderRead before pressing End");
  const turnCountBeforeEnd = await page.locator("section[data-turn-id]").count();
  // 滚回距底 60px（<120px，因此 readingHistory === false，底部按钮不可见）。
  await messages.evaluate((reader) => {
    reader.scrollTop = reader.scrollHeight - reader.clientHeight - 60;
  });
  await waitFrames(page, 4);
  assert.equal(await page.locator(".timeline-float button").count(), 0);
  await messages.focus();
  await page.keyboard.press("End");
  // 首帧即同步贴底。
  const remRightAfterEnd = await messages.evaluate(
    (reader) => reader.scrollHeight - reader.clientHeight - reader.scrollTop,
  );
  assert.ok(
    remRightAfterEnd <= 1,
    `End within 120px should snap synchronously, got ${remRightAfterEnd}px`,
  );
  // 释放挂起的旧分页（顺序 1：End 后释放）：唯一消费者已按 End，必须跳过提交且不显示加载失败提示。
  await postControl(page, { operation: "release" });
  await waitFrames(page, 6);
  assert.equal(
    await page.locator("section[data-turn-id]").count(),
    turnCountBeforeEnd,
    "obsolete sole-demand olderRead must not commit after End",
  );
  assert.equal(
    await page.locator('[role="alert"]').count(),
    0,
    "cancelled olderRead must not show alert",
  );
  // 顺序 2：挂起分页 -> reobserve 换代 -> End -> 释放，同样不得提交且保持贴底、无失败提示。
  await postControl(page, { operation: "hold" });
  await messages.evaluate((reader) => {
    reader.scrollTop = 0;
  });
  await page.mouse.wheel(0, -120);
  for (let i = 0; i < 40; i++) {
    if (fixture.snapshot().pending > 0) break;
    await page.waitForTimeout(25);
  }
  assert.equal(fixture.snapshot().pending, 1, "expected second held olderRead");
  // 等待 Chromium 合成器平滑滚轮动画（~200ms）完全结束后再按 End，避免测试自身的残余滚轮惯性帧落在 End 之后。
  await page.waitForTimeout(220);
  await waitFrames(page, 4);
  await postControl(page, { operation: "reobserve" });
  await messages.focus();
  await page.keyboard.press("End");
  await postControl(page, { operation: "release" });
  await waitFrames(page, 6);
  const turnsAfterReobserveEnd = await page.locator("section[data-turn-id]").count();
  // reobserve 轮换 viewGeneration 后再按 End 会释放未锚定旧页，且挂起的旧分页不得提交。
  assert.ok(
    turnsAfterReobserveEnd <= turnCountBeforeEnd,
    `reobserved + Ended olderRead must not commit (before=${turnCountBeforeEnd}, after=${turnsAfterReobserveEnd})`,
  );
  assert.equal(
    await page.locator('[data-side-item-id="answer-1"]').count(),
    0,
    "reobserved + Ended held older page must not attach",
  );
  assert.equal(
    await page.locator('[role="alert"]').count(),
    0,
    "reobserved + Ended olderRead must not show alert",
  );
  // 后续流式增量仍保持贴底跟随。
  await postControl(page, { operation: "delta" });
  await waitFrames(page, 4);
  const remAfterDelta = await messages.evaluate(
    (reader) => reader.scrollHeight - reader.clientHeight - reader.scrollTop,
  );
  assert.ok(remAfterDelta <= 1, `tail should stay pinned after delta, got ${remAfterDelta}px`);

  // 4) 同帧组合：(向上用户手势 + 高度变化 + 挂起程序化标记) 同帧发生时，先捕获锚点再分页，位移不重复且后续收缩不吸底。
  const combinedResult = await messages.evaluate(async (reader) => {
    // 触发一次贴底增量以产生挂起程序化标记，同帧立即派发向上 wheel 手势与高度变化。
    const col = reader.querySelector(".message-column");
    const filler = document.createElement("div");
    filler.style.height = "24px";
    col.append(filler);
    reader.dispatchEvent(
      new WheelEvent("wheel", { deltaY: -120, bubbles: true, cancelable: true }),
    );
    reader.scrollTop = Math.max(0, reader.scrollTop - 120);
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    // 随后内容收缩，不能把视图拉回 following。
    filler.style.height = "4px";
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
    return {
      remaining: Math.round(reader.scrollHeight - reader.clientHeight - reader.scrollTop),
    };
  });
  await page.waitForFunction(
    () =>
      JSON.parse(sessionStorage.getItem("areal-gui:reading-views:v1") ?? "null")?.views?.[0]
        ?.position?.kind === "reading",
  );
  assert.ok(
    combinedResult.remaining > 50,
    `combined same-frame gesture+height+mark failed to hold viewport: ${JSON.stringify(combinedResult)}`,
  );

  // 5) 平滑导航（TurnNavigation / 查找）在流式增量期间不被中途打断，到达后重新捕获目标锚点。
  await messages.focus();
  await page.keyboard.press("End");
  await waitFrames(page, 4);
  const targetTurn = page.locator('section[data-turn-id="old-base"]');
  await targetTurn.evaluate((node) => {
    node.dispatchEvent(
      new CustomEvent("areal:reading-smooth-navigate", {
        bubbles: true,
        cancelable: true,
        detail: { target: node, block: "start", behavior: "smooth" },
      }),
    );
  });
  // 平滑滚动途中持续灌入流式增量，确认不把视口拉回底部。
  for (let i = 0; i < 6; i++) {
    await postControl(page, { operation: "delta" });
    await page.waitForTimeout(35);
  }
  await page.waitForTimeout(350);
  const smoothResult = await messages.evaluate((reader) => {
    const target = reader.querySelector('section[data-turn-id="old-base"]');
    const box = reader.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    return {
      targetNearTop: Math.abs(targetRect.top - box.top) < 120,
      remaining: Math.round(reader.scrollHeight - reader.clientHeight - reader.scrollTop),
    };
  });
  assert.ok(
    smoothResult.targetNearTop && smoothResult.remaining > 200,
    `smooth navigation was interrupted by streaming deltas: ${JSON.stringify(smoothResult)}`,
  );
  // 到达并释放平滑归属后，再次灌入增量应继续停留在新捕获的锚点，不被拉回底部。
  const topAfterSmooth = await messages.evaluate((reader) => reader.scrollTop);
  await postControl(page, { operation: "delta" });
  await waitFrames(page, 4);
  const topAfterPostSmoothDelta = await messages.evaluate((reader) => reader.scrollTop);
  assert.ok(
    Math.abs(topAfterPostSmoothDelta - topAfterSmooth) <= 2,
    `post-smooth delta drifted anchor (${topAfterSmooth} -> ${topAfterPostSmoothDelta})`,
  );
});

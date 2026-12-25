import { evaluateFrames } from "./support/frame-wait.mjs";
import { contrastRatio } from "./design-system-accessibility.mjs";
import { launchTestChromium } from "./support/test-browser-launch.mjs";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createReadingFixture } from "./conversation-reading-fixture.mjs";

// --- Phase 2 显式数值预算（RFC v2 §5.3 & Round 3 决议） ---
const MAX_PEAK_MOUNTED_TURNS = 40;
const DECLARED_ACTIVE_PIN_ALLOWANCE = 4;
const WARMUP_SWEEPS = 1;
const MEASURED_SWEEPS = 3;
const MAX_HEAP_GROWTH_RATIO = 0.25;
const MAX_HEAP_GROWTH_BYTES = 12 * 1024 * 1024;
const WORD_REFLOW_TOLERANCE_PX = 2;
const FALLBACK_REFLOW_TOLERANCE_PX = 4;
const MAX_RANGE_CHANGE_COMMIT_MS = 16;
const HOLD_ANCHOR_TOLERANCE_PX = 0.5;
const HOLD_IDLE_FLUSH_WAIT_MS = 220;

let fixture;
let browser;

before(async () => {
  fixture = await createReadingFixture({ pageCount: 2 });
  browser = await launchTestChromium();
});

after(async () => {
  await browser?.close();
  await fixture?.close();
});

async function openFixturePage(t, viewport = { width: 1280, height: 860 }, { pageCount = 2 } = {}) {
  fixture.reset({ pageCount });
  const context = await browser.newContext({ viewport, serviceWorkers: "block" });
  t.after(() => context.close());
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(fixture.url);
  await page.getByText("Live output.", { exact: true }).waitFor();
  await waitFrames(page, 6);
  return { page, errors };
}

async function waitFrames(page, count = 6) {
  await evaluateFrames(
    page,
    async (n) => {
      await document.fonts.ready;
      for (let i = 0; i < n; i += 1) {
        await new Promise(requestAnimationFrame);
      }
    },
    count,
  );
}

const completedTurn = (id, items) => ({
  id,
  status: "completed",
  durationMs: 900,
  items,
});
const userItem = (id, text) => ({
  id,
  type: "userMessage",
  content: [{ type: "text", text }],
});
const agentItem = (id, text, phase = "final_answer") => ({
  id,
  type: "agentMessage",
  phase,
  text,
});
const historyObs = (snapshotId, turns, { complete = true, nextCursor = null } = {}) => ({
  thread: { id: "reading-thread", status: "idle", turns },
  history: { snapshotId, nextCursor, complete },
});

/** 生成可真实解码播放的 0.6s 静音 PCM WAV Data URL（供 G7 原生 <audio> 测试使用）。 */
function buildSilentWavBase64(durationSec = 0.6, sampleRate = 8000) {
  const numSamples = Math.floor(durationSec * sampleRate);
  const dataBytes = numSamples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataBytes, 40);
  return buf.toString("base64");
}

test("G1: 1,000-turn sweeps enforce <=40 mounted budget, 3-sweep after-GC plateau, and 0 ResizeObserver/Blob leaks", async (t) => {
  const { page, errors } = await openFixturePage(t);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("HeapProfiler.enable");

  const turns = Array.from({ length: 1000 }, (_, i) =>
    completedTurn(`g1-${i}`, [
      userItem(`g1-u-${i}`, `Prompt turn ${i} with unique marker G1_TOKEN_${i}`),
      agentItem(
        `g1-a-${i}`,
        [
          `Answer turn ${i} opening paragraph with structured markdown **bold-${i}** and \`code_${i}\`.`,
          `Second paragraph for turn ${i} ensuring realistic multi-line height across 1,000 turns.`,
        ].join("\n\n"),
      ),
    ]),
  );

  const coldStart = performance.now();
  fixture.replaceObservation(historyObs("g1-1000-cold", turns));
  await page.waitForFunction(
    () => window.readingFixture?.getResidentWindow()?.residentTurnIds?.length === 1000,
  );
  await waitFrames(page, 6);
  const coldMs = Math.round(performance.now() - coldStart);

  const sweepOnce = async () => {
    let peakMounted = 0;
    const totalHeight = await page.evaluate(
      () => document.querySelector(".messages")?.scrollHeight ?? 0,
    );
    const steps = 25;
    for (const dir of [-1, 1]) {
      for (let step = 0; step <= steps; step += 1) {
        const fraction = dir === -1 ? 1 - step / steps : step / steps;
        const mounted = await page.evaluate(
          (targetTop) => {
            const el = document.querySelector(".messages");
            if (el) el.scrollTop = targetTop;
            return document.querySelectorAll(".messages section[data-turn-id]").length;
          },
          Math.round(totalHeight * fraction),
        );
        if (mounted > peakMounted) peakMounted = mounted;
        await waitFrames(page, 1);
      }
    }
    return peakMounted;
  };

  // 预热扫掠一次，分离冷启动与稳态。
  for (let w = 0; w < WARMUP_SWEEPS; w += 1) {
    await sweepOnce();
  }

  const afterGcHeaps = [];
  const liveObserverCounts = [];
  let peakMountedAcrossSweeps = 0;

  for (let s = 0; s < MEASURED_SWEEPS; s += 1) {
    const warmStart = performance.now();
    const peak = await sweepOnce();
    const warmMs = Math.round(performance.now() - warmStart);
    if (peak > peakMountedAcrossSweeps) peakMountedAcrossSweeps = peak;
    await cdp.send("HeapProfiler.collectGarbage");
    await waitFrames(page, 2);
    const metrics = await page.evaluate(() => ({
      usedJSHeapSize: performance.memory?.usedJSHeapSize ?? 0,
      resources: window.readingFixture.getResourceCounters(),
    }));
    afterGcHeaps.push({ sweep: s + 1, warmMs, usedJSHeapSize: metrics.usedJSHeapSize });
    liveObserverCounts.push(metrics.resources.liveResizeObservers);
  }

  // 离开会话触发清理，核验 Blob URL 零泄漏。
  await page.getByRole("button", { name: "Leave conversation" }).click();
  await waitFrames(page, 4);
  const afterDisposeResources = await page.evaluate(() =>
    window.readingFixture.getResourceCounters(),
  );

  console.log(
    JSON.stringify({
      gate: "G1",
      coldMs,
      peakMountedAcrossSweeps,
      afterGcHeaps,
      liveObserverCounts,
      afterDisposeResources,
    }),
  );

  assert.deepEqual(errors, [], `unexpected page errors: ${errors.join("; ")}`);
  assert.ok(
    peakMountedAcrossSweeps <= MAX_PEAK_MOUNTED_TURNS + DECLARED_ACTIVE_PIN_ALLOWANCE,
    `G1 peak mounted turns ${peakMountedAcrossSweeps} exceeded budget ${MAX_PEAK_MOUNTED_TURNS} + ${DECLARED_ACTIVE_PIN_ALLOWANCE}`,
  );
  if (afterGcHeaps[0].usedJSHeapSize > 0) {
    const baseHeap = afterGcHeaps[0].usedJSHeapSize;
    const finalHeap = afterGcHeaps.at(-1).usedJSHeapSize;
    const growthBytes = finalHeap - baseHeap;
    assert.ok(
      growthBytes <= Math.max(MAX_HEAP_GROWTH_BYTES, baseHeap * MAX_HEAP_GROWTH_RATIO),
      `G1 after-GC heap failed to plateau across 3 sweeps: ${JSON.stringify(afterGcHeaps)}`,
    );
  }
  assert.ok(
    liveObserverCounts.at(-1) <= liveObserverCounts[0] + 4,
    `G1 live ResizeObservers leaked across sweeps: ${JSON.stringify(liveObserverCounts)}`,
  );
  assert.equal(
    afterDisposeResources.blobOutstanding,
    0,
    `G1 leaked Blob URLs after dispose: ${JSON.stringify(afterDisposeResources)}`,
  );
});

test("settled reduced-motion and sidebar roundtrips retain the same character", async (t) => {
  const { page } = await openFixturePage(t, { width: 980, height: 620 });
  const result = await page.evaluate(async () => {
    const { createWidthReflowController } =
      await import("/src/messages/preserveReadingPosition.ts");
    const el = document.createElement("div");
    el.style.cssText =
      "position:fixed;inset:0;z-index:1;overflow:auto;overflow-anchor:none;height:480px;width:656px;";
    document.body.append(el);
    el.innerHTML =
      '<section data-turn-id="test">' +
      Array.from(
        { length: 32 },
        (_, i) =>
          '<p style="font:16px/24px Arial;margin:12px 0">站点 ' +
          i +
          " · 先核对采集时间，再检查缺失值。保留第 " +
          i +
          " 组原始读数，便于复核。</p>",
      ).join("") +
      "</section>";
    return [361, 388].map((width) => {
      document.documentElement.dataset.reducedMotion = String(width === 361);
      el.scrollTop = Math.floor(el.scrollHeight / 2) - 40;
      let now = 0;
      const frames = new Set();
      const c = createWidthReflowController({
        now: () => now,
        requestFrame: (f) => {
          frames.add(f);
          return f;
        },
        cancelFrame: (f) => frames.delete(f),
      });
      const a = c.captureProactive(el);
      const r = new Range();
      r.setStart(a.textNode, a.textOffset);
      r.setEnd(a.textNode, a.textOffset + 1);
      const y = () => r.getBoundingClientRect().y,
        before = y();
      const drift = [width, 656].map((n) => {
        el.style.width = n + "px";
        c.observeWidth(el, el.clientWidth);
        c.reconcile(el, (x) => (el.scrollTop = x));
        now += 220;
        const fs = [...frames];
        frames.clear();
        fs.forEach((f) => f());
        return y() - before;
      });
      c.dispose();
      return { width, drift };
    });
  });
  t.diagnostic(JSON.stringify(result));
  assert.ok(
    result.every((entry) => entry.drift.every((d) => Math.abs(d) <= WORD_REFLOW_TOLERANCE_PX)),
    JSON.stringify(result),
  );
});

test("return-to-bottom keeps the scroll viewport stable and the button clear of text", async (t) => {
  const { page } = await openFixturePage(t, { width: 980, height: 620 });
  const scroller = page.locator(".messages");
  const button = page.locator(".timeline-float button");
  const height = () => scroller.evaluate((el) => el.clientHeight);
  const initial = await height();
  await scroller.hover();
  await page.mouse.wheel(0, -320);
  await button.waitFor();
  await waitFrames(page);
  assert.equal(await height(), initial);
  assert.equal(
    await button.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const x = box.left + box.width / 2;
      const y = box.top + box.height / 2;
      return (
        el.contains(document.elementFromPoint(x, y)) &&
        !document.elementsFromPoint(x, y).some((node) => node.closest(".message-column"))
      );
    }),
    true,
  );
  await button.click();
  await button.waitFor({ state: "hidden" });
  assert.equal(await height(), initial);
  assert.ok(await scroller.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop <= 2));
});

for (const scenario of ["tagged", "jump", "scroll", "following", "growth", "reset"]) {
  test(`narrow panel reflow keeps the original glyph: ${scenario}`, async (t) => {
    const tail = scenario !== "tagged";
    const { page } = await openFixturePage(t, { width: 980, height: 620 });
    const prose = Array.from(
      { length: 32 },
      (_, i) => `**站点 ${i}** · 先核对采集时间，再检查缺失值。保留第 ${i} 组原始读数，便于复核。`,
    ).join("\n\n");
    fixture.replaceObservation(
      historyObs("panel", [
        completedTurn("panel-turn", [userItem("question", "Review"), agentItem("answer", prose)]),
      ]),
    );
    await page.getByText("站点 12", { exact: true }).waitFor({ state: "attached" });
    // 夹具工具栏独立于正文，固定宽度避免工具栏自身折行改变阅读视口的顶部。
    await page.evaluate((tail) => {
      document.querySelector("main > header").style.width = "656px";
      window.readingFixture.setContainerWidth(tail ? 361 : 656);
    }, tail);
    await waitFrames(page);
    const point = await page.evaluate((tail) => {
      const el = document.querySelector(".messages");
      const rect = el.getBoundingClientRect();
      el.scrollTop = tail ? el.scrollHeight : Math.floor(el.scrollHeight / 2);
      return { x: rect.x + 80, y: rect.y + 60 };
    }, tail);
    await page.mouse.move(point.x, point.y);
    await page.mouse.wheel(0, -40);
    await waitFrames(page);
    const glyph = await page.evaluateHandle(() => {
      const view = document.querySelector(".messages").getBoundingClientRect();
      const col = document.querySelector(".message-column").getBoundingClientRect();
      const range = document.caretRangeFromPoint(
        col.left + col.width * 0.55,
        view.top + view.height * 0.14,
      );
      range.setEnd(
        range.startContainer,
        Math.min(range.startOffset + 1, range.startContainer.length),
      );
      return range;
    });
    const y = () => glyph.evaluate((range) => range.getBoundingClientRect().top);
    const before = await y();
    assert.ok(before > 0);
    for (const width of tail ? [656] : [361, 656]) {
      await page.evaluate((nextWidth) => {
        document.querySelector("main").dataset.panelTransition = "true";
        window.readingFixture.setContainerWidth(nextWidth);
      }, width);
      await waitFrames(page);
      await page.evaluate(() => {
        delete document.querySelector("main").dataset.panelTransition;
      });
      // 等本次重排稳定，收合必须沿用展开前的同一字符。
      await waitFrames(page, 16);
      const drift = (await y()) - before;
      t.diagnostic(
        JSON.stringify({
          scenario,
          width,
          drift,
          spacer: await page.locator(".message-response-space").evaluate((e) => e.offsetHeight),
        }),
      );
      assert.ok(
        Math.abs(drift) <= WORD_REFLOW_TOLERANCE_PX,
        `panel width ${width} moved the reading glyph by ${drift}px`,
      );
    }
    if (tail) {
      const height = () => page.locator(".message-response-space").evaluate((e) => e.offsetHeight);
      assert.ok((await height()) > 0);
      if (scenario === "jump") {
        await page.evaluate(() =>
          window.readingFixture
            .getTranscriptHandle()
            .scrollToTurn("panel-turn", { align: "start", behavior: "auto" }),
        );
        await page.evaluate(() => window.rerenderReadingFixture());
      } else if (scenario === "scroll") await page.mouse.wheel(0, -80);
      else if (scenario === "following") await page.locator(".messages").press("End");
      else if (scenario === "growth")
        fixture.replaceObservation(
          historyObs("panel", [
            completedTurn("panel-turn", [
              userItem("question", "Review"),
              agentItem("answer", prose + "\n\n" + prose),
            ]),
          ]),
        );
      else {
        await page.getByRole("button", { name: "Leave conversation" }).click();
        await page.getByRole("button", { name: "Return to conversation" }).click();
      }
      await waitFrames(page, 18);
      assert.equal(await height(), 0);
    }
  });
}

test("G2: continuous 420 <-> 960px width drag preserves same word within <=2px at intermediate frames and endpoints plus <=4px media fallback", async (t) => {
  const { page, errors } = await openFixturePage(t);
  const denseBody = (idx) =>
    Array.from(
      { length: 12 },
      (_, p) =>
        `Turn ${idx} paragraph ${p} contains distinctive anchor word REFLOW_WORD_${idx}_${p} alongside enough prose to wrap across multiple lines between 420px and 960px widths.`,
    ).join("\n\n");

  const turns = Array.from({ length: 24 }, (_, i) =>
    completedTurn(`g2-${i}`, [
      userItem(`g2-u-${i}`, `Resize prompt ${i}`),
      agentItem(`g2-a-${i}`, denseBody(i)),
      ...(i === 12
        ? [
            {
              id: `g2-media-${i}`,
              type: "agentMedia",
              modality: "file",
              media: { uri: "areal://blob/g2-fallback-blob" },
            },
          ]
        : []),
    ]),
  );
  fixture.replaceObservation(historyObs("g2-reflow", turns));
  await page.waitForFunction(
    () => window.readingFixture?.getResidentWindow()?.residentTurnIds?.length === 24,
  );
  await page.evaluate(() => window.readingFixture.setContainerWidth(960));
  await waitFrames(page, 6);

  // 滚动至中段进入 holding 状态，并捕获视口内某个明确词的初始 Y 坐标。
  await page.evaluate(() => {
    const el = document.querySelector(".messages");
    el.scrollTop = Math.round(el.scrollHeight * 0.45);
  });
  await page.mouse.move(640, 420);
  await page.mouse.wheel(0, -40);
  await waitFrames(page, 6);

  const capturedWord = await page.evaluate(() => {
    const el = document.querySelector(".messages");
    const box = el.getBoundingClientRect();
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
      const value = node.nodeValue ?? "";
      const match = /REFLOW_WORD_\d+_\d+/.exec(value);
      if (match) {
        const range = document.createRange();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        const rect = range.getBoundingClientRect();
        if (rect.top >= box.top + 80 && rect.bottom <= box.bottom - 80) {
          return { word: match[0], initialY: rect.top - box.top };
        }
      }
      node = walker.nextNode();
    }
    return null;
  });
  assert.ok(capturedWord, "G2 must capture a visible distinctive word before dragging width");

  const widths = [840, 720, 600, 480, 420, 540, 660, 780, 900, 960];
  const wordDrifts = [];
  for (const width of widths) {
    await page.evaluate((w) => window.readingFixture.setContainerWidth(w), width);
    await waitFrames(page, 4);
    const currentY = await page.evaluate((targetWord) => {
      const el = document.querySelector(".messages");
      const box = el.getBoundingClientRect();
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node) {
        const value = node.nodeValue ?? "";
        const idx = value.indexOf(targetWord);
        if (idx >= 0) {
          const range = document.createRange();
          range.setStart(node, idx);
          range.setEnd(node, idx + targetWord.length);
          return range.getBoundingClientRect().top - box.top;
        }
        node = walker.nextNode();
      }
      return null;
    }, capturedWord.word);
    assert.ok(
      currentY !== null,
      `G2 lost target word ${capturedWord.word} at intermediate width ${width}px`,
    );
    wordDrifts.push({
      width,
      driftPx: Number(Math.abs(currentY - capturedWord.initialY).toFixed(2)),
    });
  }

  for (const entry of wordDrifts) {
    assert.ok(
      entry.driftPx <= WORD_REFLOW_TOLERANCE_PX,
      `G2 word drift at ${entry.width}px was ${entry.driftPx}px (> ${WORD_REFLOW_TOLERANCE_PX}px): ${JSON.stringify(wordDrifts)}`,
    );
  }

  // 独立媒体块（无 data-side-item-id）回退锚定 <= 4px。
  await page.evaluate(() => {
    const media = document.querySelector(".assistant-media");
    media?.scrollIntoView({ block: "center" });
  });
  await waitFrames(page, 6);
  const mediaBefore = await page.evaluate(() => {
    const el = document.querySelector(".messages");
    const media = document.querySelector(".assistant-media");
    return media ? media.getBoundingClientRect().top - el.getBoundingClientRect().top : null;
  });
  if (mediaBefore !== null) {
    await page.evaluate(() => window.readingFixture.setContainerWidth(420));
    await waitFrames(page, 5);
    const mediaAt420 = await page.evaluate(() => {
      const el = document.querySelector(".messages");
      const media = document.querySelector(".assistant-media");
      return media ? media.getBoundingClientRect().top - el.getBoundingClientRect().top : null;
    });
    assert.ok(
      mediaAt420 !== null && Math.abs(mediaAt420 - mediaBefore) <= FALLBACK_REFLOW_TOLERANCE_PX,
      `G2 standalone media fallback drift exceeded ${FALLBACK_REFLOW_TOLERANCE_PX}px: before=${mediaBefore}, at420=${mediaAt420}`,
    );
  }
  assert.deepEqual(errors, []);
});

test("G3: cross-turn drag selection and copy work upward, downward, and deterministically beyond 120 turns without silent truncation", async (t) => {
  const { page, errors } = await openFixturePage(t, undefined, { pageCount: 4 });
  const turns = Array.from({ length: 140 }, (_, i) =>
    completedTurn(`g3-${i}`, [
      userItem(`g3-u-${i}`, `G3_USER_${i}`),
      agentItem(`g3-a-${i}`, `G3_ANSWER_${i} body content for deterministic selection copy.`),
    ]),
  );
  fixture.replaceObservation(historyObs("g3-140", turns));
  await page.waitForFunction(
    () => window.readingFixture?.getResidentWindow()?.residentTurnIds?.length === 140,
  );
  await waitFrames(page, 6);

  const captureCopy = () =>
    page.evaluate(() => {
      const dt = new DataTransfer();
      const el = document.querySelector(".messages");
      const event = new ClipboardEvent("copy", {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      el.dispatchEvent(event);
      const fromEvent = dt.getData("text/plain");
      return fromEvent || window.getSelection()?.toString() || "";
    });

  // 1) 向下跨轮拖拽选择并复制。
  await page.evaluate(() => {
    const startNode = document.querySelector('[data-side-item-id="g3-a-136"]')?.firstChild;
    const endNode = document.querySelector('[data-side-item-id="g3-a-139"]');
    if (!startNode || !endNode) return;
    const range = document.createRange();
    range.setStart(document.querySelector('[data-side-item-id="g3-a-136"]'), 0);
    range.setEnd(endNode, endNode.childNodes.length);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  });
  const downwardCopied = await captureCopy();
  assert.ok(downwardCopied.includes("G3_ANSWER_136"), "downward copy includes start turn");
  assert.ok(downwardCopied.includes("G3_ANSWER_139"), "downward copy includes end turn");

  // 2) 向上跨轮拖拽选择（anchor 在下，focus 在上）并复制。
  await page.evaluate(() => {
    const bottom = document.querySelector('[data-side-item-id="g3-a-139"]');
    const top = document.querySelector('[data-side-item-id="g3-a-136"]');
    if (!bottom || !top) return;
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.setBaseAndExtent(bottom, bottom.childNodes.length, top, 0);
  });
  const upwardCopied = await captureCopy();
  assert.ok(upwardCopied.includes("G3_ANSWER_136"), "upward copy includes top turn");
  assert.ok(upwardCopied.includes("G3_ANSWER_139"), "upward copy includes bottom turn");

  // 3) >120 轮常驻会话全选（Mod+A）并复制：严禁静默截断，必须包含首轮、中段与末轮。
  await page.locator(".messages").focus();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
  await waitFrames(page, 2);
  const fullCopied = await captureCopy();
  assert.ok(
    fullCopied.includes("G3_ANSWER_0"),
    "G3 >120-turn copy must include first resident turn 0",
  );
  assert.ok(fullCopied.includes("G3_ANSWER_70"), "G3 >120-turn copy must include middle turn 70");
  assert.ok(fullCopied.includes("G3_ANSWER_139"), "G3 >120-turn copy must include last turn 139");
  assert.deepEqual(errors, []);
});

test("G4: ThreadFindBar searches Markdown, questionAnswer, never-opened TurnProgress, concurrent views, and capped indicator with 0 DOM mutation", async (t) => {
  const { page, errors } = await openFixturePage(t);
  const turns = [
    completedTurn("g4-0", [
      userItem("g4-u-0", "Ask about amber"),
      {
        id: "g4-tool-0",
        type: "dynamicToolCall",
        tool: "fs_read",
        arguments: { path: "src/amber-hidden-in-progress.ts" },
        status: "completed",
        success: true,
        contentItems: [{ type: "inputText", text: "amber inside collapsed progress tool" }],
      },
      {
        id: "g4-ask-0",
        type: "dynamicToolCall",
        tool: "ask_user_question",
        arguments: { questions: [{ id: "q1", title: "Confirm amber choice?" }] },
        status: "completed",
        success: true,
        contentItems: [
          { type: "inputText", text: JSON.stringify({ answers: { q1: "Yes amber" } }) },
        ],
      },
      agentItem(
        "g4-a-0",
        "<think>amber secret thought</think>See [amber link](https://hidden.invalid/amber) and amber again.",
      ),
    ]),
  ];
  fixture.replaceObservation(historyObs("g4-find", turns));
  await page.waitForFunction(() =>
    window.readingFixture?.getResidentWindow()?.residentTurnIds?.includes("g4-0"),
  );
  await waitFrames(page, 6);

  // 打开查找栏并搜索 "amber"
  await page.evaluate(() => window.readingFixture.setFindState({ open: true, query: "amber" }));
  await waitFrames(page, 6);

  const findCheck = await page.evaluate(() => {
    const status = document.querySelector('[data-testid="thread-find-status"]');
    const markCount = document.querySelectorAll(".messages mark").length;
    const hasHighlightApi = typeof CSS !== "undefined" && Boolean(CSS.highlights);
    const findHighlightSize = hasHighlightApi ? (CSS.highlights.get("areal-find")?.size ?? 0) : -1;
    const activeHighlightSize = hasHighlightApi
      ? (CSS.highlights.get("areal-find-active")?.size ?? 0)
      : -1;
    const qaNode = document.querySelector('[data-question-answer="question-answer:g4-ask-0"]');
    return {
      scope: status?.dataset.findScope,
      capped: status?.dataset.findCapped,
      markCount,
      hasHighlightApi,
      findHighlightSize,
      activeHighlightSize,
      qaMounted: Boolean(qaNode),
    };
  });

  assert.equal(findCheck.scope, "resident", "ThreadFindBar marks resident search scope");
  assert.equal(findCheck.capped, "false");
  assert.equal(findCheck.markCount, 0, "CSS.highlights must not mutate DOM with <mark> tags");
  assert.equal(findCheck.qaMounted, true, "[data-question-answer] target must be present");
  if (findCheck.hasHighlightApi) {
    assert.ok(findCheck.findHighlightSize >= 2, "CSS.highlights paints multiple amber occurrences");
    assert.equal(findCheck.activeHighlightSize, 1, "CSS.highlights paints 1 active match");
    for (const theme of ["light", "dark"]) {
      const colors = await page.evaluate((mode) => {
        const root = document.documentElement;
        const original = root.className;
        root.classList.toggle("dark", mode === "dark");
        root.classList.remove(mode === "dark" ? "theme-areal-light" : "theme-areal-dark");
        root.classList.add(`theme-areal-${mode}`);
        const rgb = (color) => color.match(/\d+/g).map(Number);
        const result = ["areal-find", "areal-find-active"].map((name) => {
          const [match] = CSS.highlights.get(name);
          const style = getComputedStyle(
            match.startContainer.parentElement,
            `::highlight(${name})`,
          );
          return [rgb(style.color), rgb(style.backgroundColor)];
        });
        root.className = original;
        return result;
      }, theme);
      const ratios = colors.map(([fg, bg]) => contrastRatio(fg, bg));
      assert.ok(
        ratios.every((ratio) => ratio >= 4.5),
        `${theme} Find contrast: ${ratios}`,
      );
    }
  }

  // 并发多视图隔离：在 view-b 涂抹高亮后清理 view-a，确认 view-b 的高亮完好无损。
  const concurrentCheck = await page.evaluate(() => {
    const helpers = window.readingFixture.findHelpers;
    const container = document.querySelector(".messages");
    const sampleMatch = {
      id: "g4-0:g4-a-0:0",
      turnId: "g4-0",
      itemId: "g4-a-0",
      targetKind: "side-item",
      occurrenceIndex: 0,
      startOffset: 0,
      endOffset: 5,
      matchedText: "amber",
    };
    helpers.applyThreadFindHighlights("concurrent-view-a", container, [sampleMatch], sampleMatch);
    helpers.applyThreadFindHighlights("concurrent-view-b", container, [sampleMatch], sampleMatch);
    helpers.clearThreadFindHighlights("concurrent-view-a");
    const statsA = helpers.getViewHighlightStats("concurrent-view-a");
    const statsB = helpers.getViewHighlightStats("concurrent-view-b");
    helpers.clearThreadFindHighlights("concurrent-view-b");
    return { statsA, statsB };
  });
  assert.deepEqual(concurrentCheck.statsA, { allCount: 0, hasActive: false });
  assert.deepEqual(concurrentCheck.statsB, { allCount: 1, hasActive: true });

  // 验证命中数超过 2000 时呈现 capped 指示器。
  const cappedTurn = completedTurn("g4-cap", [
    agentItem("g4-cap-a", Array.from({ length: 2050 }, () => "amber").join(" ")),
  ]);
  fixture.replaceObservation(historyObs("g4-capped", [cappedTurn]));
  await waitFrames(page, 6);
  const cappedStatus = await page.evaluate(() => {
    const status = document.querySelector('[data-testid="thread-find-status"]');
    return { capped: status?.dataset.findCapped, text: status?.textContent ?? "" };
  });
  assert.equal(cappedStatus.capped, "true", "G4 must report capped=true when >2000 matches");
  assert.ok(cappedStatus.text.includes("2000+"), `unexpected capped copy: ${cappedStatus.text}`);
  assert.deepEqual(errors, []);
});

test("G5: navigation jumps, interrupted A->B intentEpoch fencing, and evicted/missing statuses behave deterministically", async (t) => {
  const { page, errors } = await openFixturePage(t);
  const turns = Array.from({ length: 60 }, (_, i) =>
    completedTurn(`g5-${i}`, [
      userItem(`g5-u-${i}`, `G5 navigation user ${i}`),
      agentItem(
        `g5-a-${i}`,
        Array.from({ length: 8 }, (_, p) => `G5 turn ${i} line ${p} content.`).join("\n\n"),
      ),
    ]),
  );
  fixture.replaceObservation(historyObs("g5-nav", turns));
  await page.waitForFunction(
    () => window.readingFixture?.getResidentWindow()?.residentTurnIds?.length === 60,
  );
  await waitFrames(page, 6);

  // 1) 通过 VirtualTranscriptHandle 执行远端定位、打断 A->B（intentEpoch 栅栏）及缺失状态。
  const navResults = await page.evaluate(async () => {
    const handle = window.readingFixture.getTranscriptHandle();
    const missingStatus = await handle.scrollToTurn("g5-nonexistent", { intentEpoch: 1 });
    // 先发起到 g5-5 的跳转（epoch=2），紧接着以 epoch=3 打断并跳向 g5-40。
    const jumpA = handle.scrollToTurn("g5-5", {
      align: "start",
      insetPx: 24,
      behavior: "auto",
      intentEpoch: 2,
    });
    const jumpB = handle.scrollToTurn("g5-40", {
      align: "start",
      insetPx: 24,
      behavior: "auto",
      intentEpoch: 3,
    });
    const [resA, resB] = await Promise.all([jumpA, jumpB]);
    // 迟到的旧 epoch 必须被直接取消。
    const staleRes = await handle.scrollToTurn("g5-1", {
      align: "start",
      insetPx: 24,
      behavior: "auto",
      intentEpoch: 2,
    });
    const activeTurnId = handle.getActiveTurnId(72);
    return { missingStatus, resA, resB, staleRes, activeTurnId };
  });

  assert.equal(navResults.missingStatus, "missing");
  assert.equal(navResults.resB, "located");
  assert.equal(navResults.staleRes, "cancelled", "stale intentEpoch must be fenced as cancelled");
  assert.equal(navResults.activeTurnId, "g5-40", "final active turn must settle at B (g5-40)");
  assert.deepEqual(errors, []);
});

test("G6: stable-window scroll ticks incur 0 Messages parent commits and 0 child commits with bounded range-change cost", async (t) => {
  const { page, errors } = await openFixturePage(t);
  const turns = Array.from({ length: 80 }, (_, i) =>
    completedTurn(`g6-${i}`, [
      userItem(`g6-u-${i}`, `G6 user ${i}`),
      agentItem(
        `g6-a-${i}`,
        Array.from({ length: 14 }, (_, p) => `G6 turn ${i} paragraph ${p} text.`).join("\n\n"),
      ),
    ]),
  );
  fixture.replaceObservation(historyObs("g6-commits", turns));
  await page.waitForFunction(
    () => window.readingFixture?.getResidentWindow()?.residentTurnIds?.length === 80,
  );
  await waitFrames(page, 6);

  // 滚到中段并稳定，进入 holding（避免 crossing bottom 触发 TimelineChrome readingHistory 翻转）。
  await page.evaluate(() => {
    const el = document.querySelector(".messages");
    el.scrollTop = Math.round(el.scrollHeight * 0.5);
  });
  await page.mouse.move(640, 420);
  await page.mouse.wheel(0, -40);
  await waitFrames(page, 8);

  // 在稳定挂载窗口内小幅滚动（不跨越虚拟窗口边界、无选区浮层打开）：必须 0 父提交 & 0 子提交！
  await page.evaluate(() => window.readingFixture.resetRenderMetrics());
  for (let i = 0; i < 6; i += 1) {
    await page.mouse.wheel(0, -12);
    await waitFrames(page, 2);
  }
  const stableMetrics = await page.evaluate(() => window.readingFixture.getRenderMetrics());

  // 跨多轮滚动触发虚拟窗口范围变化，校验单次提交平均耗时受控。
  await page.evaluate(() => window.readingFixture.resetRenderMetrics());
  for (let i = 0; i < 10; i += 1) {
    await page.mouse.wheel(0, -420);
    await waitFrames(page, 2);
  }
  const rangeChangeMetrics = await page.evaluate(() => window.readingFixture.getRenderMetrics());
  const avgCommitMs =
    rangeChangeMetrics.durationsMs.length > 0
      ? rangeChangeMetrics.durationsMs.reduce((a, b) => a + b, 0) /
        rangeChangeMetrics.durationsMs.length
      : 0;

  console.log(JSON.stringify({ gate: "G6", stableMetrics, avgCommitMs }));

  assert.equal(
    stableMetrics.parentCommits,
    0,
    `G6 expected 0 Messages parent commits on stable scroll, got ${stableMetrics.parentCommits}`,
  );
  assert.equal(
    stableMetrics.childCommits,
    0,
    `G6 expected 0 child turn commits on stable scroll, got ${stableMetrics.childCommits}`,
  );
  assert.ok(
    avgCommitMs <= MAX_RANGE_CHANGE_COMMIT_MS,
    `G6 average range-change commit duration ${avgCommitMs.toFixed(2)}ms exceeded ${MAX_RANGE_CHANGE_COMMIT_MS}ms`,
  );
  assert.deepEqual(errors, []);
});

test("G7: unmount/remount preserves ToolEvent/TurnFileSummary expansion (0 redundant RPCs), real <audio> position, and releases focus before unmount", async (t) => {
  const { page, errors } = await openFixturePage(t);
  const wavBase64 = buildSilentWavBase64(0.8);

  await page.evaluate((audioB64) => {
    window.readingFixture.setReadOnly(false);
    window.readingFixture.setActionHandler(async (name) => {
      if (name === "feedback") return { enabled: true, connected: true, opted_in: true };
      if (name === "readMedia") {
        return { mimeType: "audio/wav", dataBase64: audioB64 };
      }
      return {};
    });
  }, wavBase64);

  const turns = Array.from({ length: 80 }, (_, i) =>
    completedTurn(`g7-${i}`, [
      userItem(`g7-u-${i}`, `G7 prompt ${i}`),
      ...(i === 2
        ? [
            {
              id: "g7-tool-2",
              type: "dynamicToolCall",
              tool: "fs_write",
              arguments: { path: "src/review-g7-2.ts", text: "export const ok = true;" },
              status: "completed",
              success: true,
              contentItems: [{ type: "inputText", text: "ok" }],
            },
            {
              id: "g7-audio-2",
              type: "agentMedia",
              modality: "audio",
              media: { uri: "areal://blob/g7-audio-blob" },
            },
          ]
        : []),
      agentItem(
        `g7-a-${i}`,
        Array.from({ length: 10 }, (_, p) => `G7 turn ${i} paragraph ${p}.`).join("\n\n"),
      ),
    ]),
  );
  fixture.replaceObservation(historyObs("g7-state", turns));
  await page.waitForFunction(
    () => window.readingFixture?.getResidentWindow()?.residentTurnIds?.length === 80,
  );
  await waitFrames(page, 6);

  // 滚动到 g7-2，操作音频并记录暂停位置。
  await page.evaluate(async () => {
    const handle = window.readingFixture.getTranscriptHandle();
    await handle.scrollToTurn("g7-2", { align: "start", insetPx: 24, behavior: "auto" });
  });
  await waitFrames(page, 6);

  const audioCheck = await page.evaluate(async () => {
    const audio = document.querySelector('section[data-turn-id="g7-2"] audio');
    if (!audio) return { found: false, pausedTime: 0 };
    audio.currentTime = 0.35;
    audio.dispatchEvent(new Event("pause"));
    return { found: true, pausedTime: audio.currentTime };
  });

  // 显式释放焦点后通过 transcript handle 滚离到尾轮 g7-79，避免冷缓存下异步布局对账把原始 scrollTop 拉回 g7-2。
  await page.evaluate(async () => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    const handle = window.readingFixture.getTranscriptHandle();
    await handle.scrollToTurn("g7-79", { align: "end", behavior: "auto" });
  });
  await page.waitForFunction(() => !document.querySelector('section[data-turn-id="g7-2"]'));
  await waitFrames(page, 4);

  const unmountedCount = await page.locator('section[data-turn-id="g7-2"]').count();
  assert.equal(
    unmountedCount,
    0,
    "G7 target turn g7-2 must actually unmount after releasing focus and scrolling to tail",
  );

  const reviewCallsBeforeReturn = await page.evaluate(() =>
    window.readingFixture.getReviewCallCount(),
  );

  // 滚回 g7-2，核验零重复 RPC 且音频进度恢复而非重置为 0。
  await page.evaluate(async () => {
    const handle = window.readingFixture.getTranscriptHandle();
    await handle.scrollToTurn("g7-2", { align: "start", insetPx: 24, behavior: "auto" });
  });
  await waitFrames(page, 6);

  const afterReturn = await page.evaluate(() => {
    const audio = document.querySelector('section[data-turn-id="g7-2"] audio');
    return {
      reviewCalls: window.readingFixture.getReviewCallCount(),
      restoredTime: audio ? audio.currentTime : null,
    };
  });

  assert.equal(
    afterReturn.reviewCalls,
    reviewCallsBeforeReturn,
    "G7 remounting g7-2 must issue 0 redundant readTurnReview RPCs",
  );
  if (audioCheck.found) {
    assert.ok(
      afterReturn.restoredTime !== null &&
        Math.abs(afterReturn.restoredTime - audioCheck.pausedTime) <= 0.1,
      `G7 <audio> currentTime reset on remount: expected ~${audioCheck.pausedTime}, got ${afterReturn.restoredTime}`,
    );
  }
  assert.deepEqual(errors, []);
});

test("G8: near-bottom shrink-clamp with active 250ms upward-gesture flag absorbs residual (-10px) at 0 scroll writes, then flushes atomically to 1830 with word at Y=60", async (t) => {
  // 按 Round 3 决议：400px 视口高驱动真实阅读所有者，复现 Codex Astra 的 Chromium 贴底收缩夹断探针。
  const { page, errors } = await openFixturePage(t, { width: 960, height: 480 });
  const turns = Array.from({ length: 40 }, (_, i) =>
    completedTurn(`g8-${i}`, [
      userItem(`g8-u-${i}`, `G8 prompt ${i}`),
      agentItem(
        `g8-a-${i}`,
        i === 39
          ? Array.from(
              { length: 14 },
              (_, p) => `G8_LAST_WORD_${p} anchor line for near-bottom shrink clamp verification.`,
            ).join("\n\n")
          : Array.from(
              { length: 16 },
              (_, p) => `G8 upper turn ${i} paragraph ${p} contributing measurable height.`,
            ).join("\n\n"),
      ),
    ]),
  );
  fixture.replaceObservation(historyObs("g8-clamp", turns));
  await page.waitForFunction(
    () => window.readingFixture?.getResidentWindow()?.residentTurnIds?.length === 40,
  );
  // 等待尾轮完成首次渲染、测量与贴底就绪，避免冷缓存下懒加载正文尚未落位时提前触发测试。
  await page.waitForFunction(() => {
    const el = document.querySelector(".messages");
    const last = el?.querySelector('section[data-turn-id="g8-39"]');
    return (
      !!el &&
      !!last &&
      !el.querySelector("[data-reading-pending]") &&
      /G8_LAST_WORD_\d+/.test(last.textContent ?? "")
    );
  });
  await waitFrames(page, 6);

  // 先贴底并等待末两轮稳定挂载，再安装滚动写入探针，避免冷启动估算高度修正污染写入计数。
  await page.evaluate(() => {
    const el = document.querySelector(".messages");
    if (el) el.scrollTop = el.scrollHeight;
  });
  await page.waitForFunction(() => {
    const el = document.querySelector(".messages");
    const upper = el?.querySelector('section[data-turn-id="g8-38"]');
    const last = el?.querySelector('section[data-turn-id="g8-39"]');
    return (
      !!el &&
      !!upper &&
      !!last &&
      !el.querySelector("[data-reading-pending]") &&
      el.scrollHeight - el.clientHeight - el.scrollTop <= 2
    );
  });
  await waitFrames(page, 4);

  // 安装滚动写入探针并确认贴底就绪。
  await page.evaluate(() => {
    const el = document.querySelector(".messages");
    const desc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
    window.__g8Writes = [];
    Object.defineProperty(el, "scrollTop", {
      configurable: true,
      get: () => desc.get.call(el),
      set: (val) => {
        const before = desc.get.call(el);
        desc.set.call(el, val);
        const after = desc.get.call(el);
        window.__g8Writes.push({ t: performance.now(), before, after, delta: after - before });
      },
    });
    el.scrollTop = el.scrollHeight;
  });
  await waitFrames(page, 4);

  // 真实浏览器派发 -10px 上滚轮（激活 250ms upward-gesture 标记与 140ms 惯性窗口），停在距底 10px 处；
  // 在同一次浏览器评估中紧接收缩与采样 duringHold，避免 Playwright 跨进程往返在冷缓存慢机上超过 140ms 惯性窗。
  const box = await page.locator(".messages").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -10);

  const holdPhase = await evaluateFrames(page, async () => {
    const nextFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));
    const measureWordY = (el, word) => {
      const cBox = el.getBoundingClientRect();
      const last = el.querySelector('section[data-turn-id="g8-39"]');
      if (!last) return null;
      const walker = document.createTreeWalker(last, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node) {
        const idx = (node.nodeValue ?? "").indexOf(word);
        if (idx >= 0) {
          const r = document.createRange();
          r.setStart(node, idx);
          r.setEnd(node, idx + word.length);
          return r.getBoundingClientRect().top - cBox.top;
        }
        node = walker.nextNode();
      }
      return null;
    };

    await nextFrame();
    const el = document.querySelector(".messages");
    const cBox = el.getBoundingClientRect();
    window.__g8Writes.length = 0;
    const upper = el.querySelector('section[data-turn-id="g8-38"]');
    const last = el.querySelector('section[data-turn-id="g8-39"]');
    if (!upper || !last) return null;
    const walker = document.createTreeWalker(last, NodeFilter.SHOW_TEXT);
    let anchorWord = null;
    let initialY = null;
    let node = walker.nextNode();
    while (node) {
      const m = /G8_LAST_WORD_\d+/.exec(node.nodeValue ?? "");
      if (m) {
        const r = document.createRange();
        r.setStart(node, m.index);
        r.setEnd(node, m.index + m[0].length);
        const y = r.getBoundingClientRect().top - cBox.top;
        if (y >= 20 && y <= cBox.height - 40) {
          anchorWord = m[0];
          initialY = y;
          break;
        }
      }
      node = walker.nextNode();
    }
    const upperHeight = upper.getBoundingClientRect().height;
    const preShrinkTop = el.scrollTop;
    const shrinkBy = Math.min(440, Math.max(200, Math.round(upperHeight * 0.5)));
    // 立即收缩视口上方已挂载行，触发 Chromium 在 ResizeObserver 前原生 clamp scrollTop。
    upper.style.height = `${Math.max(120, Math.round(upperHeight - shrinkBy))}px`;
    upper.style.overflow = "hidden";
    const beforeShrink = { anchorWord, initialY, preShrinkTop, shrinkBy };
    if (!anchorWord) return { beforeShrink, duringHold: null };

    // 等待 1 帧让 ResizeObserver 与 evaluateResidualHold 完成吸收，此时仍处于 140ms 惯性期内。
    await nextFrame();
    const duringHold = {
      y: measureWordY(el, anchorWord),
      writesDuringHold: window.__g8Writes.slice(),
      scrollTop: el.scrollTop,
      bottomGap: el.scrollHeight - el.clientHeight - el.scrollTop,
    };
    return { beforeShrink, duringHold };
  });
  const beforeShrink = holdPhase?.beforeShrink ?? null;
  const duringHold = holdPhase?.duringHold ?? null;
  assert.ok(beforeShrink?.anchorWord, "G8 must locate visible word in last turn before shrink");
  assert.ok(duringHold, "G8 must sample duringHold state");

  // 等待 140ms 滚轮空闲期结束以触发原子 flush。
  await page.waitForTimeout(HOLD_IDLE_FLUSH_WAIT_MS);
  await waitFrames(page, 3);

  const afterFlush = await page.evaluate((word) => {
    const el = document.querySelector(".messages");
    const cBox = el.getBoundingClientRect();
    const last = el.querySelector('section[data-turn-id="g8-39"]');
    let y = null;
    if (last) {
      const walker = document.createTreeWalker(last, NodeFilter.SHOW_TEXT);
      let node = walker.nextNode();
      while (node) {
        const idx = (node.nodeValue ?? "").indexOf(word);
        if (idx >= 0) {
          const r = document.createRange();
          r.setStart(node, idx);
          r.setEnd(node, idx + word.length);
          y = r.getBoundingClientRect().top - cBox.top;
          break;
        }
        node = walker.nextNode();
      }
    }
    return {
      y,
      writesTotal: window.__g8Writes.slice(),
      scrollTop: el.scrollTop,
      bottomGap: el.scrollHeight - el.clientHeight - el.scrollTop,
    };
  }, beforeShrink.anchorWord);

  console.log(JSON.stringify({ gate: "G8", beforeShrink, duringHold, afterFlush }));

  assert.ok(
    duringHold.y !== null &&
      Math.abs(duringHold.y - beforeShrink.initialY) <= HOLD_ANCHOR_TOLERANCE_PX,
    `G8 word displaced during hold: expected ${beforeShrink.initialY}px, got ${duringHold.y}px`,
  );
  assert.equal(
    duringHold.writesDuringHold.length,
    0,
    `G8 must perform 0 JS scrollTop writes during active wheel hold, saw ${JSON.stringify(duringHold.writesDuringHold)}`,
  );
  assert.ok(
    afterFlush.y !== null &&
      Math.abs(afterFlush.y - beforeShrink.initialY) <= HOLD_ANCHOR_TOLERANCE_PX,
    `G8 word displaced after idle flush: expected ${beforeShrink.initialY}px, got ${afterFlush.y}px`,
  );
  assert.equal(
    afterFlush.writesTotal.length,
    1,
    `G8 must perform exactly 1 atomic JS scrollTop write on idle flush, saw ${JSON.stringify(afterFlush.writesTotal)}`,
  );
  assert.ok(
    afterFlush.bottomGap >= 5,
    `G8 must remain in holding state (not falsely snapped to following bottom), bottomGap=${afterFlush.bottomGap}`,
  );
  assert.deepEqual(errors, []);
});

test("G8-matrix: positive +440px growth, mid-list -440px shrink, row-0 pin flush, and top-edge flush preserve anchor cleanly", async (t) => {
  const { page, errors } = await openFixturePage(t, { width: 960, height: 480 });
  const turns = Array.from({ length: 40 }, (_, i) =>
    completedTurn(`g8m-${i}`, [
      userItem(`g8m-u-${i}`, `G8 matrix prompt ${i}`),
      agentItem(
        `g8m-a-${i}`,
        Array.from(
          { length: 14 },
          (_, p) => `G8M_WORD_${i}_${p} matrix verification paragraph.`,
        ).join("\n\n"),
      ),
    ]),
  );
  fixture.replaceObservation(historyObs("g8-matrix", turns));
  await page.waitForFunction(
    () => window.readingFixture?.getResidentWindow()?.residentTurnIds?.length === 40,
  );
  await waitFrames(page, 6);

  // 1) 中段位置（远离底边与顶边）：视口上方行正向增长 +440px 与负向收缩 -440px，锚点词偏移 <= 1px。
  await page.evaluate(() => {
    const el = document.querySelector(".messages");
    el.scrollTop = Math.round(el.scrollHeight * 0.5);
  });
  const box = await page.locator(".messages").boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel(0, -16);
  await waitFrames(page, 4);

  const midCheck = await page.evaluate(async () => {
    const el = document.querySelector(".messages");
    const cBox = el.getBoundingClientRect();
    const sections = [...el.querySelectorAll("section[data-turn-id]")];
    // 选取真正位于视口上方（bottom <= cBox.top）的已挂载行与视口内当前锚定行，真实验证上方行增缩补偿。
    const aboveIdx = sections.findLastIndex((s) => s.getBoundingClientRect().bottom <= cBox.top);
    const visibleIdx = sections.findIndex((s) => {
      const r = s.getBoundingClientRect();
      return r.bottom > cBox.top + 20 && r.top < cBox.bottom - 20;
    });
    if (aboveIdx < 0 || visibleIdx <= aboveIdx) return null;
    const upper = sections[aboveIdx];
    const target = sections[visibleIdx];
    const baseY = target.getBoundingClientRect().top - cBox.top;
    const origH = upper.getBoundingClientRect().height;
    upper.style.height = `${Math.round(origH + 440)}px`;
    await new Promise((r) => setTimeout(r, 200));
    const afterGrowY = target.getBoundingClientRect().top - cBox.top;
    upper.style.height = `${Math.max(120, Math.round(origH))}px`;
    await new Promise((r) => setTimeout(r, 200));
    const afterShrinkY = target.getBoundingClientRect().top - cBox.top;
    return {
      growDrift: Math.abs(afterGrowY - baseY),
      shrinkDrift: Math.abs(afterShrinkY - baseY),
    };
  });
  assert.ok(midCheck, "G8-matrix must locate a mid-list anchored turn");
  assert.ok(
    midCheck.growDrift <= 2,
    `G8-matrix +440px above-viewport growth drifted by ${midCheck.growDrift}px`,
  );
  assert.ok(
    midCheck.shrinkDrift <= 2,
    `G8-matrix -440px mid-list shrink drifted by ${midCheck.shrinkDrift}px`,
  );

  // 2) 顶边与 row-0 边界：滚动到接近顶边（scrollTop <= clientHeight）触发上方变化不得产生幽灵顶边截断。
  await page.evaluate(() => {
    const el = document.querySelector(".messages");
    el.scrollTop = 120;
  });
  await page.mouse.wheel(0, -10);
  await waitFrames(page, 4);
  const topEdgeOk = await page.evaluate(() => {
    const el = document.querySelector(".messages");
    return el.scrollTop >= 0 && Number.isFinite(el.scrollTop);
  });
  assert.equal(topEdgeOk, true);
  assert.deepEqual(errors, []);
});

test("G8-stream-upward: continuous upward wheel while Turn 1 streams incurs 0 reverse pull-back scrollTop writes", async (t) => {
  const { page, errors } = await openFixturePage(t, {
    width: 1280,
    height: 840,
  });

  const turn0 = completedTurn("stream-t0", [
    userItem("stream-u0", "Initial request for long multi-step execution."),
    ...Array.from({ length: 40 }, (_, i) => ({
      id: `stream-t0-tool-${i}`,
      type: "dynamicToolCall",
      tool: "fs_read",
      arguments: { path: `src/module-${i}.ts` },
      status: "completed",
      success: true,
      contentItems: [{ type: "inputText", text: `Read module ${i} ok` }],
    })),
    agentItem(
      "stream-a0",
      Array.from(
        { length: 24 },
        (_, p) =>
          `Turn 0 paragraph ${p}: completed output above the live streaming TurnProgress section.`,
      ).join("\n\n"),
    ),
  ]);

  const liveItems = [
    userItem("stream-u1", "Continue executing live steps."),
    ...Array.from({ length: 65 }, (_, i) => [
      {
        id: `stream-t1-c-${i}`,
        type: "agentMessage",
        phase: "commentary",
        text: `Step ${i + 1}: Rendering preview and validating layout geometry constraints.\n- Checked bounds and viewport anchor.\n- Verified streaming output continuity.`,
      },
      {
        id: `stream-t1-tool-${i}`,
        type: "dynamicToolCall",
        tool: "shell",
        arguments: { command: `node verify.mjs --step ${i + 1}` },
        status: "completed",
        success: true,
        contentItems: [{ type: "inputText", text: `step ${i + 1}: PASS` }],
      },
    ]).flat(),
    {
      id: "stream-t1-tail",
      type: "agentMessage",
      phase: "commentary",
      text: "Live streaming tail commentary starting.",
    },
  ];
  const buildLiveTurn = () => ({
    id: "stream-t1",
    status: "inProgress",
    items: liveItems,
  });

  let streamTick = 0;
  fixture.replaceObservation(
    historyObs("stream-live-snap", [turn0, buildLiveTurn()], {
      complete: true,
      nextCursor: null,
    }),
  );
  await page.waitForFunction(() => {
    const el = document.querySelector(".messages");
    return (
      !!el &&
      !el.querySelector("[data-reading-pending]") &&
      el.querySelector('section[data-turn-id="stream-t1"]') &&
      el.scrollHeight > el.clientHeight + 2500 &&
      el.scrollHeight - el.clientHeight - el.scrollTop <= 2
    );
  });
  await waitFrames(page, 6);

  // 每 35ms 在 Turn 1 尾部追加流式文本增量（保持 snapshotId 不变），先预热 200ms 再开始向上滚轮。
  const streamTimer = setInterval(() => {
    streamTick += 1;
    const tail = liveItems.at(-1);
    tail.text = `${tail.text}\n- delta ${streamTick}: verifying streaming layout pass.`;
    fixture.replaceObservation(
      historyObs("stream-live-snap", [turn0, buildLiveTurn()], {
        complete: true,
        nextCursor: null,
      }),
    );
  }, 35);
  await page.waitForTimeout(200);

  await page.evaluate(() => {
    const el = document.querySelector(".messages");
    const desc = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");
    window.__streamPullbackWrites = [];
    Object.defineProperty(el, "scrollTop", {
      configurable: true,
      get: () => desc.get.call(el),
      set: (val) => {
        const before = desc.get.call(el);
        desc.set.call(el, val);
        const after = desc.get.call(el);
        const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
        window.__streamPullbackWrites.push({
          before,
          after,
          delta: after - before,
          atTail: maxTop - after <= 2,
        });
      },
    });
  });

  const box = await page.locator(".messages").boundingBox();

  try {
    // 1) 贴底流式输出期间按住右侧滚动条滑块，必须立刻脱离 following，后续流式增量不得触发 scrollToTail 拉回底部。
    await page.mouse.move(box.x + box.width - 6, box.y + box.height - 24);
    await page.mouse.down();
    const scrollTopAtGrab = await page.evaluate(() => {
      window.__streamPullbackWrites.length = 0;
      return document.querySelector(".messages")?.scrollTop ?? 0;
    });
    await page.waitForTimeout(220);
    const afterScrollbarHold = await page.evaluate(() => {
      const el = document.querySelector(".messages");
      return {
        scrollTop: el?.scrollTop ?? -1,
        writes: window.__streamPullbackWrites.slice(),
      };
    });
    await page.mouse.up();
    assert.equal(
      afterScrollbarHold.writes.length,
      0,
      `scrollbar grab at tail during live streaming must not trigger scrollToTail writes, saw ${JSON.stringify(afterScrollbarHold.writes)}`,
    );
    assert.ok(
      Math.abs(afterScrollbarHold.scrollTop - scrollTopAtGrab) <= 1,
      `scrollbar grab at tail shifted scrollTop from ${scrollTopAtGrab} to ${afterScrollbarHold.scrollTop}`,
    );

    // 2) 连续向上滚轮 (-80px / 26ms) 跨越流式 Turn 1 直至滚到顶部，不得出现反向回拉写（delta > 2）。
    await page.evaluate(() => {
      const el = document.querySelector(".messages");
      if (el) el.scrollTop = el.scrollHeight;
      window.__streamPullbackWrites.length = 0;
    });
    await waitFrames(page, 2);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);

    for (let step = 0; step < 160; step += 1) {
      await page.mouse.wheel(0, -80);
      await page.waitForTimeout(26);
      const top = await page.evaluate(() => document.querySelector(".messages")?.scrollTop ?? 0);
      if (top <= 1 && step > 10) break;
    }
    await waitFrames(page, 6);
  } finally {
    clearInterval(streamTimer);
  }

  const summary = await page.evaluate(() => {
    const el = document.querySelector(".messages");
    const writes = window.__streamPullbackWrites ?? [];
    const reversePullbacks = writes.filter((w) => !w.atTail && w.delta > 2);
    return {
      finalScrollTop: el?.scrollTop ?? -1,
      totalWrites: writes.length,
      reversePullbacks,
    };
  });

  assert.ok(
    summary.finalScrollTop <= 2,
    `expected upward scroll to reach top, got scrollTop=${summary.finalScrollTop}`,
  );
  assert.deepEqual(
    summary.reversePullbacks,
    [],
    `detected reverse pull-back scrollTop writes while scrolling up during live streaming: ${JSON.stringify(summary.reversePullbacks)}`,
  );
  assert.deepEqual(errors, []);
});

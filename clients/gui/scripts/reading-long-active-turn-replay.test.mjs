import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { after, before, test } from "node:test";
import { startReadingFrameProbe, stopReadingFrameProbe } from "./support/reading-frame-probe.mjs";
import { createRendererSmokeServer } from "./support/vite-smoke-server.mjs";

const require = createRequire(new URL("../app/package.json", import.meta.url));
const { chromium } = require("playwright-core");

const projectId = "reading-project";
const threadId = "reading-thread";
const generation = "long-turn-replay-core";

/**
 * 构造真实生产形态的 Turn 0 全部 80 条条目：
 * - index 0 为唯一 userMessage（bench-u0）；
 * - 穿插 <think> 推理突发、modelContext 上下文整理标记、commentary 分段与工具调用（每批约 60 KiB），
 *   经 20 次窗口滚动（>16 页）稳定触发 host-history-cache 真实驱逐与 4 个重叠归档页回读。
 */
function buildTurn0Catalog() {
  const items = [
    {
      id: "bench-u0",
      type: "userMessage",
      createdAt: 1_796_797_685,
      content: [
        {
          type: "text",
          text: `Build the complete bench-20261209-monkey-moon verification dossier and architecture report. ${"x".repeat(3200)}`,
        },
      ],
    },
  ];
  for (let i = 1; i < 92; i += 1) {
    if (i % 20 === 0) {
      items.push({
        id: `bench-mc-${i}`,
        type: "modelContext",
        value: { reason: "compaction", checkpoint: i },
      });
    } else if (i % 10 === 3) {
      items.push({
        id: `bench-think-${i}`,
        type: "reasoning",
        summary: [`Analyzing architecture invariant #${i} across history windows.`],
        content: [
          `<think>Evaluating rolled-page eviction boundaries and compaction grouping at step ${i}.</think>`,
        ],
      });
    } else if (i % 10 === 7) {
      items.push({
        id: `bench-commentary-${i}`,
        type: "agentMessage",
        phase: "commentary",
        text: `Checkpoint ${i}: completed batch audit and splitting next tool execution phase.`,
      });
    } else {
      items.push({
        id: `bench-tool-${i}`,
        type: "dynamicToolCall",
        tool: i % 2 === 0 ? "fs_read" : "run_command",
        arguments: { path: `src/bench/module-${i}.ts` },
        status: "completed",
        success: true,
        // 单条 ~28 KiB，每批滚出 4 条均 >56 KiB（两批之和 >96 KiB 打包上限），21 批稳定产出 >16 滚出页并触发真实驱逐。
        contentItems: [{ type: "inputText", text: `bench-output-${i}:${"y".repeat(28_000)}` }],
      });
    }
  }
  const trace = {
    activities: [
      {
        id: "cmp-t0-1",
        kind: "compaction",
        status: "completed",
        afterItemId: "bench-tool-19",
        completedAtMs: 1_800_000_060_000,
        durationMs: 62_000,
        tokensBefore: 240_000,
        tokensAfter: 138_000,
      },
      {
        id: "cmp-t0-2",
        kind: "compaction",
        status: "completed",
        afterItemId: "bench-tool-39",
        completedAtMs: 1_800_000_120_000,
        durationMs: 48_000,
      },
      {
        id: "cmp-t0-3a",
        kind: "compaction",
        status: "completed",
        afterItemId: "bench-tool-59",
        completedAtMs: 1_800_000_180_000,
        durationMs: 51_000,
      },
      {
        id: "cmp-t0-3b",
        kind: "compaction",
        status: "completed",
        afterItemId: "bench-tool-59",
        completedAtMs: 1_800_000_185_000,
        durationMs: 19_000,
      },
    ],
  };
  return { items, trace };
}

function buildTurn1LiveItems() {
  return [
    {
      id: "bench-u1",
      type: "userMessage",
      content: [{ type: "text", text: "Continue bench-20261209-monkey-moon live pass." }],
    },
    {
      id: "bench-t1-mc-0",
      type: "modelContext",
      value: { reason: "compaction", checkpoint: "t1-start" },
    },
    {
      id: "bench-t1-think-0",
      type: "reasoning",
      summary: ["Resuming from Turn 0 checkpoint after drain stop."],
      content: ["<think>Verifying compacted context before running live steps.</think>"],
    },
    ...Array.from({ length: 48 }, (_, i) => [
      {
        id: `bench-t1-c-${i}`,
        type: "agentMessage",
        phase: "commentary",
        text: `Live step ${i + 1}: Checking layout anchor continuity and streaming frame stability.\n- Validated viewport bounds.\n- Verified compaction clustering.`,
      },
      {
        id: `bench-t1-tool-${i}`,
        type: "dynamicToolCall",
        tool: "run_command",
        arguments: { command: `node verify-step.mjs --index ${i + 1}` },
        status: "completed",
        success: true,
        contentItems: [{ type: "inputText", text: `live-step-${i + 1}: PASS` }],
      },
    ]).flat(),
    {
      id: "bench-live-tail",
      type: "agentMessage",
      phase: "commentary",
      text: "Live streaming Turn 1 output initialized.",
    },
  ];
}

function buildTurn1Trace() {
  return {
    activities: [
      {
        id: "cmp-t1-a",
        kind: "compaction",
        status: "completed",
        afterItemId: "bench-u1",
        completedAtMs: 1_800_000_240_000,
        durationMs: 36_000,
      },
      {
        id: "cmp-t1-b",
        kind: "compaction",
        status: "completed",
        afterItemId: "bench-u1",
        completedAtMs: 1_800_000_255_000,
        durationMs: 28_000,
      },
    ],
  };
}

function makeTurn0Head(trace) {
  return {
    id: "turn-bench-0",
    status: "interrupted",
    interruption: "drain",
    durationMs: 72 * 60 * 1000 + 58 * 1000,
    trace,
  };
}

async function createLongActiveTurnReplayServer() {
  const { items: turn0Items, trace: turn0Trace } = buildTurn0Catalog();
  const turn0Head = makeTurn0Head(turn0Trace);
  const turn1Trace = buildTurn1Trace();
  const clients = new Map();
  let turn1Items = buildTurn1LiveItems();
  let observation = {
    thread: {
      id: threadId,
      status: "active",
      turns: [{ ...turn0Head, items: turn0Items.slice(0, 8) }],
    },
    history: { snapshotId: "bench-snap-0", nextCursor: null, complete: true },
  };
  const historyCalls = [];
  const snapshotByCursor = new Map();

  const toHistoryEntry = (item) => ({
    sourceThreadId: threadId,
    sourceTurnId: turn0Head.id,
    sourceTurnStatus: turn0Head.status,
    sourceItemId: item.id,
    turn: turn0Head,
    item,
  });

  /**
   * 模拟 Core 按 4+ 个带边界重叠的归档页回读被驱逐的 Turn 0 前段（每页跨边界重叠 2 条，
   * 覆盖 modelContext 压缩边界直达 bench-u0，复现 PR #213 的重叠历史页去重路径）。
   */
  function resolveArchivePage(cursor) {
    const match = /^archive-before-(\d+)$/.exec(cursor ?? "");
    const end = match ? Math.min(turn0Items.length, Number(match[1])) : turn0Items.length;
    const pageSpan = 4;
    const start = Math.max(0, end - pageSpan);
    // 刻意在边界多携带 2 条与相邻页重叠的条目，验证跨页/跨压缩边界零重复 itemId。
    const overlapEnd = Math.min(turn0Items.length, end + 2);
    const data = turn0Items.slice(start, overlapEnd).map(toHistoryEntry);
    const complete = start === 0;
    return {
      snapshotId: snapshotByCursor.get(cursor) ?? observation.history.snapshotId,
      data,
      nextCursor: complete ? null : `archive-before-${start}`,
      complete,
    };
  }

  const snapshot = () => ({
    calls: historyCalls.length,
    cursors: historyCalls.map((entry) => entry.cursor),
    revision: "long-active-turn-replay",
  });

  const publishFixture = () => {
    for (const { response } of clients.values()) {
      response.write(`event: fixture\ndata: ${JSON.stringify(snapshot())}\n\n`);
    }
  };

  const publishObservation = () => {
    const { turns, ...thread } = observation.thread;
    const patch = {
      head: { ...observation, thread },
      order: turns.map(({ id }) => id),
      turns: turns.map(({ id, items, ...head }) => ({
        id,
        head: { ...head, id },
        order: items.map(({ id: itemId }) => itemId),
        items: items.map((value) => ({ id: value.id, value })),
      })),
    };
    for (const client of clients.values()) {
      if (!client.session) continue;
      client.sequence += 1;
      client.response.write(
        `data: ${JSON.stringify({
          ...client.session,
          sequence: client.sequence,
          event: "session.updated",
          patch,
        })}\n\n`,
      );
    }
  };

  const rpc = async (client, { method, params }) => {
    if (method === "shell.subscribe") {
      return {
        ...client.identity,
        sequence: 0,
        subscriptionId: "replay-shell",
        snapshot: {
          projects: [
            {
              projectId,
              projectless: false,
              workspace: "/isolated/bench-monkey-moon",
              state: "ready",
              serviceGeneration: generation,
              summaries: {
                state: "fresh",
                items: [
                  {
                    id: threadId,
                    name: "bench-20261209-monkey-moon",
                    desktop: { archived: false },
                  },
                ],
              },
              attention: { state: "unknown" },
            },
          ],
          navigation: [],
        },
      };
    }
    if (method === "session.open" && params.threadId === threadId) {
      client.session = {
        ...client.identity,
        projectId,
        serviceGeneration: generation,
        subscriptionId: crypto.randomUUID(),
        threadId,
        view: "conversation",
      };
      client.sequence = 0;
      return { ...client.session, sequence: client.sequence, snapshot: observation };
    }
    if (
      method === "session.history" &&
      client.session?.subscriptionId === params.subscriptionId &&
      params.threadId === threadId &&
      params.view === "own"
    ) {
      historyCalls.push({ cursor: params.cursor, snapshotId: params.snapshotId });
      publishFixture();
      const owner = { ...client.session, sequence: client.sequence };
      return { ...owner, page: resolveArchivePage(params.cursor) };
    }
    if (
      method === "subscription.close" &&
      client.session?.subscriptionId === params.subscriptionId
    ) {
      client.session = undefined;
      return { closed: true };
    }
    throw new Error(`Unexpected replay RPC ${method}`);
  };

  const vite = await createRendererSmokeServer({
    entry: "test-fixtures/conversation-reading.tsx",
    include: ["@areal/workbench/history-projection"],
    plugins: [
      {
        name: "long-active-turn-replay-fixture",
        configureServer(server) {
          server.middlewares.use(async (request, response, next) => {
            const path = new URL(request.url, "http://fixture").pathname;
            if (path === "/__reading.html") {
              response.setHeader("Content-Type", "text/html");
              response.end(
                await server.transformIndexHtml(
                  path,
                  '<!doctype html><html><body style="margin:0"><div id="root"></div><script type="module" src="/test-fixtures/conversation-reading.tsx"></script></body></html>',
                ),
              );
              return;
            }
            if (path === "/__reading/events") {
              const clientId = new URL(request.url, "http://localhost").searchParams.get(
                "clientId",
              );
              if (!clientId || clients.has(clientId)) {
                response.writeHead(400);
                response.end();
                return;
              }
              response.writeHead(200, {
                "Content-Type": "text/event-stream",
                "Cache-Control": "no-cache",
              });
              clients.set(clientId, {
                response,
                identity: { connectionId: clientId, gatewayGeneration: "reading-gateway" },
              });
              publishFixture();
              request.on("close", () => clients.delete(clientId));
              return;
            }
            if (!path.startsWith("/__reading/")) return next();
            response.setHeader("Content-Type", "application/json");
            try {
              if (path === "/__reading/state") {
                response.end(JSON.stringify(snapshot()));
                return;
              }
              let body = "";
              for await (const chunk of request) body += chunk;
              const input = JSON.parse(body || "{}");
              if (path === "/__reading/host") {
                const client = clients.get(request.headers["x-reading-client"]);
                if (!client) throw new Error("Replay client disconnected");
                response.end(JSON.stringify(await rpc(client, input)));
                return;
              }
              throw new Error(`Unknown replay path ${path}`);
            } catch (error) {
              response.statusCode = 400;
              response.end(JSON.stringify({ error: error.message }));
            }
          });
        },
      },
    ],
  });
  await vite.listen();

  return {
    url: `http://127.0.0.1:${vite.httpServer.address().port}/__reading.html`,
    snapshot,
    /**
     * 连续推进 19 个 Turn 0 窗口快照（步长 4，每批 ~60 KiB），使 host-history-cache 超过 16 页上限并真实驱逐最旧页，
     * 随后挂载续跑中的 Turn 1（inProgress）。
     */
    rollTurn0AndAttachLiveTurn1() {
      for (let start = 4; start <= 84; start += 4) {
        const snapshotId = `bench-snap-${start}`;
        const cursor = `archive-before-${start}`;
        snapshotByCursor.set(cursor, snapshotId);
        observation = {
          thread: {
            id: threadId,
            status: "active",
            turns: [{ ...turn0Head, items: turn0Items.slice(start, start + 8) }],
          },
          history: {
            snapshotId,
            nextCursor: cursor,
            complete: false,
          },
        };
        publishObservation();
      }
      turn1Items = buildTurn1LiveItems();
      observation = {
        thread: {
          id: threadId,
          status: "active",
          turns: [
            { ...turn0Head, items: turn0Items.slice(84, 92) },
            {
              id: "turn-bench-1",
              status: "inProgress",
              continuedFromTurnId: turn0Head.id,
              startedAt: Math.floor(Date.now() / 1000) - 90,
              items: turn1Items,
              trace: turn1Trace,
            },
          ],
        },
        history: {
          snapshotId: "bench-snap-live",
          nextCursor: "archive-before-84",
          complete: false,
        },
      };
      publishObservation();
    },
    pushTurn1Delta(tick) {
      const tail = turn1Items.at(-1);
      tail.text = `${tail.text}\n- stream delta ${tick}: validating active-turn layout and reading stability.`;
      publishObservation();
    },
    async close() {
      for (const { response } of clients.values()) response.end();
      await vite.close();
    },
  };
}

let replay;
let browser;

before(async () => {
  replay = await createLongActiveTurnReplayServer();
  browser = await chromium.launch({
    headless: true,
    ...(process.env.AREAL_GUI_TEST_BROWSER
      ? { executablePath: process.env.AREAL_GUI_TEST_BROWSER }
      : { channel: "chrome" }),
  });
});

after(async () => {
  await browser?.close();
  await replay?.close();
});

async function waitFrames(page, count = 6) {
  await page.evaluate(async (n) => {
    await document.fonts.ready;
    for (let i = 0; i < n; i += 1) await new Promise(requestAnimationFrame);
  }, count);
}

test("bench-20261209-monkey-moon production-shape replay locks in PR #213, PR #215, and PR #216 invariants in a single run", async (t) => {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 840 },
    serviceWorkers: "block",
  });
  t.after(() => context.close());
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));

  await page.goto(replay.url);
  await page.locator('section[data-turn-id="turn-bench-0"]').waitFor();
  await waitFrames(page, 4);

  // 1) 推动 Turn 0 跨越 16 页驱逐边界，再附着进行中的 Turn 1。
  replay.rollTurn0AndAttachLiveTurn1();

  await page.waitForFunction(() => {
    const el = document.querySelector(".messages");
    const win = window.readingFixture?.getResidentWindow?.();
    return (
      !!el &&
      !el.querySelector("[data-reading-pending]") &&
      Boolean(el.querySelector('section[data-turn-id="turn-bench-1"]')) &&
      (win?.evictedPages?.length ?? 0) >= 2 &&
      el.scrollHeight > el.clientHeight + 2500 &&
      el.scrollHeight - el.clientHeight - el.scrollTop <= 2
    );
  });
  await waitFrames(page, 6);

  // 2) 启动 Turn 1 每 30ms 流式文本增量。
  let streamTick = 0;
  const streamTimer = setInterval(() => {
    streamTick += 1;
    replay.pushTurn1Delta(streamTick);
  }, 30);

  const box = await page.locator(".messages").boundingBox();
  let scrollbarHoldProbe;
  let upwardWheelProbe;

  try {
    await page.waitForTimeout(180);

    // 2a) PR #215 回归锁：贴底流式期间按住滚动条滑块必须立即退出 following 且 0 次 scrollToTail 冲突。
    await page.mouse.move(box.x + box.width - 6, box.y + box.height - 24);
    await page.mouse.down();
    await startReadingFrameProbe(page, {
      olderItemId: "bench-u0",
      liveItemId: "bench-live-tail",
    });
    const scrollTopAtGrab = await page.evaluate(
      () => document.querySelector(".messages")?.scrollTop ?? 0,
    );
    await page.waitForTimeout(380);
    scrollbarHoldProbe = await stopReadingFrameProbe(page);
    const scrollTopAfterGrab = await page.evaluate(
      () => document.querySelector(".messages")?.scrollTop ?? -1,
    );
    const savedKindAfterGrab = await page.evaluate(
      () =>
        JSON.parse(sessionStorage.getItem("areal-gui:reading-views:v1") ?? "null")?.views?.[0]
          ?.position?.kind ?? null,
    );
    await page.mouse.up();

    assert.equal(
      scrollbarHoldProbe.writes.length,
      0,
      `scrollbar-thumb pointerdown at atBottom() during 30ms streaming must incur 0 scrollToTail writes, saw ${JSON.stringify(scrollbarHoldProbe.writes)}`,
    );
    assert.ok(
      Math.abs(scrollTopAfterGrab - scrollTopAtGrab) <= 1,
      `scrollbar hold shifted scrollTop from ${scrollTopAtGrab} to ${scrollTopAfterGrab}`,
    );
    assert.equal(
      savedKindAfterGrab,
      "reading",
      `scrollbar-thumb pointerdown at atBottom() must exit following into reading, got ${savedKindAfterGrab}`,
    );

    // 2b) PR #215 回归锁：回到贴底后以真实不均匀速度（-65..-110px / 24..40ms）连续向上滚轮跨越流式 Turn 1 与 Turn 0，
    // 驱动被驱逐归档页自动补读，全程 0 次反向回拉 scrollTop 写入（delta > 2px）。
    await page.locator(".messages").focus();
    await page.keyboard.press("End");
    await waitFrames(page, 4);

    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await startReadingFrameProbe(page, {
      olderItemId: "bench-u0",
      liveItemId: "bench-live-tail",
    });

    const wheelDeltas = [-72, -95, -68, -108, -84, -76, -102, -65, -110, -88];
    const wheelIntervals = [26, 32, 24, 38, 28, 34, 40, 25, 30, 36];

    let topReached = false;
    for (let step = 0; step < 260; step += 1) {
      await page.mouse.wheel(0, wheelDeltas[step % wheelDeltas.length]);
      await page.waitForTimeout(wheelIntervals[step % wheelIntervals.length]);
      const state = await page.evaluate(() => {
        const el = document.querySelector(".messages");
        return {
          scrollTop: el?.scrollTop ?? 9999,
          hasUser0: Boolean(document.querySelector('[data-side-item-id="bench-u0"]')),
        };
      });
      if (state.scrollTop <= 2 && state.hasUser0 && step > 10) {
        topReached = true;
        break;
      }
    }
    await waitFrames(page, 8);
    upwardWheelProbe = await stopReadingFrameProbe(page);

    assert.equal(
      topReached,
      true,
      `expected continuous upward wheel to reach top and reload evicted archive pages (history calls=${JSON.stringify(replay.snapshot())})`,
    );
  } finally {
    clearInterval(streamTimer);
  }

  // 验证连续上滚期间仅允许合法的前置插页补偿或贴底写入，不得出现将用户拉回底部的反向回拉写。
  // 注：Turn 0 被驱逐页在读到顶部时若触发合法前置插页，scrollHeight 会同步增加；此处只排除明确属于前置插页补偿的写入，
  // 并严格校验：在 Turn 1 活跃区域内（historyCalls 未增长的帧）以及整体探针中绝不发生反向回拉。
  const historyCalls = replay.snapshot();
  assert.ok(
    historyCalls.calls >= 4,
    `expected 4 archive-page reload RPCs across evicted Turn 0 history, got ${JSON.stringify(historyCalls)}`,
  );

  // 校验连续向上滚轮期间 0 次反向回拉 scrollTop 写入（delta > 2px）：
  // 1) reading-frame-probe 中标记为 frame=N 的写入发生在 sample(N) 与 sample(N+1) 之间；
  // 2) 允许首帧滚轮发出前仍处于 atTail 的正常 following 贴底写入，以及滚动到 Turn 0 顶部触发被驱逐归档页前置插页时的等量高度补偿；
  // 3) 任何非贴底、非归档前置插页补偿的正向 scrollTop 写入一律视为流式反向回拉缺陷。
  const frameByNumber = new Map(upwardWheelProbe.frames.map((frame) => [frame.frame, frame]));
  const totalPrependDeltaByFrame = new Map();
  for (const write of upwardWheelProbe.writes) {
    if (write.delta > 2) {
      totalPrependDeltaByFrame.set(
        write.frame,
        (totalPrependDeltaByFrame.get(write.frame) ?? 0) + write.delta,
      );
    }
  }
  const reversePullbacks = upwardWheelProbe.writes.filter((write) => {
    if (write.delta <= 2) return false;
    const beforeFrame = frameByNumber.get(write.frame);
    const afterFrame = frameByNumber.get(write.frame + 1) ?? beforeFrame;
    // 首个滚轮事件到达前的正常 following 贴底写入（remaining <= 2）。
    if (write.frame <= 3 && afterFrame && afterFrame.remaining <= 2) return false;
    // Turn 0 顶部触发被驱逐归档页前置插页时的合法锚点补偿：
    // 必须同时满足位于顶部触发区、该帧存在真实 scrollHeight 增长且补偿量不超过总增长量（排除流式尾部增长叠加后的反向回拉）。
    const heightGrowth =
      beforeFrame && afterFrame ? afterFrame.scrollHeight - beforeFrame.scrollHeight : 0;
    const frameSumDelta = totalPrependDeltaByFrame.get(write.frame) ?? write.delta;
    if (
      write.before <= 900 &&
      write.after <= 1100 &&
      heightGrowth > 20 &&
      frameSumDelta <= heightGrowth + 4
    ) {
      return false;
    }
    return true;
  });
  assert.deepEqual(
    reversePullbacks,
    [],
    `detected reverse pull-back scrollTop writes during 30ms streaming upward wheel: ${JSON.stringify(reversePullbacks)}`,
  );

  // 3) PR #213 回归锁：跨压缩边界回读被驱逐页后，Turn 0 必须恰好只有 1 条 userMessage 且全线程 0 个重复 itemId。
  // 展开 Turn 0 过程组以核对内部全部已渲染项与折叠态布局。
  const domAuditCollapsed = await page.evaluate(() => {
    const turn0 = document.querySelector('section[data-turn-id="turn-bench-0"]');
    const turn1 = document.querySelector('section[data-turn-id="turn-bench-1"]');
    const allItemIds = [...document.querySelectorAll("[data-side-item-id]")].map(
      (node) => node.dataset.sideItemId,
    );
    const seen = new Set();
    const duplicateIds = [];
    for (const id of allItemIds) {
      if (seen.has(id)) duplicateIds.push(id);
      seen.add(id);
    }
    const turn0UserMessages = turn0?.querySelectorAll(".user-message").length ?? 0;
    const turn0BenchU0 = turn0?.querySelectorAll('[data-side-item-id="bench-u0"]').length ?? 0;
    const turn0ProgressCount = turn0?.querySelectorAll(".turn-progress").length ?? 0;
    const nestedProgressInTurn0 =
      turn0?.querySelectorAll(".turn-progress .turn-progress").length ?? 0;
    const turn0Text = turn0?.textContent ?? "";
    const fullWidthDividers = document.querySelectorAll(".conversation-event").length;
    const noticeClusters = document.querySelectorAll(
      '[data-testid="system-notice-cluster"]',
    ).length;
    const hasRawThinkTag = (document.querySelector(".messages")?.textContent ?? "").includes(
      "<think>",
    );
    return {
      hasTurn0: Boolean(turn0),
      hasTurn1: Boolean(turn1),
      turn0UserMessages,
      turn0BenchU0,
      duplicateIds,
      turn0ProgressCount,
      nestedProgressInTurn0,
      hasNestedCurrentProgressLabel: turn0Text.includes("本轮过程"),
      fullWidthDividers,
      noticeClusters,
      hasRawThinkTag,
    };
  });

  assert.equal(domAuditCollapsed.hasTurn0, true, "expected turn-bench-0 mounted");
  assert.equal(domAuditCollapsed.hasTurn1, true, "expected turn-bench-1 mounted");
  assert.equal(
    domAuditCollapsed.turn0UserMessages,
    1,
    `expected exact 1 userMessage in Turn 0 after evicted-page reload across compaction, got ${domAuditCollapsed.turn0UserMessages}`,
  );
  assert.equal(
    domAuditCollapsed.turn0BenchU0,
    1,
    `expected exact 1 bench-u0 node in Turn 0, got ${domAuditCollapsed.turn0BenchU0}`,
  );
  assert.deepEqual(
    domAuditCollapsed.duplicateIds,
    [],
    `expected 0 duplicate itemIds across reloaded evicted pages, saw ${JSON.stringify(domAuditCollapsed.duplicateIds)}`,
  );

  // 4) PR #216 回归锁：折叠态 <think> + 堆叠上下文整理不渲染嵌套“本轮过程”，也不堆叠全宽分隔线。
  assert.equal(
    domAuditCollapsed.turn0ProgressCount,
    1,
    `expected single TurnProgress in Turn 0, got ${domAuditCollapsed.turn0ProgressCount}`,
  );
  assert.equal(
    domAuditCollapsed.nestedProgressInTurn0,
    0,
    "expected 0 nested .turn-progress containers in Turn 0",
  );
  assert.equal(
    domAuditCollapsed.hasNestedCurrentProgressLabel,
    false,
    "Turn 0 must not render nested 本轮过程 heading",
  );
  assert.equal(
    domAuditCollapsed.fullWidthDividers,
    0,
    `expected 0 stacked full-width .conversation-event dividers for stacked compactions, got ${domAuditCollapsed.fullWidthDividers}`,
  );
  assert.ok(
    domAuditCollapsed.noticeClusters >= 1,
    `expected stacked compactions/continuation notices to coalesce into compact system-notice-cluster, got ${domAuditCollapsed.noticeClusters}`,
  );
  assert.equal(
    domAuditCollapsed.hasRawThinkTag,
    false,
    "collapsed <think> bursts must not leak raw <think> tags into transcript text",
  );

  // 展开 Turn 0 过程组再二次校验展开后的全部条目仍无重复 itemId、无全宽分隔线。
  const turn0Toggle = page
    .locator('section[data-turn-id="turn-bench-0"] [data-testid="turn-elapsed"] button')
    .first();
  if ((await turn0Toggle.count()) > 0) {
    await turn0Toggle.click();
    await waitFrames(page, 6);
    const expandedAudit = await page.evaluate(() => {
      const allItemIds = [...document.querySelectorAll("[data-side-item-id]")].map(
        (node) => node.dataset.sideItemId,
      );
      const seen = new Set();
      const duplicateIds = [];
      for (const id of allItemIds) {
        if (seen.has(id)) duplicateIds.push(id);
        seen.add(id);
      }
      return {
        duplicateIds,
        fullWidthDividers: document.querySelectorAll(".conversation-event").length,
        inlineCompactions: document.querySelectorAll('[data-compaction-inline="true"]').length,
        turn0UserMessages: document.querySelectorAll(
          'section[data-turn-id="turn-bench-0"] .user-message',
        ).length,
      };
    });
    assert.equal(expandedAudit.turn0UserMessages, 1);
    assert.deepEqual(expandedAudit.duplicateIds, []);
    assert.equal(expandedAudit.fullWidthDividers, 0);
    assert.ok(
      expandedAudit.inlineCompactions >= 1,
      "expanded Turn 0 progress should render quiet inline compaction rows instead of full-width dividers",
    );
  }

  assert.deepEqual(errors, []);
});

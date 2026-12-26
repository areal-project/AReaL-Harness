#!/usr/bin/env node
// 可复现的 Composer 发送与追发平滑度基准脚本（6 场景，真实 Host/Core/Runtime + Built Renderer + 本地 SSE 假模型）。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertApplicationStopped,
  readFixtureHost,
  stopFixtureHost,
} from "./application-cleanup.mjs";
import { respondToSessionName } from "./model-fixture.mjs";
import { createProjectConversation, selectConversation } from "./smoke-navigation.mjs";
import {
  approveWebWorkbench,
  launchWebWorkbenchBrowser,
  openProjectInWeb,
  sendReady,
  startWebWorkbenchHost,
} from "./support/journey-fixture.mjs";
import { readCoreThread } from "./support/core-observation.mjs";
import { makeTempDir } from "./support/temp.mjs";

const gui = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const root = resolve(gui, "../..");
const binary = process.env.AREAL_CORE_BIN || join(root, "target/debug/areal");
assert.ok(binary && isAbsolute(binary), "Set AREAL_CORE_BIN to an absolute Core binary path");

// 隔离 HOME 运行时固定只读的本机 Playwright 浏览器缓存，避免重新下载或找不到浏览器。
if (process.platform === "darwin" && !process.env.PLAYWRIGHT_BROWSERS_PATH) {
  process.env.PLAYWRIGHT_BROWSERS_PATH = join(homedir(), "Library/Caches/ms-playwright");
}
process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = "1";

const ALL_SCENARIOS = [
  "warm_new_session_burst",
  "cold_activating_project_burst",
  "live_idle_thread_burst",
  "stale_persisted_thread_burst",
  "running_turn_queue_steer_controls",
  "ime_and_failure_safety",
];

function parseArgs(argv) {
  const args = { out: null, assertSlo: false, scenarios: [...ALL_SCENARIOS] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--out") {
      args.out = argv[++i] ?? null;
    } else if (token === "--assert-slo") {
      args.assertSlo = true;
    } else if (token === "--scenarios") {
      const csv = argv[++i] ?? "";
      args.scenarios = csv
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }
  return args;
}

const cli = parseArgs(process.argv.slice(2));
const round1 = (value) =>
  typeof value === "number" && Number.isFinite(value) ? Math.round(value * 10) / 10 : value;

async function sleep(ms) {
  await new Promise((done) => setTimeout(done, ms));
}

async function until(read, label, timeout = 25_000, interval = 25) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await sleep(interval);
  }
  throw new Error(`Timeout: ${label}`);
}

/** 轮询直到 read() 返回真值或超时返回 null；read() 抛出的真实异常不吞掉。 */
async function pollUntil(read, timeout = 10_000, interval = 25) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await sleep(interval);
  }
  return null;
}

/** 本地 SSE 假模型：支持默认 120ms 快速回复与 [slow] 2000ms TTFT 慢流式回复。 */
async function startBenchModel() {
  const requests = [];
  const activeTimers = new Set();
  const activeResponses = new Set();
  const server = createServer(async (req, res) => {
    try {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw || "{}");
      if (respondToSessionName(body, res)) return;
      const messages = Array.isArray(body.messages) ? body.messages : [];
      const userMessages = messages
        .filter((m) => m.role === "user")
        .map((m) =>
          typeof m.content === "string"
            ? m.content
            : Array.isArray(m.content)
              ? m.content
                  .filter((part) => part.type === "text")
                  .map((part) => part.text)
                  .join("")
              : "",
        )
        .filter((text) => !text.startsWith("AReaL runtime context (not a user request):"));
      const lastUser = userMessages.at(-1) ?? "";
      const receivedAt = performance.now();
      const entry = {
        index: requests.length,
        userText: lastUser,
        allUsers: userMessages,
        receivedAt,
        sseFirstAt: null,
        doneAt: null,
      };
      requests.push(entry);
      const isSlow = lastUser.includes("[slow]");
      const ttftMs = isSlow ? 2000 : 120;
      const tailMs = isSlow ? 1600 : 80;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.flushHeaders();
      activeResponses.add(res);
      let closed = false;
      res.once("close", () => {
        closed = true;
        activeResponses.delete(res);
      });
      const emit = (delta, finish = null) =>
        `data: ${JSON.stringify({
          id: `bench-${entry.index}`,
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;
      const t1 = setTimeout(() => {
        activeTimers.delete(t1);
        if (closed || res.writableEnded) return;
        entry.sseFirstAt = performance.now();
        res.write(emit({ content: `REPLY_FOR[${lastUser}] ` }));
        const t2 = setTimeout(() => {
          activeTimers.delete(t2);
          if (closed || res.writableEnded) return;
          entry.doneAt = performance.now();
          res.write(emit({ content: "DONE" }, "stop"));
          res.end("data: [DONE]\n\n");
        }, tailMs);
        activeTimers.add(t2);
      }, ttftMs);
      activeTimers.add(t1);
    } catch {
      if (!res.writableEnded) res.destroy();
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    port: server.address().port,
    requests,
    close() {
      for (const timer of activeTimers) clearTimeout(timer);
      activeTimers.clear();
      for (const res of activeResponses) {
        if (!res.writableEnded) res.end();
      }
      activeResponses.clear();
      server.closeAllConnections();
      server.close();
    },
  };
}

/** 注入页面级微观测探针：节点重挂载、失焦时长、rAF 帧间隔、LongTask 与阻断态旋转按钮。 */
const BENCH_PROBE_INIT_SCRIPT = () => {
  if (window.__arealBenchProbe) return;
  const state = {
    active: false,
    t0: 0,
    initialEditor: null,
    lastEditor: null,
    editorRemountCount: 0,
    focusLostAt: null,
    focusLossMs: 0,
    maxFrameGapMs: 0,
    lastRafAt: null,
    seenFirstRaf: false,
    longTaskMaxMs: 0,
    blockingSpinnerCount: 0,
    wasBlockingSpinner: false,
    t1BubbleMs: null,
    t1Text: null,
    enter2At: null,
    enter2Text: null,
    enter2AcceptedMs: null,
    rafId: 0,
    observer: null,
    longTaskObserver: null,
    events: [],
  };

  const editorNode = () => document.querySelector('[data-testid="chat-input"]');
  const editorText = () => (editorNode()?.innerText ?? "").replaceAll("\u200b", "").trim();

  const isBlockingSpinnerNow = () => {
    const btn = document.querySelector('[data-testid="chat-send-button"]');
    if (!btn) return false;
    const disabled = btn.hasAttribute("disabled") || btn.getAttribute("aria-disabled") === "true";
    const hasSpinner = Boolean(
      btn.querySelector(
        '.aui-spinner, .areal-visible-spin, .animate-spin, [role="progressbar"], [role="status"], svg.lucide-loader, svg.lucide-loader-circle, svg.lucide-loader-2, .spinner',
      ),
    );
    return disabled && hasSpinner;
  };

  const checkDom = (now = performance.now()) => {
    if (!state.active) return;
    const ed = editorNode();
    if (ed) {
      if (!state.initialEditor) {
        state.initialEditor = ed;
        state.lastEditor = ed;
      } else if (ed !== state.lastEditor) {
        state.editorRemountCount += 1;
        state.lastEditor = ed;
        state.events.push({ type: "remount", ms: now - state.t0 });
      }
    }

    const activeEl = document.activeElement;
    const focused = Boolean(ed && (activeEl === ed || ed.contains(activeEl)));
    if (!focused) {
      if (state.focusLostAt === null) {
        state.focusLostAt = now;
      }
    } else if (state.focusLostAt !== null) {
      state.focusLossMs += now - state.focusLostAt;
      state.focusLostAt = null;
    }

    const spinner = isBlockingSpinnerNow();
    if (spinner && !state.wasBlockingSpinner) {
      state.blockingSpinnerCount += 1;
      state.events.push({ type: "blocking_spinner", ms: now - state.t0 });
    }
    state.wasBlockingSpinner = spinner;

    if (state.t1Text && state.t1BubbleMs === null) {
      const bubbles = document.querySelectorAll(
        '[data-testid="pending-message"] .user-bubble, .user-message-body',
      );
      for (const el of bubbles) {
        if ((el.textContent ?? "").includes(state.t1Text)) {
          state.t1BubbleMs = now - state.t0;
          break;
        }
      }
    }

    if (state.enter2At !== null && state.enter2Text && state.enter2AcceptedMs === null) {
      const cleared = editorText() === "";
      const inQueueOrBubble = Array.from(
        document.querySelectorAll(
          '.composer-queue-copy, .composer-queue-row, [data-testid="pending-message"] .user-bubble, .user-message-body',
        ),
      ).some((el) => (el.textContent ?? "").includes(state.enter2Text));
      if (cleared && inQueueOrBubble) {
        state.enter2AcceptedMs = now - state.enter2At;
      }
    }
  };

  const tick = (now) => {
    if (!state.active) return;
    if (!state.seenFirstRaf) {
      state.seenFirstRaf = true;
      // 首个 rAF 锚定到提交起点 t0（取 rAF 时间戳与实际执行时刻较大值），确保首帧前的同步阻塞绝不漏测。
      const firstGap = Math.max(now, performance.now()) - state.t0;
      if (firstGap > state.maxFrameGapMs) state.maxFrameGapMs = firstGap;
    } else if (state.lastRafAt !== null) {
      const gap = now - state.lastRafAt;
      if (gap > state.maxFrameGapMs) state.maxFrameGapMs = gap;
    }
    state.lastRafAt = now;
    checkDom(now);
    state.rafId = requestAnimationFrame(tick);
  };

  window.__arealBenchProbe = {
    start(t1Text) {
      this.stop();
      state.active = true;
      state.seenFirstRaf = false;
      state.t0 = performance.now();
      state.initialEditor = editorNode();
      state.lastEditor = state.initialEditor;
      state.editorRemountCount = 0;
      state.focusLostAt = null;
      state.focusLossMs = 0;
      state.maxFrameGapMs = 0;
      state.lastRafAt = state.t0;
      state.longTaskMaxMs = 0;
      state.blockingSpinnerCount = 0;
      state.wasBlockingSpinner = isBlockingSpinnerNow();
      state.t1BubbleMs = null;
      state.t1Text = t1Text ?? null;
      state.enter2At = null;
      state.enter2Text = null;
      state.enter2AcceptedMs = null;
      state.events = [];
      state.observer = new MutationObserver(() => checkDom(performance.now()));
      state.observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
      });
      try {
        state.longTaskObserver = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) {
            if (entry.duration > state.longTaskMaxMs) {
              state.longTaskMaxMs = entry.duration;
            }
          }
        });
        state.longTaskObserver.observe({ type: "longtask", buffered: false });
      } catch {}
      state.rafId = requestAnimationFrame(tick);
      return state.t0;
    },
    markEnter2(text) {
      state.enter2At = performance.now();
      state.enter2Text = text;
      checkDom(state.enter2At);
      return state.enter2At - state.t0;
    },
    snapshot() {
      const now = performance.now();
      if (state.active && !state.seenFirstRaf) {
        const firstGap = now - state.t0;
        if (firstGap > state.maxFrameGapMs) state.maxFrameGapMs = firstGap;
      }
      checkDom(now);
      let focusLoss = state.focusLossMs;
      if (state.focusLostAt !== null) {
        focusLoss += now - state.focusLostAt;
      }
      return {
        t1_bubble_ms: state.t1BubbleMs,
        enter2_accepted_ms: state.enter2AcceptedMs,
        editor_remount_count: state.editorRemountCount,
        focus_loss_ms: focusLoss,
        max_frame_gap_ms: state.maxFrameGapMs,
        long_task_max_ms: state.longTaskMaxMs,
        blocking_spinner_count: state.blockingSpinnerCount,
        editor_text: editorText(),
        events: state.events.slice(-20),
      };
    },
    stop() {
      state.active = false;
      if (state.rafId) cancelAnimationFrame(state.rafId);
      state.rafId = 0;
      state.observer?.disconnect();
      state.observer = null;
      state.longTaskObserver?.disconnect();
      state.longTaskObserver = null;
    },
  };
};

/** 透明 WebSocket RPC 计时与按需故障注入器（不修改正常帧）。 */
function createWsTracer() {
  const records = [];
  let rejectNextSend = false;

  const attach = async (page) => {
    await page.routeWebSocket(/\/host\/socket$/, (socket) => {
      const remote = socket.connectToServer();
      const inflight = new Map();
      socket.onMessage((raw) => {
        const text = raw.toString();
        let frame;
        try {
          frame = JSON.parse(text);
        } catch {
          remote.send(raw);
          return;
        }
        if (frame.method && frame.id !== undefined) {
          const rec = {
            id: frame.id,
            method: frame.method,
            commandId: frame.commandId ?? null,
            command: frame.params?.command ?? null,
            request: frame.params?.request ?? null,
            text: frame.params?.text ?? null,
            firstMessageText: frame.params?.firstMessage?.text ?? null,
            operation: frame.params?.operation ?? null,
            creationCommandId: frame.params?.creationCommandId ?? null,
            injectedRejection: false,
            sentAt: performance.now(),
            recvAt: null,
            durationMs: null,
            admissionState: null,
            errorCode: null,
            result: null,
          };
          records.push(rec);
          if (rejectNextSend && frame.method === "session.send") {
            rejectNextSend = false;
            rec.injectedRejection = true;
            rec.recvAt = performance.now();
            rec.durationMs = rec.recvAt - rec.sentAt;
            rec.errorCode = "FORBIDDEN";
            socket.send(
              JSON.stringify({
                version: 1,
                id: frame.id,
                error: { code: "FORBIDDEN", message: "Bench simulated Host rejection" },
              }),
            );
            return;
          }
          inflight.set(frame.id, rec);
        }
        remote.send(raw);
      });
      remote.onMessage((raw) => {
        try {
          const frame = JSON.parse(raw.toString());
          if (frame.id !== undefined && inflight.has(frame.id)) {
            const rec = inflight.get(frame.id);
            inflight.delete(frame.id);
            rec.recvAt = performance.now();
            rec.durationMs = rec.recvAt - rec.sentAt;
            rec.admissionState = frame.result?.admissionState ?? null;
            rec.errorCode = frame.error?.code ?? null;
            rec.result = frame.result ?? null;
          }
        } catch {}
        socket.send(raw);
      });
    });
  };

  return {
    records,
    attach,
    mark() {
      return records.length;
    },
    since(idx) {
      return records.slice(idx);
    },
    armRejectNextSend() {
      rejectNextSend = true;
    },
    summarizeRpc(slice) {
      const summary = {};
      for (const rec of slice) {
        if (rec.durationMs === null) continue;
        if (!summary[rec.method]) summary[rec.method] = [];
        summary[rec.method].push(round1(rec.durationMs));
      }
      return summary;
    },
  };
}

const editorTextOf = async (page) =>
  (await page.getByTestId("chat-input").innerText()).replaceAll("\u200b", "").trim();

async function selectFixtureModelIfPresent(page) {
  const trigger = page.getByRole("button", { name: /^选择模型/ });
  if ((await trigger.count()) > 0 && (await trigger.first().isVisible())) {
    const label = (await trigger.first().innerText()) || "";
    if (!label.includes("fixture")) {
      await trigger.first().click();
      await page.getByRole("radio", { name: "fixture", exact: true }).click();
    }
  }
}

async function runBurstScenario({
  name,
  page,
  model,
  tracer,
  msg1,
  msg2,
  prepare,
  waitSendReady = true,
}) {
  console.log(`[bench] running ${name}...`);
  await prepare();
  const rpcMark = tracer.mark();
  const modelMark = model.requests.length;

  const input = page.getByTestId("chat-input");
  await input.click();
  await page.keyboard.type(msg1);
  if (waitSendReady) {
    await sendReady(page);
  }
  // 探针在首个 Enter 前一刻开启，确保捕获 Frame-0 乐观气泡与所有交接停顿。
  await page.evaluate((text) => window.__arealBenchProbe.start(text), msg1);
  const tEnter1 = performance.now();
  await page.keyboard.press("Enter");

  await sleep(40);
  await page.keyboard.type(msg2);
  const tEnter2 = performance.now();
  await page.evaluate((text) => window.__arealBenchProbe.markEnter2(text), msg2);
  // 严格只按 1 次 Enter 发送第 2 条消息！
  await page.keyboard.press("Enter");

  // 等待 350ms 观察第 2 次 Enter 是否被吞掉，再等待两条回复完成或最多 12s 结算。
  await sleep(350);
  const snapAfterEnter2 = await page.evaluate(() => window.__arealBenchProbe.snapshot());

  const waitDeadline = Date.now() + 14_000;
  let bothRepliesInOrder = false;
  while (Date.now() < waitDeadline) {
    const received = model.requests.slice(modelMark);
    const has1 = received.some((r) => r.userText === msg1);
    const has2 = received.some((r) => r.userText === msg2);
    const mainLoc = page.locator("main");
    const domText = (await mainLoc.count()) > 0 ? await mainLoc.first().innerText() : "";
    const idx1 = domText.indexOf(`REPLY_FOR[${msg1}]`);
    const idx2 = domText.indexOf(`REPLY_FOR[${msg2}]`);
    if (has1 && has2 && idx1 >= 0 && idx2 > idx1) {
      bothRepliesInOrder = true;
      break;
    }
    // 如果第 1 条已完整回复且超过 2500ms 仍无第 2 条 RPC（说明第 2 次 Enter 被吞），提前收口。
    if (has1 && idx1 >= 0 && !has2 && Date.now() - tEnter2 > 3000) {
      const hasSend2 = tracer
        .since(rpcMark)
        .some((r) => r.method === "session.send" && r.text === msg2);
      if (!hasSend2) break;
    }
    await sleep(60);
  }

  const finalSnap = await page.evaluate(() => window.__arealBenchProbe.snapshot());
  await page.evaluate(() => window.__arealBenchProbe.stop());

  const rpcSlice = tracer.since(rpcMark);
  const sends = rpcSlice.filter((r) => r.method === "session.send");
  const createWithFirst = rpcSlice.find(
    (r) => r.method === "session.create" && r.firstMessageText === msg1,
  );
  const send1 = createWithFirst ?? sends.find((r) => r.text === msg1) ?? sends[0] ?? null;
  const send2 =
    sends.find((r) => r.text === msg2) ??
    (createWithFirst ? (sends[0] ?? null) : sends.length > 1 ? sends[1] : null);
  const invalidParams = rpcSlice.filter((r) => r.errorCode === "INVALID_PARAMS").length;
  const commandFailed = rpcSlice.filter((r) => r.errorCode === "COMMAND_FAILED").length;

  const swallowed =
    finalSnap.enter2_accepted_ms === null && (snapAfterEnter2.editor_text.includes(msg2) || !send2)
      ? 1
      : 0;

  return {
    scenario: name,
    t1_bubble_ms: round1(finalSnap.t1_bubble_ms),
    enter2_accepted_ms: round1(finalSnap.enter2_accepted_ms),
    enter2_swallowed_count: swallowed,
    editor_remount_count: finalSnap.editor_remount_count,
    focus_loss_ms: round1(finalSnap.focus_loss_ms),
    max_frame_gap_ms: round1(finalSnap.max_frame_gap_ms),
    long_task_max_ms: round1(finalSnap.long_task_max_ms),
    blocking_spinner_count: finalSnap.blocking_spinner_count,
    first_admission_ms: send1 && send1.recvAt !== null ? round1(send1.recvAt - tEnter1) : null,
    second_queue_admission_ms:
      send2 && send2.recvAt !== null ? round1(send2.recvAt - tEnter2) : null,
    both_replies_in_order: bothRepliesInOrder,
    rpc_invalid_params: invalidParams,
    rpc_command_failed: commandFailed,
    rpc_breakdown_ms: tracer.summarizeRpc(rpcSlice),
  };
}

async function runRunningControlsScenario({ page, tracer, model, env, workspace }) {
  const rpcMark = tracer.mark();
  const input = page.getByTestId("chat-input");
  const threadId = await page.getByTestId("areal-workbench").getAttribute("data-thread-id");
  assert.ok(threadId, "Active threadId is required for running_turn_queue_steer_controls");
  await input.click();
  await page.keyboard.type("[slow] run-turn-1");
  await page.evaluate(() => window.__arealBenchProbe.start("[slow] run-turn-1"));
  await page.keyboard.press("Enter");

  // 等待进入运行中且空输入态：主按钮应为 Stop（暂停执行/停止）。
  const stopBtnLocator = page.locator(
    'button[data-action-mode="stop"], button[aria-label="暂停执行"], button[aria-label="停止"]',
  );
  await stopBtnLocator.first().waitFor({ timeout: 15_000 });
  const runningEmptyPrimaryIsStop = await stopBtnLocator.first().isVisible();

  // 输入第二条消息，检查主按钮变为 Queue/发送（非禁用 spinner）且旁边存在可见可点的 Stop 按钮。
  await input.click();
  await page.keyboard.type("queued-msg-2");
  await sleep(60);

  const sendBtn = page.getByTestId("chat-send-button");
  const sendVisible = (await sendBtn.count()) > 0 && (await sendBtn.first().isVisible());
  const sendDisabled = sendVisible ? await sendBtn.first().isDisabled() : true;
  const sendLabel = sendVisible ? ((await sendBtn.first().getAttribute("aria-label")) ?? "") : "";
  const runningNonemptyPrimaryIsQueue =
    sendVisible && !sendDisabled && /排队|Queue|发送/i.test(sendLabel);
  const stopVisibleNow =
    (await stopBtnLocator.count()) > 0 && (await stopBtnLocator.first().isVisible());
  const runningNonemptyAdjacentStopVisible =
    stopVisibleNow && !(await stopBtnLocator.first().isDisabled());

  // 按 Enter 排入队列并测清空时间。
  await page.evaluate(() => window.__arealBenchProbe.markEnter2("queued-msg-2"));
  await page.keyboard.press("Enter");
  await sleep(120);

  const queueRow = page.locator(".composer-queue-row").filter({ hasText: "queued-msg-2" });
  const queueBarVisible = Boolean(
    await pollUntil(
      async () =>
        (await queueRow.count()) > 0 && (await queueRow.first().isVisible()) ? true : null,
      6000,
      30,
    ),
  );
  let queueHasActions = false;
  if (queueBarVisible) {
    // 确认服务端队列项具备编辑/重排/立即发送/删除按钮（等待后端队列回执落入）
    queueHasActions = Boolean(
      await pollUntil(
        async () => {
          const hasSendNow =
            (await queueRow
              .locator('button[aria-label*="立即发送"], button[aria-label*="Send now"]')
              .count()) > 0;
          const hasDelete = (await queueRow.locator('button[aria-label*="删除"]').count()) > 0;
          const hasGrip = (await queueRow.locator(".composer-queue-grip button").count()) > 0;
          const hasMore = (await queueRow.locator('button[aria-label*="更多"]').count()) > 0;
          return hasSendNow && hasDelete && hasGrip && hasMore ? true : null;
        },
        6000,
        30,
      ),
    );
  }

  // 空首行按 ArrowUp 召回最后一条排队消息到编辑器。
  await input.click();
  await page.keyboard.press("ArrowUp");
  const arrowUpRecalledQueued = Boolean(
    await pollUntil(
      async () => ((await editorTextOf(page)) === "queued-msg-2" ? true : null),
      2500,
      30,
    ),
  );

  // 如果成功召回则等保存按钮就绪（队列暂停投影同步完成）后再按 Enter 放回队列，并严格等待编辑横幅收起。
  if (arrowUpRecalledQueued) {
    const saveQueueBtn = page.locator(
      '[data-testid="chat-send-button"][aria-label="保存排队消息"]',
    );
    await saveQueueBtn.waitFor({ state: "visible", timeout: 4000 });
    await until(
      async () => !(await saveQueueBtn.isDisabled()),
      "queue edit save button enabled after pause projection",
      4000,
      25,
    );
    await input.click();
    await page.keyboard.press("Enter");
    await page.locator(".composer-queue-edit-banner").waitFor({ state: "detached", timeout: 6000 });
  }

  // 验证反向修饰键触发 Steer 路径（macOS Meta+Enter / Linux Control+Enter）且收到 Host accepted 回执。
  // 若先前的慢轮次已在队列编辑往返期间完成，先启动一轮新的慢任务确保处于运行中状态。
  if ((await stopBtnLocator.count()) === 0 || !(await stopBtnLocator.first().isVisible())) {
    await input.click();
    await page.keyboard.type("[slow] steer-target-turn");
    await page.keyboard.press("Enter");
    await stopBtnLocator.first().waitFor({ timeout: 10_000 });
  }
  const steerRpcMark = tracer.mark();
  await input.click();
  await page.keyboard.type("steer-msg-3");
  await page.keyboard.press(process.platform === "darwin" ? "Meta+Enter" : "Control+Enter");
  const steerReceipt = await pollUntil(
    async () =>
      tracer
        .since(steerRpcMark)
        .find(
          (r) =>
            r.method === "session.control" &&
            r.operation === "steer" &&
            r.recvAt !== null &&
            r.errorCode === null &&
            r.admissionState === "accepted" &&
            r.result?.receipt?.degradedToQueue !== true,
        ) ?? null,
    4000,
    40,
  );
  const reverseModifierSteerDispatched = Boolean(steerReceipt);

  // 若旧行为未发 steer 导致草稿残留在输入框，先清掉以测 Esc 暂停和 500ms 防误点。
  if ((await editorTextOf(page)) !== "") {
    await input.click();
    await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
    await page.keyboard.press("Backspace");
  }

  // 等待之前的慢轮次和队列彻底收口，确保后续 Esc 暂停队列与 500ms 防误点测的是干净的新轮次。
  await until(
    async () => (await stopBtnLocator.count()) === 0,
    "previous slow turn settles before Esc pause-queue check",
    15_000,
    50,
  );

  // 发送新的慢任务 + 排队项测试 Esc 停止并暂停队列（不得吞掉队列等待失败，不得把 continue 误当 resume-queue）。
  await input.click();
  await page.keyboard.type("[slow] stop-guard-turn");
  await page.keyboard.press("Enter");
  await stopBtnLocator.first().waitFor({ timeout: 10_000 });
  await input.click();
  await page.keyboard.type("paused-after-esc");
  await page.keyboard.press("Enter");
  const pausedQueueRow = page
    .locator(".composer-queue-row[data-queue-id]")
    .filter({ hasText: "paused-after-esc" });
  await pausedQueueRow.first().waitFor({ timeout: 8000 });
  const pausedQueueItemId = await pausedQueueRow.first().getAttribute("data-queue-id");
  assert.ok(pausedQueueItemId, "Server-confirmed data-queue-id must exist before pressing Escape");

  // 聚焦空编辑器按 Esc 停止当前轮并暂停队列
  const escRpcMark = tracer.mark();
  const escModelMark = model.requests.length;
  await input.click();
  await page.keyboard.press("Escape");
  const escStopReceipt = await pollUntil(
    async () =>
      tracer
        .since(escRpcMark)
        .find(
          (r) =>
            r.method === "turn.stop" &&
            r.recvAt !== null &&
            r.errorCode === null &&
            r.admissionState === "accepted",
        ) ?? null,
    6000,
    40,
  );
  await until(
    async () => (await stopBtnLocator.count()) === 0,
    "Stop control clears after Escape",
    8000,
    40,
  );
  // 等待 500ms 确认队列确实保持暂停，未自动拉起 paused-after-esc。
  await sleep(500);
  const pausedRowStillVisible =
    (await pausedQueueRow.count()) > 0 && (await pausedQueueRow.first().isVisible());
  const pausedItemNotAutoSent = !model.requests
    .slice(escModelMark)
    .some((r) => r.userText === "paused-after-esc");
  const coreAfterEsc = await readCoreThread({ binary, env, gui, workspace, threadId });
  const coreQueuePaused =
    coreAfterEsc.desktop?.queue?.paused === true &&
    coreAfterEsc.desktop?.queue?.items?.some(
      (item) => item.id === pausedQueueItemId && item.status === "pending",
    ) === true;

  // 校验队列行自身提供恢复/立即发送动作（而非误认 chat-continue-button），并实际触发以证实能恢复执行。
  const resumeQueueAction = pausedQueueRow
    .first()
    .locator('button[aria-label*="立即发送"], button[aria-label*="Send now"]');
  let queueResumedByQueueControl = false;
  if (
    Boolean(escStopReceipt) &&
    pausedRowStillVisible &&
    pausedItemNotAutoSent &&
    coreQueuePaused &&
    (await resumeQueueAction.count()) > 0
  ) {
    const resumeRpcMark = tracer.mark();
    await pausedQueueRow.first().hover();
    await resumeQueueAction.first().click();
    const resumeReceipt = await pollUntil(
      async () =>
        tracer
          .since(resumeRpcMark)
          .find(
            (r) =>
              r.recvAt !== null &&
              r.errorCode === null &&
              ((r.method === "session.control" &&
                (r.operation === "queueSteer" || r.operation === "queueResume") &&
                r.admissionState === "accepted") ||
                (r.method === "desktop.command" &&
                  r.command === "queueEdit" &&
                  (r.request?.operation === "steer" || r.request?.operation === "resume") &&
                  (typeof r.result?.queueRevision === "number" ||
                    typeof r.result?.revision === "number"))),
          ) ?? null,
      6000,
      40,
    );
    queueResumedByQueueControl = Boolean(resumeReceipt);
    // 等待被恢复的 paused-after-esc 轮次彻底完成，保持后续 500ms 防误点测试干净。
    await until(
      async () =>
        (await stopBtnLocator.count()) === 0 &&
        model.requests
          .slice(escModelMark)
          .some((r) => r.userText === "paused-after-esc" && r.doneAt !== null),
      "Resumed queued item finishes before click-guard test",
      15_000,
      50,
    );
  }
  const escPausedQueueWithResume =
    Boolean(escStopReceipt) &&
    pausedRowStillVisible &&
    pausedItemNotAutoSent &&
    coreQueuePaused &&
    queueResumedByQueueControl;

  // 严格测同坐标 500ms post-Stop 防误点：
  // 必须先确认 Stop 真正落地并切出同坐标的 chat-continue-button，再在 500ms 保护窗内点击同坐标，
  // 且必须把 desktop.command(continue) / session.send / queueResume / queueSteer 全部纳入拦截检查。
  await input.click();
  await page.keyboard.type("[slow] click-guard-turn");
  await page.keyboard.press("Enter");
  await stopBtnLocator.first().waitFor({ timeout: 10_000 });
  const box = await stopBtnLocator.first().boundingBox();
  assert.ok(box, "Stop button boundingBox is required for post-Stop click guard check");
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const guardMark = tracer.mark();
  await page.mouse.click(cx, cy);
  const continueBtn = page.getByTestId("chat-continue-button");
  await continueBtn.waitFor({ state: "visible", timeout: 6000 });
  const landedAt = performance.now();
  const stopLandedReceipt = await pollUntil(
    async () =>
      tracer
        .since(guardMark)
        .find(
          (r) =>
            r.method === "turn.stop" &&
            r.recvAt !== null &&
            r.errorCode === null &&
            r.admissionState === "accepted",
        ) ?? null,
    5000,
    10,
  );
  const hitTargetTestId = await page.evaluate(
    ({ x, y }) => document.elementFromPoint(x, y)?.closest("button")?.dataset.testid ?? null,
    { x: cx, y: cy },
  );
  // Stop 真正落地并切出同坐标的 chat-continue-button 后 150ms（仍在 500ms 保护窗内）再点一次。
  await sleep(150);
  const elapsedSinceLandedMs = performance.now() - landedAt;
  assert.ok(
    elapsedSinceLandedMs < 480,
    `Second click landed too late after Stop (${round1(elapsedSinceLandedMs)}ms) to exercise 500ms guard`,
  );
  await page.mouse.click(cx, cy);
  await sleep(300);
  const afterCalls = tracer
    .since(guardMark)
    .filter(
      (r) =>
        r.method === "session.send" ||
        (r.method === "desktop.command" && r.command === "continue") ||
        (r.method === "desktop.command" &&
          r.command === "queueEdit" &&
          (r.request?.operation === "resume" || r.request?.operation === "steer")) ||
        (r.method === "session.control" &&
          (r.operation === "queueResume" ||
            r.operation === "queueSteer" ||
            r.operation === "steer")),
    );
  const continueStillVisibleAfterGuardClick =
    (await continueBtn.count()) > 0 && (await continueBtn.first().isVisible());
  const postStop500msGuardBlockedClick =
    Boolean(stopLandedReceipt) &&
    hitTargetTestId === "chat-continue-button" &&
    elapsedSinceLandedMs < 480 &&
    afterCalls.length === 0 &&
    continueStillVisibleAfterGuardClick;

  const snap = await page.evaluate(() => window.__arealBenchProbe.snapshot());
  await page.evaluate(() => window.__arealBenchProbe.stop());

  return {
    scenario: "running_turn_queue_steer_controls",
    running_empty_primary_is_stop: runningEmptyPrimaryIsStop,
    running_nonempty_primary_is_queue: runningNonemptyPrimaryIsQueue,
    running_nonempty_adjacent_stop_visible: runningNonemptyAdjacentStopVisible,
    blocking_spinner_count: snap.blocking_spinner_count,
    enter2_accepted_ms: round1(snap.enter2_accepted_ms),
    queue_bar_visible_with_actions: queueBarVisible && queueHasActions,
    arrow_up_recalled_queued: arrowUpRecalledQueued,
    reverse_modifier_steer_dispatched: reverseModifierSteerDispatched,
    post_stop_500ms_guard_blocked_click: postStop500msGuardBlockedClick,
    esc_paused_queue_with_resume: escPausedQueueWithResume,
    rpc_breakdown_ms: tracer.summarizeRpc(tracer.since(rpcMark)),
  };
}

async function runImeAndFailureSafetyScenario({ page, tracer }) {
  const input = page.getByTestId("chat-input");
  await input.click();
  // 先清空可能残留的草稿
  await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
  await page.keyboard.press("Backspace");

  // 6a. 模拟 macOS 拼音 IME：已有可发送文本 + compositionstart -> compositionend -> 同 tick keydown(Enter)
  await input.click();
  await page.keyboard.type("你好");
  await sendReady(page);
  const imeMark = tracer.mark();
  await page.evaluate(() => {
    const el = document.querySelector('[data-testid="chat-input"]');
    if (!el) throw new Error("chat-input not found");
    el.focus();
    el.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
    el.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "你好" }));
    // 同 tick 立即派发非 composing 的 Enter（macOS WebKit/Chromium 拼音确认经典误发形态）
    el.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        code: "Enter",
        keyCode: 13,
        which: 13,
        bubbles: true,
        cancelable: true,
        isComposing: false,
      }),
    );
  });
  await sleep(300);
  const imeSends = tracer.since(imeMark).filter((r) => r.method === "session.send");
  const imeText = await editorTextOf(page);
  const imeSameTickEnterMisfired = imeSends.length > 0;
  const imeTextPreserved = imeText.includes("你好");

  // 清空输入框，准备 6b 显式 Host 拒绝安全测试
  await input.click();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
  await page.keyboard.press("Backspace");

  const rejectText = "must-not-lose-rejected-text";
  const rejectMark = tracer.mark();
  tracer.armRejectNextSend();
  await input.click();
  await page.keyboard.type(rejectText);
  await page.keyboard.press("Enter");

  // 必须确认拒绝故障确实命中了本次 session.send，防止发送未触发时原文停留在编辑器里假绿。
  const injectedRejectionRecord = await pollUntil(
    async () =>
      tracer
        .since(rejectMark)
        .find(
          (r) =>
            r.method === "session.send" &&
            r.text === rejectText &&
            r.injectedRejection === true &&
            r.errorCode === "FORBIDDEN",
        ) ?? null,
    6000,
    30,
  );
  const rejectionInjectionFired = Boolean(injectedRejectionRecord);

  const failedRow = page.locator('[data-delivery="failed"]').filter({ hasText: rejectText });
  const failedRowVisible = rejectionInjectionFired
    ? Boolean(
        await pollUntil(
          async () =>
            (await failedRow.count()) > 0 && (await failedRow.first().isVisible()) ? true : null,
          4000,
          30,
        ),
      )
    : false;
  const failedRowHasRetry = failedRowVisible
    ? (await failedRow
        .first()
        .locator('button[aria-label*="重试"], button:has-text("重试")')
        .count()) > 0
    : false;
  const restoredInEditor =
    rejectionInjectionFired && (await editorTextOf(page)).includes(rejectText);
  const rejectedSendTextPreserved =
    rejectionInjectionFired && ((failedRowVisible && failedRowHasRetry) || restoredInEditor);

  return {
    scenario: "ime_and_failure_safety",
    ime_same_tick_enter_misfired: imeSameTickEnterMisfired,
    ime_text_preserved: imeTextPreserved,
    rejection_injection_fired: rejectionInjectionFired,
    rejected_send_text_preserved: rejectedSendTextPreserved,
    rejected_preservation_mode: !rejectionInjectionFired
      ? "INJECTION_MISSED"
      : failedRowVisible && failedRowHasRetry
        ? "failed-queue-row"
        : restoredInEditor
          ? "restored-editor"
          : "LOST",
  };
}

function evaluateSlos(results) {
  const failures = [];
  for (const r of results) {
    if (
      [
        "warm_new_session_burst",
        "cold_activating_project_burst",
        "live_idle_thread_burst",
        "stale_persisted_thread_burst",
      ].includes(r.scenario)
    ) {
      if (r.t1_bubble_ms === null || r.t1_bubble_ms > 16)
        failures.push(`${r.scenario}: t1_bubble_ms=${r.t1_bubble_ms} (expected <=16)`);
      if (r.enter2_swallowed_count !== 0)
        failures.push(
          `${r.scenario}: enter2_swallowed_count=${r.enter2_swallowed_count} (expected 0)`,
        );
      if (r.enter2_accepted_ms === null || r.enter2_accepted_ms > 50)
        failures.push(`${r.scenario}: enter2_accepted_ms=${r.enter2_accepted_ms} (expected <=50)`);
      if (r.editor_remount_count !== 0)
        failures.push(`${r.scenario}: editor_remount_count=${r.editor_remount_count} (expected 0)`);
      if (r.focus_loss_ms !== 0)
        failures.push(`${r.scenario}: focus_loss_ms=${r.focus_loss_ms} (expected 0)`);
      if (r.blocking_spinner_count !== 0)
        failures.push(
          `${r.scenario}: blocking_spinner_count=${r.blocking_spinner_count} (expected 0)`,
        );
      if (
        r.max_frame_gap_ms === null ||
        !Number.isFinite(r.max_frame_gap_ms) ||
        r.max_frame_gap_ms >= 32
      )
        failures.push(`${r.scenario}: max_frame_gap_ms=${r.max_frame_gap_ms} (expected <32)`);
      if (!r.both_replies_in_order)
        failures.push(`${r.scenario}: both_replies_in_order=false (expected true)`);
      if (r.rpc_invalid_params !== 0 || r.rpc_command_failed !== 0)
        failures.push(
          `${r.scenario}: RPC errors invalid=${r.rpc_invalid_params} failed=${r.rpc_command_failed}`,
        );
    } else if (r.scenario === "running_turn_queue_steer_controls") {
      for (const [field, expected] of [
        ["running_empty_primary_is_stop", true],
        ["running_nonempty_primary_is_queue", true],
        ["running_nonempty_adjacent_stop_visible", true],
        ["blocking_spinner_count", 0],
        ["queue_bar_visible_with_actions", true],
        ["arrow_up_recalled_queued", true],
        ["reverse_modifier_steer_dispatched", true],
        ["post_stop_500ms_guard_blocked_click", true],
        ["esc_paused_queue_with_resume", true],
      ]) {
        if (r[field] !== expected)
          failures.push(`${r.scenario}: ${field}=${r[field]} (expected ${expected})`);
      }
      if (r.enter2_accepted_ms === null || r.enter2_accepted_ms > 50)
        failures.push(`${r.scenario}: enter2_accepted_ms=${r.enter2_accepted_ms} (expected <=50)`);
    } else if (r.scenario === "ime_and_failure_safety") {
      if (r.ime_same_tick_enter_misfired !== false)
        failures.push(`${r.scenario}: ime_same_tick_enter_misfired=true`);
      if (!r.ime_text_preserved) failures.push(`${r.scenario}: ime_text_preserved=false`);
      if (!r.rejection_injection_fired)
        failures.push(`${r.scenario}: rejection_injection_fired=false`);
      if (!r.rejected_send_text_preserved)
        failures.push(`${r.scenario}: rejected_send_text_preserved=false`);
    }
  }
  return failures;
}

function printSummaryTable(results) {
  console.log("\n=== Composer Smoothness Benchmark Summary ===");
  for (const r of results) {
    if (r.scenario.endsWith("_burst")) {
      console.log(
        [
          r.scenario.padEnd(32),
          `t1=${r.t1_bubble_ms ?? "-"}ms`,
          `e2=${r.enter2_accepted_ms ?? "SWALLOWED"}ms`,
          `swallow=${r.enter2_swallowed_count}`,
          `remount=${r.editor_remount_count}`,
          `blur=${r.focus_loss_ms}ms`,
          `gap=${r.max_frame_gap_ms}ms`,
          `long=${r.long_task_max_ms}ms`,
          `spin=${r.blocking_spinner_count}`,
          `adm1=${r.first_admission_ms ?? "-"}ms`,
          `adm2=${r.second_queue_admission_ms ?? "-"}ms`,
          `order=${r.both_replies_in_order}`,
        ].join(" | "),
      );
    } else {
      console.log(`${r.scenario}: ${JSON.stringify(r)}`);
    }
  }
}

const scratch = await makeTempDir("composer-bench-");
const workspace = join(scratch, "demo");
await Promise.all([
  mkdir(workspace, { recursive: true }),
  mkdir(join(scratch, "user"), { recursive: true }),
]);
execFileSync("git", ["init", "-b", "main"], { cwd: workspace, stdio: "ignore" });
execFileSync("git", ["config", "user.name", "bench"], { cwd: workspace, stdio: "ignore" });
execFileSync("git", ["config", "user.email", "bench@example.invalid"], {
  cwd: workspace,
  stdio: "ignore",
});
await writeFile(join(workspace, "README.md"), "# bench demo\n");
execFileSync("git", ["add", "."], { cwd: workspace, stdio: "ignore" });
execFileSync("git", ["commit", "-qm", "init"], { cwd: workspace, stdio: "ignore" });

const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(AREAL_|OPENAI_|ANTHROPIC_)/.test(key) || key === "ELECTRON_RUN_AS_NODE") delete env[key];
}
Object.assign(env, {
  HOME: join(scratch, "user"),
  PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH,
  PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
  AREAL_CORE_BIN: binary,
  AREAL_CORE_CONFIG: join(scratch, "config.toml"),
  AREAL_CORE_HOME: join(scratch, "core"),
  AREAL_CORE_USER_HOME: join(scratch, "user"),
  AREAL_HARNESS_HOME: join(scratch, "harness"),
  AREAL_HARNESS_SERVICE_HOME: join(scratch, "registry"),
  AREAL_GUI_USER_DATA: join(scratch, "electron"),
  NO_PROXY: [env.NO_PROXY, "127.0.0.1,localhost,::1"].filter(Boolean).join(","),
  no_proxy: [env.no_proxy, "127.0.0.1,localhost,::1"].filter(Boolean).join(","),
});

const model = await startBenchModel();
const tracer = createWsTracer();
let session = null;
let currentHost = null;
const results = [];

async function restartHostAndReconnect() {
  const prevDescriptor = await readFixtureHost(env);
  if (prevDescriptor?.pid > 1) {
    const receipt = await stopFixtureHost(binary, env.AREAL_HARNESS_SERVICE_HOME, scratch);
    assert.equal(receipt?.state, "completed", "Previous fixture Host should stop cleanly");
  }
  if (session?.host) {
    await session.host.close();
  }
  if (prevDescriptor?.pid > 1) {
    await assertApplicationStopped(binary, env, { hostPid: prevDescriptor.pid });
  }
  const nextHost = await startWebWorkbenchHost({ binary, env });
  session.host = nextHost;
  currentHost = await until(async () => {
    const d = await readFixtureHost(env);
    return d?.pid > 1 ? d : false;
  }, "Restarted Host identity published");
  // 重启后的 Host 若复用端口，浏览器已有配对凭据会直接进入 workbench；换端口时才需重新配对。
  await session.page.goto(`${nextHost.origin}/`);
  const workbenchLoc = session.page.getByTestId("areal-workbench").first();
  const pairingLoc = session.page.getByText(/areal host web approve [0-9a-f-]{36}/);
  const landed = await Promise.race([
    workbenchLoc.waitFor({ timeout: 60_000 }).then(() => "workbench"),
    pairingLoc.waitFor({ timeout: 60_000 }).then(() => "pairing"),
  ]);
  if (landed === "pairing") {
    await approveWebWorkbench(session.page, nextHost, "areal-workbench", 60_000, binary);
  }
  await session.page
    .locator('[data-testid="areal-workbench"][data-startup-ready="true"]')
    .waitFor({ timeout: 60_000 });
  const categories = session.page.locator('button[aria-label="项目分类"]');
  if (
    (await categories.count()) > 0 &&
    (await categories.first().getAttribute("aria-expanded")) === "false"
  ) {
    await categories.first().click();
  }
}

try {
  await writeFile(
    env.AREAL_CORE_CONFIG,
    `schema_version=1\n[model]\ncatalog_version=1\nprovider="fixture"\nname="fixture"\n[model.providers.fixture]\nprotocol="chat-completions"\nendpoint="http://127.0.0.1:${model.port}/v1/chat/completions"\nmodels=[{id="fixture",enabled=true}]\n`,
  );

  session = await launchWebWorkbenchBrowser({
    binary,
    env,
    viewport: { width: 1440, height: 960 },
    setupPage: async (target, context) => {
      target.setDefaultTimeout(20_000);
      await tracer.attach(target);
      await context.addInitScript(BENCH_PROBE_INIT_SCRIPT);
      await context.addInitScript(() => {
        if (!localStorage.getItem("areal-gui:application-preferences")) {
          localStorage.setItem(
            "areal-gui:application-preferences",
            JSON.stringify({
              locale: "zh-CN",
              nextPromptSuggestions: false,
            }),
          );
        }
      });
    },
  });

  const { page } = session;
  await page
    .locator('[data-testid="areal-workbench"][data-startup-ready="true"]')
    .waitFor({ timeout: 120_000 });
  currentHost = await until(async () => {
    const d = await readFixtureHost(env);
    return d?.pid > 1 ? d : false;
  }, "Initial Host identity published");

  await openProjectInWeb(page, workspace, "demo");
  await selectFixtureModelIfPresent(page);

  let persistedThreadId = null;

  if (cli.scenarios.includes("warm_new_session_burst")) {
    const res = await runBurstScenario({
      name: "warm_new_session_burst",
      page,
      model,
      tracer,
      msg1: "warm-1",
      msg2: "warm-2",
      prepare: async () => {
        await selectFixtureModelIfPresent(page);
      },
    });
    results.push(res);
    persistedThreadId = await page.getByTestId("areal-workbench").getAttribute("data-thread-id");
  }

  if (cli.scenarios.includes("live_idle_thread_burst")) {
    const res = await runBurstScenario({
      name: "live_idle_thread_burst",
      page,
      model,
      tracer,
      msg1: "idle-1",
      msg2: "idle-2",
      prepare: async () => {
        // 确保已在活动空闲会话；如果之前跳过场景 1 则先发一条热身。
        const tid = await page.getByTestId("areal-workbench").getAttribute("data-thread-id");
        if (!tid) {
          await page.getByTestId("chat-input").click();
          await page.keyboard.type("warmup-idle");
          await sendReady(page);
          await page.keyboard.press("Enter");
          await page.locator('[data-turn-status="completed"]').first().waitFor({ timeout: 20_000 });
        } else {
          // 若场景 1 在旧版里把 "warm-2" 卡在了输入框中，先清空以免污染场景 3。
          await page.getByTestId("chat-input").click();
          await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
          await page.keyboard.press("Backspace");
        }
      },
    });
    results.push(res);
    persistedThreadId = await page.getByTestId("areal-workbench").getAttribute("data-thread-id");
  }

  if (cli.scenarios.includes("cold_activating_project_burst")) {
    const res = await runBurstScenario({
      name: "cold_activating_project_burst",
      page,
      model,
      tracer,
      msg1: "cold-1",
      msg2: "cold-2",
      prepare: async () => {
        await restartHostAndReconnect();
        // 点击项目新建对话（此时项目尚未激活，直接进入冷启动草稿路径）。
        await createProjectConversation(page, "demo");
        await selectFixtureModelIfPresent(page);
        await page.getByTestId("chat-input").waitFor({ timeout: 30_000 });
      },
    });
    results.push(res);
    persistedThreadId =
      persistedThreadId ??
      (await page.getByTestId("areal-workbench").getAttribute("data-thread-id"));
  }

  if (cli.scenarios.includes("stale_persisted_thread_burst")) {
    const res = await runBurstScenario({
      name: "stale_persisted_thread_burst",
      page,
      model,
      tracer,
      msg1: "stale-1",
      msg2: "stale-2",
      prepare: async () => {
        await restartHostAndReconnect();
        // 展开项目并打开已持久化的旧会话（刚重启 Host，处于 persisted/stale 态）。
        if (persistedThreadId) {
          await selectConversation(page, persistedThreadId);
        } else {
          const threadLink = page.locator('[data-testid^="task-item-"]').first();
          await threadLink.waitFor({ timeout: 20_000 });
          await threadLink.click();
        }
        await page.getByTestId("chat-input").waitFor({ timeout: 30_000 });
        await sleep(150);
      },
    });
    results.push(res);
  }

  if (cli.scenarios.includes("running_turn_queue_steer_controls")) {
    console.log("[bench] running running_turn_queue_steer_controls...");
    await createProjectConversation(page, "demo");
    await selectFixtureModelIfPresent(page);
    // 先建一条已连接会话，保证在活动会话内测运行态 Queue / Steer / Stop / Esc。
    await page.getByTestId("chat-input").click();
    await page.keyboard.type("prep-controls");
    await sendReady(page);
    await page.keyboard.press("Enter");
    await page.locator('[data-turn-status="completed"]').first().waitFor({ timeout: 20_000 });

    const res = await runRunningControlsScenario({ page, tracer, model, env, workspace });
    results.push(res);
  }

  if (cli.scenarios.includes("ime_and_failure_safety")) {
    console.log("[bench] running ime_and_failure_safety...");
    await createProjectConversation(page, "demo");
    await selectFixtureModelIfPresent(page);
    await page.getByTestId("chat-input").click();
    await page.keyboard.type("prep-safety");
    await sendReady(page);
    await page.keyboard.press("Enter");
    await page.locator('[data-turn-status="completed"]').first().waitFor({ timeout: 20_000 });

    const res = await runImeAndFailureSafetyScenario({ page, tracer });
    results.push(res);
  }

  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  const sloFailures = evaluateSlos(results);
  const report = {
    schemaVersion: 1,
    timestamp: new Date().toISOString(),
    gitHead: head,
    platform: process.platform,
    scenarios: results,
    sloPassed: sloFailures.length === 0,
    sloFailures,
  };

  printSummaryTable(results);
  if (cli.out) {
    await mkdir(dirname(resolve(cli.out)), { recursive: true });
    await writeFile(resolve(cli.out), JSON.stringify(report, null, 2) + "\n");
    console.log(`\nReport written to: ${resolve(cli.out)}`);
  }
  if (cli.assertSlo && sloFailures.length > 0) {
    console.error("\nSLO ASSERTIONS FAILED:");
    for (const f of sloFailures) console.error(`  - ${f}`);
    process.exitCode = 1;
  }
} finally {
  const cleanupErrors = [];
  let finalHost = currentHost;
  try {
    finalHost = (await readFixtureHost(env)) ?? currentHost;
  } catch (error) {
    cleanupErrors.push(
      `readFixtureHost: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (finalHost?.pid > 1) {
    try {
      const receipt = await stopFixtureHost(binary, env.AREAL_HARNESS_SERVICE_HOME, scratch);
      assert.equal(
        receipt?.state,
        "completed",
        `Fixture Host shutdown receipt must complete, got ${JSON.stringify(receipt)}`,
      );
    } catch (error) {
      cleanupErrors.push(
        `stopFixtureHost: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (session) {
    try {
      await session.close();
    } catch (error) {
      cleanupErrors.push(
        `session.close: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (finalHost?.pid > 1) {
    try {
      await assertApplicationStopped(binary, env, { hostPid: finalHost.pid });
    } catch (error) {
      cleanupErrors.push(
        `assertApplicationStopped: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  model.close();
  if (cleanupErrors.length > 0) {
    console.error("\nBENCH CLEANUP / SHUTDOWN ERRORS:");
    for (const err of cleanupErrors) console.error(`  - ${err}`);
    process.exitCode = 1;
  }
}

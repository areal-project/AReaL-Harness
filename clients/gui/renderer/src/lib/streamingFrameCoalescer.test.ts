import { describe, expect, test } from "vite-plus/test";
import type { SessionRead } from "@areal/client";
import type { Observation } from "../host-services.js";
import {
  createStreamingFrameCoalescer,
  isHiddenThinkingAppendContinuation,
  isStreamingContinuation,
  type FrameScheduler,
} from "./streamingFrameCoalescer.ts";

function createFakeScheduler() {
  let nextId = 1;
  const pending = new Map<number, () => void>();
  const scheduler: FrameScheduler = {
    schedule(cb) {
      const id = nextId++;
      pending.set(id, cb);
      return id;
    },
    cancel(id) {
      pending.delete(id);
    },
  };
  return {
    scheduler,
    pendingCount: () => pending.size,
    runNextFrame() {
      const entries = [...pending.entries()];
      pending.clear();
      for (const [, cb] of entries) cb();
    },
  };
}

describe("createStreamingFrameCoalescer", () => {
  test("coalesces bursty streaming chunks into a single commit per animation frame", () => {
    const fake = createFakeScheduler();
    const committed: string[] = [];
    const coalescer = createStreamingFrameCoalescer<string>(
      (value) => committed.push(value),
      fake.scheduler,
    );

    for (let i = 1; i <= 25; i += 1) {
      coalescer.push(`chunk-${i}`);
    }
    expect(committed).toEqual([]);
    expect(fake.pendingCount()).toBe(1);
    expect(coalescer.hasPending()).toBe(true);

    fake.runNextFrame();
    expect(committed).toEqual(["chunk-25"]);
    expect(coalescer.hasPending()).toBe(false);
  });

  test("flush commits terminal update immediately and cancels queued frame", () => {
    const fake = createFakeScheduler();
    const committed: string[] = [];
    const coalescer = createStreamingFrameCoalescer<string>(
      (value) => committed.push(value),
      fake.scheduler,
    );

    coalescer.push("partial");
    coalescer.push("final-settled");
    coalescer.flush();

    expect(committed).toEqual(["final-settled"]);
    expect(fake.pendingCount()).toBe(0);
    fake.runNextFrame();
    expect(committed).toEqual(["final-settled"]);
  });

  test("cancel drops pending frame work cleanly on unmount or thread switch", () => {
    const fake = createFakeScheduler();
    const committed: string[] = [];
    const coalescer = createStreamingFrameCoalescer<string>(
      (value) => committed.push(value),
      fake.scheduler,
    );

    coalescer.push("stale-thread-chunk");
    coalescer.cancel();

    expect(coalescer.hasPending()).toBe(false);
    expect(fake.pendingCount()).toBe(0);
    fake.runNextFrame();
    expect(committed).toEqual([]);
  });

  test("isStreamingContinuation rejects earlier item failure and non-append text replacement", () => {
    const baseSession = (sequence: number): SessionRead =>
      ({
        subscriptionId: "sub-1",
        connectionId: "conn-1",
        gatewayGeneration: "gw-1",
        serviceGeneration: "svc-1",
        projectId: "proj-1",
        threadId: "thread-1",
        sequence,
      }) as SessionRead;
    const makeObs = (toolStatus: string, tailText: string): Observation =>
      ({
        thread: {
          turns: [
            {
              id: "turn-1",
              status: "inProgress",
              items: [
                { id: "tool-1", type: "dynamicToolCall", status: toolStatus },
                { id: "msg-1", type: "agentMessage", phase: "answer", text: tailText },
              ],
            },
          ],
          desktop: {
            queue: { revision: 1 },
            interactionRevision: 1,
            configuration: { revision: 1 },
          },
        },
      }) as unknown as Observation;

    expect(
      isStreamingContinuation(
        baseSession(1),
        baseSession(2),
        makeObs("running", "hello"),
        makeObs("running", "hello world"),
      ),
    ).toBe(true);

    expect(
      isStreamingContinuation(
        baseSession(1),
        baseSession(2),
        makeObs("running", "hello"),
        makeObs("failed", "hello world"),
      ),
    ).toBe(false);

    expect(
      isStreamingContinuation(
        baseSession(1),
        baseSession(2),
        makeObs("running", "draft A"),
        makeObs("running", "revised B"),
      ),
    ).toBe(false);
  });

  test("isHiddenThinkingAppendContinuation identifies hidden <think>/reasoning bursts in O(delta) and exits immediately on </think>", () => {
    const start = { id: "m1", type: "agentMessage", phase: "commentary", text: "" };
    const firstThink = { id: "m1", type: "agentMessage", phase: "commentary", text: "<think>a" };
    // 首次进入思考态需立刻刷新以显示“正在思考…”。
    expect(isHiddenThinkingAppendContinuation(start, firstThink)).toBe(false);

    let prev = firstThink;
    const t0 = performance.now();
    for (let i = 0; i < 2000; i += 1) {
      const next = {
        id: "m1",
        type: "agentMessage",
        phase: "commentary",
        text: `${prev.text}${"x".repeat(50)}`,
      };
      expect(isHiddenThinkingAppendContinuation(prev, next)).toBe(true);
      prev = next;
    }
    const elapsedMs = performance.now() - t0;
    // 2000 次增量构建 ~100KB 思考正文必须保持 O(delta) 线性耗时而非 O(N^2) 全串重扫。
    expect(elapsedMs).toBeLessThan(200);

    const revised = { ...prev, text: prev.text.slice(0, -1) + "yz" };
    expect(isHiddenThinkingAppendContinuation(prev, revised)).toBe(false);
    const closed = { ...prev, text: `${prev.text}</think>\nVisible answer` };
    expect(isHiddenThinkingAppendContinuation(prev, closed)).toBe(false);

    // 原生 reasoning 仅 content 增长且 summary 不变时同样属于不可见思考增量。
    const rPrev = { id: "r1", type: "reasoning", summary: [], content: ["step 1"] };
    const rNext = { id: "r1", type: "reasoning", summary: [], content: ["step 1, step 2"] };
    expect(isHiddenThinkingAppendContinuation(rPrev, rNext)).toBe(true);
    const rWithSummary = {
      id: "r1",
      type: "reasoning",
      summary: ["Plan"],
      content: ["step 1, step 2"],
    };
    expect(isHiddenThinkingAppendContinuation(rNext, rWithSummary)).toBe(false);
  });

  test("coalescer throttles slow hidden pushes without spinning frames and preempts immediately on visible push", () => {
    const fake = createFakeScheduler();
    let nowMs = 1000;
    const timers = new Map<number, () => void>();
    let timerId = 0;
    const committed: string[] = [];
    const coalescer = createStreamingFrameCoalescer<string>(
      (value) => committed.push(value),
      fake.scheduler,
      {
        minIntervalMs: 32,
        now: () => nowMs,
        scheduleDelay: (cb) => {
          const id = ++timerId;
          timers.set(id, cb);
          return id;
        },
        cancelDelay: (id) => {
          timers.delete(id);
        },
      },
    );

    // 首次提交立即走帧。
    coalescer.push("enter-thinking");
    expect(fake.pendingCount()).toBe(1);
    fake.runNextFrame();
    expect(committed).toEqual(["enter-thinking"]);

    // 后续隐藏思考增量使用 1000ms 节流窗口，不触发无意义的 rAF 空转。
    nowMs += 16;
    coalescer.push("think-1", { minIntervalMs: 1000 });
    coalescer.push("think-2", { minIntervalMs: 1000 });
    expect(fake.pendingCount()).toBe(0);
    expect(timers.size).toBe(1);

    // 一旦可见正文到达，立刻抢占慢节流定时器，切回常规 32ms 响应节奏。
    nowMs += 32;
    coalescer.push("visible-reply");
    expect(timers.size).toBe(0);
    expect(fake.pendingCount()).toBe(1);
    fake.runNextFrame();
    expect(committed).toEqual(["enter-thinking", "visible-reply"]);
  });
});

import { describe, expect, test } from "vite-plus/test";
import type { SessionRead } from "@areal/client";
import type { Observation } from "../host-services.js";
import {
  createStreamingFrameCoalescer,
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
});

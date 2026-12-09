import { afterEach, expect, onTestFinished, test, vi } from "vite-plus/test";
import { isTextAppendContinuation } from "@areal/client";
import { applyConversationPatch } from "../../packages/client/src/read-state.js";
import { createHostReadServices, disposeHostReadServices } from "./host-services.js";
import type { Snapshot } from "./services.js";

const owner = {
  connectionId: "socket",
  gatewayGeneration: "gateway",
  serviceGeneration: "core",
  projectId: "project",
};
async function openStreamingSession() {
  const frames = new Map<number, FrameRequestCallback>();
  let handle = 0;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    frames.set(++handle, cb);
    return handle;
  });
  vi.stubGlobal("cancelAnimationFrame", (id: number) => frames.delete(id));
  let emit!: (event: unknown) => void;
  const services = createHostReadServices(undefined, {
    origin: "areal-ui://app",
    bootstrap: async () => {
      throw Error("Unexpected bootstrap");
    },
    transport: async ({ onEvent }) => {
      emit = onEvent;
      return {
        identity: { ...owner, hostId: "host", hostGeneration: "host-gen" },
        transport: {
          close() {},
          async request(method, params) {
            if (method === "shell.subscribe")
              return {
                ...owner,
                subscriptionId: "shell",
                sequence: 0,
                snapshot: {
                  projects: [
                    {
                      projectId: "project",
                      workspace: "/project",
                      projectless: false,
                      state: "ready",
                      serviceGeneration: "core",
                      summaries: {
                        state: "fresh",
                        items: ["thread", "other"].map((id) => ({
                          id,
                          desktop: { archived: false },
                        })),
                      },
                      attention: { state: "unknown" },
                    },
                  ],
                  navigation: [],
                },
              };
            if (method === "session.open")
              return {
                ...owner,
                sequence: 0,
                threadId: params.threadId,
                view: "conversation",
                subscriptionId: params.threadId,
                snapshot: {
                  thread: {
                    id: params.threadId,
                    turns: [
                      {
                        id: "turn",
                        status: "inProgress",
                        items: [{ type: "agentMessage", id: "item", text: "" }],
                      },
                    ],
                  },
                },
              };
            return { closed: true };
          },
        },
      };
    },
  });
  onTestFinished(() => disposeHostReadServices(services));
  await vi.waitFor(async () => expect((await services.snapshot()).projects).toHaveLength(1));
  await services.reads!.selectSession({ projectId: "project", threadId: "thread" });
  const seen: Snapshot[] = [];
  services.onState((snapshot) => seen.push(snapshot));
  let sequence = 0;
  const event = (fields: Record<string, unknown>) =>
    emit({
      ...owner,
      subscriptionId: "thread",
      threadId: "thread",
      view: "conversation",
      sequence: ++sequence,
      ...fields,
    });
  const update = (turn: Record<string, unknown>) =>
    event({ event: "session.updated", patch: { turns: [{ id: "turn", ...turn }] } });
  const chunk = () => update({ items: [{ id: "item", textAppend: "x" }] });
  const latest = () => seen.at(-1)?.projects[0]?.state.threads.thread?.turns.at(-1);
  const paint = () => {
    const callbacks = [...frames.values()];
    frames.clear();
    callbacks.forEach((cb) => cb(0));
  };
  return {
    seen,
    latest,
    chunk,
    update,
    event,
    paint,
    frames,
    services,
    resetSequence: () => {
      sequence = 0;
    },
  };
}
afterEach(() => vi.unstubAllGlobals());

test.each(["completed", "failed", "interrupted"])(
  "publishes one complete frame then immediately publishes %s",
  async (status) => {
    const s = await openStreamingSession();
    for (let i = 0; i < 25; i++) s.chunk();
    expect(s.seen).toHaveLength(0);
    expect(s.frames.size).toBe(1);
    s.paint();
    expect(s.seen).toHaveLength(1);
    expect(s.latest()?.items[0].text).toBe("x".repeat(25));
    s.chunk();
    s.update({ head: { id: "turn", status }, items: [] });
    expect(s.latest()).toMatchObject({ status, items: [{ text: "x".repeat(26) }] });
    s.paint();
    expect(s.seen).toHaveLength(2);
  },
);

test("invalidation supersedes a pending frame even if the displayed turn is still active", async () => {
  const s = await openStreamingSession();
  s.chunk();
  s.event({
    event: "session.invalidated",
    error: { code: "HISTORY_BUDGET_TOO_SMALL", message: "budget" },
  });
  expect(s.seen).toHaveLength(1);
  expect(s.frames.size).toBe(0);
});

test("mutations flush immediately and old frames cannot notify after switching or disposal", async () => {
  const s = await openStreamingSession();
  s.chunk();
  await s.services.writes!.route("stop", {
    projectId: "project",
    threadId: "thread",
    turnId: "turn",
  });
  expect(s.seen).toHaveLength(1);
  s.chunk();
  await s.services.reads!.selectSession({ projectId: "project", threadId: "other" });
  expect(s.seen.at(-1)?.projects[0]?.state.threads.other).toBeDefined();
  const count = s.seen.length;
  s.paint();
  expect(s.seen).toHaveLength(count);
  await s.services.reads!.selectSession({ projectId: "project", threadId: "thread" });
  s.resetSequence();
  s.chunk();
  expect(s.frames.size).toBe(1);
  disposeHostReadServices(s.services);
  expect(s.frames.size).toBe(0);
});

test("a turn error arriving with more text bypasses the queued frame", async () => {
  const s = await openStreamingSession();
  s.chunk();
  s.update({
    head: { id: "turn", status: "inProgress", error: { message: "fixture failure" } },
    items: [{ id: "item", textAppend: "!" }],
  });
  expect(s.latest()).toMatchObject({
    error: { message: "fixture failure" },
    items: [{ text: "x!" }],
  });
  expect(s.frames.size).toBe(0);
});

test("snapshot() flushes a pending coalesced streaming frame with accumulated text", async () => {
  const s = await openStreamingSession();
  for (let i = 0; i < 10; i++) s.chunk();
  expect(s.seen).toHaveLength(0);
  const current = await s.services.snapshot();
  const latestTurn = current.projects[0]?.state.threads.thread?.turns.at(-1);
  expect(latestTurn?.items[0].text).toBe("x".repeat(10));
});

test("throttles high-frequency hidden <think> deltas without flooding onState, then flushes visible reply immediately", async () => {
  const s = await openStreamingSession();
  // 进入 <think>：首次思考片段应正常在下一帧通知 UI 显示“正在思考…”。
  s.update({ items: [{ id: "item", textAppend: "<think>analyzing" }] });
  expect(s.frames.size).toBe(1);
  s.paint();
  expect(s.seen).toHaveLength(1);

  // 随后连续到达 100 条纯 <think> 增量：在思考未闭合期间不应每帧触发整树 React 提交。
  for (let i = 0; i < 100; i += 1) {
    s.update({ items: [{ id: "item", textAppend: ` token-${i}` }] });
  }
  expect(s.frames.size).toBe(0);
  expect(s.seen).toHaveLength(1);

  // 一旦 </think> 闭合并输出可见正文，立刻抢占回下一动画帧，零感知延迟。
  s.update({ items: [{ id: "item", textAppend: "</think>\nHello user!" }] });
  expect(s.frames.size).toBe(1);
  s.paint();
  expect(s.seen).toHaveLength(2);
  expect(s.latest()?.items[0].text).toContain("</think>\nHello user!");
});

test("applyConversationPatch textAppend fast path preserves unchanged turns/items and marks continuation", () => {
  const settledTurn = {
    id: "turn-0",
    status: "completed" as const,
    items: [{ id: "u-0", type: "userMessage", content: [{ type: "text", text: "hi" }] }],
  };
  const settledItem = { id: "m-0", type: "agentMessage", phase: "commentary", text: "done" };
  const initial = {
    thread: {
      id: "thread-1",
      turns: [
        settledTurn,
        {
          id: "turn-1",
          status: "inProgress" as const,
          items: [settledItem, { id: "m-1", type: "agentMessage", text: "hel" }],
        },
      ],
    },
  };
  const next = applyConversationPatch(initial, {
    turns: [{ id: "turn-1", items: [{ id: "m-1", textAppend: "lo" }] }],
  }) as { thread: { turns: { items: { text?: string }[] }[] } };
  expect(
    isTextAppendContinuation(initial.thread.turns[1].items[1], next.thread.turns[1].items[1]),
  ).toBe(true);
  expect(next.thread.turns[0]).toBe(settledTurn);
  expect(next.thread.turns[1].items[0]).toBe(settledItem);
  expect(next.thread.turns[1].items[1].text).toBe("hello");

  const replaced = applyConversationPatch(next, {
    turns: [
      {
        id: "turn-1",
        items: [{ id: "m-1", value: { id: "m-1", type: "agentMessage", text: "replaced" } }],
      },
    ],
  }) as { thread: { turns: { items: { text?: string }[] }[] } };
  expect(
    isTextAppendContinuation(next.thread.turns[1].items[1], replaced.thread.turns[1].items[1]),
  ).toBe(false);
});

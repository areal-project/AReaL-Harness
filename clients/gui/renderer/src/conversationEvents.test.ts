import { expect, test } from "vite-plus/test";
import { mergeHistory } from "@areal/workbench/history-projection";
import { retryProgress, runningCompaction, turnTimelineNotices } from "./conversationEvents.js";
import { executionSegments } from "./conversationPresentation.js";
import { CoreTaskModel } from "../../packages/workbench/client/core-model.js";

const activity = (id: string, kind: string, status: string, more = {}) => ({
  id,
  logicalId: "request",
  kind,
  status,
  ...more,
});
test("retry states retain the logical request outcome across unrelated failures", () => {
  const failed = activity("first", "model", "failed");
  const waiting = activity("wait", "retryWait", "running", { retryDelayMs: 250 });
  expect(retryProgress({ status: "inProgress", trace: { activities: [failed, waiting] } })).toEqual(
    [{ id: "request", attempts: 1, state: "waiting", delayMs: 250 }],
  );
  const recovered = [
    failed,
    { ...waiting, status: "completed" },
    activity("next", "model", "completed"),
  ];
  expect(
    retryProgress({
      status: "failed",
      trace: {
        activities: [...recovered, activity("other", "model", "failed", { logicalId: "other" })],
      },
    })[0].state,
  ).toBe("recovered");
  const stopped = [
    failed,
    { ...waiting, status: "completed" },
    activity("next", "model", "failed"),
  ];
  expect(retryProgress({ status: "failed", trace: { activities: stopped } })[0].state).toBe(
    "stopped",
  );
  expect(
    retryProgress({
      status: "failed",
      trace: {
        activities: [...stopped.slice(0, -1), { ...stopped.at(-1), retryDisposition: "exhausted" }],
      },
    })[0].state,
  ).toBe("exhausted");
});
test("Core events preserve retry facts, message creation time and consecutive model changes", () => {
  const model = new CoreTaskModel();
  model.replace({
    id: "thread",
    desktop: { configuration: { revision: 1 } },
    turns: [
      {
        id: "turn",
        status: "inProgress",
        items: [{ id: "message", type: "agentMessage", text: "", createdAt: 123 }],
      },
    ],
  });
  const changes = [
    {
      revision: 2,
      occurredAt: 123,
      from: { providerId: null, modelId: "a" },
      to: { providerId: "p", modelId: "b" },
    },
    {
      revision: 3,
      occurredAt: 124,
      from: { providerId: "p", modelId: "b" },
      to: { providerId: "p", modelId: "c" },
    },
  ];
  model.event("areal/thread/configured", {
    threadId: "thread",
    configuration: { revision: 3 },
    modelChanges: changes,
  });
  model.event("areal/thread/configured", {
    threadId: "thread",
    configuration: { revision: 2 },
    modelChanges: changes.slice(0, 1),
  });
  model.event("areal/turn/traceActivity", {
    threadId: "thread",
    turnId: "turn",
    activity: activity("first", "model", "running"),
  });
  model.event("areal/turn/traceActivity", {
    threadId: "thread",
    turnId: "turn",
    activity: activity("first", "model", "failed"),
  });
  model.event("item/agentMessage/delta", {
    threadId: "thread",
    turnId: "turn",
    itemId: "message",
    delta: "answer",
  });
  const thread = model.state.threads.thread;
  expect(thread.desktop?.modelChanges).toEqual(changes);
  expect(thread.turns?.[0].items?.[0].createdAt).toBe(123);
  expect(thread.turns?.[0].trace).toEqual({ activities: [activity("first", "model", "failed")] });
});

test("an inner HTTP retry budget does not announce terminal exhaustion while Core continues", () => {
  expect(
    retryProgress({
      status: "inProgress",
      trace: {
        activities: [activity("last-http", "model", "failed", { retryDisposition: "exhausted" })],
      },
    })[0].state,
  ).toBe("retrying");
});

test("retryProgress preserves the latest non-empty trace error on stopped retries", () => {
  const entries = retryProgress({
    status: "interrupted",
    trace: {
      activities: [
        activity("m1", "model", "failed", { error: "first timeout" }),
        activity("w1", "retryWait", "completed", { retryDelayMs: 1000 }),
        activity("m2", "model", "failed", { error: "upstream 504" }),
      ],
    },
  });
  expect(entries).toHaveLength(1);
  expect(entries[0]).toMatchObject({
    state: "stopped",
    attempts: 2,
    error: "upstream 504",
  });
});

test("CoreTaskModel clears transient modelRetry once a new model request begins running", () => {
  const model = new CoreTaskModel();
  model.replace({
    id: "thread",
    turns: [{ id: "turn", status: "inProgress", items: [] }],
  });
  model.event("areal/model/watchdogRetry", {
    threadId: "thread",
    turnId: "turn",
    purpose: "solve",
    retry: 2,
    delayMs: 250,
  });
  expect(model.state.threads.thread.turns?.[0].modelRetry).toEqual({
    purpose: "solve",
    retry: 2,
    delayMs: 250,
  });
  model.event("areal/turn/traceActivity", {
    threadId: "thread",
    turnId: "turn",
    activity: activity("m2", "model", "running"),
  });
  expect(model.state.threads.thread.turns?.[0].modelRetry).toBeUndefined();
});

test("CoreTaskModel accepts live compaction traceActivity without logicalId", () => {
  const model = new CoreTaskModel();
  model.replace({
    id: "thread",
    turns: [
      { id: "turn", status: "inProgress", items: [{ id: "tool-1", type: "dynamicToolCall" }] },
    ],
  });
  model.event("areal/turn/traceActivity", {
    threadId: "thread",
    turnId: "turn",
    activity: {
      id: "cmp-1",
      kind: "compaction",
      label: "上下文压缩",
      afterItemId: "tool-1",
      logicalId: null,
      status: "running",
    },
  });
  expect(runningCompaction(model.state.threads.thread.turns![0])).toBe(true);
  expect(turnTimelineNotices(model.state.threads.thread.turns![0])).toEqual([]);
  model.event("areal/turn/traceActivity", {
    threadId: "thread",
    turnId: "turn",
    activity: {
      id: "cmp-1",
      kind: "compaction",
      label: "上下文压缩",
      afterItemId: "tool-1",
      logicalId: null,
      status: "completed",
    },
  });
  expect(runningCompaction(model.state.threads.thread.turns![0])).toBe(false);
  expect(turnTimelineNotices(model.state.threads.thread.turns![0])).toMatchObject([
    { id: "compaction:cmp-1", noticeKind: "compaction", afterItemId: "tool-1" },
  ]);
});

test("turnTimelineNotices preserves trace order and retry afterItemId", () => {
  const turn = {
    status: "completed",
    trace: {
      activities: [
        { id: "m1", logicalId: "req-1", kind: "model", status: "failed", afterItemId: "t1" },
        { id: "w1", logicalId: "req-1", kind: "retryWait", status: "completed", afterItemId: "t1" },
        { id: "m2", logicalId: "req-1", kind: "model", status: "completed", afterItemId: "t1" },
        { id: "cmp-1", kind: "compaction", status: "completed", afterItemId: "t1" },
      ],
    },
  };
  expect(retryProgress(turn)).toMatchObject([
    { id: "req-1", state: "recovered", afterItemId: "t1" },
  ]);
  expect(turnTimelineNotices(turn).map((notice) => [notice.id, notice.afterItemId])).toEqual([
    ["retry:req-1", "t1"],
    ["compaction:cmp-1", "t1"],
  ]);
});

test("mergeHistory adopts Core's remapped public afterItemId from older pages while preserving live activity status", () => {
  const baseline = {
    id: "thread",
    turns: [
      {
        id: "turn-1",
        status: "inProgress",
        items: [{ id: "t2", type: "dynamicToolCall", tool: "run_command", status: "completed" }],
        trace: {
          activities: [
            { id: "c1", kind: "compaction", status: "completed", afterItemId: "mc-hidden" },
            { id: "c2", kind: "compaction", status: "running", afterItemId: "t2" },
          ],
        },
      },
    ],
  };
  const merged = mergeHistory(baseline as never, [
    {
      sourceTurnId: "turn-1",
      sourceItemId: "u1",
      sourceTurnStatus: "inProgress",
      turn: {
        id: "turn-1",
        status: "inProgress",
        trace: {
          activities: [
            { id: "c1", kind: "compaction", status: "completed", afterItemId: "u1" },
            { id: "c2", kind: "compaction", status: "completed", afterItemId: "t2" },
          ],
        },
      },
      item: { id: "u1", type: "userMessage", content: [{ type: "text", text: "go" }] },
    } as never,
  ]);
  const turn = merged.turns?.[0];
  expect(turn?.trace?.activities).toEqual([
    { id: "c1", kind: "compaction", status: "completed", afterItemId: "u1" },
    { id: "c2", kind: "compaction", status: "running", afterItemId: "t2" },
  ]);
  const segments = executionSegments(
    turn?.items ?? [],
    turn?.status ?? "",
    turnTimelineNotices(turn!),
  );
  expect(segments.map((s) => s.id)).toEqual(["u1", "compaction:c1", "execution:t2"]);
});

test("CoreTaskModel updates contextCheckpoint metadata on live areal/context/compacted", () => {
  const model = new CoreTaskModel();
  model.replace({ id: "fork-child", turns: [] });
  model.event("areal/context/compacted", { threadId: "fork-child", throughItemId: "parent-a1" });
  expect(model.state.threads["fork-child"].contextCheckpoint).toEqual({
    compactions: 1,
    throughItemId: "parent-a1",
  });
});

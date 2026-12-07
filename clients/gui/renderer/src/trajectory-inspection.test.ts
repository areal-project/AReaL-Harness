import { expect, test, vi } from "vite-plus/test";
import {
  activityDuration,
  copyTrace,
  type TraceNode,
  loadTraceTree,
  traceCoverage,
  traceDuration,
} from "./trajectory-inspection.js";
import type { Action, Data } from "./services.js";

const response = (turns: Data[], extra: Data = {}) => ({
  threadId: "root",
  title: "task",
  sources: [],
  legacySources: [],
  executions: { data: [], nextOffset: null },
  activeTurn: null,
  readAtMs: 1000,
  page: {
    data: turns.flatMap((turn) =>
      turn.items.map((item: Data) => ({
        turn: { ...turn, items: [] },
        item,
        sourceTurnId: turn.id,
        sourceItemId: item.id,
      })),
    ),
    complete: true,
    nextCursor: null,
  },
  ...extra,
});
const saved = {
  id: "old",
  status: "completed",
  items: [{ id: "old-item", type: "agentMessage", text: "archived evidence" }],
};

test("pagination reaches older evidence and a terminal refresh replaces active items", async () => {
  let settled = false;
  const action = vi.fn(async (_: string, request: Data) =>
    request.cursor === "older"
      ? response([saved])
      : response(
          [
            {
              id: "latest",
              status: settled ? "completed" : "inProgress",
              items: [{ id: "answer", type: "agentMessage", text: settled ? "final" : "partial" }],
            },
          ],
          {
            page: {
              ...response([
                {
                  id: "latest",
                  status: settled ? "completed" : "inProgress",
                  items: [
                    { id: "answer", type: "agentMessage", text: settled ? "final" : "partial" },
                  ],
                },
              ]).page,
              complete: false,
              nextCursor: "older",
            },
          },
        ),
  );
  const tree = await loadTraceTree(
    action as Action,
    "project",
    "root",
    new AbortController().signal,
  );
  expect(tree.turns.flatMap((t) => t.items).some((i) => i.text === "archived evidence")).toBe(true);
  settled = true;
  const final = await loadTraceTree(
    action as Action,
    "project",
    "root",
    new AbortController().signal,
    tree,
  );
  expect(final.turns.find((t) => t.id === "latest")?.items.map((i: Data) => i.text)).toEqual([
    "final",
  ]);
});

test("missing child coverage is retained instead of reporting a complete search", async () => {
  const action = vi.fn(async (_: string, request: Data) => {
    if (request.executionId) throw new Error("worker unavailable");
    return response([saved], {
      executions: { data: [{ executionId: "worker", title: "isolated task" }], nextOffset: null },
    });
  });
  const tree = await loadTraceTree(
    action as Action,
    "project",
    "root",
    new AbortController().signal,
  );
  expect(traceCoverage(tree)).toEqual(["isolated task: 操作没有完成，请重试。"]);
  const incomplete = vi.fn(async () =>
    response([saved], { page: { data: [], complete: false, nextCursor: null } }),
  );
  await expect(
    loadTraceTree(incomplete as Action, "project", "root", new AbortController().signal),
  ).rejects.toThrow("Incomplete history coverage");
});

test("interruption does not keep counting, and overlapping child work is never summed", () => {
  expect(
    traceDuration({ status: "interrupted", trace: { startedAtMs: 1 } }, 1_000_000),
  ).toBeUndefined();
  expect(
    activityDuration({ status: "running", startedAtMs: 1 }, { status: "interrupted" }, 1_000_000),
  ).toBeUndefined();
  expect(
    traceDuration(
      {
        status: "completed",
        durationMs: 40_000,
        trace: { activities: [{ durationMs: 30_000 }, { durationMs: 30_000 }] },
      },
      1_000_000,
    ),
  ).toBe(40_000);
  expect(
    activityDuration({ status: "running", startedAtMs: 1000 }, { status: "inProgress" }, 3000),
  ).toBe(2000);
});

test("trace export retains selected-turn child scope, observation facts and read errors", () => {
  const child = (id: string): TraceNode => ({
    threadId: id,
    title: id,
    turns: [],
    children: [],
    readAtMs: 500,
    stateConfirmed: false,
    errors: ["child read incomplete"],
  });
  const root: TraceNode = {
    threadId: "root",
    title: "task",
    readAtMs: 1000,
    stateConfirmed: true,
    errors: ["root read incomplete"],
    turns: [
      { id: "first", items: [] },
      { id: "second", items: [] },
    ],
    children: [
      { execution: { executionId: "owned", owner: { turnId: "first" } }, nodes: [child("owned")] },
      { execution: { executionId: "other", owner: { turnId: "second" } }, nodes: [child("other")] },
      { execution: { executionId: "unassigned" }, nodes: [child("unassigned")] },
    ],
  };
  const before = structuredClone(root);
  const selected = JSON.parse(
    copyTrace(root, "Title", "first", ["refresh failed", "refresh failed"]),
  );
  expect(selected.scope).toBe("turnIncludingSubagents");
  expect(selected.turns.map((turn: Data) => turn.id)).toEqual(["first"]);
  expect(selected.children.map((entry: Data) => entry.execution.executionId)).toEqual(["owned"]);
  expect(selected.readAtMs).toBe(1000);
  expect(selected.stateConfirmed).toBe(true);
  expect(selected.children[0].sources[0].stateConfirmed).toBe(false);
  expect(selected.coverage).toContain("root read incomplete");
  expect(selected.coverage).toContain("child read incomplete");
  expect(selected.coverage.filter((value: string) => value === "refresh failed")).toHaveLength(1);
  expect(
    selected.coverage.some((value: string) => value.includes("lack a recorded creation turn")),
  ).toBe(true);
  const all = JSON.parse(copyTrace(root, "Title"));
  expect(all.scope).toBe("conversationIncludingSubagents");
  expect(all.children).toHaveLength(3);
  expect(all.readAtIso).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.000[+-]\d{2}:\d{2}$/);
  expect(root).toEqual(before);
});

test("trace export preserves millisecond timestamps and never fabricates completion for unknown outcomes", () => {
  const startedMs = new Date(2026, 11, 7, 16, 0, 1, 234).getTime();
  const node: TraceNode = {
    threadId: "root",
    title: "Timestamp check",
    readAtMs: startedMs + 5_000,
    stateConfirmed: true,
    errors: [],
    children: [],
    turns: [
      {
        id: "t1",
        status: "completed",
        durationMs: 3_000,
        trace: {
          queuedAtMs: startedMs - 200,
          startedAtMs: startedMs,
          completedAtMs: startedMs + 3_000,
          activities: [
            {
              id: "act-1",
              kind: "model",
              label: "gpt-test",
              status: "completed",
              startedAtMs: startedMs + 50,
              firstContentMs: 120,
              firstContentAtMs: startedMs + 170,
              completedAtMs: startedMs + 850,
              durationMs: 800,
            },
          ],
        },
        items: [
          {
            id: "u1",
            type: "userMessage",
            createdAtMs: startedMs,
            content: [{ type: "text", text: "hello" }],
          },
          {
            id: "a1",
            type: "agentMessage",
            createdAtMs: startedMs + 170,
            completedAtMs: startedMs + 850,
            text: "world",
          },
          {
            id: "tool-settled",
            type: "dynamicToolCall",
            callId: "c1",
            tool: "bash",
            arguments: { command: "pwd" },
            status: "completed",
            success: true,
            execution: {
              startedAtMs: startedMs + 900,
              completedAtMs: startedMs + 1_150,
              durationMs: 250,
              outcome: "completed",
            },
            contentItems: [{ type: "text", text: "/tmp" }],
          },
          {
            id: "tool-unknown",
            type: "dynamicToolCall",
            callId: "c2",
            tool: "bash",
            arguments: { command: "sleep 1" },
            status: "failed",
            success: false,
            execution: {
              startedAtMs: startedMs + 1_200,
              durationMs: 500,
              outcome: "unknown",
            },
            contentItems: [],
          },
        ],
      },
    ],
  };

  const exported = JSON.parse(copyTrace(node, "Timestamp check"));
  const turn = exported.turns[0];
  expect(turn.queuedAtMs).toBe(startedMs - 200);
  expect(turn.startedAtMs).toBe(startedMs);
  expect(turn.completedAtMs).toBe(startedMs + 3_000);
  expect(turn.queuedAtIso).toContain(".034");
  expect(turn.startedAtIso).toContain(".234");
  expect(turn.completedAtIso).toContain(".234");

  const entriesById = new Map<string, Data>(turn.entries.map((e: Data) => [e.id, e]));
  expect(entriesById.get("act-1")?.firstContentAtMs).toBe(startedMs + 170);
  expect(entriesById.get("act-1")?.firstContentAt).toContain(".404");
  expect(entriesById.get("act-1")?.completedAtMs).toBe(startedMs + 850);
  expect(entriesById.get("u1")?.startedAtMs).toBe(startedMs);
  expect(entriesById.get("a1")?.startedAtMs).toBe(startedMs + 170);
  expect(entriesById.get("a1")?.completedAtMs).toBe(startedMs + 850);
  expect(entriesById.get("a1")?.timestamp).toContain(".404");
  expect(entriesById.get("a1")?.completedAt).toContain(".084");
  expect(entriesById.get("tool-settled:call")?.completedAtMs).toBe(startedMs + 1_150);
  expect(entriesById.get("tool-unknown:call")?.completedAtMs).toBeUndefined();
});

test("copyTrace does not fabricate millisecond timestamps from floored integer-second fields", () => {
  const startedMs = 1_796_632_900_850;
  const flooredSec = Math.floor(startedMs / 1000);
  const earlierNode: TraceNode = {
    threadId: "earlier-root",
    title: "Earlier v17",
    readAtMs: startedMs + 5_000,
    stateConfirmed: true,
    errors: [],
    children: [],
    turns: [
      {
        id: "t-earlier",
        status: "completed",
        startedAt: flooredSec,
        completedAt: flooredSec,
        durationMs: 120,
        trace: {
          startedAtMs: startedMs,
          activities: [],
        },
        items: [
          {
            id: "u-earlier",
            type: "userMessage",
            createdAt: flooredSec,
            content: [{ type: "text", text: "old prompt" }],
          },
          {
            id: "a-earlier",
            type: "agentMessage",
            createdAt: flooredSec,
            text: "old reply",
          },
        ],
      },
    ],
  };
  const exported = JSON.parse(copyTrace(earlierNode, "Unrecorded timestamp check"));
  const turn = exported.turns[0];
  expect(turn.startedAt).toBe(flooredSec);
  expect(turn.completedAt).toBe(flooredSec);
  expect(turn.startedAtMs).toBe(startedMs);
  // 旧记录未记录 trace.completedAtMs 时保持 null，绝不用截断秒 * 1000 造成 completedAtMs < startedAtMs 时间倒流
  expect(turn.completedAtMs).toBeNull();
  expect(turn.completedAtIso).toBeNull();
  const entriesById = new Map<string, Data>(turn.entries.map((e: Data) => [e.id, e]));
  expect(entriesById.get("u-earlier")?.startedAtMs).toBeUndefined();
  expect(entriesById.get("a-earlier")?.startedAtMs).toBeUndefined();
});

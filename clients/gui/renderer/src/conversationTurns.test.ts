import { createRequire } from "node:module";
import { describe, expect, it } from "vite-plus/test";
import { executionSegments, progressGroups } from "./conversationPresentation.js";
import { precedingTurnIssues, turnContextStamp, withHistoryTopology } from "./conversationTurns.js";

const { historyGaps, pageTopology } = createRequire(import.meta.url)(
  "@areal/workbench/history-projection",
);

describe("precedingTurnIssues", () => {
  it("keeps the first unresolved owner without blocking that owner's earlier history", () => {
    expect(precedingTurnIssues(["", "first", "", "second", ""])).toEqual([
      "",
      "",
      "first",
      "first",
      "first",
    ]);
    expect(precedingTurnIssues(["", "", ""])).toEqual(["", "", ""]);
    expect(precedingTurnIssues([])).toEqual([]);
  });
});

const page = () => [{ items: [{ turnId: "t1", itemId: "old", type: "agentMessage" }] }];
const thread = (turns: object[], extra = {}) => ({
  id: "main",
  turns,
  displayHistory: { pageTopology: page(), gaps: [] },
  ...extra,
});

describe("withHistoryTopology", () => {
  it("reuses merged turns until the turn or the topology content changes", () => {
    const settled = { id: "t1", items: [{ id: "a", type: "agentMessage" }] };
    const first = withHistoryTopology(thread([settled, { id: "t2", items: [] }]));
    expect(first[0].items.map((item: { id: string }) => item.id)).toEqual(["a", "old"]);
    // 增量会重建线程头：拓扑数组换了引用但内容相同。
    const next = withHistoryTopology(thread([settled, { id: "t2", items: [{ id: "b" }] }]));
    expect(next[0]).toBe(first[0]);
    expect(next[1]).not.toBe(first[1]);
    const reloaded = withHistoryTopology({
      ...thread([settled]),
      displayHistory: { pageTopology: [], gaps: [] },
    });
    expect(reloaded[0]).not.toBe(first[0]);
  });

  it("keeps evicted historyDeferred dynamicToolCall items inside one progress group without spawning empty progress headers", () => {
    const deferredTool = (id: string, tool = "read_file") => ({
      id,
      type: "historyDeferred",
      originalType: "dynamicToolCall",
      cursor: `cur-${id}`,
      version: `v-${id}`,
      totalBytes: 2048,
      preview: {
        id,
        type: "dynamicToolCall",
        tool,
        status: "completed",
        success: true,
        arguments: { path: "README.md" },
      },
    });
    const evictedEntries = [
      {
        sourceTurnId: "t1",
        sourceItemId: "c1",
        item: { id: "c1", type: "agentMessage", phase: "commentary", text: "step 1" },
      },
      {
        sourceTurnId: "t1",
        sourceItemId: "r1",
        item: { id: "r1", type: "reasoning", summary: ["think 1"] },
      },
      { sourceTurnId: "t1", sourceItemId: "tool1", item: deferredTool("tool1") },
      {
        sourceTurnId: "t1",
        sourceItemId: "c2",
        item: { id: "c2", type: "agentMessage", phase: "commentary", text: "step 2" },
      },
      {
        sourceTurnId: "t1",
        sourceItemId: "r2",
        item: { id: "r2", type: "reasoning", summary: ["think 2"] },
      },
      { sourceTurnId: "t1", sourceItemId: "tool2", item: deferredTool("tool2") },
    ];
    const topology = pageTopology(evictedEntries);
    expect(topology.find((entry: { itemId: string }) => entry.itemId === "tool1")?.type).toBe(
      "dynamicToolCall",
    );
    const localThread = {
      id: "main",
      turns: [
        {
          id: "t1",
          status: "interrupted",
          items: [
            { id: "u1", type: "userMessage", content: [{ type: "text", text: "start" }] },
            { id: "c0", type: "agentMessage", phase: "commentary", text: "initial" },
            { id: "c3", type: "agentMessage", phase: "commentary", text: "resumed" },
          ],
        },
      ],
      displayHistory: {
        pageTopology: [{ id: "p-evicted", items: topology }],
        gaps: [{ id: "p-evicted", beforeItemId: "c3", atTop: false, topologyKnown: true }],
      },
    };
    const [mergedTurn] = withHistoryTopology(localThread);
    const segments = executionSegments(mergedTurn.items, mergedTurn.status);
    const groups = progressGroups(segments, mergedTurn.id);
    // 省略的 historyDeferred(dynamicToolCall) 不得把单个过程总组拆碎成多个空“本轮过程”，且已知拓扑缺页应留在过程总组内。
    expect(groups.filter((group) => group.progress)).toHaveLength(1);
    expect(
      groups.find((group) => group.progress)?.entries.some(({ item }) => item.id === "p-evicted"),
    ).toBe(true);
  });

  it("anchors an evicted turn-tail gap inside the owning turn instead of leaking before the next turn's continuation", () => {
    const evictedPageItems = pageTopology([
      {
        sourceTurnId: "t1",
        sourceItemId: "t1-late-1",
        item: { id: "t1-late-1", type: "agentMessage", phase: "commentary", text: "late step" },
      },
      {
        sourceTurnId: "t1",
        sourceItemId: "t1-late-2",
        item: {
          id: "t1-late-2",
          type: "dynamicToolCall",
          tool: "run_command",
          status: "failed",
          success: false,
        },
      },
    ]);
    const residentOlderPageItems = pageTopology([
      {
        sourceTurnId: "t1",
        sourceItemId: "t1-u1",
        item: { id: "t1-u1", type: "userMessage", content: [{ type: "text", text: "prompt" }] },
      },
    ]);
    const gaps = historyGaps({
      baselineFirstItemId: "t2-u1",
      pages: [
        {
          pageId: "p-older",
          data: [
            {
              sourceTurnId: "t1",
              sourceItemId: "t1-u1",
              item: {
                id: "t1-u1",
                type: "userMessage",
                content: [{ type: "text", text: "prompt" }],
              },
            },
          ],
        },
      ],
      pageRecords: [
        { id: "p-evicted-tail", items: evictedPageItems },
        { id: "p-older", items: residentOlderPageItems },
      ],
    });
    const [turn1, turn2] = withHistoryTopology({
      id: "main",
      turns: [
        {
          id: "t1",
          status: "interrupted",
          items: [
            { id: "t1-u1", type: "userMessage", content: [{ type: "text", text: "prompt" }] },
          ],
        },
        {
          id: "t2",
          status: "inProgress",
          continuedFromTurnId: "t1",
          items: [
            { id: "t2-u1", type: "userMessage", content: [{ type: "text", text: "continue" }] },
          ],
        },
      ],
      displayHistory: {
        pageTopology: [
          { id: "p-evicted-tail", items: evictedPageItems },
          { id: "p-older", items: residentOlderPageItems },
        ],
        gaps,
      },
    });
    expect(turn1.items.some((item: { type: string }) => item.type === "historyPageGap")).toBe(true);
    expect(turn2.items.some((item: { type: string }) => item.type === "historyPageGap")).toBe(
      false,
    );

    // 若原轮次已完全不在本地 turns 中，仍回退挂在下一轮开头，避免丢失“加载此处历史消息”入口。
    const [onlyTurn2] = withHistoryTopology({
      id: "main",
      turns: [
        {
          id: "t2",
          status: "inProgress",
          continuedFromTurnId: "t1",
          items: [
            { id: "t2-u1", type: "userMessage", content: [{ type: "text", text: "continue" }] },
          ],
        },
      ],
      displayHistory: {
        pageTopology: [{ id: "p-evicted-tail", items: evictedPageItems }],
        gaps,
      },
    });
    expect(onlyTurn2.items.some((item: { type: string }) => item.type === "historyPageGap")).toBe(
      true,
    );
  });
});

describe("turnContextStamp", () => {
  it("ignores the streaming thread but follows other threads and heads", () => {
    const other = { id: "agent" };
    const project = (main: object, agent = other, connected = true) => ({
      id: "p",
      state: { connected, threads: { main, agent } },
    });
    const live = { onFile: () => {} };
    const stamp = (p: object, t = thread([])) => turnContextStamp(p, t, [], live);
    const base = stamp(project({ id: "main", turns: [1] }));
    expect(stamp(project({ id: "main", turns: [1, 2] }))).toBe(base);
    expect(stamp(project({ id: "main" }, { id: "agent" }))).not.toBe(base);
    expect(stamp(project({ id: "main" }, other, false))).not.toBe(base);
    expect(stamp(project({ id: "main" }), thread([], { title: "renamed" }))).not.toBe(base);
  });
});

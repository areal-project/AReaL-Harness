import { createRequire } from "node:module";
import { describe, expect, it } from "vite-plus/test";
import { executionSegments, progressGroups } from "./conversationPresentation.js";
import { precedingTurnIssues, turnContextStamp, withHistoryTopology } from "./conversationTurns.js";
import { cacheHistoryPages, refreshReadingWindow, retainTarget } from "./host-history-cache.js";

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

  it("anchors a multi-turn gap that slices a resident turn tail onto the sliced turn outside its progress group", () => {
    const turn10Evicted = pageTopology([
      {
        sourceTurnId: "t10",
        sourceItemId: "t10-u1",
        sourceTurnStatus: "completed",
        item: { id: "t10-u1", type: "userMessage", content: [{ type: "text", text: "turn 10" }] },
      },
      {
        sourceTurnId: "t10",
        sourceItemId: "t10-final",
        sourceTurnStatus: "completed",
        item: { id: "t10-final", type: "agentMessage", phase: "final_answer", text: "done 10" },
      },
    ]);
    const turn2TailEvicted = pageTopology([
      {
        sourceTurnId: "t2",
        sourceItemId: "t2-read-proc",
        sourceTurnStatus: "completed",
        item: {
          id: "t2-read-proc",
          type: "dynamicToolCall",
          tool: "read_process",
          status: "completed",
          success: true,
          contentItems: [
            {
              type: "inputText",
              text: JSON.stringify({
                processId: "p-1",
                state: "exited",
                commandStatus: "succeeded",
                exitCode: 0,
              }),
            },
          ],
        },
      },
      {
        sourceTurnId: "t2",
        sourceItemId: "t2-fail-evicted",
        sourceTurnStatus: "completed",
        item: {
          id: "t2-fail-evicted",
          type: "dynamicToolCall",
          tool: "edit_files",
          status: "failed",
          success: false,
        },
      },
      {
        sourceTurnId: "t2",
        sourceItemId: "t2-final",
        sourceTurnStatus: "completed",
        item: { id: "t2-final", type: "agentMessage", phase: "final_answer", text: "turn 2 reply" },
      },
    ]);
    const turn2HeadResident = pageTopology([
      {
        sourceTurnId: "t2",
        sourceItemId: "t2-u1",
        sourceTurnStatus: "completed",
        item: { id: "t2-u1", type: "userMessage", content: [{ type: "text", text: "turn 2" }] },
      },
      {
        sourceTurnId: "t2",
        sourceItemId: "t2-cmd",
        sourceTurnStatus: "completed",
        item: {
          id: "t2-cmd",
          type: "dynamicToolCall",
          tool: "run_command",
          status: "completed",
          success: true,
          contentItems: [
            {
              type: "inputText",
              text: JSON.stringify({
                processId: "p-1",
                commandStatus: "running",
                cleanupConfirmed: false,
              }),
            },
          ],
        },
      },
    ]);
    const gaps = historyGaps({
      baselineFirstItemId: "t11-u1",
      pages: [
        {
          pageId: "p-t2-head",
          data: [
            {
              sourceTurnId: "t2",
              sourceItemId: "t2-u1",
              item: {
                id: "t2-u1",
                type: "userMessage",
                content: [{ type: "text", text: "turn 2" }],
              },
            },
            {
              sourceTurnId: "t2",
              sourceItemId: "t2-cmd",
              item: {
                id: "t2-cmd",
                type: "dynamicToolCall",
                tool: "run_command",
                status: "completed",
                success: true,
                contentItems: [
                  {
                    type: "inputText",
                    text: JSON.stringify({
                      processId: "p-1",
                      commandStatus: "running",
                      cleanupConfirmed: false,
                    }),
                  },
                ],
              },
            },
          ],
        },
      ],
      pageRecords: [
        { id: "p-t10", items: turn10Evicted },
        { id: "p-t2-tail", items: turn2TailEvicted },
        { id: "p-t2-head", items: turn2HeadResident },
      ],
    });
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({
      id: "p-t2-tail",
      turnId: "t10",
      headTurnId: "t2",
      spansTurns: true,
    });
    const [turn2, turn11] = withHistoryTopology({
      id: "main",
      turns: [
        {
          id: "t2",
          status: "completed",
          items: [
            { id: "t2-u1", type: "userMessage", content: [{ type: "text", text: "turn 2" }] },
            {
              id: "t2-cmd",
              type: "dynamicToolCall",
              tool: "run_command",
              status: "completed",
              success: true,
              contentItems: [
                {
                  type: "inputText",
                  text: JSON.stringify({
                    processId: "p-1",
                    commandStatus: "running",
                    cleanupConfirmed: false,
                  }),
                },
              ],
            },
          ],
        },
        {
          id: "t11",
          status: "completed",
          items: [
            { id: "t11-u1", type: "userMessage", content: [{ type: "text", text: "turn 11" }] },
          ],
        },
      ],
      displayHistory: {
        pageTopology: [
          { id: "p-t10", items: turn10Evicted },
          { id: "p-t2-tail", items: turn2TailEvicted },
          { id: "p-t2-head", items: turn2HeadResident },
        ],
        gaps,
      },
    });
    const t2Gap = turn2.items.find(
      (item: { type: string; tailGap?: boolean }) => item.type === "historyPageGap",
    );
    expect(t2Gap).toMatchObject({ id: "p-t2-tail", tailGap: true, spansTurns: true });
    expect(turn11.items.some((item: { type: string }) => item.type === "historyPageGap")).toBe(
      false,
    );
    const segments = executionSegments(turn2.items, turn2.status);
    const groups = progressGroups(segments, turn2.id);
    // 跨多轮尾部缺口必须位于过程总组之外，避免过程折叠后把加载入口藏起来。
    const gapGroup = groups.find((group) =>
      group.entries.some(({ item }) => item.type === "historyPageGap"),
    );
    expect(gapGroup?.progress).toBe(false);
  });

  it("exposes newestPageId on multi-page internal gaps while keeping id at the oldest missing page", () => {
    const gaps = historyGaps({
      baselineFirstItemId: "t10-u1",
      pages: [
        {
          pageId: "p-older",
          data: [
            {
              sourceTurnId: "t2",
              sourceItemId: "t2-u1",
              item: { id: "t2-u1", type: "userMessage", content: [{ type: "text", text: "t2" }] },
            },
          ],
        },
      ],
      pageRecords: [
        { id: "p-newest-gap", items: [{ turnId: "t9" }] },
        { id: "p-mid-gap", items: [{ turnId: "t6" }] },
        { id: "p-oldest-gap", items: [{ turnId: "t3" }] },
        { id: "p-older", items: [{ turnId: "t2" }] },
      ],
    });
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({
      id: "p-oldest-gap",
      newestPageId: "p-newest-gap",
      beforeItemId: "t10-u1",
      atTop: false,
    });
  });

  it("places omitted history topology items before newer baseline items in the same turn", () => {
    const p0Evicted = pageTopology([
      {
        sourceTurnId: "t1",
        sourceItemId: "t1-omitted",
        sourceTurnStatus: "completed",
        item: {
          id: "t1-omitted",
          type: "dynamicToolCall",
          tool: "edit_files",
          status: "failed",
          success: false,
        },
      },
    ]);
    const p1Resident = pageTopology([
      {
        sourceTurnId: "t1",
        sourceItemId: "t1-u1",
        sourceTurnStatus: "completed",
        item: { id: "t1-u1", type: "userMessage", content: [{ type: "text", text: "prompt" }] },
      },
    ]);
    const gaps = historyGaps({
      baselineFirstItemId: "t1-final",
      pages: [
        {
          pageId: "p1",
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
        { id: "p0", items: p0Evicted },
        { id: "p1", items: p1Resident },
      ],
    });
    const [turn1] = withHistoryTopology({
      id: "main",
      turns: [
        {
          id: "t1",
          status: "completed",
          items: [
            {
              id: "t1-u1",
              type: "userMessage",
              content: [{ type: "text", text: "prompt" }],
              historySource: { threadId: "main", turnId: "t1", itemId: "t1-u1" },
            },
            { id: "t1-final", type: "agentMessage", phase: "final_answer", text: "done" },
          ],
        },
      ],
      displayHistory: {
        pageTopology: [
          { id: "p0", items: p0Evicted },
          { id: "p1", items: p1Resident },
        ],
        gaps,
      },
    });
    expect(turn1.items.map((item: { id: string }) => item.id)).toEqual([
      "t1-u1",
      "t1-omitted",
      "p0",
      "t1-final",
    ]);
  });

  it("never duplicates resident userMessage or output items when pageTopology records overlap", () => {
    const mkEntry = (id: string, item: Record<string, unknown>) => ({
      sourceTurnId: "t1",
      sourceItemId: id,
      sourceTurnStatus: "inProgress",
      item,
    });
    const userItem = {
      id: "user-0",
      type: "userMessage",
      content: [{ type: "text", text: "build everything" }],
    };
    const tool1 = {
      id: "tool-1",
      type: "dynamicToolCall",
      tool: "read_file",
      status: "completed",
      success: true,
    };
    const tool2 = {
      id: "tool-2",
      type: "dynamicToolCall",
      tool: "run_command",
      status: "completed",
      success: true,
    };
    const omitted3 = {
      id: "tool-3",
      type: "dynamicToolCall",
      tool: "run_command",
      status: "completed",
      success: true,
    };
    const agent4 = {
      id: "agent-4",
      type: "agentMessage",
      phase: "commentary",
      text: "Now I have the full picture.",
    };
    // 较新页（p-newer）回读时跨过了较旧页（p-older）的全部前缀条目，导致 pageTopology 存在重叠。
    const olderTopology = pageTopology([
      mkEntry("user-0", userItem),
      mkEntry("tool-1", tool1),
      mkEntry("tool-2", tool2),
    ]);
    const newerTopology = pageTopology([
      mkEntry("user-0", userItem),
      mkEntry("tool-1", tool1),
      mkEntry("tool-2", tool2),
      mkEntry("tool-3", omitted3),
      mkEntry("agent-4", agent4),
    ]);
    const [mergedTurn] = withHistoryTopology({
      id: "main",
      turns: [
        {
          id: "t1",
          status: "inProgress",
          items: [
            { ...userItem, historySource: { threadId: "main", turnId: "t1", itemId: "user-0" } },
            { ...tool1, historySource: { threadId: "main", turnId: "t1", itemId: "tool-1" } },
            { ...tool2, historySource: { threadId: "main", turnId: "t1", itemId: "tool-2" } },
            agent4,
          ],
        },
      ],
      displayHistory: {
        pageTopology: [
          { id: "p-newer", items: newerTopology },
          { id: "p-older", items: olderTopology },
        ],
        gaps: [],
      },
    });
    const ids = mergedTurn.items.map((item: { id: string }) => item.id);
    expect(ids).toEqual(["user-0", "tool-1", "tool-2", "tool-3", "agent-4"]);
    expect(new Set(ids).size).toBe(ids.length);
    expect(
      mergedTurn.items.filter((item: { type: string }) => item.type === "userMessage"),
    ).toHaveLength(1);
    const segments = executionSegments(mergedTurn.items, mergedTurn.status);
    const groups = progressGroups(segments, mergedTurn.id);
    expect(groups.filter((group) => group.progress)).toHaveLength(1);
  });
});

describe("cacheHistoryPages turn-preserving eviction", () => {
  it("evicts unrelated turns before splitting a pinned turn across pages", () => {
    const owner = refreshReadingWindow(
      undefined,
      {
        connectionId: "conn",
        gatewayGeneration: 1,
        subscriptionId: "sub",
        serviceGeneration: 1,
        projectId: "proj",
        threadId: "main",
      } as never,
      {
        thread: {
          id: "main",
          turns: [
            { id: "t20", status: "completed", items: [{ id: "t20-u1", type: "userMessage" }] },
          ],
        },
        history: { complete: false, nextCursor: "c0" },
      } as never,
    );
    // p0 与 p1 同属轮次 t10，其中 p0 被当前阅读锚点钉住；p2..p15 属于无关轮次 t9..t3。
    owner.targets.set("view-1", {
      revision: 1,
      anchor: { turnId: "t10", itemId: "t10-i0" },
    });
    for (let i = 0; i < 16; i++) {
      const turnId = i <= 1 ? "t10" : `t${11 - i}`;
      const page = {
        pageId: `p${i}`,
        cursor: `c${i}`,
        snapshotId: "snap-1",
        nextCursor: `c${i + 1}`,
        complete: false,
        data: [
          {
            sourceThreadId: "main",
            sourceTurnId: turnId,
            sourceTurnStatus: "completed",
            sourceItemId: `${turnId}-i${i}`,
            turn: { id: turnId },
            item: { id: `${turnId}-i${i}`, type: "agentMessage", text: `msg ${i}` },
          },
        ],
      };
      expect(cacheHistoryPages(owner, [page])).toBe(true);
    }
    // 加载第 17 页 p16 时：按纯距离 p1 最远，但 p1 与钉住的 p0 同属 t10，应优先淘汰无关轮次 p2，保持 t10 完整。
    const page16 = {
      pageId: "p16",
      cursor: "c16",
      snapshotId: "snap-1",
      nextCursor: null,
      complete: true,
      data: [
        {
          sourceThreadId: "main",
          sourceTurnId: "t2",
          sourceTurnStatus: "completed",
          sourceItemId: "t2-head",
          turn: { id: "t2" },
          item: { id: "t2-head", type: "userMessage", content: [{ type: "text", text: "t2" }] },
        },
      ],
    };
    expect(cacheHistoryPages(owner, [page16])).toBe(true);
    const residentIds = owner.pages.map((p) => p.pageId);
    expect(residentIds).toContain("p0");
    expect(residentIds).toContain("p1");
    expect(residentIds).toContain("p16");
    expect(residentIds).not.toContain("p2");
  });

  it("advances nextCursor and complete when a rescan starts earlier and crosses owner.nextCursor", () => {
    const owner = refreshReadingWindow(
      undefined,
      {
        connectionId: "conn",
        gatewayGeneration: 1,
        subscriptionId: "sub",
        serviceGeneration: 1,
        projectId: "proj",
        threadId: "main",
      } as never,
      {
        thread: {
          id: "main",
          turns: [
            { id: "t10", status: "completed", items: [{ id: "t10-u1", type: "userMessage" }] },
          ],
        },
        history: { complete: false, nextCursor: "c0" },
      } as never,
    );
    const makePage = (i: number, complete = false) => ({
      pageId: `p${i}`,
      cursor: `c${i}`,
      snapshotId: "snap-1",
      nextCursor: complete ? null : `c${i + 1}`,
      complete,
      data: [
        {
          sourceThreadId: "main",
          sourceTurnId: `t${9 - i}`,
          sourceTurnStatus: "completed",
          sourceItemId: `i${i}`,
          turn: { id: `t${9 - i}` },
          item: { id: `i${i}`, type: "agentMessage", text: `msg ${i}` },
        },
      ],
    });
    expect(cacheHistoryPages(owner, [makePage(0)], "c0")).toBe(true);
    expect(cacheHistoryPages(owner, [makePage(1)], "c1")).toBe(true);
    expect(owner.nextCursor).toBe("c2");
    const scanned = [makePage(0), makePage(1), makePage(2), makePage(3, true)];
    expect(cacheHistoryPages(owner, scanned, "c0", scanned)).toBe(true);
    expect(owner.nextCursor).toBeUndefined();
    expect(owner.complete).toBe(true);
  });

  it("omits top-edge atTop gaps from turn items because upward scroll owns top pagination", () => {
    const [turn1] = withHistoryTopology({
      id: "main",
      turns: [
        {
          id: "t1",
          status: "inProgress",
          items: [
            { id: "step-8", type: "dynamicToolCall", tool: "run_command", status: "completed" },
          ],
        },
      ],
      displayHistory: {
        pageTopology: [],
        gaps: [{ id: "p-oldest", beforeItemId: "step-8", atTop: true, topologyKnown: false }],
      },
    });
    expect(turn1.items.some((item: { type: string }) => item.type === "historyPageGap")).toBe(
      false,
    );
  });

  it("keeps an internal unknown-topology gap inside a single turn TurnProgress without splitting it", () => {
    const items = [
      { id: "u1", type: "userMessage", content: [{ type: "text", text: "build" }] },
      { id: "t1", type: "dynamicToolCall", tool: "edit_files", status: "completed", success: true },
      { id: "gap-1", type: "historyPageGap", atTop: false, topologyKnown: false, disjoint: true },
      {
        id: "t2",
        type: "dynamicToolCall",
        tool: "run_command",
        status: "completed",
        success: true,
      },
    ];
    const segments = executionSegments(items, "inProgress");
    const groups = progressGroups(segments, "turn-1");
    expect(groups.filter((group) => group.progress)).toHaveLength(1);
    expect(
      groups.find((group) => group.progress)?.entries.some(({ item }) => item.id === "gap-1"),
    ).toBe(true);
  });

  it("protects pages adjacent to a pinned older anchor during live roll eviction and marks disjoint gaps", () => {
    const baseSession = {
      connectionId: "conn",
      gatewayGeneration: 1,
      subscriptionId: "sub",
      serviceGeneration: 1,
      projectId: "proj",
      threadId: "main",
    } as never;
    const pad = "x".repeat(55 * 1024);
    const makeItem = (id: string) => ({
      id,
      type: "dynamicToolCall",
      tool: "run_command",
      status: "completed",
      success: true,
      contentItems: [{ type: "text", text: pad }],
    });
    let owner = refreshReadingWindow(undefined, baseSession, {
      thread: {
        id: "main",
        turns: [{ id: "t1", status: "inProgress", items: [makeItem("s0"), makeItem("s1")] }],
      },
      history: { snapshotId: "snap-0", nextCursor: null, complete: true },
    } as never);
    // Roll s0 into page 1, then pin s0 (user scrolled up to read early steps of a long turn).
    owner = refreshReadingWindow(owner, baseSession, {
      thread: {
        id: "main",
        turns: [{ id: "t1", status: "inProgress", items: [makeItem("s1"), makeItem("s2")] }],
      },
      history: { snapshotId: "snap-1", nextCursor: "snap-1:p1", complete: false },
    } as never);
    retainTarget(owner, "viewport", 1, { turnId: "t1", itemId: "s0" });
    for (let i = 3; i <= 20; i++) {
      owner = refreshReadingWindow(owner, baseSession, {
        thread: {
          id: "main",
          turns: [
            {
              id: "t1",
              status: "inProgress",
              items: [makeItem(`s${i - 1}`), makeItem(`s${i}`)],
            },
          ],
        },
        history: { snapshotId: `snap-${i}`, nextCursor: `snap-${i}:p1`, complete: false },
      } as never);
    }
    const residentItemIds = new Set(
      owner.pages.flatMap((page) => page.data.map((entry) => entry.sourceItemId)),
    );
    // 用户锚定的 s0 与紧邻其下方的 s1 必须保持连续驻留，不被滚出驱逐在眼皮底下掏洞。
    expect(residentItemIds.has("s0")).toBe(true);
    expect(residentItemIds.has("s1")).toBe(true);

    // 实时无重叠跳跃（disjoint）产生的缺口应显式标记 disjoint: true 供阅读层自动静默补齐。
    owner = refreshReadingWindow(owner, baseSession, {
      thread: {
        id: "main",
        turns: [{ id: "t1", status: "inProgress", items: [makeItem("s99")] }],
      },
      history: { snapshotId: "snap-jump", nextCursor: "snap-jump:p1", complete: false },
    } as never);
    const gaps = historyGaps(owner);
    expect(gaps.some((gap: { disjoint?: boolean }) => gap.disjoint === true)).toBe(true);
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

  it("keeps historical turn memo stamp stable when volatile streaming thread metadata updates", () => {
    const project = { id: "p", state: { connected: true, threads: { main: { id: "main" } } } };
    const live = { onFile: () => {} };
    const initial = turnContextStamp(
      project,
      thread([], {
        updatedAt: 1,
        preview: "hello",
        activity: "working",
        desktop: { archived: false, promptPrediction: { status: "pending" } },
      }),
      [],
      live,
    );
    const nextChunk = turnContextStamp(
      project,
      thread([], {
        updatedAt: 200,
        preview: "hello streaming world",
        activity: "needsYou",
        desktop: { archived: false, promptPrediction: { status: "ready", text: "next?" } },
      }),
      [],
      live,
    );
    expect(nextChunk).toBe(initial);
    // 非易变字段（如 archived）变化仍正常刷新轮次缓存。
    const archived = turnContextStamp(
      project,
      thread([], {
        updatedAt: 200,
        preview: "hello streaming world",
        activity: "needsYou",
        desktop: { archived: true, promptPrediction: { status: "ready", text: "next?" } },
      }),
      [],
      live,
    );
    expect(archived).not.toBe(initial);
  });

  it("ignores displayHistory.revision and project.summaries while staying compact", () => {
    const summaries = Array.from({ length: 150 }, (_, index) => ({
      id: `thread-${index}`,
      name: `Conversation ${index} with a fairly long title`,
      preview: `Preview text ${index}`.repeat(6),
    }));
    const project = (extraSummaries = summaries) => ({
      id: "p",
      summaries: extraSummaries,
      state: { connected: true, threads: { main: { id: "main" } } },
    });
    const live = { onFile: () => {} };
    const first = turnContextStamp(
      project(),
      thread([], {
        displayHistory: { pageTopology: page(), gaps: [], revision: 1, viewGeneration: "vg-1" },
      }),
      [],
      live,
    );
    const second = turnContextStamp(
      project([...summaries, { id: "thread-new", name: "New", preview: "x" }]),
      thread([], {
        displayHistory: { pageTopology: page(), gaps: [], revision: 42, viewGeneration: "vg-1" },
      }),
      [],
      live,
    );
    expect(second).toBe(first);
    // 印章不再内联序列化整棵 summaries/topology JSON，长度应保持在数百字节内。
    expect(first.length).toBeLessThan(256);
    const generationChanged = turnContextStamp(
      project(),
      thread([], {
        displayHistory: { pageTopology: page(), gaps: [], revision: 42, viewGeneration: "vg-2" },
      }),
      [],
      live,
    );
    expect(generationChanged).not.toBe(first);
  });
});

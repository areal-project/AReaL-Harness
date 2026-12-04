import { describe, expect, it } from "vite-plus/test";
import type { TraceNode } from "../trajectory-inspection.js";
import {
  buildLedgerProjection,
  buildVisibleLedgerRows,
  deriveTimelineModel,
  filterLedgerRecords,
  laneForKind,
  timelineFocusRecordIds,
} from "./ledger-model.js";

const makeOptions = (now = 10_000) => ({
  now,
  hasRootError: false,
  turnPrefix: "轮次",
  unrecordedLabel: "未记录",
  toolCallOnlyLabel: "(仅工具调用)",
  activityLabel: (entry: { label: string; activity?: { kind?: string } }) =>
    entry.activity?.kind === "model" ? `模型调用 · ${entry.label}` : entry.label,
});

const sampleNode: TraceNode = {
  threadId: "root",
  title: "清理 Rust 构建产物",
  readAtMs: 10_000,
  stateConfirmed: true,
  errors: [],
  children: [],
  turns: [
    {
      id: "t1",
      status: "completed",
      durationMs: 4_500,
      configuration: { model: { modelId: "deepseek-v4" } },
      usage: { inputTokens: 1200, outputTokens: 320 },
      trace: {
        startedAtMs: 1_000,
        queueDurationMs: 100,
        activities: [
          {
            id: "m1",
            kind: "model",
            label: "deepseek-v4",
            status: "completed",
            startedAtMs: 1_100,
            durationMs: 1_000,
            firstContentMs: 250,
          },
          {
            id: "m2",
            kind: "model",
            label: "deepseek-v4",
            status: "completed",
            startedAtMs: 3_000,
            durationMs: 1_200,
            firstContentMs: 300,
            afterItemId: "tool-1",
          },
        ],
      },
      items: [
        {
          id: "u1",
          type: "userMessage",
          content: [{ type: "text", text: "帮我清理构建产物" }],
        },
        {
          id: "r1",
          type: "reasoning",
          summary: ["先检查当前目录"],
          content: [],
        },
        {
          id: "tool-1",
          type: "dynamicToolCall",
          callId: "call-1",
          tool: "bash",
          arguments: { command: "ls -la" },
          status: "completed",
          success: true,
          execution: {
            startedAtMs: 2_100,
            durationMs: 800,
            outcome: "completed",
            resultSnapshot: { uri: "fixture://raw-1" },
          },
          contentItems: [{ type: "text", text: "total 42\ntarget/" }],
        },
        {
          id: "a2",
          type: "agentMessage",
          text: "已经确认目录内容，接下来执行验证。",
        },
        {
          id: "tool-2",
          type: "dynamicToolCall",
          callId: "call-2",
          tool: "bash",
          arguments: { command: "cargo check" },
          status: "failed",
          success: false,
          execution: {
            startedAtMs: 4_300,
            durationMs: 500,
            outcome: "failed",
          },
          contentItems: [{ type: "text", text: "Error: workspace lock busy" }],
        },
      ],
    },
    {
      id: "t2",
      status: "completed",
      durationMs: 1_000,
      trace: { startedAtMs: 20_000, activities: [] },
      items: [
        { id: "u2", type: "userMessage", content: [{ type: "text", text: "重试一次" }] },
        { id: "a3", type: "agentMessage", text: "已完成清理。" },
      ],
    },
  ],
};

describe("buildLedgerProjection", () => {
  it("merges paired tool calls and results, attaches request boundaries, and synthesizes assistant rows", () => {
    const projection = buildLedgerProjection(sampleNode, makeOptions());
    const kinds = projection.allRecords.map((r) => r.kind);
    expect(kinds).toEqual(["user", "assistant", "tool", "assistant", "tool", "user", "assistant"]);

    const firstAssistant = projection.allRecords[1];
    expect(firstAssistant.thinkingText).toBe("先检查当前目录");
    expect(firstAssistant.requestBoundary?.number).toBe(1);
    expect(firstAssistant.firstContentMs).toBe(250);
    expect(firstAssistant.childToolRecordIds).toEqual(["root:t1:tool-1:call"]);

    const firstTool = projection.allRecords[2];
    expect(firstTool.toolName).toBe("bash");
    expect(firstTool.toolArgsPreview).toContain("ls -la");
    expect(firstTool.toolResultPreview).toBe("total 42 target/");
    expect(firstTool.rawResultUri).toBe("fixture://raw-1");
    expect(firstTool.isError).toBe(false);
    expect(firstTool.assistantRecordId).toBe(firstAssistant.id);

    const failedTool = projection.allRecords[4];
    expect(failedTool.isError).toBe(true);
    expect(failedTool.toolResultPreview).toBe("Error: workspace lock busy");
  });

  it("synthesizes tool-call-only assistant rows when model emits tool calls with no prose", () => {
    const toolOnlyNode: TraceNode = {
      threadId: "root",
      title: "tool only",
      readAtMs: 5_000,
      errors: [],
      children: [],
      turns: [
        {
          id: "t1",
          status: "completed",
          items: [
            {
              id: "call-only",
              type: "dynamicToolCall",
              callId: "c1",
              tool: "bash",
              arguments: { command: "pwd" },
              status: "completed",
              success: true,
              contentItems: [{ type: "text", text: "/tmp" }],
            },
          ],
        },
      ],
    };
    const projection = buildLedgerProjection(toolOnlyNode, makeOptions());
    expect(projection.allRecords.map((r) => r.kind)).toEqual(["assistant", "tool"]);
    expect(projection.allRecords[0].toolCallOnly).toBe(true);
    expect(projection.allRecords[0].displayText).toBe("(仅工具调用)");
  });

  it("collapses turns and assistant tool call runs into compact summaries", () => {
    const projection = buildLedgerProjection(sampleNode, makeOptions());
    const t1Records = projection.root.records.filter((r) => r.turnKey === "root:t1");

    const turnCollapsed = buildVisibleLedgerRows(
      t1Records,
      projection.turnsByKey,
      new Set(["root:t1"]),
      new Set(),
      {
        summarizeTurn: (steps, tools) => `${steps} 步 · ${tools} 次工具调用`,
        summarizeAssistantTools: (count, names) => `${count} 次 · ${names.join(", ")}`,
      },
    );
    expect(turnCollapsed).toHaveLength(2);
    expect(turnCollapsed[1]).toMatchObject({
      type: "collapsed-summary",
      kind: "turn",
      summary: "2 步 · 2 次工具调用",
    });

    const firstAssistantId = projection.allRecords[1].id;
    const callCollapsed = buildVisibleLedgerRows(
      t1Records,
      projection.turnsByKey,
      new Set(),
      new Set([firstAssistantId]),
      {
        summarizeTurn: (steps, tools) => `${steps} 步 · ${tools} 次工具调用`,
        summarizeAssistantTools: (count, names) => `${count} 次工具调用 · ${names.join(", ")}`,
      },
    );
    expect(
      callCollapsed.some((row) => row.type === "collapsed-summary" && row.kind === "assistant"),
    ).toBe(true);
  });
});

describe("deriveTimelineModel and filtering", () => {
  it("projects sequence and duration timelines with idle compression, TTFT ratios, and range focus", () => {
    const projection = buildLedgerProjection(sampleNode, makeOptions());

    const seq = deriveTimelineModel(projection.allRecords, "sequence");
    expect(seq).not.toBeNull();
    expect(seq!.spans).toHaveLength(7);
    expect(seq!.turnBoundaries).toHaveLength(1);
    expect(seq!.turnBoundaries[0].time).toBe(5);
    expect(seq!.spans[0].lane).toBe(laneForKind("user"));
    expect(seq!.spans[1].lane).toBe(laneForKind("assistant"));
    expect(seq!.spans[1].ttftFraction).toBeCloseTo(0.25, 2);
    expect(seq!.spans[2].lane).toBe(laneForKind("tool"));
    expect(seq!.spans[4].isError).toBe(true);

    const focused = timelineFocusRecordIds(seq, { start: 1.5, end: 3.5 });
    expect(focused?.size).toBe(3);

    const dur = deriveTimelineModel(projection.allRecords, "duration");
    expect(dur).not.toBeNull();
    // 轮次 1 到轮次 2 之间有 15 秒空闲，压缩空闲后总跨度远小于 19_000ms
    expect(dur!.end - dur!.start).toBeLessThan(10_000);
  });

  it("filters by query, exception status, slow duration threshold, and duration sort", () => {
    const projection = buildLedgerProjection(sampleNode, makeOptions());

    const byQuery = filterLedgerRecords(projection.allRecords, {
      query: "workspace lock",
      statusFilter: "all",
      thresholdMs: 0,
      sort: "chronological",
    });
    expect(byQuery).toHaveLength(1);
    expect(byQuery[0].toolName).toBe("bash");

    const byExceptions = filterLedgerRecords(projection.allRecords, {
      query: "",
      statusFilter: "exceptions",
      thresholdMs: 0,
      sort: "chronological",
    });
    expect(byExceptions.map((r) => r.id)).toEqual(["root:t1:tool-2:call"]);

    const bySlow = filterLedgerRecords(projection.allRecords, {
      query: "",
      statusFilter: "slow",
      thresholdMs: 900,
      sort: "duration",
    });
    expect(bySlow.map((r) => r.durationMs)).toEqual([1200, 1000]);
  });

  it("preserves paired result entry for export, remaps streaming activity IDs, and avoids duplicating turn usage across multi-request turns", () => {
    const multiRequestNode: TraceNode = {
      threadId: "root",
      title: "Multi-request",
      readAtMs: 5000,
      errors: [],
      children: [
        {
          execution: {
            executionId: "exec-child-1",
            title: "Worker 1",
            status: "completed",
            requestId: "c-spawn",
            durationMs: 300,
          },
          nodes: [
            {
              threadId: "worker-1",
              title: "Worker 1",
              readAtMs: 5000,
              errors: [],
              children: [],
              turns: [
                {
                  id: "wt1",
                  status: "completed",
                  items: [
                    {
                      id: "wu1",
                      type: "userMessage",
                      content: [{ type: "text", text: "child task" }],
                    },
                    { id: "wa1", type: "agentMessage", text: "child-unique-output" },
                  ],
                  trace: {
                    startedAtMs: 2500,
                    activities: [
                      {
                        id: "wact-1",
                        kind: "model",
                        status: "completed",
                        startedAtMs: 2500,
                        durationMs: 200,
                      },
                    ],
                  },
                },
              ],
            },
          ],
        },
      ],
      turns: [
        {
          id: "t1",
          status: "completed",
          usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
          items: [
            {
              id: "u1",
              type: "userMessage",
              content: [{ type: "text", text: "start parent" }],
            },
            {
              id: "call-spawn",
              type: "dynamicToolCall",
              callId: "c-spawn",
              tool: "agent_spawn",
              arguments: { task: "sub" },
              status: "completed",
              success: true,
              contentItems: [{ type: "inputText", text: "spawned-secret-needle" }],
            },
            {
              id: "r-merged",
              type: "reasoning",
              summary: ["reasoning-only-needle"],
              content: [],
            },
            { id: "a-final", type: "agentMessage", text: "done parent" },
          ],
          trace: {
            startedAtMs: 1000,
            activities: [
              {
                id: "m1",
                kind: "model",
                status: "completed",
                startedAtMs: 1100,
                durationMs: 400,
              },
              {
                id: "m2",
                kind: "model",
                status: "completed",
                startedAtMs: 3200,
                durationMs: 500,
                afterItemId: "call-spawn",
              },
            ],
          },
        },
      ],
    };

    const projection = buildLedgerProjection(multiRequestNode, makeOptions());
    // 1. 合并的工具行保留配对结果条目，复制筛选结果不会丢失命中内容
    const spawnTool = projection.allRecords.find((r) => r.toolName === "agent_spawn");
    expect(spawnTool?.pairedResultEntry?.text).toContain("spawned-secret-needle");
    expect(spawnTool?.sourceEntries).toHaveLength(2);

    // 2. 流式活动 ID 合并到最终助手消息后，可通过 recordIdByEntryId 映射保留选区，且 sourceEntries 包含合并的思考条目
    expect(projection.recordIdByEntryId.get("root:t1:m2")).toBe("root:t1:a-final");
    const finalAssistant = projection.recordsById.get("root:t1:a-final");
    expect(
      finalAssistant?.sourceEntries?.some((e) => e.text.includes("reasoning-only-needle")),
    ).toBe(true);

    // 3. 一轮有 2 次模型请求且无逐请求用量时，不得把整轮 usage 重复归属到每个请求边界
    const parentModelReqs = [...projection.requestsById.values()].filter(
      (req) => req.turnKey === "root:t1" && req.purpose === "model",
    );
    expect(parentModelReqs).toHaveLength(2);
    expect(parentModelReqs[0].usage).toBeUndefined();
    expect(parentModelReqs[1].usage).toBeUndefined();
    expect(projection.turnsByKey.get("root:t1")?.usage?.totalTokens).toBe(150);

    // 4. 子代理执行记录必须排在父轮次用户消息与创建它的工具调用之后
    const parentUserIdx = projection.allRecords.findIndex((r) => r.id === "root:t1:u1");
    const spawnToolIdx = projection.allRecords.findIndex((r) => r.toolName === "agent_spawn");
    const childMsgIdx = projection.allRecords.findIndex((r) => r.id === "worker-1:wt1:wa1");
    expect(parentUserIdx).toBeGreaterThanOrEqual(0);
    expect(spawnToolIdx).toBeGreaterThan(parentUserIdx);
    expect(childMsgIdx).toBeGreaterThan(spawnToolIdx);
  });

  it("collapses long turns in linear time without quadratic per-record scanning", () => {
    const items = [
      { id: "u0", type: "userMessage", content: [{ type: "text", text: "huge turn" }] },
      ...Array.from({ length: 1000 }, (_, i) => ({
        id: `tc-${i}`,
        type: "dynamicToolCall",
        callId: `c-${i}`,
        tool: "read_file",
        arguments: { i },
        status: "completed",
        success: true,
        contentItems: [{ type: "inputText", text: `ok-${i}` }],
      })),
    ];
    const bigNode: TraceNode = {
      threadId: "root",
      title: "Big",
      readAtMs: 5000,
      errors: [],
      children: [],
      turns: [{ id: "t1", status: "completed", items, trace: { startedAtMs: 1000 } }],
    };
    const projection = buildLedgerProjection(bigNode, makeOptions());
    const rows = buildVisibleLedgerRows(
      projection.root.records,
      projection.turnsByKey,
      new Set(["root:t1"]),
      new Set(),
      {
        summarizeTurn: (steps, tools) => `${steps} steps · ${tools} tools`,
        summarizeAssistantTools: (count) => `${count} tools`,
      },
    );
    expect(rows).toHaveLength(2);
    expect(rows[1].type).toBe("collapsed-summary");
    if (rows[1].type === "collapsed-summary") {
      expect(rows[1].summary).toBe("1 steps · 1000 tools");
    }
  });
});

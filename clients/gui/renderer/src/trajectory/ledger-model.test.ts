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
});

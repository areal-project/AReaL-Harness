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

  it("merges empty Core agentMessage shells into tool-call-only or reasoning-backed assistant rows without emitting blank rows", () => {
    const coreShellNode: TraceNode = {
      threadId: "root",
      title: "Core empty agentMessage shells",
      readAtMs: 20_000,
      errors: [],
      children: [],
      turns: [
        {
          id: "t1",
          status: "completed",
          trace: {
            startedAtMs: 1_000,
            activities: [
              {
                id: "m1",
                kind: "model",
                label: "gpt-6.1-terra",
                status: "completed",
                startedAtMs: 1_100,
                durationMs: 5_500,
                afterItemId: "u1",
              },
              {
                id: "m2",
                kind: "model",
                label: "gpt-6.1-terra",
                status: "completed",
                startedAtMs: 7_000,
                durationMs: 4_700,
                afterItemId: "tc1",
              },
              {
                id: "m3",
                kind: "model",
                label: "gpt-6.1-terra",
                status: "completed",
                startedAtMs: 12_500,
                durationMs: 3_100,
                afterItemId: "tc2",
              },
            ],
          },
          items: [
            { id: "u1", type: "userMessage", content: [{ type: "text", text: "开始执行" }] },
            // Core 在流式输出前预创建空 agentMessage，随后仅触发工具调用
            { id: "a1", type: "agentMessage", text: "", phase: "commentary" },
            {
              id: "tc1",
              type: "dynamicToolCall",
              callId: "c1",
              tool: "fs_list",
              arguments: { path: "." },
              status: "completed",
              success: true,
              contentItems: [{ type: "inputText", text: "ok" }],
            },
            // Core 先预创建仅含空白字符的 agentMessage，再追加 reasoning 与工具调用
            { id: "a2", type: "agentMessage", text: "\n\n", phase: "commentary" },
            { id: "r2", type: "reasoning", summary: ["先检查构建产物"], content: [] },
            {
              id: "tc2",
              type: "dynamicToolCall",
              callId: "c2",
              tool: "read_file",
              arguments: { path: "README.md" },
              status: "completed",
              success: true,
              contentItems: [{ type: "inputText", text: "doc" }],
            },
            // 非空 agentMessage 后紧跟同轮 reasoning，应归并到同一条助手记录而非裂成两条
            { id: "a3", type: "agentMessage", text: "已经完成检查。", phase: "final_answer" },
            { id: "r3", type: "reasoning", summary: ["确认所有文件就绪"], content: [] },
          ],
        },
      ],
    };

    const projection = buildLedgerProjection(coreShellNode, makeOptions());
    expect(projection.allRecords.map((r) => r.kind)).toEqual([
      "user",
      "assistant",
      "tool",
      "assistant",
      "tool",
      "assistant",
    ]);

    const firstAssistant = projection.allRecords[1];
    expect(firstAssistant.toolCallOnly).toBe(true);
    expect(firstAssistant.displayText).toBe("(仅工具调用)");
    expect(firstAssistant.durationMs).toBe(5_500);
    expect(firstAssistant.requestBoundary?.number).toBe(1);
    expect(firstAssistant.childToolRecordIds).toEqual(["root:t1:tc1:call"]);
    expect(projection.recordIdByEntryId.get("root:t1:a1")).toBe(firstAssistant.id);

    const secondAssistant = projection.allRecords[3];
    expect(secondAssistant.toolCallOnly).toBe(false);
    expect(secondAssistant.displayText).toBe("先检查构建产物");
    expect(secondAssistant.thinkingText).toBe("先检查构建产物");
    expect(secondAssistant.durationMs).toBe(4_700);
    expect(secondAssistant.requestBoundary?.number).toBe(2);
    expect(secondAssistant.childToolRecordIds).toEqual(["root:t1:tc2:call"]);
    expect(projection.recordIdByEntryId.get("root:t1:a2")).toBe(secondAssistant.id);
    expect(projection.recordIdByEntryId.get("root:t1:r2:summary:0")).toBe(secondAssistant.id);

    const finalAssistant = projection.allRecords[5];
    expect(finalAssistant.displayText).toBe("已经完成检查。");
    expect(finalAssistant.thinkingText).toBe("确认所有文件就绪");
    expect(finalAssistant.durationMs).toBe(3_100);
    expect(projection.recordIdByEntryId.get("root:t1:r3:summary:0")).toBe(finalAssistant.id);
  });

  it("drops orphan empty agentMessage shells when tools are deferred or model attempts fail, while preserving running model placeholders", () => {
    const partialAndRunningNode: TraceNode = {
      threadId: "root",
      title: "Deferred tools and retries",
      readAtMs: 30_000,
      errors: [],
      children: [],
      turns: [
        {
          id: "t-partial",
          status: "completed",
          trace: {
            startedAtMs: 1_000,
            activities: [
              {
                id: "m-fail",
                kind: "model",
                label: "gpt-6.1-terra",
                status: "failed",
                startedAtMs: 5_000,
                durationMs: 27_000,
                error: "LLM_RESPONSE_FAILED",
                afterItemId: "hd-3",
              },
              {
                id: "rw-1",
                kind: "retryWait",
                label: "retry",
                status: "completed",
                startedAtMs: 32_000,
                durationMs: 300,
                retryDelayMs: 250,
                afterItemId: "hd-3",
              },
            ],
          },
          items: [
            { id: "u1", type: "userMessage", content: [{ type: "text", text: "继续修复" }] },
            { id: "a-empty-1", type: "agentMessage", text: "", phase: "commentary" },
            { id: "hd-1", type: "historyDeferred", originalType: "dynamicToolCall" },
            { id: "a-empty-2", type: "agentMessage", text: "", phase: "commentary" },
            { id: "hd-2", type: "historyDeferred", originalType: "dynamicToolCall" },
            { id: "a-empty-3", type: "agentMessage", text: "   ", phase: "commentary" },
            { id: "hd-3", type: "historyDeferred", originalType: "dynamicToolCall" },
            { id: "a-empty-after-fail", type: "agentMessage", text: "", phase: "commentary" },
          ],
        },
        {
          id: "t-running",
          status: "inProgress",
          trace: {
            startedAtMs: 28_000,
            activities: [
              {
                id: "m-run",
                kind: "model",
                label: "gpt-6.1-terra",
                status: "running",
                startedAtMs: 28_500,
                afterItemId: "u2",
              },
            ],
          },
          items: [
            { id: "u2", type: "userMessage", content: [{ type: "text", text: "运行中" }] },
            { id: "a-run", type: "agentMessage", text: "", phase: "commentary" },
          ],
        },
      ],
    };

    const projection = buildLedgerProjection(partialAndRunningNode, makeOptions(30_000));
    const partialRecords = projection.allRecords.filter((r) => r.turn.id === "t-partial");
    expect(partialRecords.map((r) => [r.kind, r.displayText])).toEqual([
      ["user", "继续修复"],
      ["assistant", "LLM_RESPONSE_FAILED"],
      ["context", "retry · 250ms"],
    ]);

    const runningRecords = projection.allRecords.filter((r) => r.turn.id === "t-running");
    expect(runningRecords.map((r) => [r.kind, r.isRunning, r.displayText])).toEqual([
      ["user", false, "运行中"],
      ["assistant", true, "模型调用 · gpt-6.1-terra"],
    ]);
    expect(projection.recordIdByEntryId.get("root:t-running:a-run")).toBe(runningRecords[1].id);
  });

  it("projects item, request, turn, and subagent millisecond timestamps and supports timestamp search", () => {
    const baseMs = new Date(2026, 11, 7, 15, 23, 45, 678).getTime();
    const timedNode: TraceNode = {
      threadId: "root",
      title: "Timed",
      readAtMs: baseMs + 10_000,
      errors: [],
      children: [
        {
          execution: {
            executionId: "sub-timed",
            title: "Sub Timed",
            status: "completed",
            requestId: "c-sub",
            startedAtMs: baseMs + 1_200,
            completedAtMs: baseMs + 2_200,
            durationMs: 1_000,
          },
          nodes: [],
        },
      ],
      turns: [
        {
          id: "t1",
          status: "completed",
          durationMs: 3_000,
          trace: {
            queuedAtMs: baseMs - 150,
            startedAtMs: baseMs,
            completedAtMs: baseMs + 3_000,
            activities: [
              {
                id: "m1",
                kind: "model",
                label: "astra",
                status: "completed",
                startedAtMs: baseMs + 100,
                firstContentMs: 200,
                firstContentAtMs: baseMs + 300,
                completedAtMs: baseMs + 900,
                durationMs: 800,
              },
            ],
          },
          items: [
            {
              id: "u1",
              type: "userMessage",
              createdAtMs: baseMs,
              content: [{ type: "text", text: "check timing" }],
            },
            {
              id: "a1",
              type: "agentMessage",
              createdAtMs: baseMs + 300,
              completedAtMs: baseMs + 900,
              text: "timing reply",
            },
            {
              id: "tc1",
              type: "dynamicToolCall",
              callId: "c-sub",
              tool: "agent_spawn",
              arguments: {},
              status: "completed",
              success: true,
              execution: {
                startedAtMs: baseMs + 1_000,
                completedAtMs: baseMs + 2_500,
                durationMs: 1_500,
                outcome: "completed",
              },
              contentItems: [{ type: "text", text: "ok" }],
            },
          ],
        },
      ],
    };

    const projection = buildLedgerProjection(timedNode, makeOptions(baseMs + 10_000));
    const turnMeta = projection.turnsByKey.get("root:t1");
    expect(turnMeta?.queuedAtMs).toBe(baseMs - 150);
    expect(turnMeta?.startedAtMs).toBe(baseMs);
    expect(turnMeta?.completedAtMs).toBe(baseMs + 3_000);

    const req = [...projection.requestsById.values()][0];
    expect(req.startedAtMs).toBe(baseMs + 100);
    expect(req.firstContentAtMs).toBe(baseMs + 300);
    expect(req.completedAtMs).toBe(baseMs + 900);

    const userRec = projection.recordsById.get("root:t1:u1");
    expect(userRec?.startedAtMs).toBe(baseMs);
    const assistantRec = projection.recordsById.get("root:t1:a1");
    expect(assistantRec?.startedAtMs).toBe(baseMs + 100);
    expect(assistantRec?.firstContentAtMs).toBe(baseMs + 300);
    expect(assistantRec?.completedAtMs).toBe(baseMs + 900);

    const subAttach = projection.root.childrenById.get("sub-timed");
    expect(subAttach?.startedAtMs).toBe(baseMs + 1_200);
    expect(subAttach?.completedAtMs).toBe(baseMs + 2_200);

    const hitByClock = filterLedgerRecords(projection.allRecords, {
      query: "15:23:45.678",
      statusFilter: "all",
      thresholdMs: 0,
      sort: "chronological",
    });
    expect(hitByClock.map((r) => r.id)).toEqual(["root:t1:u1"]);
  });

  it("avoids integer-second time travel and preserves reasoning timestamps when model activities are absent", () => {
    const startedMs = 1_796_632_900_850;
    const flooredSec = Math.floor(startedMs / 1000);
    const nodeWithoutModelAct: TraceNode = {
      threadId: "root",
      title: "Unrecorded & reasoning fallback",
      readAtMs: startedMs + 10_000,
      errors: [],
      children: [],
      turns: [
        {
          id: "t-earlier",
          status: "completed",
          startedAt: flooredSec,
          completedAt: flooredSec,
          durationMs: 900,
          trace: {
            startedAtMs: startedMs,
            activities: [],
          },
          items: [
            {
              id: "r1",
              type: "reasoning",
              createdAtMs: startedMs + 50,
              completedAtMs: startedMs + 250,
              summary: ["thinking before tool"],
              content: [],
            },
            {
              id: "tc1",
              type: "dynamicToolCall",
              callId: "c1",
              tool: "fs_list",
              arguments: {},
              status: "completed",
              success: true,
              execution: {
                startedAtMs: startedMs + 300,
                completedAtMs: startedMs + 600,
                durationMs: 300,
                outcome: "completed",
              },
              contentItems: [{ type: "inputText", text: "ok" }],
            },
          ],
        },
      ],
    };

    const projection = buildLedgerProjection(nodeWithoutModelAct, makeOptions(startedMs + 10_000));
    const turnMeta = projection.turnsByKey.get("root:t-earlier");
    expect(turnMeta?.startedAtMs).toBe(startedMs);
    expect(turnMeta?.completedAtMs).toBeUndefined();

    const syntheticAssistant = projection.allRecords.find((r) => r.kind === "assistant");
    expect(syntheticAssistant?.startedAtMs).toBe(startedMs + 50);
    expect(syntheticAssistant?.completedAtMs).toBe(startedMs + 250);
  });
});

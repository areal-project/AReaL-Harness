import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import type { TraceNode } from "../trajectory-inspection.js";
import { buildLedgerProjection, filterLedgerRecords } from "./ledger-model.js";

vi.mock("../i18n/IntlProvider.js", () => ({
  useI18n: () => ({ t: (id: string) => id, locale: "zh-CN" }),
}));

import { TrajectoryLedger } from "./TrajectoryLedger.js";

const makeOptions = () => ({
  now: 10_000,
  hasRootError: false,
  turnPrefix: "轮次",
  unrecordedLabel: "未记录",
  toolCallOnlyLabel: "(tool call only)",
  activityLabel: () => "模型",
});

describe("TrajectoryLedger", () => {
  const tree: TraceNode = {
    threadId: "root",
    title: "Parent",
    readAtMs: 10_000,
    errors: [],
    children: [
      {
        execution: {
          executionId: "exec-sub-1",
          title: "Child Worker",
          status: "completed",
          requestId: "call-spawn",
          durationMs: 400,
        },
        nodes: [
          {
            threadId: "sub-1",
            title: "Child Worker",
            readAtMs: 10_000,
            errors: [],
            children: [],
            turns: [
              {
                id: "st1",
                status: "completed",
                items: [
                  {
                    id: "su1",
                    type: "userMessage",
                    content: [{ type: "text", text: "sub input" }],
                  },
                  { id: "sa1", type: "agentMessage", text: "only-in-subagent-needle" },
                ],
                trace: { startedAtMs: 2_000, activities: [] },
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
        items: [
          { id: "u1", type: "userMessage", content: [{ type: "text", text: "parent prompt" }] },
          {
            id: "tc1",
            type: "dynamicToolCall",
            callId: "call-spawn",
            tool: "spawn",
            arguments: {},
            status: "completed",
            success: true,
            execution: { startedAtMs: 1_200, durationMs: 10, outcome: "completed" },
            contentItems: [{ type: "inputText", text: "spawned" }],
          },
          {
            id: "tc2",
            type: "dynamicToolCall",
            callId: "call-slow",
            tool: "slow_tool",
            arguments: {},
            status: "completed",
            success: true,
            execution: { startedAtMs: 1_300, durationMs: 40, outcome: "completed" },
            contentItems: [{ type: "inputText", text: "slow done" }],
          },
        ],
        trace: {
          startedAtMs: 1_000,
          activities: [
            { id: "m1", kind: "model", status: "completed", startedAtMs: 1_100, durationMs: 5 },
          ],
        },
      },
    ],
  };

  it("keeps ancestor turn and subagent visible when search only hits inside a child subagent, and exposes accessible turn label", () => {
    const projection = buildLedgerProjection(tree, makeOptions());
    const matched = filterLedgerRecords(projection.allRecords, {
      query: "only-in-subagent-needle",
      statusFilter: "all",
      thresholdMs: 0,
      sort: "chronological",
    });
    expect(matched.map((r) => r.id)).toEqual(["sub-1:st1:sa1"]);

    const html = renderToStaticMarkup(
      createElement(TrajectoryLedger, {
        rootModel: projection.root,
        title: "Parent",
        now: 10_000,
        readErrors: [],
        turnsByKey: projection.turnsByKey,
        collapsedTurns: new Set<string>(),
        collapsedAssistants: new Set<string>(),
        openExecutions: {},
        expandedSubagentsDefault: true,
        selectedTarget: null,
        activeTurnKey: null,
        timelineFocusIds: null,
        visibleRecordIds: new Set(matched.map((r) => r.id)),
        onSelectTarget: () => {},
        onToggleTurn: () => {},
        onToggleAssistant: () => {},
        onToggleExecution: () => {},
        onClearTimelineSelection: () => {},
      }),
    );

    expect(html).toContain('aria-label="trace.turn 1"');
    expect(html).toContain('data-execution-id="exec-sub-1"');
    expect(html).toContain("only-in-subagent-needle");
    expect(html).toContain("trajectory-meta-timestamp");
    expect(html).toContain("trajectory-meta-ms");
  });

  it("renders rows in actual duration-descending order when sortedRecords is provided", () => {
    const projection = buildLedgerProjection(tree, makeOptions());
    const sorted = filterLedgerRecords(projection.allRecords, {
      query: "",
      statusFilter: "all",
      thresholdMs: 0,
      sort: "duration",
    });
    const html = renderToStaticMarkup(
      createElement(TrajectoryLedger, {
        rootModel: projection.root,
        title: "Parent",
        now: 10_000,
        readErrors: [],
        turnsByKey: projection.turnsByKey,
        collapsedTurns: new Set<string>(),
        collapsedAssistants: new Set<string>(),
        openExecutions: {},
        expandedSubagentsDefault: false,
        selectedTarget: null,
        activeTurnKey: null,
        timelineFocusIds: null,
        visibleRecordIds: new Set(sorted.map((r) => r.id)),
        sortedRecords: sorted,
        onSelectTarget: () => {},
        onToggleTurn: () => {},
        onToggleAssistant: () => {},
        onToggleExecution: () => {},
        onClearTimelineSelection: () => {},
      }),
    );

    const slowPos = html.indexOf('data-entry-id="root:t1:tc2:call"');
    const fastPos = html.indexOf('data-entry-id="root:t1:tc1:call"');
    expect(slowPos).toBeGreaterThan(-1);
    expect(fastPos).toBeGreaterThan(-1);
    expect(slowPos).toBeLessThan(fastPos);
  });

  it("renders a matching child whose owner.turnId is absent from an empty root node", () => {
    const emptyRootTree: TraceNode = {
      threadId: "root-empty",
      title: "Empty Parent",
      readAtMs: 10_000,
      errors: [],
      turns: [],
      children: [
        {
          execution: {
            executionId: "exec-orphan-1",
            title: "Orphan Worker",
            status: "completed",
            owner: { turnId: "missing-parent-turn" },
            durationMs: 200,
          },
          nodes: [
            {
              threadId: "orphan-sub",
              title: "Orphan Worker",
              readAtMs: 10_000,
              errors: [],
              children: [],
              turns: [
                {
                  id: "ot1",
                  status: "completed",
                  items: [{ id: "oa1", type: "agentMessage", text: "orphan-child-hit" }],
                  trace: { startedAtMs: 2_000, activities: [] },
                },
              ],
            },
          ],
        },
      ],
    };
    const projection = buildLedgerProjection(emptyRootTree, makeOptions());
    const matched = filterLedgerRecords(projection.allRecords, {
      query: "orphan-child-hit",
      statusFilter: "all",
      thresholdMs: 0,
      sort: "chronological",
    });
    expect(matched.map((r) => r.id)).toEqual(["orphan-sub:ot1:oa1"]);
    const html = renderToStaticMarkup(
      createElement(TrajectoryLedger, {
        rootModel: projection.root,
        title: "Empty Parent",
        now: 10_000,
        readErrors: [],
        turnsByKey: projection.turnsByKey,
        collapsedTurns: new Set<string>(),
        collapsedAssistants: new Set<string>(),
        openExecutions: {},
        expandedSubagentsDefault: true,
        selectedTarget: null,
        activeTurnKey: null,
        timelineFocusIds: null,
        visibleRecordIds: new Set(matched.map((r) => r.id)),
        onSelectTarget: () => {},
        onToggleTurn: () => {},
        onToggleAssistant: () => {},
        onToggleExecution: () => {},
        onClearTimelineSelection: () => {},
      }),
    );
    expect(html).toContain('data-execution-id="exec-orphan-1"');
    expect(html).toContain("orphan-child-hit");
  });
});

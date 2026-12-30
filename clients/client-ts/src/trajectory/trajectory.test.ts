import {
  buildLedgerProjection,
  buildVisibleLedgerRows,
  copyTrace,
  deriveTimelineModel,
  filterLedgerRecords,
  loadTraceTree,
  timelineFocusRecordIds,
  traceCoverage,
  traceNeedsPolling,
  type TraceData,
  type TraceNode,
  type TraceRead,
} from "../index.ts";

function equal(actual: unknown, expected: unknown) {
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    throw Error(JSON.stringify({ actual, expected }));
}
async function fails(read: TraceRead, match: string) {
  try {
    await load(read);
  } catch (error) {
    if (String(error).includes(match)) return;
    throw error;
  }
  throw Error("Missing failure: " + match);
}
const load = (read: TraceRead, previous?: TraceNode) =>
  loadTraceTree(read, "p", "t", { aborted: false }, previous);
const page = (data: TraceData[] = [], nextCursor?: string, threadId = "t") => ({
  threadId,
  title: threadId,
  readAtMs: 500,
  page: { data, nextCursor, complete: !nextCursor },
});
const entry = (id: string, startedAt: number) => ({
  sourceItemId: id,
  sourceTurnId: id,
  turn: { startedAt, status: "completed" },
  item: { id, type: "agentMessage", text: id },
});
const first = entry("first", 1),
  second = entry("second", 2);
const cursors: (string | undefined)[] = [];
const old = await load(async (p) => {
  if (p.operation !== "executionTrace") throw Error();
  cursors.push(p.cursor);
  return p.cursor ? page([first]) : page([second], "older");
});
equal(cursors, [undefined, "older"]);
equal(
  old.turns.map((t) => t.id),
  ["first", "second"],
);
const updated = await load(async (p) => {
  if (p.operation !== "executionTrace" || p.cursor) throw Error("reread settled history");
  return {
    ...page([second], "older"),
    activeTurn: { id: "second", items: [], status: "inProgress", startedAt: 2 },
  };
}, old);
equal(
  updated.turns.map((t) => t.status),
  ["completed", "inProgress"],
);
equal(old.turns[1].status, "completed");
await fails(async () => ({ ...page(), page: { complete: false } }), "Incomplete history coverage");
await fails(async () => page([], "same"), "Repeated history cursor");
const fragments =
  (offsetUtf8: number, version: string): TraceRead =>
  async (p) => {
    if (p.operation !== "executionTrace") throw Error();
    if (!p.cursor) return page([{ item: { type: "historyDeferred", cursor: "a", version: "v" } }]);
    const text = JSON.stringify(first);
    return p.cursor === "a"
      ? page(
          [
            {
              fragment: {
                offsetUtf8: 0,
                version: "v",
                text: text.slice(0, 10),
                nextOffsetUtf8: 10,
              },
            },
          ],
          "b",
        )
      : page([{ fragment: { offsetUtf8, version, text: text.slice(10) } }]);
  };
equal((await load(fragments(10, "v"))).turns, [old.turns[0]]);
await fails(fragments(9, "v"), "History changed");
await fails(fragments(10, "new"), "History changed");
const abort = { aborted: false };
await loadTraceTree(
  async () => {
    abort.aborted = true;
    return page();
  },
  "p",
  "t",
  abort,
).then(
  () => {
    throw Error("did not abort");
  },
  (e) => equal(e.name, "AbortError"),
);
const child = (executionId: string) => ({
  executionId,
  title: executionId,
  settled: true,
  owner: { turnId: "first" },
});
const tree = await load(async (p) => {
  if (p.operation === "executions") {
    equal([p.parentThreadId, p.offset, p.limit], ["t", 1, 100]);
    return { data: [child("broken")] };
  }
  if (p.executionId === "broken") throw Error("offline");
  if (p.executionId === "nested") return page([], undefined, "nested");
  if (p.workerThreadId === "other") return page([], undefined, "other");
  if (p.executionId === "ok")
    return {
      ...page([first], undefined, "worker"),
      sources: [{ threadId: "worker" }, { threadId: "other" }],
      executions: { data: [child("nested")] },
    };
  if (p.threadId === "legacy") return page([], undefined, "legacy");
  return {
    ...page([first, second]),
    executions: { data: [child("ok")], nextOffset: 1 },
    legacySources: [{ threadId: "legacy", title: "legacy" }],
  };
});
equal(
  tree.children[0].nodes.map((n) => n.threadId),
  ["worker", "other"],
);
equal(tree.children[0].nodes[0].children[0].nodes[0].threadId, "nested");
equal(tree.children[2].execution.executionId, "legacy:legacy");
equal(traceCoverage(tree), ["broken: offline"]);
await fails(
  async (p) =>
    p.operation === "executions"
      ? { data: [], nextOffset: 1 }
      : { ...page(), executions: { nextOffset: 1 } },
  "did not advance",
);
equal(traceNeedsPolling(old), false);
for (const n of [
  tree,
  updated,
  { ...old, stateConfirmed: false },
  { ...old, errors: ["warn"] },
  { ...old, queue: { items: [{ status: "pending" }] } },
  { ...old, children: [{ execution: { settled: false }, nodes: [] }] },
])
  equal(traceNeedsPolling(n), true);
const copy = JSON.parse(copyTrace(tree, "title", "first", ["warn", "warn"]));
equal(
  [copy.scope, copy.format, copy.children.length, copy.turns.length],
  ["turnIncludingSubagents", "areal-harness-trajectory-v1", 2, 1],
);
equal(
  copy.coverage.filter((x: string) => x === "warn"),
  ["warn"],
);
equal(JSON.parse(copyTrace(tree, "title")).children.length, 3);
const projection = buildLedgerProjection(
  {
    ...old,
    turns: [
      {
        id: "turn",
        status: "failed",
        items: [
          { type: "userMessage", id: "u", content: [{ type: "text", text: "hello" }] },
          { type: "agentMessage", id: "a", text: "answer" },
          {
            type: "dynamicToolCall",
            id: "tool",
            callId: "c",
            tool: "search",
            arguments: { query: "lookup" },
            execution: { outcome: "failed", durationMs: 15000, startedAtMs: 5000 },
            contentItems: [{ text: "failure" }],
          },
        ],
        trace: {
          activities: [
            {
              kind: "model",
              id: "m",
              label: "model",
              afterItemId: "u",
              startedAtMs: 1000,
              durationMs: 4000,
              firstContentMs: 1000,
              status: "completed",
            },
          ],
        },
      },
      old.turns[1],
    ],
  },
  {
    now: 50000,
    hasRootError: false,
    turnPrefix: "Turn",
    unrecordedLabel: "-",
    toolCallOnlyLabel: "call",
    activityLabel: (e) => e.label,
    resolveSettlementKeys: () => ["note"],
  },
);
const records = projection.allRecords;
equal(
  records.map((r) => r.kind),
  ["user", "assistant", "tool", "assistant"],
);
equal(records[2].assistantRecordId, records[1].id);
equal(records[2].toolResultPreview, "failure");
equal(projection.root.turns[0].settlementKeys, ["note"]);
equal(records[1].requestBoundary?.generationMs, 3000);
const filter = (statusFilter: string, query = "") =>
  filterLedgerRecords(records, { statusFilter, query, thresholdMs: 10000, sort: "duration" }).map(
    (r) => r.id,
  );
equal(filter("slow"), [records[2].id]);
equal(filter("all", "LOOKUP"), [records[2].id]);
equal(filter("failed"), [records[2].id, records[1].id, records[0].id]);
equal(filter("exceptions"), filter("failed"));
equal(filter("running"), []);
const rows = buildVisibleLedgerRows(
  records,
  projection.turnsByKey,
  new Set(),
  new Set([records[1].id]),
  { summarizeAssistantTools: () => "tools", summarizeTurn: () => "turn" },
);
equal(
  rows.some((r) => r.type === "collapsed-summary" && r.summary === "tools"),
  true,
);
for (const mode of ["sequence", "duration"] as const) {
  const timeline = deriveTimelineModel(records, mode)!;
  equal(
    timeline.spans.map((s) => s.lane),
    [0, 1, 2, 1],
  );
  equal(timeline.spans[1].ttftFraction, 0.25);
  equal(timeline.turnBoundaries.length, 1);
  const tool = timeline.spans[2];
  equal(
    [...timelineFocusRecordIds(timeline, { start: tool.start + 0.1, end: tool.end - 0.1 })!],
    [records[2].id],
  );
  equal(timelineFocusRecordIds(timeline, null), null);
}

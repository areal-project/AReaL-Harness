import { historyGaps, mergeHistory, pageTopology } from "../index.ts";

const turn = { id: "turn", trace: { activities: [{ id: "activity", afterItemId: "old" }] } };
const entry = {
  sourceTurnId: turn.id,
  sourceTurnStatus: "completed",
  sourceItemId: "old",
  turn,
  item: { id: "old", type: "userMessage" },
};
const live = { id: "live", type: "agentMessage", text: "updated" };
const current = {
  id: turn.id,
  trace: { activities: [{ id: "activity", afterItemId: "hidden", status: "running" }] },
  items: [live],
};
const thread = { id: "thread", turns: [current] };
const merged = mergeHistory(thread, [
  entry,
  entry,
  {
    ...entry,
    sourceItemId: live.id,
    item: { ...live, text: "stale" },
  },
]).turns?.[0];
if (merged?.items?.length !== 2 || merged.items[0] !== entry.item || merged.items[1] !== live)
  throw Error("overlap duplicated or replaced live content");
const activity = merged.trace?.activities?.[0];
if (
  activity?.afterItemId !== "old" ||
  activity.status !== "running" ||
  current.trace.activities[0].afterItemId !== "hidden"
)
  throw Error("trace anchor repair changed live state");

const gaps = historyGaps({
  pages: [{ pageId: "loaded", data: [entry] }],
  pageRecords: [
    { id: "loaded", items: [] },
    { id: "recent", items: [{ turnId: "turn" }] },
    { id: "earliest", items: [{ turnId: "before" }], disjoint: true },
  ],
});
if (
  gaps.length !== 1 ||
  !gaps[0].atTop ||
  !gaps[0].spansTurns ||
  !gaps[0].disjoint ||
  gaps[0].beforeItemId !== "old" ||
  gaps[0].headTurnId !== "before"
)
  throw Error("missing cross-turn gap");

// 数组即使携带同名属性也不是记录，跳过后继续读取下一条有效命令结果。
const preview = {
  type: "dynamicToolCall",
  tool: "run_command",
  contentItems: [
    null,
    Object.assign([], { text: '{"exitCode":0}' }),
    { text: "[]" },
    { text: '{"exitCode":1}' },
  ],
};
const [failed, invalid] = pageTopology(
  [preview, Object.assign([], preview)].map((value) => ({
    ...entry,
    item: { id: "old", type: "historyDeferred", originalType: "dynamicToolCall", preview: value },
  })),
);
if (!failed.failed || invalid.failed) throw Error("invalid record handling in deferred previews");

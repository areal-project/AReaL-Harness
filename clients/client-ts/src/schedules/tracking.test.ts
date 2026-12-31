import test from "node:test";
import assert from "node:assert/strict";
import { canSafeUndo, mergeScheduleTimeline, projectAutomations, scheduleAction } from "./tracking.ts";

test("only an untouched unclaimed creation can be undone", () => {
  const task = { revision: 1, createdRevision: 1, claimedRunCount: 0, paused: true };
  assert.equal(canSafeUndo(task), true);
  assert.equal(canSafeUndo({ ...task, claimedRunCount: 1 }), false);
  assert.equal(canSafeUndo({ ...task, revision: 2 }), false);
  assert.equal(canSafeUndo({ revision: 1 }), false);
  assert.equal(scheduleAction(task), "resume");
  assert.equal(scheduleAction({ ...task, paused: false }), "pause");
  assert.equal(scheduleAction({ ...task, completionState: "completed" }), "reopen");
});

test("postbacks merge by time, deduplicate on reconnect and move only the affected anchor", () => {
  const p = { taskId: "a", postbackId: "p", progressSeq: 1, outcomeKind: "progress",
    summaryText: "First", taskTitleSnapshot: "Track", createdAtMs: "20" };
  const rows = mergeScheduleTimeline([
    { item: "create", taskId: "a", atMs: 10 },
    { item: "other", taskId: "b", atMs: 25 },
    { item: "edit", taskId: "a", atMs: 30 },
  ], [{ ...p, postbackId: "c", outcomeKind: "completed", createdAtMs: "40" }, p, p]);
  assert.deepEqual(rows.map((r) => [r.item ?? r.finding?.postbackId, r.anchor]),
    [["create", false], ["p", false], ["other", true], ["edit", false], ["c", true]]);
});

test("inbox prioritizes findings, keeps failures after read, and counts unread tasks once", () => {
  const a = { projectId: "a", completionState: "active", progressSeq: 3, readProgressSeq: 1, lastProgressAtMs: 10 };
  const done = { ...a, completionState: "completed", lastProgressAtMs: 20 };
  const failed = { projectId: "b", latestRun: { status: "failed", completedAt: 1 } };
  const read = { ...a, readProgressSeq: 3 };
  const tasks = [read, a, done, failed];
  assert.deepEqual(projectAutomations(tasks).inbox, [failed, done, a]);
  assert.deepEqual(projectAutomations(tasks, "a"), { inbox: [done, a], active: [read, a], completed: [done], unread: 2 });
});

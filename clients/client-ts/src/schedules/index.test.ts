import {
  canSafeUndo, mergeScheduleTimeline, projectAutomations, scheduleAction, trackingIntent, trackingOptions,
  budgetUsageState,
  classifyScheduledTaskState,
  describeMomentParts,
  describeScheduleParts,
  displayTaskTitle,
  findActiveScheduleRun,
  formatCompactTokens,
  formatExactTokens,
  formatRunDuration,
  formatRunStatusKey,
  formatRunTimestamp,
  formatWarningReasonKey,
  isOverBudgetTask,
  resolveLocalTimeZone,
  scheduleChanged,
  scheduleForm,
  scheduleIntent,
  scheduleRow,
  scheduleTimeZone,
  scheduleTitle,
  scheduledTaskName,
  taskKey,
  tokenizeInstructionProse,
  type ScheduleRecord,
} from "./index.ts";

const test = (name: string, run: () => void) => {
  try {
    run();
  } catch (cause) {
    throw new Error(name, { cause });
  }
};
const eq = (a: unknown, b: unknown, label = "") => {
  if (!Object.is(a, b)) {
    throw new Error(`${label ? `${label}: ` : ""}expected ${String(b)}, got ${String(a)}`);
  }
};
const deq = (a: unknown, b: unknown, label = "") => {
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    throw new Error(
      `${label ? `${label}: ` : ""}expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`,
    );
  }
};
const throws = (fn: () => unknown) => {
  let threw = false;
  try {
    fn();
  } catch {
    threw = true;
  }
  if (!threw) throw new Error("expected function to throw");
};

function makeRecord(overrides: Partial<ScheduleRecord> = {}): ScheduleRecord {
  return {
    taskId: "task-1",
    scopeKind: "project",
    projectId: "proj-host-1",
    revision: 3,
    title: "每日代码审查",
    objective: "检查 /workspace/AReaL-Harness 过去 24 小时提交与 git status。",
    schedule: {
      version: 1,
      overlap: "skip",
      misfire: { kind: "skip", maxLatenessSeconds: 300 },
      rule: {
        kind: "calendar",
        frequency: "daily",
        interval: 1,
        localTime: "09:00",
        timeZone: "Asia/Shanghai",
        anchorDate: "2026-12-01",
      },
    },
    paused: false,
    nextRunAt: 1798333200,
    healthState: "healthy",
    healthReason: null,
    importBlocked: false,
    sourceThreadId: "thread-src",
    threadId: "thread-task",
    tokenBudget: 200_000,
    maxTurns: 20,
    maxActiveSeconds: 1800,
    tokensUsed: 90_442_762,
    reservedTokens: 1_200,
    remainingBudget: 0,
    deleteRequested: false,
    runs: [
      {
        runId: "run-4",
        status: "unknown_historical",
        scheduledAt: 1797814800,
        cancelRequested: false,
        trigger: "schedule",
        threadId: null,
        completedAt: 1797814934,
      },
      {
        runId: "run-3",
        status: "missed",
        scheduledAt: 1796518800,
        cancelRequested: false,
        trigger: "schedule",
        threadId: null,
        completedAt: null,
      },
      {
        runId: "run-2",
        status: "held",
        scheduledAt: 1796432400,
        cancelRequested: false,
        trigger: "manual",
        threadId: "thread-2",
        completedAt: null,
      },
      {
        runId: "run-1",
        status: "completed",
        scheduledAt: 1796346000,
        cancelRequested: false,
        trigger: "schedule",
        threadId: "thread-1",
        completedAt: 1796346185,
      },
    ],
    ...overrides,
  };
}

test("scheduleRow preserves all Host fields and all raw run statuses without lossy collapsing", () => {
  const row = scheduleRow(makeRecord(), [
    { id: "proj-local", hostProjectId: "proj-host-1", name: "AReaL-Harness" },
  ]);
  eq(row.id, "task-1");
  eq(row.taskId, "task-1");
  eq(row.projectId, "proj-local");
  eq(row.projectName, "AReaL-Harness");
  eq(row.mode, "scheduled");
  eq(row.healthState, "healthy");
  eq(row.healthReason, null);
  eq(row.maxTurns, 20);
  eq(row.maxActiveSeconds, 1800);
  eq(row.reservedTokens, 1_200);
  eq(row.tokensUsed, 90_442_762);
  eq(row.tokenBudget, 200_000);
  eq(row.remainingBudget, 0);
  eq(row.importBlocked, false);
  eq(row.deleteRequested, false);
  eq(row.cancelled, false);
  eq(row.latestRun?.runId, "run-4");
  eq(row.latestRun?.status, "unknown_historical");
  deq(
    row.runs.map((r) => [r.id, r.status]),
    [
      ["run-1", "completed"],
      ["run-2", "held"],
      ["run-3", "missed"],
      ["run-4", "unknown_historical"],
    ],
  );
  eq(row.activeRun?.runId, "run-2");
  eq(taskKey(row), "proj-local:task-1");
  eq(scheduleTimeZone(row), "Asia/Shanghai");
});

test("scheduleRow handles global_internal scope and rejects malformed records", () => {
  const globalRow = scheduleRow(
    makeRecord({
      scopeKind: "global_internal",
      projectId: null,
      title: "",
      objective: "全局巡检\n第二行",
      runs: [],
    }),
  );
  eq(globalRow.projectId, "global_internal");
  eq(globalRow.title, "全局巡检");
  eq(globalRow.activeRun, undefined);
  eq(globalRow.latestRun, undefined);

  throws(() => scheduleRow(makeRecord({ taskId: "" })));
  throws(() => scheduleRow(makeRecord({ scopeKind: "project", projectId: null })));
  throws(() => scheduleRow(makeRecord({ scopeKind: "global_internal", projectId: "p1" })));
});

test("scheduleTitle, displayTaskTitle, and scheduledTaskName shorten CJK & ASCII cleanly", () => {
  eq(scheduleTitle("  自定义标题  ", "ignored"), "自定义标题");
  eq(scheduleTitle("", "第一行内容\n第二行内容"), "第一行内容");

  const longCjk =
    "每天 review 当前项目工作区 /workspace/AReaL-Harness 的代码。范围为执行时当前分支过去 24 小时的提交，以及全部 staged、unstaged 和相关 untracked 源码改动。";
  eq(
    displayTaskTitle({ objective: longCjk }),
    "每天 review 当前项目工作区 /workspace/AReaL-Harness 的代码",
  );

  const longAsciiSentence =
    "Audit workspace dependencies and check security advisories. Summarize blockers in detail with links to upstream issues.";
  eq(
    displayTaskTitle({ objective: longAsciiSentence }, 64),
    "Audit workspace dependencies and check security advisories",
  );

  const longNoBreak = "a".repeat(80);
  eq(displayTaskTitle({ objective: longNoBreak }, 56), `${"a".repeat(55)}…`);
  eq(scheduledTaskName({ title: "每日依赖与安全公告巡检" }), "每日依赖与安全公告巡检");
  eq(
    scheduledTaskName({ title: "每天 review 当前项目工作区 /workspace/AReaL-Harness 的代码" }),
    "每天 review 当前项目工作区 /works…",
  );
});

test("scheduleForm, scheduleChanged, and scheduleIntent round-trip all 4 repeat kinds", () => {
  const now = Date.UTC(2026, 11, 26, 1, 0, 0);
  const localZone = resolveLocalTimeZone();
  eq(localZone.length > 0, true);

  // Daily
  const dailyTask = scheduleRow(makeRecord());
  const dailyForm = scheduleForm(dailyTask, now);
  eq(dailyForm.repeat, "daily");
  eq(dailyForm.time, "09:00");
  eq(scheduleChanged(dailyForm, { ...dailyForm }), false);
  eq(scheduleChanged(dailyForm, { ...dailyForm, time: "10:30" }), true);
  const dailyIntent = scheduleIntent({ ...dailyForm, time: "10:30" }, dailyTask, now);
  deq(dailyIntent, {
    version: 1,
    rule: {
      kind: "calendar",
      frequency: "daily",
      interval: 1,
      localTime: "10:30",
      timeZone: "Asia/Shanghai",
      anchorDate: "2026-12-01",
    },
    misfire: { kind: "skip", maxLatenessSeconds: 300 },
    overlap: "skip",
  });

  // Weekly (order-insensitive change check + misfire preservation + empty weekdays rejected)
  const weeklyTask = scheduleRow(
    makeRecord({
      schedule: {
        version: 1,
        overlap: "skip",
        misfire: { kind: "coalesce" },
        rule: {
          kind: "calendar",
          frequency: "weekly",
          interval: 1,
          localTime: "17:00",
          timeZone: "Asia/Tokyo",
          weekdays: [5, 1],
          anchorDate: "2026-12-01",
        },
      },
    }),
  );
  const weeklyForm = scheduleForm(weeklyTask, now);
  eq(weeklyForm.repeat, "weekly");
  eq(scheduleChanged(weeklyForm, { ...weeklyForm, weekdays: [1, 5, 1] }), false);
  eq(scheduleChanged(weeklyForm, { ...weeklyForm, weekdays: [1, 3] }), true);
  eq(scheduleIntent({ ...weeklyForm, weekdays: [] }, weeklyTask, now), null);
  const weeklyIntent = scheduleIntent({ ...weeklyForm, weekdays: [5, 2] }, weeklyTask, now);
  deq(weeklyIntent?.misfire, { kind: "coalesce" });
  eq(weeklyIntent?.rule.kind, "calendar");
  if (weeklyIntent?.rule.kind === "calendar") {
    deq(weeklyIntent.rule.weekdays, [2, 5]);
    eq(weeklyIntent.rule.timeZone, "Asia/Tokyo");
  }

  // Interval
  const intervalForm = scheduleForm(
    {
      objective: "poll",
      scheduleV2: {
        version: 1,
        overlap: "skip",
        misfire: { kind: "skip", maxLatenessSeconds: 300 },
        rule: { kind: "interval", anchorAt: 1000, intervalSeconds: 900 },
      },
    },
    now,
  );
  eq(intervalForm.repeat, "interval");
  eq(intervalForm.every, 15);
  eq(intervalForm.unit, "minutes");
  eq(scheduleIntent({ ...intervalForm, every: 0 }, {}, now), null);
  const intervalIntent = scheduleIntent({ ...intervalForm, every: 2, unit: "hours" }, {}, now);
  deq(intervalIntent?.rule, {
    kind: "interval",
    anchorAt: Math.floor(now / 1000) + 7200,
    intervalSeconds: 7200,
  });

  // Once
  const futureSeconds = Math.floor(now / 1000) + 3600;
  const onceForm = scheduleForm(
    {
      objective: "one shot",
      scheduleV2: {
        version: 1,
        overlap: "skip",
        misfire: { kind: "skip", maxLatenessSeconds: 300 },
        rule: { kind: "once", at: futureSeconds },
      },
    },
    now,
  );
  eq(onceForm.repeat, "once");
  const onceIntent = scheduleIntent(onceForm, {}, now);
  eq(onceIntent?.rule.kind, "once");
  eq(scheduleIntent({ ...onceForm, at: "2020-01-01T00:00" }, {}, now), null);
  eq(scheduleIntent({ ...dailyForm, time: "25:99" }, {}, now), null);
  const createdIntent = scheduleIntent({ ...dailyForm, time: "09:00" }, {}, now);
  if (createdIntent?.rule.kind === "calendar") {
    eq(createdIntent.rule.timeZone, localZone);
  }
});

test("formatRunStatusKey maps all 16 Host statuses + unknown fallback accurately", () => {
  const cases: Array<[string, string, string]> = [
    ["completed", "completed", "success"],
    ["running", "running", "running"],
    ["waitingForAgents", "waitingForAgents", "running"],
    ["waiting_for_agents", "waitingForAgents", "running"],
    ["queued", "queued", "info"],
    ["pending", "queued", "info"],
    ["dispatching", "queued", "info"],
    ["held", "held", "info"],
    ["waitingForInput", "waitingForInput", "warning"],
    ["waiting_for_input", "waitingForInput", "warning"],
    ["blocked", "blocked", "warning"],
    ["failed", "failed", "danger"],
    ["paused", "paused", "neutral"],
    ["cancelled", "cancelled", "neutral"],
    ["canceled", "cancelled", "neutral"],
    ["cancelling", "cancelling", "neutral"],
    ["canceling", "cancelling", "neutral"],
    ["skipped", "skipped", "neutral"],
    ["skipped_overlap", "skipped", "neutral"],
    ["missed", "missed", "warning"],
    ["superseded", "superseded", "neutral"],
    ["unknown_live", "unknown_live", "warning"],
    ["unknown_historical", "unknown_historical", "warning"],
    ["something_future", "unknown", "warning"],
  ];
  for (const [raw, key, tone] of cases) {
    deq(formatRunStatusKey(raw), { key, tone }, `status=${raw}`);
  }
  eq(formatWarningReasonKey("workspace_missing"), "workspaceMissing");
  eq(formatWarningReasonKey("scheduling_suppressed"), "suppressed");
  eq(formatWarningReasonKey("other"), "attention");
});

test("findActiveScheduleRun ignores unknown_historical, skipped, and missed runs", () => {
  const noActive = scheduleRow(
    makeRecord({
      runs: [
        {
          runId: "r-hist",
          status: "unknown_historical",
          scheduledAt: 100,
          cancelRequested: false,
          trigger: "schedule",
          threadId: null,
          completedAt: 200,
        },
        {
          runId: "r-miss",
          status: "missed",
          scheduledAt: 90,
          cancelRequested: false,
          trigger: "schedule",
          threadId: null,
          completedAt: null,
        },
        {
          runId: "r-skip",
          status: "skipped",
          scheduledAt: 80,
          cancelRequested: false,
          trigger: "schedule",
          threadId: null,
          completedAt: null,
        },
      ],
    }),
  );
  eq(findActiveScheduleRun(noActive), undefined);

  const live = scheduleRow(
    makeRecord({
      runs: [
        {
          runId: "r-live",
          status: "unknown_live",
          scheduledAt: 300,
          cancelRequested: false,
          trigger: "manual",
          threadId: "t1",
          completedAt: null,
        },
      ],
    }),
  );
  eq(findActiveScheduleRun(live)?.runId, "r-live");
});

test("tokens, budget, duration, timestamp, schedule/moment descriptors, state, and prose tokens", () => {
  eq(formatCompactTokens(90_442_762), "90.4M");
  eq(formatCompactTokens(200_000), "200K");
  eq(formatCompactTokens(1_500_000_000), "1.5B");
  eq(formatCompactTokens(850), "850");
  eq(formatExactTokens(90_442_762, "en-US"), "90,442,762");

  const usage = budgetUsageState(90_442_762, 200_000);
  eq(usage.overBudget, true);
  eq(usage.exhausted, true);
  eq(usage.tone, "danger");
  eq(isOverBudgetTask({ tokensUsed: 90_442_762, tokenBudget: 200_000, remainingBudget: 0 }), true);
  eq(isOverBudgetTask({ tokensUsed: 100, tokenBudget: 0, remainingBudget: 0 }), false);

  eq(formatRunDuration(1000, 1042), "42s");
  eq(formatRunDuration(1000, 1134), "2m 14s");
  eq(formatRunDuration(1000, 4600), "1h");
  eq(formatRunDuration(1000, 4900), "1h 5m");
  eq(formatRunDuration(1000, null), "");
  eq(formatRunDuration(1000, 999), "");

  eq(
    formatRunTimestamp(Date.UTC(2026, 11, 21, 1, 0, 0) / 1000, "zh-CN", "Asia/Shanghai"),
    "2026-12-21 09:00",
  );
  eq(formatRunTimestamp(null, "zh-CN"), "—");

  deq(describeScheduleParts(scheduleRow(makeRecord())), { kind: "dailyAt", time: "09:00" });
  deq(
    describeScheduleParts({
      scheduleV2: {
        rule: { kind: "calendar", frequency: "weekly", interval: 1, localTime: "17:00", weekdays: [5] },
      },
    }),
    { kind: "weeklyAt", weekdays: [5], time: "17:00" },
  );
  deq(
    describeScheduleParts({ scheduleV2: { rule: { kind: "interval", intervalSeconds: 3600 } } }),
    { kind: "everyHour" },
  );
  deq(
    describeScheduleParts({ scheduleV2: { rule: { kind: "once" } } }),
    { kind: "once" },
  );

  const baseNow = Date.UTC(2026, 11, 26, 0, 0, 0);
  deq(
    describeMomentParts(Date.UTC(2026, 11, 26, 1, 0, 0) / 1000, "Asia/Shanghai", baseNow),
    { kind: "today", time: "09:00" },
  );
  deq(
    describeMomentParts(Date.UTC(2026, 11, 27, 1, 0, 0) / 1000, "Asia/Shanghai", baseNow),
    { kind: "tomorrow", time: "09:00" },
  );
  const later = describeMomentParts(Date.UTC(2026, 11, 28, 9, 0, 0) / 1000, "Asia/Shanghai", baseNow, "en-US");
  eq(later.kind, "date");
  if (later.kind === "date") {
    eq(later.day, "2026-12-28");
    eq(later.time, "17:00");
  }

  const baseTask = scheduleRow(makeRecord({ runs: [], paused: false, nextRunAt: 9999999999 }));
  deq(classifyScheduledTaskState(baseTask), { kind: "enabled" });
  deq(classifyScheduledTaskState({ ...baseTask, paused: true }), { kind: "paused" });
  deq(
    classifyScheduledTaskState(baseTask, { id: "proj-local", scheduling: { suppressed: true } }),
    { kind: "attention", reasonKind: "suppressed" },
  );
  deq(classifyScheduledTaskState({ ...baseTask, nextRunAt: null }), { kind: "finished" });

  const tokens = tokenizeInstructionProse(
    "检查 /workspace/AReaL-Harness 的 `npm test`、AGENTS.override.md、git status 与 --strict 选项。",
  );
  deq(
    tokens.filter((s) => s.kind !== "text"),
    [
      { kind: "path", text: "/workspace/AReaL-Harness" },
      { kind: "code", text: "npm test" },
      { kind: "code", text: "AGENTS.override.md" },
      { kind: "code", text: "git status" },
      { kind: "flag", text: "--strict" },
    ],
  );
});

test("editing time retains the biweekly Tuesday cadence and local anchor", () => {
  const rule = {
    kind: "calendar" as const,
    timeZone: "America/New_York",
    frequency: "weekly" as const,
    interval: 2,
    localTime: "09:00",
    weekdays: [2],
    anchorDate: "2026-12-01",
  };
  const task = scheduleRow(makeRecord({ schedule: { ...makeRecord().schedule, rule } }));
  const initial = scheduleForm(task);
  const edited = { ...initial, time: "09:30" };
  eq(scheduleChanged(initial, edited), true);
  deq(scheduleIntent(edited, task)?.rule, { ...rule, localTime: "09:30" });
});

test("only an untouched unclaimed creation can be undone", () => {
  const task = { revision: 1, createdRevision: 1, claimedRunCount: 0, paused: true };
  eq(canSafeUndo(task), true);
  eq(canSafeUndo({ ...task, claimedRunCount: 1 }), false);
  eq(canSafeUndo({ ...task, revision: 2 }), false);
  eq(canSafeUndo({ revision: 1 }), false);
  eq(scheduleAction(task), "resume");
  eq(scheduleAction({ ...task, paused: false }), "pause");
  eq(scheduleAction({ ...task, completionState: "completed" }), "reopen");
});

test("postbacks merge by time, deduplicate on reconnect and move only the affected anchor", () => {
  const p = { taskId: "a", postbackId: "p", progressSeq: 1, outcomeKind: "progress",
    summaryText: "First", taskTitleSnapshot: "Track", createdAtMs: "20" };
  const rows = mergeScheduleTimeline([
    { item: "create", taskId: "a", atMs: 10 },
    { item: "other", taskId: "b", atMs: 25 },
    { item: "edit", taskId: "a", atMs: 30 },
  ], [{ ...p, postbackId: "c", outcomeKind: "completed", createdAtMs: "40" }, p, p]);
  deq(rows.map((r) => [r.item ?? r.finding?.postbackId, r.anchor]),
    [["create", false], ["p", false], ["other", true], ["edit", false], ["c", true]]);
});

test("inbox prioritizes findings, keeps failures after read, and counts unread tasks once", () => {
  const a = { projectId: "a", completionState: "active", progressSeq: 3, readProgressSeq: 1, lastProgressAtMs: 10 };
  const done = { ...a, completionState: "completed", lastProgressAtMs: 20 };
  const failed = { projectId: "b", latestRun: { status: "failed", completedAt: 1 } };
  const read = { ...a, readProgressSeq: 3 };
  const tasks = [read, a, done, failed];
  deq(projectAutomations(tasks).inbox, [failed, done, a]);
  deq(projectAutomations(tasks, "a"), { inbox: [done, a], active: [read, a], completed: [done], unread: 2 });
});

test("tracking form preserves overnight windows and rejects malformed fields", () => {
  const options = { ...trackingOptions(), cron: true, expr: "0 8 * * 1-5", windowEnabled: true,
    start: "21:00", end: "02:00", days: "5,1,1", zone: "UTC", windowZone: "Asia/Shanghai" };
  const form = scheduleForm();
  deq(trackingIntent(form, options)?.rule.activeWindow, {
    timeZone: "Asia/Shanghai", startLocalTime: "21:00", endLocalTime: "02:00", weekdays: [1,5],
  });
  eq(trackingIntent(form, {...options, expr: "0 0 8 * * *"}), null);
  eq(trackingIntent(form, {...options, days: "8"}), null);
  eq(trackingIntent(form, {...options, start: "24:00"}), null);
  eq(trackingIntent(form, {...options, cron: false})?.rule.kind, "interval");
});

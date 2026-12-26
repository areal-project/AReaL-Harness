import { test, expect } from "nsh/test";
import { createDeterministicTestAdapter } from "../transports/localHostTransport";
import { sessionActions } from "../features/chat/actions";
import type { ShellHostAdapter } from "../features/chat/types";
import {
  buildScheduleV2FromForm,
  formatScheduleAsCron,
  formValuesFromTask,
  parseCronExpression,
  taskUpdateFields,
  taskModels,
  selectTaskModel,
  taskGroups,
  taskTemplates,
  TaskCatalog,
  TaskPreview,
  projectTaskPage,
  taskRunsPage,
  TaskRunHistory,
  taskDetail,
  taskRunReason,
  taskRunSummary,
  taskChannel,
  TaskDraft,
  TaskConversation,
  taskConversationThread,
  pendingTaskAction,
  controlTaskRun,
  checkTaskAction,
  readTaskQuestion,
  replyTaskQuestion,
  validTaskAnswers,
  mutateNativeTask,
  createNativeTask,
  previewTaskSchedule,
  taskTarget,
  type TaskQuestion,
  type NativeTaskRecord,
  type NativeTaskRunItem,
  type NativeTaskScheduleV2,
} from "../features/tasks/tasksController";

function host(fields: Record<string, unknown> = {}, id = crypto.randomUUID() as string) {
  return {
    authority: () => ({
      hostId: id,
      principal: "desktop",
      capabilities: { canManage: true, canSend: true, canStopTaskRun: true, canAnswerTask: true },
    }),
    connectionIdentity: () => ({ connectionId: "c", generation: "g" }),
    ...fields,
  } as unknown as ShellHostAdapter;
}
function delayed<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
async function fails(fn: () => unknown) {
  let failed = false;
  try {
    await fn();
  } catch {
    failed = true;
  }
  expect(failed).toBe(true);
}
const run: NativeTaskRunItem = { id: "r", scheduledAt: 1, status: "running", threadId: "history" };
const task: NativeTaskRecord = {
  id: "t",
  objective: "Audit repo",
  projectId: "p",
  scope: "project",
  revision: 4,
  enabled: true,
  paused: false,
  cancelled: false,
  mode: "scheduled",
  runCount: 1,
  runs: [run],
  latestRun: run,
  delivery: "thread",
  threadId: "bound",
  sourceThreadId: "source",
};
const target = { projectId: "p", taskId: "t" };
const form = {
  ...formValuesFromTask(),
  timeZone: "UTC",
  localTime: "18:00",
  objective: "New",
  projectId: "p",
};
const schedule = (rule: NativeTaskScheduleV2["rule"]): NativeTaskScheduleV2 => ({
  version: 1,
  overlap: "skip",
  misfire: { kind: "coalesce" },
  rule,
});

test("Tasks weekly selectors, time zone and monthly anchor remain lossless", async () => {
  const scheduleV2 = buildScheduleV2FromForm({
    ...form,
    frequency: "weekly",
    weekdays: [7, 3, 1, 3],
    calendarInterval: 2,
    anchorDate: "2028-01-01",
  });
  const weekly = { ...task, scheduleV2 };
  expect(scheduleV2.rule.kind === "calendar" && scheduleV2.rule.weekdays).toEqual([1, 3, 7]);
  expect(taskUpdateFields(weekly, { weekdays: [3, 7, 1], at: "bad", intervalMinutes: 11 })).toEqual(
    {},
  );
  const monthly = {
    ...task,
    scheduleV2: buildScheduleV2FromForm({
      ...form,
      frequency: "monthly",
      monthDays: ["last", 31, 1, 1],
      anchorDate: "2028-02-29",
      calendarInterval: 3,
    }),
  };
  expect(taskUpdateFields(monthly, { monthDays: [1, "last", 31], weekdays: [0] })).toEqual({});
  expect(taskUpdateFields(monthly, { localTime: "22:20" }).scheduleV2?.rule).toEqual({
    ...monthly.scheduleV2.rule,
    localTime: "22:20",
  });
  for (const weekdays of [[], [8], [0], [1.1]])
    await fails(() => buildScheduleV2FromForm({ ...form, frequency: "weekly", weekdays }));
  for (const localTime of ["24:00", "12:60", "3:20", ""])
    await fails(() => buildScheduleV2FromForm({ ...form, localTime }));
  await fails(() => buildScheduleV2FromForm({ ...form, frequency: "monthly", monthDays: [32] }));
  await fails(() => buildScheduleV2FromForm({ ...form, calendarInterval: 367 }));
  await fails(() =>
    buildScheduleV2FromForm({ ...form, misfire: { kind: "skip", maxLatenessSeconds: 86401 } }),
  );
});
test("Tasks once validates local calendar rollover and interval units have exact seconds", async () => {
  for (const at of ["2000-02-12T10:00", "2099-02-29T09:00", "2099-05-01", "2099-02-20T25:20", ""])
    await fails(() => buildScheduleV2FromForm({ ...form, frequency: "once", at }));
  const input = { ...form, frequency: "once" as const, at: "2096-02-29T14:20" };
  expect(formValuesFromTask({ ...task, scheduleV2: buildScheduleV2FromForm(input) }).at).toBe(
    input.at,
  );
  expect(
    buildScheduleV2FromForm({ ...form, frequency: "interval", unit: "hours", every: 2 }, 100000)
      .rule,
  ).toEqual({ kind: "interval", anchorAt: 7300, intervalSeconds: 7200 });
  for (const every of [0, -1, 1.5, 9000, NaN])
    await fails(() =>
      buildScheduleV2FromForm({ ...form, frequency: "interval", unit: "hours", every }),
    );
});
test("Tasks no-op sends nothing and inactive fields never round seconds or anchor", async () => {
  const writes: Record<string, unknown>[] = [];
  const h = host({
    workbenchWrite: async (_: string, p: Record<string, unknown>) => {
      writes.push(p);
      return { submissionUnknown: false };
    },
  });
  for (const scheduleV2 of [
    schedule({ kind: "interval", anchorAt: 1876543273, intervalSeconds: 91 }),
    schedule({ kind: "once", at: 1666666637 }),
  ]) {
    const row = { ...task, scheduleV2 };
    const patch = { ...formValuesFromTask(row), localTime: "invalid", weekdays: [] };
    for (const p of [patch, undefined])
      expect(
        (await mutateNativeTask({ host: h, task: row, operation: "taskUpdate", patch: p })).status,
      ).toBe("blocked");
    expect(
      taskUpdateFields(row, { misfire: { kind: "skip", maxLatenessSeconds: 0 } }).scheduleV2?.rule,
    ).toEqual(scheduleV2.rule);
    await mutateNativeTask({
      host: h,
      task: row,
      operation: "taskUpdate",
      patch: { ...patch, objective: "revised" },
    });
  }
  expect(writes.length).toBe(2);
  for (const p of writes) {
    expect(p.objective).toBe("revised");
    expect(Object.hasOwn(p, "scheduleV2")).toBe(false);
    expect(p.expectedRevision).toBe(4);
  }
});
test("Tasks preview delegates DST and missing days to Core and bounds count", async () => {
  let calls = 0;
  const h = host({
    workbenchRead: async () => {
      calls++;
      return {
        warnings: ["dstGapSkipped", "dstFoldEarlier", "missingMonthDaySkipped", "constructor"],
        occurrences: [{ at: 1 }],
      };
    },
  });
  const s = buildScheduleV2FromForm(form);
  const r = await previewTaskSchedule(h, { projectId: "p" }, s, 10);
  expect(r.warningText.length).toBe(5);
  expect(r.warningText.join("")).toContain("夏令时");
  await fails(() => previewTaskSchedule(h, { projectId: "p" }, s, 11));
  expect(calls).toBe(1);
});
test("Tasks model availability uses the Host catalog when project entries omit availability and remembers only accepted choices", async () => {
  const m = { providerId: "x", modelId: "a" },
    second = { ...m, modelId: "b" };
  const models = [m, second, { ...m, modelId: "off" }].map((row, i) => ({
    ...row,
    available: i !== 2,
    reasoningEffortOptions: ["high"],
    parameters: {},
  }));
  const h = host({
    workbenchRead: async () => ({
      models,
      lastAcceptedModel: { model: m, modelId: "a", reasoningEffort: "high" },
    }),
    composerModels: async () => ({ models: models.map(({ available, ...rest }) => rest) }),
    workbenchWrite: async () => ({ submissionUnknown: false, receipt: { id: "t" } }),
  });
  const catalog = await taskModels(h, { projectId: "p", serviceGeneration: "v" });
  expect(catalog.models.length).toBe(2);
  expect(catalog.initial).toEqual({ model: m, reasoningEffort: "high" });
  await fails(() => selectTaskModel(catalog.models, m, "max"));
  await fails(() => selectTaskModel(catalog.models, models[2]));
  const next = selectTaskModel(catalog.models, second, null);
  await createNativeTask({ host: h, values: { ...form, ...next } });
  expect((await taskModels(h)).initial).toEqual(next);
  expect(taskUpdateFields({ ...task, model: m }, { ...next }).parameters).toEqual({
    temperature: null,
    maxOutputTokens: null,
    reasoningEffort: null,
  });
});
test("Tasks catalog keeps cancelled, missed-window and finished tasks, excludes foreground, and searches", () => {
  const missed = {
    ...task,
    lastTriggerDecision: { outcome: { kind: "missedWindow" } },
    hasUnsettledWork: false,
  } as NativeTaskRecord;
  const groups = taskGroups(
    [
      task,
      { ...task, mode: "foreground" },
      { ...task, paused: true },
      { ...task, cancelled: true },
      { ...task, paused: true, latestRun: { ...run, status: "completed" } },
      missed,
      { ...missed, hasUnsettledWork: true },
      { ...task, objective: "other" },
    ],
    "REPO",
  );
  expect([groups.enabled.length, groups.paused.length, groups.finished.length]).toEqual([2, 1, 3]);
  expect(taskTemplates.length).toBe(6);
});
test("Tasks catalog fences late reads and expands one owner window without fabricating a cursor", async () => {
  const a = { projectId: "a", name: "A", scheduleActivationSuppressed: true },
    b = { projectId: "b", name: "B" };
  const request = delayed<unknown>(),
    calls: string[] = [];
  const h = host({
    workbenchRead: async (_: string, p: Record<string, unknown>) => {
      expect(Object.hasOwn(p, "cursor")).toBe(false);
      calls.push(String(p.projectId));
      if (calls.length === 1) return request.promise;
      if (p.command === "connect") {
        expect(p.request).toEqual({ projectId: "a", resumeScheduling: true });
        return { projectId: "a", state: "ready" };
      }
      if (p.projectId === "b") throw Error("offline");
      return { data: [{ ...task, cancelled: true }], hasMore: p.limit === 1, errors: [] };
    },
  });
  const list = new TaskCatalog(h, 1),
    first = list.refresh([a, b]);
  await list.retry(a);
  request.resolve({ data: [] });
  await first;
  expect(list.pages()[1].errors).toEqual(["offline"]);
  expect(list.groups().finished.length).toBe(1);
  await list.more(a);
  expect(list.pages()[0].hasMore).toBe(false);
  await fails(() => list.resume(a, true));
  await list.resume(a);
  expect(list.pages()[0].paused).toBe(false);
  expect(calls.filter((c) => c === "b").length).toBe(1);
  list.invalidate();
  expect(list.pages().length).toBe(0);
});
test("Tasks run history validates cursors, deduplicates and ignores delayed old pages", async () => {
  const old = delayed<unknown>();
  let index = 0;
  const h = host({
    workbenchRead: async () => {
      index++;
      return index === 1
        ? old.promise
        : {
            runCount: 3,
            data: [run, { ...run, id: "more" }],
            hasMore: true,
            nextCursor: index === 3 ? "b" : "a",
          };
    },
  });
  const list = new TaskRunHistory(h, task),
    pending = list.refresh();
  await list.refresh();
  old.resolve({ data: [], runCount: 0, hasMore: false, nextCursor: null });
  await pending;
  await list.more();
  expect(list.data.length).toBe(2);
  await fails(() => list.more());
  expect(list.loading).toBe(false);
  list.invalidate();
  expect(list.data.length).toBe(0);
  await fails(() => taskRunsPage(h, task, "a"));
  await fails(() =>
    taskDetail(host({ workbenchRead: async () => ({ ...task, id: "other" }) }), task),
  );
});
test("Tasks channel, usage, reason and worker settlement preserve independent facts", async () => {
  const h = host({
    workbenchRead: async (_: string, p: { request: { afterSequence: number } }) => ({
      taskId: "t",
      hasMore: p.request.afterSequence === 0,
      nextSequence: 1,
      data: [
        {
          runId: "r",
          kind: "workerReport",
          author: "w",
          text: String(p.request.afterSequence),
          sequence: p.request.afterSequence,
        },
        { runId: "r", kind: "report", text: "body" },
      ],
    }),
  });
  const messages = await taskChannel(h, task);
  const usage = {
    tokensUsed: 9,
    inputTokens: 7,
    outputTokens: 2,
    cachedInputTokens: 1,
    turnsStarted: 3,
    timeUsedSeconds: 5,
    reservedTokens: 2,
    accountingComplete: false,
    unknownRequests: 1,
  };
  const summary = taskRunSummary(
    task,
    {
      ...run,
      reason: "stopRequested",
      usage,
      workers: [
        { threadId: "w", settled: false, status: "running" },
        { settled: true, status: "failed" },
      ],
    },
    messages,
  );
  expect(summary.usage).toEqual(usage);
  expect(summary.participants.map((p) => p.label)).toEqual(["结算中", "失败"]);
  expect(summary.participants[0].report).toBe("1");
  expect(summary.reports[0]).toBe("body");
  for (const key of [
    "approvalExpired",
    "GOAL_TOKEN_BUDGET",
    "GOAL_TIME_BUDGET",
    "serverRestarted",
    "constructor",
    "__proto__",
  ])
    expect(taskRunReason(key) === key).toBe(false);
  await fails(() =>
    taskChannel(
      host({
        workbenchRead: async () => ({ taskId: "t", data: [], nextSequence: 0, hasMore: true }),
      }),
      task,
    ),
  );
});

test("Tasks stop lock survives remount, delayed admission, stale checks and different principals", async () => {
  const sent = delayed<void>(),
    check = delayed<{ status: "accepted"; receipt: unknown }>();
  let writes = 0,
    connectionId = "first",
    id = "";
  const h = host({
    connectionIdentity: () => ({ connectionId, generation: "g" }),
    workbenchWrite: async (_: string, p: { requestId: string; expectedRunId: string }) => {
      writes++;
      id = p.requestId;
      expect(p.expectedRunId).toBe("r");
      await sent.promise;
      throw Error("lost");
    },
    readWorkbenchCommandReceipt: async (commandId: string, method: string) => {
      expect(commandId).toBe(id);
      expect(method).toBe("manage.command");
      return check.promise;
    },
  });
  const first = controlTaskRun(h, task, run, "taskStopRun");
  expect(pendingTaskAction({ ...h }, target)?.phase).toBe("sending");
  expect((await controlTaskRun({ ...h }, task, run, "taskStopRun")).status).toBe("blocked");
  sent.resolve();
  expect((await first).status).toBe("unknown");
  expect(pendingTaskAction(host(), target)).toBe(undefined);
  const late = checkTaskAction(h, target);
  connectionId = "later";
  check.resolve({ status: "accepted", receipt: { ...task, revision: task.revision + 1, runs: [run] } });
  expect((await late).status).toBe("unknown");
  expect(pendingTaskAction(h, target)?.commandId).toBe(id);
  expect((await checkTaskAction({ ...h }, target)).status).toBe("accepted");
  expect(pendingTaskAction(h, target)).toBe(undefined);
  expect(writes).toBe(1);
});
test("Tasks resume requires the current blocked run and explicit permissions", async () => {
  const idle = { ...run, status: "blocked" as const },
    row = { ...task, runs: [idle] };
  let writes = 0;
  const h = host({
    workbenchWrite: async () => {
      writes++;
      throw Object.assign(Error("before"), { notDispatched: true });
    },
  });
  for (const item of [
    task,
    { ...row, cancelled: true },
    { ...row, runs: [{ ...idle, reason: "resumeRequested" }] },
  ])
    expect((await controlTaskRun(h, item, idle, "taskResumeRun")).status).toBe("blocked");
  expect((await controlTaskRun(h, row, idle, "taskResumeRun", true)).status).toBe("blocked");
  expect((await controlTaskRun(h, row, idle, "taskResumeRun")).status).toBe("rejected");
  expect(writes).toBe(1);
  expect(pendingTaskAction(h, target)).toBe(undefined);
});
const question: TaskQuestion = {
  projectId: "p",
  serviceGeneration: "s",
  runId: "r",
  taskId: "t",
  questionId: "q",
  kind: "asyncQuestion",
  taskCancelled: false,
  taskPaused: false,
  expiresAt: null,
  complete: true,
  status: "pending",
  runStatus: "running",
  questions: [{ id: "color", title: "Color?", options: ["red", "blue"], allowFreeText: false }],
};
test("Tasks asynchronous answer validates completeness, ownership, option and byte limits", async () => {
  const good = { color: "blue" };
  expect(validTaskAnswers(question, good)).toBe(true);
  for (const bad of [
    { ...question, complete: false },
    { ...question, expiresAt: 1 },
    { ...question, runStatus: "completed" },
    { ...question, taskCancelled: true },
    { ...question, questions: [{ ...question.questions[0], id: "constructor" }] },
  ])
    expect(validTaskAnswers(bad, good)).toBe(false);
  for (const answer of [{ color: "green" }, { color: "blue", extra: "x" }, Object.create(good)])
    expect(validTaskAnswers(question, answer)).toBe(false);
  expect(
    validTaskAnswers(
      { ...question, questions: [{ ...question.questions[0], allowFreeText: true }] },
      { color: "字".repeat(1366) },
    ),
  ).toBe(false);
  await fails(() =>
    readTaskQuestion(
      host({ readTaskQuestion: async () => ({ ...question, serviceGeneration: "wrong" }) }),
      question,
    ),
  );
});
test("Tasks reply lost acknowledgement only resolves against matching method, target, command and receipt", async () => {
  let writes = 0,
    checks = 0,
    id = "";
  const h = host({
    replyTaskQuestion: async (_: string, _s: string, _p: unknown, commandId: string) => {
      writes++;
      id = commandId;
      throw Error("offline");
    },
    readFrozenReceipt: async (projectId: string, commandId: string) => {
      expect(projectId).toBe("p");
      expect(commandId).toBe(id);
      const good = {
        method: "task.question.reply",
        commandId,
        submissionUnknown: false,
        admissionState: "accepted",
        target: { ...target, questionId: "q", runId: "r" },
        receipt: { accepted: true, taskId: "t", runId: "r", messageId: "m", channelSequence: 2 },
      };
      return [
        { ...good, commandId: "other" },
        { ...good, method: "task.pause" },
        { ...good, target: { ...good.target, questionId: "foreign" } },
        { ...good, receipt: Object.create(good.receipt) },
        { ...good, submissionUnknown: true },
        good,
      ][checks++];
    },
  });
  const send = () => replyTaskQuestion({ ...h }, question, { color: "red" });
  expect((await send()).status).toBe("unknown");
  for (let i = 0; i < 5; i++) {
    expect((await checkTaskAction(h, question, "q")).status).toBe("unknown");
    expect((await send()).status).toBe("blocked");
  }
  expect((await checkTaskAction(h, question, "q")).status).toBe("accepted");
  expect(writes).toBe(1);
});
test("Tasks conversational draft keeps its original request, never confirms a running proposal", async () => {
  let id = "",
    writes = 0;
  const h = host({
    workbenchRead: async (
      method: string,
      p: { requestId: string; request: { draftId: string } },
    ) => {
      if (method === "tasks.read") {
        expect(p.requestId).toBe(id);
        return {
          requestId: id,
          submissionUnknown: false,
          receipt: { threadId: "new", requestId: id },
        };
      }
      writes++;
      id = p.request.draftId;
      throw Error("lost");
    },
  });
  const draft = new TaskDraft(h, target);
  await fails(() => draft.start("UTC"));
  const next = new TaskDraft({ ...h }, target);
  await fails(() => next.start("UTC"));
  expect(next.pending?.requestId).toBe(id);
  expect((await next.check())?.threadId).toBe("new");
  expect(next.pending).toBe(undefined);
  await fails(() => next.confirm({ running: true } as Parameters<TaskDraft["confirm"]>[0]));
  expect(writes).toBe(1);
});
test("Tasks embedded history uses its watch subscription and never opens the selected chat", async () => {
  const adapter = createDeterministicTestAdapter(),
    owner = { projectId: "p", serviceGeneration: "svc-1" };
  let closes = 0,
    unsub = 0,
    reads = 0;
  const h: ShellHostAdapter = {
    ...adapter,
    connectionIdentity: () => ({ generation: "gw-1", connectionId: "conn-stage0" }),
    async openThread() {
      throw Error("selected chat changed");
    },
    async watchThread(p, t) {
      const result = await adapter.openThread(p, t);
      result.snapshot.history = { view: "own", complete: false, nextCursor: "older" };
      return result;
    },
    async unwatchThread() {
      closes++;
    },
    onWatchedSessionEvent: () => () => {
      unsub++;
    },
    actions: (identity) =>
      sessionActions(
        identity,
        async <T>(method: string, params: Record<string, unknown>) => {
          expect(method).toBe("session.history");
          expect(params.subscriptionId).toBe(identity.subscriptionId);
          reads++;
          return {
            ...identity,
            view: "conversation",
            page: { snapshotId: "s", complete: true, nextCursor: null, data: [] },
          } as T;
        },
        async () => {
          throw Error("write");
        },
      ),
  };
  const view = new TaskConversation(h),
    modes: string[] = [];
  const listener = (v: { mode: string; snapshot: { canSend: boolean } }) => {
    modes.push(v.mode);
    expect(v.snapshot.canSend).toBe(false);
  };
  expect(taskConversationThread(task, run)).toBe("source");
  await view.open(owner, task, undefined, listener);
  await view.older();
  expect(reads).toBe(1);
  await view.open(owner, { ...task, delivery: "newThread" }, run, listener);
  expect(modes[0]).toBe("thread");
  expect(modes.at(-1)).toBe("history");
  await view.dispose();
  expect(closes).toBe(2);
  expect(unsub).toBe(2);
});
test("Tasks invalidation closes watches arriving after unmount without publishing", async () => {
  const adapter = createDeterministicTestAdapter(),
    waiting = delayed<void>(),
    start = delayed<void>();
  let closed = 0,
    published = 0;
  const view = new TaskConversation({
    ...adapter,
    connectionIdentity: () => ({ generation: "gw-1", connectionId: "conn-stage0" }),
    async watchThread(p, t) {
      start.resolve();
      await waiting.promise;
      return adapter.openThread(p, t);
    },
    async unwatchThread() {
      closed++;
    },
    onWatchedSessionEvent: () => () => {},
  });
  const pending = view.open({ projectId: "p", serviceGeneration: "svc-1" }, task, undefined, () => {
    published++;
  });
  await start.promise;
  await view.dispose();
  waiting.resolve();
  await pending;
  expect(closed).toBe(1);
  expect(published).toBe(0);
});

test("Tasks stale preview never replaces the latest message, and unchanged preview uses the original seconds", async () => {
  const first = delayed<unknown>();
  let calls = 0;
  const row = {
    ...task,
    scheduleV2: schedule({ kind: "interval", anchorAt: 1700000003, intervalSeconds: 373 }),
  };
  const preview = new TaskPreview(
    host({
      workbenchRead: async (_: string, p: { schedule: NativeTaskScheduleV2 }) => {
        calls++;
        if (calls === 1) {
          expect(p.schedule).toEqual(row.scheduleV2);
          return first.promise;
        }
        throw Error("preview unavailable");
      },
    }),
  );
  const pending = preview.load(taskTarget(row), formValuesFromTask(row), row);
  await preview.load(taskTarget(row), form);
  first.resolve({ warnings: [], occurrences: [] });
  await pending;
  expect(preview.state).toEqual({ kind: "error", message: "preview unavailable" });
  preview.invalidate();
  expect(preview.state.kind).toBe("idle");
  await fails(() =>
    projectTaskPage(
      host({ workbenchRead: async () => ({ data: [task], nextCursor: "same" }) }),
      target,
      "same",
    ),
  );
});
test("Tasks creation serializes the scratch lookup and first write across remounts", async () => {
  const scratch = delayed<{ cwd: string; projectId: string }>();
  let writes = 0;
  const h = host({
    workbenchRead: async () => scratch.promise,
    workbenchWrite: async () => {
      writes++;
      return { submissionUnknown: false, receipt: { id: "t" } };
    },
  });
  const create = () =>
    createNativeTask({ host: { ...h }, values: { ...form, projectId: "__independent__" } });
  const pending = create();
  expect((await create()).status).toBe("blocked");
  scratch.resolve({ cwd: "/isolated", projectId: "p" });
  expect((await pending).status).toBe("accepted");
  expect(writes).toBe(1);
});

test("A management-only upgrade blocks run, answer and conversational draft before dispatch", async () => {
  const h = host();
  const authority = h.authority!()!;
  const writes: string[] = [];
  const blockedHost = host({
    authority: () => ({ ...authority, capabilities: { ...authority.capabilities, managementRestartRequired: true } }),
    workbenchRead: async () => writes.push("draft"),
    workbenchWrite: async () => writes.push("run"),
    replyTaskQuestion: async () => writes.push("reply"),
  });
  const stop = await controlTaskRun(blockedHost, task, run, "taskStopRun");
  const reply = await replyTaskQuestion(blockedHost, question, { color: "red" });
  await fails(() => new TaskDraft(blockedHost, target).start("UTC"));
  expect(writes).toEqual([]);
  expect(stop.status).toBe("blocked");
  expect(reply.status).toBe("blocked");
});

test("Cron expression parser and formatter round-trip daily, weekly, monthly and interval schedules", () => {
  expect(parseCronExpression("*/15 * * * *")).toEqual({
    frequency: "interval",
    every: 15,
    unit: "minutes",
    intervalMinutes: 15,
  });
  expect(parseCronExpression("0 */3 * * *")).toEqual({
    frequency: "interval",
    every: 3,
    unit: "hours",
    intervalMinutes: 180,
  });
  expect(parseCronExpression("30 9 * * *")).toEqual({
    frequency: "daily",
    localTime: "09:30",
    calendarInterval: 1,
  });
  expect(parseCronExpression("0 8 * * 1-5")).toEqual({
    frequency: "weekly",
    localTime: "08:00",
    weekdays: [1, 2, 3, 4, 5],
    calendarInterval: 1,
  });
  expect(parseCronExpression("15 10 * * 0,MON")).toEqual({
    frequency: "weekly",
    localTime: "10:15",
    weekdays: [1, 7],
    calendarInterval: 1,
  });
  expect(parseCronExpression("0 7 1,15,L * *")).toEqual({
    frequency: "monthly",
    localTime: "07:00",
    monthDays: [1, 15, "last"],
    calendarInterval: 1,
  });
  expect(
    formatScheduleAsCron({
      frequency: "weekly",
      localTime: "08:00",
      intervalMinutes: 60,
      weekdays: [1, 2, 3, 4, 5],
    }),
  ).toBe("0 8 * * 1-5");
  expect(
    formatScheduleAsCron({
      frequency: "monthly",
      localTime: "07:00",
      intervalMinutes: 60,
      monthDays: [1, 15, "last"],
    }),
  ).toBe("0 7 1,15,L * *");
  expect(
    formatScheduleAsCron({
      frequency: "once",
      localTime: "09:00",
      intervalMinutes: 60,
      at: "2027-01-01T09:00",
    }),
  ).toBe(null);
  expect(() => parseCronExpression("0 9 * 1 *")).toThrow();
  expect(() => parseCronExpression("invalid")).toThrow();
});

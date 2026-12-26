import { expect, test } from "nsh/test";
import type { ShellHostAdapter } from "../features/chat/types";
import {
  TaskConversation,
  TaskDraft,
  buildScheduleV2FromForm,
  checkTaskAction,
  controlTaskRun,
  formValuesFromTask,
  mutateNativeTask,
  pendingTaskAction,
  pendingTaskActionsForTask,
  prepareIndependentDraft,
  previewTaskSchedule,
  replyTaskQuestion,
  subscribeTaskDrafts,
  subscribeTaskSubmissions,
  taskRunReason,
  taskRunSummary,
  taskUpdateFields,
  validTaskAnswers,
  type NativeTaskRecord,
  type NativeTaskRunItem,
  type TaskQuestion,
} from "../features/tasks";
import { createTasksParityFixture } from "./visual/tasksParityFixtures";
import {
  createDeterministicTestAdapter,
  createOrdinaryHostWsAdapter,
} from "../transports/localHostTransport";

function delayed<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const sampleRun: NativeTaskRunItem = {
  id: "run-r1",
  status: "running",
  scheduledAt: 1700000000,
  startedAt: 1700000005,
  completedAt: null,
  threadId: "thread-run-r1",
  usage: {
    inputTokens: 100,
    cachedInputTokens: 0,
    outputTokens: 50,
    tokensUsed: 150,
    reservedTokens: 0,
    unknownRequests: 0,
    timeUsedSeconds: 10,
    turnsStarted: 1,
    accountingComplete: true,
  },
};

const sampleTask: NativeTaskRecord = {
  id: "task-r1",
  projectId: "proj-r1",
  executionProjectId: "proj-r1",
  projectName: "Repo A",
  scope: "project",
  sourceId: "src-r1",
  revision: 4,
  channelSequence: 1,
  mode: "scheduled",
  delivery: "thread",
  objective: "Check regressions",
  paused: false,
  cancelled: false,
  enabled: true,
  runCount: 1,
  pendingQuestions: 0,
  threadId: "thread-task-r1",
  runs: [sampleRun],
  latestRun: sampleRun,
  activeRun: sampleRun,
  scheduleV2: {
    version: 1,
    rule: { kind: "once", at: 1700000037 },
    misfire: { kind: "coalesce" },
    overlap: "skip",
  },
  model: { providerId: "openai", modelId: "gpt-5.4" },
  parameters: {
    temperature: 0.35,
    maxOutputTokens: 2048,
    reasoningEffort: "medium",
  },
};

function mockHost(overrides: Partial<ShellHostAdapter> = {}): ShellHostAdapter {
  return {
    authority: () => ({
      hostId: "host-r1",
      principal: "local-desktop",
      capabilities: {
        canManage: true,
        canSend: true,
        canStopTaskRun: true,
        canAnswerTask: true,
        hostRestartRequired: false,
        scopedSettingsCapabilities: false,
        writeMethods: ["manage.command", "desktop.command", "task.question.reply"],
      },
    }),
    connectionIdentity: () => ({
      connectionId: "conn-r1",
      generation: "gw-r1",
    }),
    ...overrides,
  } as unknown as ShellHostAdapter;
}

test("[P1-1] TaskDraft forbids raw __independent__ target without prepared projectless owner", async () => {
  let called = 0;
  const h = mockHost({
    workbenchRead: (async () => {
      called += 1;
      return { threadId: "t-bad", requestId: "req" };
    }) as ShellHostAdapter["workbenchRead"],
  });
  const draft = new TaskDraft(h, { projectId: "__independent__" });
  let rejected = false;
  try {
    await draft.start("UTC");
  } catch {
    rejected = true;
  }
  expect(rejected).toBe(true);
  expect(called).toBe(0);

  // prepareIndependentDraft calls projectless/prepare and freezes projectId/cwd
  let prepareParams: Record<string, unknown> | null = null;
  const hp = mockHost({
    workbenchRead: (async (_m: string, p: Record<string, unknown>) => {
      prepareParams = p;
      return { projectId: "proj-scratch-9", cwd: "/workspace/scratch/s9" };
    }) as ShellHostAdapter["workbenchRead"],
  });
  const prepared = await prepareIndependentDraft(hp, { sourceId: "src-1" });
  expect(prepared.projectId).toBe("proj-scratch-9");
  expect(prepared.cwd).toBe("/workspace/scratch/s9");
  expect(prepared.sourceId).toBe("src-1");
  expect(typeof prepared.prepareRequestId === "string" && prepared.prepareRequestId.length > 10).toBe(true);
  expect((prepareParams as Record<string, unknown> | null)?.command).toBe("projectless");
});

test("[P1-4] subscribeTaskSubmissions & subscribeTaskDrafts broadcast sending -> unknown -> accepted transitions", async () => {
  const sendGate = delayed<void>();
  let subEvents = 0;
  const unsubSub = subscribeTaskSubmissions(() => {
    subEvents += 1;
  });
  const tSub: NativeTaskRecord = { ...sampleTask, id: "task-p14-sub" };
  const hs = mockHost({
    workbenchWrite: (async () => {
      await sendGate.promise;
      throw new Error("Lost ack");
    }) as ShellHostAdapter["workbenchWrite"],
    readWorkbenchCommandReceipt: async () => ({
      status: "accepted" as const,
      receipt: { ...tSub, revision: tSub.revision + 1, runs: [sampleRun] },
    }),
  });
  const inflight = controlTaskRun(hs, tSub, sampleRun, "taskStopRun");
  expect(pendingTaskAction(hs, { projectId: tSub.projectId, taskId: tSub.id })?.phase).toBe("sending");
  const eventsWhileSending = subEvents;
  sendGate.resolve();
  expect((await inflight).status).toBe("unknown");
  expect(subEvents).toBeGreaterThan(eventsWhileSending);
  expect(pendingTaskActionsForTask(hs, { projectId: tSub.projectId, taskId: tSub.id }).length).toBe(1);
  expect((await checkTaskAction(hs, { projectId: tSub.projectId, taskId: tSub.id })).status).toBe("accepted");
  expect(pendingTaskActionsForTask(hs, { projectId: tSub.projectId, taskId: tSub.id }).length).toBe(0);
  unsubSub();

  const draftGate = delayed<void>();
  let draftEvents = 0;
  const unsubDraft = subscribeTaskDrafts(() => {
    draftEvents += 1;
  });
  const hd = mockHost({
    workbenchRead: (async () => {
      await draftGate.promise;
      throw new Error("Lost draft ack");
    }) as ShellHostAdapter["workbenchRead"],
  });
  const draft = new TaskDraft(hd, { projectId: "proj-p14-draft" });
  const startP = draft.start("UTC");
  expect(draft.pending?.sending).toBe(true);
  const eventsBeforeFail = draftEvents;
  draftGate.resolve();
  let failed = false;
  try {
    await startP;
  } catch {
    failed = true;
  }
  expect(failed).toBe(true);
  expect(draftEvents).toBeGreaterThan(eventsBeforeFail);
  expect(draft.pending?.sending).toBe(false);
  unsubDraft();
});

test("[P1-5] localHostTransport workbenchWrite & readWorkbenchCommandReceipt reject forged/missing method, missing submissionUnknown, and null receipt", async () => {
  const queue: string[] = [];
  let waitNext: (() => void) | null = null;
  const push = (frame: Record<string, unknown>) => {
    queue.push(JSON.stringify(frame));
    if (waitNext) {
      const fn = waitNext;
      waitNext = null;
      fn();
    }
  };
  let nextReply: (req: Record<string, unknown>) => Record<string, unknown> = () => ({});
  const adapter = createOrdinaryHostWsAdapter(
    async () => ({
      websocketUrl: "ws://127.0.0.1:41999/host/socket",
      ticket: "a".repeat(64),
      origin: "http://127.0.0.1:41999",
      hostId: "host-ws-r1",
      generation: "gw-ws-r1",
      principal: "local-desktop",
    }),
    async () => ({
      async write(raw: string) {
        const req = JSON.parse(raw) as Record<string, unknown>;
        if (req.method === "hello") {
          push({
            version: 1,
            id: req.id,
            result: {
              version: 1,
              transport: "loopback",
              hostId: "host-ws-r1",
              connectionId: "conn-ws-r1",
              generation: "gw-ws-r1",
              gatewayGeneration: "gw-ws-r1",
              scopes: ["observe", "manage", "submit", "approve"],
              negotiatedCapabilities: [
                "gui-read-v1",
                "gui-write-v1",
                "sessionOpenAutoV1",
                "conversationTextAppendV1",
              ],
              methods: ["session.open", "shell.subscribe", "manage.command", "command.read"],
              writeMethods: ["manage.command", "command.read"],
            },
          });
          return;
        }
        if (req.method === "shell.subscribe") {
          push({
            version: 1,
            id: req.id,
            result: {
              connectionId: "conn-ws-r1",
              gatewayGeneration: "gw-ws-r1",
              subscriptionId: "sub-ws-r1",
              snapshot: { projects: [], navigation: [] },
            },
          });
          return;
        }
        push({ version: 1, id: req.id, result: nextReply(req) });
      },
      async read() {
        while (queue.length === 0) {
          await new Promise<void>((r) => {
            waitNext = r;
          });
        }
        return queue.shift() ?? null;
      },
      async close() {},
    }),
  );

  // Establish hello + shell.subscribe handshake on real LocalHostAdapter
  await adapter.subscribeShell(() => {});

  const cmdId = "11111111-1111-4111-8111-111111111111";
  for (const badResult of [
    // Missing method
    { commandId: cmdId, admissionState: "accepted", submissionUnknown: false, receipt: { id: "t" } },
    // Wrong method
    { commandId: cmdId, method: "providers.command", admissionState: "accepted", submissionUnknown: false, receipt: { id: "t" } },
    // Missing submissionUnknown
    { commandId: cmdId, method: "manage.command", admissionState: "accepted", receipt: { id: "t" } },
    // Null receipt
    { commandId: cmdId, method: "manage.command", admissionState: "accepted", submissionUnknown: false, receipt: null },
    // Missing receipt
    { commandId: cmdId, method: "manage.command", admissionState: "accepted", submissionUnknown: false },
    // Wrong method on rejected response MUST NOT clear lock (submissionUnknown must be true)
    { commandId: cmdId, method: "providers.command", admissionState: "rejected", submissionUnknown: false },
    // Missing method on rejected response MUST NOT clear lock
    { commandId: cmdId, admissionState: "rejected", submissionUnknown: false },
  ]) {
    nextReply = () => badResult;
    let unknownThrown = false;
    try {
      await adapter.workbenchWrite!(
        "manage.command",
        { operation: "taskStopRun", projectId: "p", taskId: "t" },
        { commandId: cmdId },
      );
    } catch (err) {
      unknownThrown = (err as { submissionUnknown?: boolean })?.submissionUnknown === true;
    }
    expect(unknownThrown).toBe(true);
  }

  // readWorkbenchCommandReceipt rejects null receipt
  nextReply = () => ({
    commandId: cmdId,
    method: "manage.command",
    admissionState: "accepted",
    submissionUnknown: false,
    receipt: null,
  });
  const nullCheck = await adapter.readWorkbenchCommandReceipt!(cmdId, "manage.command", "conn-ws-r1");
  expect(nullCheck.status).toBe("stillUnknown");

  // Valid envelope + non-null receipt returns accepted WITH receipt
  nextReply = () => ({
    commandId: cmdId,
    method: "manage.command",
    admissionState: "accepted",
    submissionUnknown: false,
    receipt: { id: "task-r1", revision: 5, runs: [sampleRun] },
  });
  const okCheck = await adapter.readWorkbenchCommandReceipt!(cmdId, "manage.command", "conn-ws-r1");
  expect(okCheck.status).toBe("accepted");
  expect((okCheck.receipt as { id?: string })?.id).toBe("task-r1");

  adapter.close();
});

test("[P1-2] taskUpdateFields & mutateNativeTask include original model when changing effort on same model, preserving parameters and unbound tasks", async () => {
  const effortOnly = taskUpdateFields(sampleTask, {
    ...formValuesFromTask(sampleTask),
    reasoningEffort: "high",
  });
  expect(effortOnly.model).toEqual({ providerId: "openai", modelId: "gpt-5.4" });
  expect(effortOnly.parameters?.reasoningEffort).toBe("high");
  expect(effortOnly.parameters?.temperature).toBe(0.35);
  expect(effortOnly.parameters?.maxOutputTokens).toBe(2048);

  // Verify actual dispatched manage.command taskUpdate payloads for effort-only AND effort+objective
  const dispatched: Array<Record<string, unknown>> = [];
  const h = mockHost({
    workbenchWrite: (async (_m: string, p: Record<string, unknown>, opts: { commandId: string }) => {
      dispatched.push(p);
      return {
        commandId: opts.commandId,
        method: "manage.command",
        admissionState: "accepted",
        submissionUnknown: false,
        receipt: { ...sampleTask, revision: sampleTask.revision + 1 },
      };
    }) as unknown as ShellHostAdapter["workbenchWrite"],
  });

  const resEffortOnly = await mutateNativeTask({
    host: h,
    task: sampleTask,
    operation: "taskUpdate",
    patch: { reasoningEffort: "high" },
  });
  expect(resEffortOnly.status).toBe("accepted");
  expect(dispatched[0]?.model).toEqual({ providerId: "openai", modelId: "gpt-5.4" });
  expect(dispatched[0]?.parameters).toEqual({
    reasoningEffort: "high",
    temperature: 0.35,
    maxOutputTokens: 2048,
  });
  expect(Object.hasOwn(dispatched[0] ?? {}, "objective")).toBe(false);

  const resEffortAndObjective = await mutateNativeTask({
    host: h,
    task: sampleTask,
    operation: "taskUpdate",
    patch: { reasoningEffort: "high", objective: "Updated objective with effort" },
  });
  expect(resEffortAndObjective.status).toBe("accepted");
  expect(dispatched[1]?.model).toEqual({ providerId: "openai", modelId: "gpt-5.4" });
  expect(dispatched[1]?.objective).toBe("Updated objective with effort");
  expect(dispatched[1]?.parameters).toEqual({
    reasoningEffort: "high",
    temperature: 0.35,
    maxOutputTokens: 2048,
  });

  const unboundTask: NativeTaskRecord = {
    ...sampleTask,
    model: null,
    parameters: null,
  };
  const objectiveOnly = taskUpdateFields(unboundTask, {
    ...formValuesFromTask(unboundTask),
    objective: "Updated objective only",
  });
  expect(objectiveOnly.objective).toBe("Updated objective only");
  expect(Object.hasOwn(objectiveOnly, "model")).toBe(false);
  expect(Object.hasOwn(objectiveOnly, "parameters")).toBe(false);
});

test("[P1-5] controlTaskRun & checkTaskAction reject missing/null/foreign/same-rev/jumped-rev/historical-run receipt and minimal non-task draft confirm", async () => {
  // 1. Missing/null/foreign/same-rev/jumped-rev/historical-run receipt in workbenchWrite keeps UNKNOWN lock
  type Receipt = { id: string; revision: number; runs: NativeTaskRunItem[] };
  const negatives: Array<(valid: Receipt) => Receipt | null | undefined> = [
    () => undefined,
    () => null,
    (valid) => ({ ...valid, id: "other-task" }),
    (valid) => ({ ...valid, runs: [{ ...sampleRun, id: "foreign-run" }] }),
    (valid) => ({ ...valid, revision: valid.revision - 2 }),
    (valid) => ({ ...valid, revision: valid.revision - 1 }),
    (valid) => ({ ...valid, revision: valid.revision + 1 }),
    (valid) => ({ ...valid, runs: [sampleRun, { ...sampleRun, id: "run-newer" }] }),
  ];
  for (const mutate of negatives) {
    const taskCopy: NativeTaskRecord = {
      ...sampleTask,
      id: `task-p15-${Math.random().toString(36).slice(2, 8)}`,
    };
    const badReceipt = mutate({ id: taskCopy.id, revision: taskCopy.revision + 1, runs: [sampleRun] });
    const h = mockHost({
      workbenchWrite: (async (_m: string, _p: unknown, opts: { commandId: string }) => ({
        commandId: opts.commandId,
        method: "manage.command",
        admissionState: "accepted",
        submissionUnknown: false,
        receipt: badReceipt,
      })) as unknown as ShellHostAdapter["workbenchWrite"],
    });
    const out = await controlTaskRun(h, taskCopy, sampleRun, "taskStopRun");
    expect(out.status).toBe("unknown");
    expect(pendingTaskAction(h, { projectId: taskCopy.projectId, taskId: taskCopy.id })).toBeDefined();
  }

  // 2. checkTaskAction rejects accepted without valid exact revision+1 and latest run receipt
  const taskCheck: NativeTaskRecord = { ...sampleTask, id: "task-p15-check" };
  let receiptResponse: { status: "accepted"; receipt?: unknown } = { status: "accepted" };
  const hc = mockHost({
    workbenchWrite: (async () => {
      throw new Error("Lost stop ack");
    }) as ShellHostAdapter["workbenchWrite"],
    readWorkbenchCommandReceipt: async () => receiptResponse,
  });
  expect((await controlTaskRun(hc, taskCheck, sampleRun, "taskStopRun")).status).toBe("unknown");
  for (const invalidCheckReceipt of [
    undefined,
    null,
    { id: "foreign", revision: 5, runs: [sampleRun] },
    { id: taskCheck.id, revision: taskCheck.revision, runs: [sampleRun] },
    { id: taskCheck.id, revision: taskCheck.revision + 2, runs: [sampleRun] },
    { id: taskCheck.id, revision: taskCheck.revision + 1, runs: [sampleRun, { ...sampleRun, id: "run-newer" }] },
  ]) {
    receiptResponse =
      invalidCheckReceipt === undefined
        ? { status: "accepted" }
        : { status: "accepted", receipt: invalidCheckReceipt };
    expect(
      (await checkTaskAction(hc, { projectId: taskCheck.projectId, taskId: taskCheck.id })).status,
    ).toBe("unknown");
  }
  receiptResponse = {
    status: "accepted",
    receipt: { ...taskCheck, revision: taskCheck.revision + 1, runs: [{ ...sampleRun, id: "run-older" }, sampleRun] },
  };
  expect(
    (await checkTaskAction(hc, { projectId: taskCheck.projectId, taskId: taskCheck.id })).status,
  ).toBe("accepted");

  // 3. Draft confirm rejects minimal { id, revision } without full WorkbenchManagedTask shape
  const hd = mockHost({
    workbenchRead: (async () => ({
      id: "task-bare",
      revision: 1,
    })) as ShellHostAdapter["workbenchRead"],
  });
  const d = new TaskDraft(hd, { projectId: "proj-bare-confirm" });
  let confirmFailed = false;
  try {
    await d.confirm({
      threadId: "th-1",
      turnId: "tu-1",
      running: false,
      messages: [],
      proposal: { objective: "x" },
      digest: "d-1",
      timeZone: "UTC",
      error: "",
      thread: { cwd: "/workspace/a" },
    });
  } catch {
    confirmFailed = true;
  }
  expect(confirmFailed).toBe(true);
  expect(d.pending).toBeDefined();
});

test("[P2-3] TaskConversation strictly serializes watch establishment & release with peak concurrent watch === 1", async () => {
  const adapter = createDeterministicTestAdapter();
  const enteredA = delayed<void>();
  const gateA = delayed<void>();
  let activeWatches = 0;
  let peakWatches = 0;
  let watchCalls = 0;
  const h: ShellHostAdapter = {
    ...adapter,
    connectionIdentity: () => ({ generation: "gw-1", connectionId: "conn-stage0" }),
    async watchThread(p, t) {
      watchCalls += 1;
      activeWatches += 1;
      peakWatches = Math.max(peakWatches, activeWatches);
      if (t === "thread-A") {
        enteredA.resolve();
        await gateA.promise;
      }
      return adapter.openThread(p, t);
    },
    async unwatchThread() {
      activeWatches -= 1;
    },
    onWatchedSessionEvent: () => () => {},
  };

  const conv = new TaskConversation(h);
  const owner = { projectId: "p", serviceGeneration: "svc-1" };
  const tA: NativeTaskRecord = { ...sampleTask, delivery: "newThread" };
  const openA = conv.open(owner, tA, { ...sampleRun, id: "rA", threadId: "thread-A" }, () => {});
  // 必须等 A 真实进入在途 watchThread 后再快速切换 B -> C，证明绝不并发占槽
  await enteredA.promise;
  const openB = conv.open(owner, tA, { ...sampleRun, id: "rB", threadId: "thread-B" }, () => {});
  const openC = conv.open(owner, tA, { ...sampleRun, id: "rC", threadId: "thread-C" }, () => {});
  gateA.resolve();
  await Promise.allSettled([openA, openB, openC]);
  expect(peakWatches).toBe(1);
  // B was superseded by C before starting, so only A and C watched
  expect(watchCalls).toBe(2);
  await conv.dispose();
  expect(activeWatches).toBe(0);

  // 卸载后重挂载场景同样峰值 <= 1
  const enteredA2 = delayed<void>();
  const gateA2 = delayed<void>();
  const h2: ShellHostAdapter = {
    ...h,
    async watchThread(p, t) {
      activeWatches += 1;
      peakWatches = Math.max(peakWatches, activeWatches);
      if (t === "thread-A2") {
        enteredA2.resolve();
        await gateA2.promise;
      }
      return adapter.openThread(p, t);
    },
  };
  const conv2 = new TaskConversation(h2);
  const p1 = conv2.open(owner, tA, { ...sampleRun, id: "rA2", threadId: "thread-A2" }, () => {});
  await enteredA2.promise;
  await conv2.dispose();
  const p2 = conv2.open(owner, tA, { ...sampleRun, id: "rD", threadId: "thread-D" }, () => {});
  gateA2.resolve();
  await Promise.allSettled([p1, p2]);
  expect(peakWatches).toBe(1);
  await conv2.dispose();
  expect(activeWatches).toBe(0);

  // [R2 P2-3] 两个真实独立 TaskConversation 实例共享同一 Host 且 unwatchThread 延迟释放，峰值严格为 1 且结束归 0
  let sharedActive = 0;
  let sharedPeak = 0;
  let unwatchGate = delayed<void>();
  let unwatchEntered = delayed<void>();
  const watchGate = delayed<void>();
  const watchEntered = delayed<void>();
  let delayNextUnwatch = false;
  let delayNextWatch = false;
  const sharedHost: ShellHostAdapter = {
    ...adapter,
    connectionIdentity: () => ({ generation: "gw-1", connectionId: "conn-stage0" }),
    async watchThread(p, t) {
      sharedActive += 1;
      sharedPeak = Math.max(sharedPeak, sharedActive);
      if (delayNextWatch) {
        delayNextWatch = false;
        watchEntered.resolve();
        await watchGate.promise;
      }
      return adapter.openThread(p, t);
    },
    async unwatchThread() {
      if (delayNextUnwatch) {
        delayNextUnwatch = false;
        unwatchEntered.resolve();
        await unwatchGate.promise;
      }
      sharedActive -= 1;
    },
    onWatchedSessionEvent: () => () => {},
  };

  // Case A: convA 已打开 -> dispose 触发延迟 unwatchThread -> 立即由独立 convB open
  const convA = new TaskConversation(sharedHost);
  const convB = new TaskConversation(sharedHost);
  await convA.open(owner, tA, { ...sampleRun, id: "rSA", threadId: "thread-SA" }, () => {});
  expect(sharedActive).toBe(1);
  delayNextUnwatch = true;
  const disposeA = convA.dispose();
  await unwatchEntered.promise;
  const openBShared = convB.open(owner, tA, { ...sampleRun, id: "rSB", threadId: "thread-SB" }, () => {});
  // 给微任务充分机会：若未跨实例串行等待 unwatchThread，此处 sharedPeak 会立刻飙升到 2
  await Promise.resolve();
  await Promise.resolve();
  expect(sharedPeak).toBe(1);
  unwatchGate.resolve();
  await Promise.all([disposeA, openBShared]);
  expect(sharedPeak).toBe(1);
  expect(sharedActive).toBe(1);
  await convB.dispose();
  expect(sharedActive).toBe(0);

  // Case B: convC 在途 watchThread -> dispose -> 独立 convD 立刻 open -> 延迟 unwatchThread 完成后 convD 才建链
  const convC = new TaskConversation(sharedHost);
  const convD = new TaskConversation(sharedHost);
  unwatchGate = delayed<void>();
  unwatchEntered = delayed<void>();
  delayNextWatch = true;
  delayNextUnwatch = true;
  const openCShared = convC.open(owner, tA, { ...sampleRun, id: "rSC", threadId: "thread-SC" }, () => {});
  await watchEntered.promise;
  await convC.dispose();
  const openDShared = convD.open(owner, tA, { ...sampleRun, id: "rSD", threadId: "thread-SD" }, () => {});
  watchGate.resolve();
  await unwatchEntered.promise;
  await Promise.resolve();
  expect(sharedPeak).toBe(1);
  unwatchGate.resolve();
  await Promise.allSettled([openCShared, openDShared]);
  expect(sharedPeak).toBe(1);
  expect(sharedActive).toBe(1);
  await convD.dispose();
  expect(sharedActive).toBe(0);
});

for (const order of ["dispose-first", "open-first", "reopen-watch", "reopen-unwatch"]) {
  test(`[R3 P2-3] Host watch handoff serializes ${order}`, async () => {
    const adapter = createDeterministicTestAdapter();
    const entered = delayed<void>();
    const resume = delayed<void>();
    let active = 0;
    let peak = 0;
    const calls: string[] = [];
    const host: ShellHostAdapter = {
      ...adapter,
      connectionIdentity: () => ({ generation: "gw-1", connectionId: "conn-stage0" }),
      async watchThread(p, t) {
        calls.push(t);
        peak = Math.max(peak, ++active);
        if (order === "reopen-watch" && calls.length === 2) {
          entered.resolve();
          await resume.promise;
        }
        return adapter.openThread(p, t);
      },
      async unwatchThread() {
        if (order !== "reopen-watch" && calls.length === 1) {
          entered.resolve();
          await resume.promise;
        }
        active--;
      },
      onWatchedSessionEvent: (_, cb) => adapter.onSessionEvent(cb),
    };
    const a = new TaskConversation(host);
    const b = new TaskConversation(host);
    const open = (view: TaskConversation, threadId: string) =>
      view.open({ projectId: "p", serviceGeneration: "svc-1" },
        { ...sampleTask, delivery: "newThread" }, { ...sampleRun, threadId }, () => {});
    await open(a, "A");
    if (order.startsWith("reopen")) {
      const { identity } = await adapter.openThread("p", "A");
      adapter.emitEvent({
        event: "session.updated",
        identity: { ...identity, sequence: 99 },
        view: "conversation",
        patch: { turns: [] },
      });
      await entered.promise;
    }
    const handoff = order === "open-first" ? [open(b, "B"), a.dispose()] : [a.dispose(), open(b, "B")];
    await entered.promise;
    // 保持旧订阅阻塞到下个事件循环，让所有已就绪的微任务完成交接。
    await new Promise((resolve) => setTimeout(resolve, 0));
    resume.resolve();
    await Promise.all(handoff);
    expect(active).toBe(1);
    await b.dispose();
    expect(active).toBe(0);
    expect(peak).toBe(1);
    expect(calls).toEqual(order === "reopen-watch" ? ["A", "A", "B"] : ["A", "B"]);
  });
}

test("[P2-5] validTaskAnswers & replyTaskQuestion allow valid constructor, prototype, and __proto__ IDs safely", async () => {
  const q: TaskQuestion = {
    projectId: "proj-p25",
    serviceGeneration: "svc-1",
    taskId: "task-p25",
    runId: "run-p25",
    questionId: "q-p25",
    kind: "asyncQuestion",
    taskPaused: false,
    taskCancelled: false,
    runStatus: "waitingForInput",
    status: "pending",
    expiresAt: null,
    complete: true,
    questions: [
      { id: "constructor", title: "C?", options: ["yes", "no"], allowFreeText: false },
      { id: "prototype", title: "P?", options: [], allowFreeText: true },
      { id: "__proto__", title: "Pr?", options: ["ok"], allowFreeText: true },
    ],
  };

  // Inherited prototype properties must STILL be rejected
  expect(validTaskAnswers(q, {})).toBe(false);

  const answers: Record<string, string> = Object.create(null);
  answers["constructor"] = "yes";
  answers["prototype"] = "custom proto value";
  answers["__proto__"] = "ok";
  expect(validTaskAnswers(q, answers)).toBe(true);

  let sentPayload: Record<string, string> | null = null;
  const h = mockHost({
    replyTaskQuestion: (async (
      _pid: string,
      _gen: string,
      payload: { answers: Record<string, string> },
      commandId: string,
    ) => {
      sentPayload = payload.answers;
      return {
        commandId,
        method: "task.question.reply",
        submissionUnknown: false,
        admissionState: "accepted",
        target: { taskId: q.taskId, runId: q.runId, questionId: q.questionId },
        receipt: {
          accepted: true,
          taskId: q.taskId,
          runId: q.runId,
          messageId: "m-p25",
          channelSequence: 2,
        },
      };
    }) as unknown as ShellHostAdapter["replyTaskQuestion"],
  });

  const res = await replyTaskQuestion(h, q, answers);
  expect(res.status).toBe("accepted");
  expect(sentPayload).not.toBeNull();
  expect(Object.hasOwn(sentPayload!, "constructor")).toBe(true);
  expect(Object.hasOwn(sentPayload!, "prototype")).toBe(true);
  expect(Object.hasOwn(sentPayload!, "__proto__")).toBe(true);
  expect(sentPayload!["constructor"]).toBe("yes");
  expect(sentPayload!["prototype"]).toBe("custom proto value");
  expect(sentPayload!["__proto__"]).toBe("ok");
});

test("[P2-6] English locale emits zero Chinese text for run reasons, summary labels, and schedule warnings", async () => {
  const hasCjk = (s: string) => /[\u4e00-\u9fff]/.test(s);
  expect(hasCjk(taskRunReason("approvalExpired", "en"))).toBe(false);
  expect(hasCjk(taskRunReason("serverRestarted", "en"))).toBe(false);
  const summary = taskRunSummary(
    sampleTask,
    { ...sampleRun, reason: "approvalExpired", workers: [{ threadId: "w1", settled: true, status: "completed" }] },
    [],
    "en",
  );
  expect(hasCjk(summary.reason)).toBe(false);
  expect(hasCjk(summary.participants[0].label)).toBe(false);

  const h = mockHost({
    workbenchRead: (async () => ({
      coreNow: 1776750000,
      from: 1776750000,
      schedule: buildScheduleV2FromForm({
        ...formValuesFromTask(sampleTask),
        frequency: "daily",
        localTime: "09:30",
        timeZone: "UTC",
      }),
      timeZone: "UTC",
      occurrences: [{ at: 1776760000, localTime: "2026-04-21T08:26:40Z" }],
      warnings: ["dstGapSkipped"],
    })) as ShellHostAdapter["workbenchRead"],
  });
  const preview = await previewTaskSchedule(
    h,
    { projectId: "p" },
    buildScheduleV2FromForm({
      ...formValuesFromTask(sampleTask),
      frequency: "daily",
      localTime: "09:30",
      timeZone: "UTC",
    }),
    3,
    undefined,
    "en",
  );
  expect(preview.warningText.every((w) => !hasCjk(w))).toBe(true);
  expect(preview.warningText.every((w) => !w.includes("dstGapSkipped"))).toBe(true);

  // [R2 P2-6] 普通 4 月纽约 09:30 夹具不含伪 dstGapSkipped；真实跨 2026-03-08 02:30 DST 缺口夹具产出 dstGapSkipped 并校验偏移跃迁
  const fx = createTasksParityFixture();
  expect(fx.draftView.preview?.warnings).toEqual([]);
  const aprilPreview = await fx.host.workbenchRead!<{ warnings: string[] }>("manage.read", {
    operation: "taskSchedulePreview",
    projectId: "proj-core",
    schedule: fx.weeklyTaskFull.scheduleV2,
    count: 3,
  });
  expect(aprilPreview.warnings).toEqual([]);
  const dstPreview = await fx.host.workbenchRead!<{
    warnings: string[];
    occurrences: Array<{ at: number; localTime: string }>;
  }>("manage.read", {
    operation: "taskSchedulePreview",
    projectId: "proj-core",
    schedule: {
      version: 1,
      rule: {
        kind: "calendar",
        frequency: "daily",
        interval: 1,
        localTime: "02:30",
        timeZone: "America/New_York",
        anchorDate: "2026-03-07",
      },
      misfire: { kind: "coalesce" },
      overlap: "skip",
    },
    count: 3,
  });
  expect(dstPreview.warnings).toEqual(["dstGapSkipped"]);
  expect(dstPreview.occurrences.some((o) => o.localTime.startsWith("2026-03-08"))).toBe(false);
  expect(dstPreview.occurrences[0]?.localTime).toBe("2026-03-07T02:30:00-05:00");
  expect(dstPreview.occurrences[1]?.localTime).toBe("2026-03-09T02:30:00-04:00");
});

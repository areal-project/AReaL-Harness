import type {
  RemoteTaskQuestionReadResult,
  WorkbenchCatalogTask,
  WorkbenchManagedChannelMessage,
  WorkbenchManagedTask,
  WorkbenchManagedTaskRun,
  WorkbenchManagedTaskRunsResult,
  WorkbenchManagedTaskScheduleContextResult,
  WorkbenchManagedTaskSchedulePreviewResult,
  WorkbenchTasksReadResult,
} from "../../../gui/packages/client/generated/host-protocol";
import type { TaskChannelResponse } from "../../../gui/packages/workbench/client/desktop-contract/generated/management-tasks-protocol";
import { sessionActions } from "../../features/chat/actions";
import type { ShellHostAdapter } from "../../features/chat/types";
import type { NativeTaskProjectRef, TaskDraftView } from "../../features/tasks";

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

const BASE_TS = 1_776_750_000; // 2026-04-21T05:40:00Z
const FUTURE_EXPIRES_AT = Math.max(BASE_TS + 3600, Math.floor(Date.now() / 1000) + 7200);

export type TasksParityFixtureOptions = {
  empty?: boolean;
  readOnly?: boolean;
  canStopTaskRun?: boolean;
  canAnswer?: boolean;
  canSend?: boolean;
};

export function createTasksParityFixture(options: TasksParityFixtureOptions = {}) {
  const sourceId = "src-tasks-s4";
  const connectionId = "conn-tasks-s4";
  const projectCore: NativeTaskProjectRef = {
    projectId: "proj-core",
    name: "AReaL Core",
    scheduleActivationSuppressed: false,
    alias: { sourceId, projectId: "proj-core" },
  };
  const projectPaused: NativeTaskProjectRef = {
    projectId: "proj-docs",
    name: "Docs Pipeline",
    scheduleActivationSuppressed: true,
    alias: { sourceId, projectId: "proj-docs" },
  };
  const projects: NativeTaskProjectRef[] = options.empty
    ? [projectCore]
    : [projectCore, projectPaused];

  const weeklyScheduleV2: NonNullable<WorkbenchManagedTask["scheduleV2"]> = {
    version: 1,
    rule: {
      kind: "calendar",
      frequency: "weekly",
      interval: 1,
      weekdays: [1, 3, 5],
      localTime: "09:30",
      timeZone: "America/New_York",
      anchorDate: "2026-04-20",
    },
    misfire: { kind: "skip", maxLatenessSeconds: 900 },
    overlap: "skip",
  };

  const intervalScheduleV2: NonNullable<WorkbenchManagedTask["scheduleV2"]> = {
    version: 1,
    rule: {
      kind: "interval",
      anchorAt: BASE_TS - 7200,
      intervalSeconds: 7200,
    },
    misfire: { kind: "coalesce" },
    overlap: "skip",
  };

  const monthlyScheduleV2: NonNullable<WorkbenchManagedTask["scheduleV2"]> = {
    version: 1,
    rule: {
      kind: "calendar",
      frequency: "monthly",
      interval: 1,
      monthDays: [15, "last"],
      localTime: "18:00",
      timeZone: "UTC",
      anchorDate: "2026-04-15",
    },
    misfire: { kind: "coalesce" },
    overlap: "skip",
  };

  const onceScheduleV2: NonNullable<WorkbenchManagedTask["scheduleV2"]> = {
    version: 1,
    rule: {
      kind: "once",
      at: BASE_TS - 86400,
    },
    misfire: { kind: "coalesce" },
    overlap: "skip",
  };

  const weeklyRunsPage1: WorkbenchManagedTaskRun[] = [
    {
      id: "run-weekly-3",
      status: "waitingForInput",
      scheduledAt: BASE_TS - 1800,
      startedAt: BASE_TS - 1795,
      completedAt: null,
      threadId: "thread-task-weekly",
      goalId: "goal-weekly-3",
      trigger: "schedule",
      reason: "approvalExpired",
      waitRequested: true,
      usage: {
        inputTokens: 12800,
        cachedInputTokens: 4200,
        outputTokens: 5620,
        tokensUsed: 18420,
        reservedTokens: 2048,
        unknownRequests: 1,
        timeUsedSeconds: 142,
        turnsStarted: 4,
        accountingComplete: false,
      },
      workers: [
        {
          status: "completed",
          settled: true,
          threadId: "thread-worker-lint",
          turnId: "turn-worker-lint-1",
          executionId: "exec-lint-1",
        },
        {
          status: "running",
          settled: false,
          threadId: "thread-worker-bench",
          turnId: "turn-worker-bench-2",
          executionId: "exec-bench-2",
        },
      ],
    },
    {
      id: "run-weekly-2",
      status: "blocked",
      scheduledAt: BASE_TS - 86400,
      startedAt: BASE_TS - 86390,
      completedAt: BASE_TS - 86010,
      threadId: "thread-task-weekly",
      goalId: "goal-weekly-2",
      trigger: "manual",
      reason: "serverRestarted",
      waitRequested: false,
      usage: {
        inputTokens: 6400,
        cachedInputTokens: 1200,
        outputTokens: 2100,
        tokensUsed: 8500,
        reservedTokens: 0,
        unknownRequests: 0,
        timeUsedSeconds: 88,
        turnsStarted: 2,
        accountingComplete: true,
      },
      workers: [],
    },
  ];

  const weeklyRunsPage2: WorkbenchManagedTaskRun[] = [
    {
      id: "run-weekly-1",
      status: "completed",
      scheduledAt: BASE_TS - 172800,
      startedAt: BASE_TS - 172795,
      completedAt: BASE_TS - 172420,
      threadId: "thread-task-weekly",
      goalId: "goal-weekly-1",
      trigger: "schedule",
      reason: null,
      waitRequested: false,
      usage: {
        inputTokens: 9100,
        cachedInputTokens: 3000,
        outputTokens: 3150,
        tokensUsed: 12250,
        reservedTokens: 0,
        unknownRequests: 0,
        timeUsedSeconds: 115,
        turnsStarted: 3,
        accountingComplete: true,
      },
      workers: [],
    },
  ];

  const weeklyTaskFull: WorkbenchManagedTask = {
    id: "task-weekly-audit",
    revision: 7,
    channelSequence: 3,
    owner: "project:proj-core",
    mode: "scheduled",
    interactionMode: "asynchronous",
    delivery: "thread",
    objective:
      "Audit open pull requests, summarize CI regressions, and verify release readiness before standup.",
    paused: false,
    cancelled: false,
    nextRunAt: BASE_TS + 14400,
    threadId: "thread-task-weekly",
    sourceThreadId: null,
    scheduleV2: weeklyScheduleV2,
    schedule: { at: BASE_TS + 14400, intervalSeconds: 86400, timeZone: "America/New_York" },
    model: { providerId: "openai", modelId: "gpt-5.4" },
    parameters: { reasoningEffort: "high" },
    runs: [weeklyRunsPage1[1], weeklyRunsPage1[0]],
    runCount: 3,
    archivedRunCount: 0,
    runsComplete: false,
    skippedRuns: 1,
    pendingQuestions: 1,
    lastSkippedAt: BASE_TS - 259200,
    lastTriggerDecision: {
      sequence: 9,
      decidedAt: BASE_TS - 1800,
      planRevision: 7,
      originalScheduledAt: BASE_TS - 1800,
      dueThrough: BASE_TS - 1800,
      dueCount: 1,
      nextRunAt: BASE_TS + 14400,
      outcome: { kind: "admitted", runId: "run-weekly-3" },
    },
  };

  const intervalTaskFull: WorkbenchManagedTask = {
    id: "task-ci-watch",
    revision: 3,
    channelSequence: 1,
    owner: "project:proj-core",
    mode: "scheduled",
    interactionMode: "asynchronous",
    delivery: "newThread",
    objective: "Monitor nightly benchmark regressions across core host and client packages.",
    paused: false,
    cancelled: false,
    nextRunAt: BASE_TS + 5400,
    threadId: null,
    sourceThreadId: null,
    scheduleV2: intervalScheduleV2,
    schedule: { at: BASE_TS + 5400, intervalSeconds: 7200, timeZone: "UTC" },
    model: { providerId: "anthropic", modelId: "claude-sonnet-4" },
    parameters: { reasoningEffort: "medium" },
    runs: [
      {
        id: "run-ci-1",
        status: "completed",
        scheduledAt: BASE_TS - 3600,
        startedAt: BASE_TS - 3598,
        completedAt: BASE_TS - 3480,
        threadId: "thread-ci-run-1",
        goalId: "goal-ci-1",
        trigger: "schedule",
        reason: null,
        waitRequested: false,
        usage: {
          inputTokens: 4200,
          cachedInputTokens: 900,
          outputTokens: 1120,
          tokensUsed: 5320,
          reservedTokens: 0,
          unknownRequests: 0,
          timeUsedSeconds: 46,
          turnsStarted: 2,
          accountingComplete: true,
        },
        workers: [],
      },
    ],
    runCount: 1,
    archivedRunCount: 0,
    runsComplete: true,
    skippedRuns: 0,
    pendingQuestions: 0,
  };

  const pausedTaskFull: WorkbenchManagedTask = {
    id: "task-monthly-docs",
    revision: 4,
    channelSequence: 0,
    owner: "project:proj-docs",
    mode: "scheduled",
    interactionMode: "asynchronous",
    delivery: "newThread",
    objective: "Check English and Chinese documentation parity and flag stale API references.",
    paused: true,
    cancelled: false,
    nextRunAt: BASE_TS + 432000,
    threadId: null,
    sourceThreadId: null,
    scheduleV2: monthlyScheduleV2,
    schedule: null,
    model: null,
    parameters: null,
    runs: [
      {
        id: "run-docs-1",
        status: "blocked",
        scheduledAt: BASE_TS - 43200,
        startedAt: BASE_TS - 43195,
        completedAt: BASE_TS - 43120,
        threadId: "thread-docs-1",
        goalId: "goal-docs-1",
        trigger: "schedule",
        reason: "hostUnavailable",
        waitRequested: false,
        usage: {
          inputTokens: 1800,
          cachedInputTokens: 0,
          outputTokens: 640,
          tokensUsed: 2440,
          reservedTokens: 0,
          unknownRequests: 0,
          timeUsedSeconds: 24,
          turnsStarted: 1,
          accountingComplete: true,
        },
        workers: [],
      },
    ],
    runCount: 1,
    archivedRunCount: 0,
    runsComplete: true,
    skippedRuns: 0,
    pendingQuestions: 0,
  };

  const finishedTaskFull: WorkbenchManagedTask = {
    id: "task-release-cut",
    revision: 5,
    channelSequence: 0,
    owner: "project:proj-core",
    mode: "scheduled",
    interactionMode: "asynchronous",
    delivery: "newThread",
    objective: "Prepare beta release notes and verify package changelog entries.",
    paused: false,
    cancelled: true,
    nextRunAt: null,
    threadId: null,
    sourceThreadId: null,
    scheduleV2: onceScheduleV2,
    schedule: null,
    model: { providerId: "openai", modelId: "gpt-5.4" },
    parameters: { reasoningEffort: "low" },
    runs: [
      {
        id: "run-release-1",
        status: "completed",
        scheduledAt: BASE_TS - 86400,
        startedAt: BASE_TS - 86390,
        completedAt: BASE_TS - 86200,
        threadId: "thread-release-1",
        goalId: "goal-release-1",
        trigger: "schedule",
        reason: null,
        waitRequested: false,
        usage: {
          inputTokens: 3200,
          cachedInputTokens: 600,
          outputTokens: 980,
          tokensUsed: 4180,
          reservedTokens: 0,
          unknownRequests: 0,
          timeUsedSeconds: 39,
          turnsStarted: 2,
          accountingComplete: true,
        },
        workers: [],
      },
    ],
    runCount: 1,
    archivedRunCount: 0,
    runsComplete: true,
    skippedRuns: 0,
    pendingQuestions: 0,
  };

  const fullById = new Map<string, WorkbenchManagedTask>([
    [weeklyTaskFull.id, weeklyTaskFull],
    [intervalTaskFull.id, intervalTaskFull],
    [pausedTaskFull.id, pausedTaskFull],
    [finishedTaskFull.id, finishedTaskFull],
  ]);

  const coreCatalogRowsPage1: WorkbenchCatalogTask[] = [
    {
      id: weeklyTaskFull.id,
      revision: weeklyTaskFull.revision,
      channelSequence: weeklyTaskFull.channelSequence,
      mode: "scheduled",
      delivery: "thread",
      objectivePreview: weeklyTaskFull.objective,
      objectiveTruncated: false,
      paused: false,
      cancelled: false,
      enabled: true,
      nextRunAt: weeklyTaskFull.nextRunAt,
      threadId: weeklyTaskFull.threadId,
      sourceThreadId: null,
      scheduleV2: weeklyScheduleV2,
      schedule: weeklyTaskFull.schedule,
      skippedRuns: 1,
      runCount: 3,
      hasUnsettledWork: true,
      pendingQuestions: 1,
      pendingQuestionExpiresAt: FUTURE_EXPIRES_AT,
      lastSkippedAt: weeklyTaskFull.lastSkippedAt,
      lastTriggerDecision: weeklyTaskFull.lastTriggerDecision,
      activeRun: {
        id: "run-weekly-3",
        status: "waitingForInput",
        reasonPreview: "approvalExpired",
        reasonTruncated: false,
        scheduledAt: BASE_TS - 1800,
        startedAt: BASE_TS - 1795,
        completedAt: null,
        threadId: "thread-task-weekly",
      },
      latestRun: {
        id: "run-weekly-3",
        status: "waitingForInput",
        reasonPreview: "approvalExpired",
        reasonTruncated: false,
        scheduledAt: BASE_TS - 1800,
        startedAt: BASE_TS - 1795,
        completedAt: null,
        threadId: "thread-task-weekly",
      },
      projectId: "proj-core",
      executionProjectId: "proj-core",
      projectName: "AReaL Core",
      scope: "project",
    },
    {
      id: intervalTaskFull.id,
      revision: intervalTaskFull.revision,
      channelSequence: intervalTaskFull.channelSequence,
      mode: "scheduled",
      delivery: "newThread",
      objectivePreview: intervalTaskFull.objective,
      objectiveTruncated: false,
      paused: false,
      cancelled: false,
      enabled: true,
      nextRunAt: intervalTaskFull.nextRunAt,
      threadId: null,
      sourceThreadId: null,
      scheduleV2: intervalScheduleV2,
      schedule: intervalTaskFull.schedule,
      skippedRuns: 0,
      runCount: 1,
      hasUnsettledWork: false,
      pendingQuestions: 0,
      pendingQuestionExpiresAt: null,
      lastSkippedAt: null,
      lastTriggerDecision: null,
      activeRun: null,
      latestRun: {
        id: "run-ci-1",
        status: "completed",
        reasonPreview: null,
        reasonTruncated: false,
        scheduledAt: BASE_TS - 3600,
        startedAt: BASE_TS - 3598,
        completedAt: BASE_TS - 3480,
        threadId: "thread-ci-run-1",
      },
      projectId: "proj-core",
      executionProjectId: "proj-core",
      projectName: "AReaL Core",
      scope: "project",
    },
  ];

  const coreCatalogRowExtra: WorkbenchCatalogTask = {
    id: finishedTaskFull.id,
    revision: finishedTaskFull.revision,
    channelSequence: finishedTaskFull.channelSequence,
    mode: "scheduled",
    delivery: "newThread",
    objectivePreview: finishedTaskFull.objective,
    objectiveTruncated: false,
    paused: false,
    cancelled: true,
    enabled: false,
    nextRunAt: null,
    threadId: null,
    sourceThreadId: null,
    scheduleV2: onceScheduleV2,
    schedule: null,
    skippedRuns: 0,
    runCount: 1,
    hasUnsettledWork: false,
    pendingQuestions: 0,
    pendingQuestionExpiresAt: null,
    lastSkippedAt: null,
    lastTriggerDecision: null,
    activeRun: null,
    latestRun: {
      id: "run-release-1",
      status: "completed",
      reasonPreview: null,
      reasonTruncated: false,
      scheduledAt: BASE_TS - 86400,
      startedAt: BASE_TS - 86390,
      completedAt: BASE_TS - 86200,
      threadId: "thread-release-1",
    },
    projectId: "proj-core",
    executionProjectId: "proj-core",
    projectName: "AReaL Core",
    scope: "project",
  };

  const docsCatalogRows: WorkbenchCatalogTask[] = [
    {
      id: pausedTaskFull.id,
      revision: pausedTaskFull.revision,
      channelSequence: pausedTaskFull.channelSequence,
      mode: "scheduled",
      delivery: "newThread",
      objectivePreview: pausedTaskFull.objective,
      objectiveTruncated: false,
      paused: true,
      cancelled: false,
      enabled: false,
      nextRunAt: pausedTaskFull.nextRunAt,
      threadId: null,
      sourceThreadId: null,
      scheduleV2: monthlyScheduleV2,
      schedule: null,
      skippedRuns: 0,
      runCount: 1,
      hasUnsettledWork: false,
      pendingQuestions: 0,
      pendingQuestionExpiresAt: null,
      lastSkippedAt: null,
      lastTriggerDecision: null,
      activeRun: null,
      latestRun: {
        id: "run-docs-1",
        status: "blocked",
        reasonPreview: "hostUnavailable",
        reasonTruncated: false,
        scheduledAt: BASE_TS - 43200,
        startedAt: BASE_TS - 43195,
        completedAt: BASE_TS - 43120,
        threadId: "thread-docs-1",
      },
      projectId: "proj-docs",
      executionProjectId: "proj-docs",
      projectName: "Docs Pipeline",
      scope: "project",
    },
  ];

  const weeklyChannelMessages: WorkbenchManagedChannelMessage[] = [
    {
      id: "msg-report-1",
      sequence: 1,
      runId: "run-weekly-3",
      author: "agent",
      kind: "report",
      status: "delivered",
      createdAt: BASE_TS - 1700,
      questions: [],
      required: false,
      text: "Scanned 6 open PRs. 2 regressions isolated in host scheduler retries; awaiting target branch choice.",
    },
    {
      id: "msg-worker-1",
      sequence: 2,
      runId: "run-weekly-3",
      author: "worker:thread-worker-lint",
      kind: "workerReport",
      status: "delivered",
      createdAt: BASE_TS - 1650,
      questions: [],
      required: false,
      text: "Lint and typecheck clean across 14 changed modules.",
    },
    {
      id: "q-weekly-1",
      sequence: 3,
      runId: "run-weekly-3",
      author: "agent",
      kind: "question",
      status: "pending",
      createdAt: BASE_TS - 1600,
      expiresAt: FUTURE_EXPIRES_AT,
      questions: [
        {
          id: "target_branch",
          title: "Which release branch should receive the automated summary comment?",
          options: ["release/0.9-beta", "main"],
          allowFreeText: true,
        },
        {
          id: "notify_note",
          title: "Optional note to include at the top of the report",
          options: [],
          allowFreeText: true,
        },
      ],
      required: true,
      text: "Confirm the release branch before posting the summary.",
    },
  ];

  const weeklyQuestionRead: RemoteTaskQuestionReadResult = {
    projectId: "proj-core",
    serviceGeneration: "gen-core-1",
    taskId: weeklyTaskFull.id,
    runId: "run-weekly-3",
    questionId: "q-weekly-1",
    kind: "asyncQuestion",
    taskPaused: false,
    taskCancelled: false,
    runStatus: "waitingForInput",
    status: "pending",
    expiresAt: FUTURE_EXPIRES_AT,
    complete: true,
    questions: [
      {
        id: "target_branch",
        title: "Which release branch should receive the automated summary comment?",
        options: ["release/0.9-beta", "main"],
        allowFreeText: true,
      },
      {
        id: "notify_note",
        title: "Optional note to include at the top of the report",
        options: [],
        allowFreeText: true,
      },
    ],
  };

  const scheduleContextResult: WorkbenchManagedTaskScheduleContextResult = {
    coreNow: BASE_TS,
    timeZone: "America/New_York",
    localDate: "2026-04-21",
    localTime: "01:40:00",
  };

  // 与 Core schedule.rs 一致的 RFC3339 预览时间，at 严格等于对应本地时间解析后的 UTC 秒数
  const previewOccurrences = [
    { at: 1_776_864_600, localTime: "2026-04-22T09:30:00-04:00" },
    { at: 1_777_037_400, localTime: "2026-04-24T09:30:00-04:00" },
    { at: 1_777_296_600, localTime: "2026-04-27T09:30:00-04:00" },
  ];

  const schedulePreviewResult: WorkbenchManagedTaskSchedulePreviewResult = {
    coreNow: BASE_TS,
    from: BASE_TS,
    schedule: weeklyScheduleV2,
    timeZone: "America/New_York",
    occurrences: previewOccurrences,
    // 4 月纽约 09:30 不跨夏令时缺口，绝不伪造 dstGapSkipped
    warnings: [],
  };

  // 真实跨夏令时跳变缺口（America/New_York 2026-03-08 02:30 不存在，-05:00 -> -04:00）
  const dstGapScheduleV2: NonNullable<WorkbenchManagedTask["scheduleV2"]> = {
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
  };

  const dstGapSchedulePreviewResult: WorkbenchManagedTaskSchedulePreviewResult = {
    coreNow: 1_772_850_000,
    from: 1_772_850_000,
    schedule: dstGapScheduleV2,
    timeZone: "America/New_York",
    occurrences: [
      { at: 1_772_868_600, localTime: "2026-03-07T02:30:00-05:00" },
      { at: 1_773_037_800, localTime: "2026-03-09T02:30:00-04:00" },
      { at: 1_773_124_200, localTime: "2026-03-10T02:30:00-04:00" },
    ],
    warnings: ["dstGapSkipped"],
  };

  const draftPreviewSchedule: NonNullable<TaskDraftView["proposal"]>["scheduleV2"] = {
    version: 1,
    rule: {
      kind: "calendar",
      frequency: "weekly",
      interval: 1,
      weekdays: [1, 3, 5],
      localTime: "09:30",
      timeZone: "America/New_York",
    },
    misfire: { kind: "coalesce" },
    overlap: "skip",
  };

  const draftSchedulePreviewResult: WorkbenchManagedTaskSchedulePreviewResult = {
    coreNow: BASE_TS,
    from: BASE_TS,
    schedule: {
      ...weeklyScheduleV2,
      misfire: { kind: "coalesce" },
    },
    timeZone: "America/New_York",
    occurrences: previewOccurrences,
    warnings: [],
  };

  const draftView: TaskDraftView = {
    threadId: "thread-draft-s4",
    turnId: "turn-draft-1",
    running: false,
    messages: [
      {
        id: "dm-1",
        role: "user",
        text: "Every Monday, Wednesday, and Friday at 09:30 New York time, summarize open PR regressions and CI failures.",
      },
      {
        id: "dm-2",
        role: "assistant",
        text: "I prepared a weekly schedule for Mon/Wed/Fri at 09:30 America/New_York with overlap protection. Review the proposal below and confirm to create the task.",
      },
    ],
    proposal: {
      objective:
        "Summarize open pull request regressions and overnight CI failures with actionable next steps.",
      scheduleV2: draftPreviewSchedule,
    },
    digest: "sha256:draft-proposal-digest-01",
    timeZone: "America/New_York",
    error: "",
    preview: draftSchedulePreviewResult,
    thread: {
      id: "thread-draft-s4",
      cwd: "/workspace/areal-core",
      turns: [],
    } as unknown as TaskDraftView["thread"],
  };

  const watchedListeners = new Set<(event: unknown) => void>();

  const projectModelsResponse = {
    models: [
      {
        providerId: "openai",
        providerName: "OpenAI",
        modelId: "gpt-5.4",
        displayName: "GPT-5.4",
        available: true,
        reasoningEffortOptions: ["low", "medium", "high", "max"],
      },
      {
        providerId: "anthropic",
        providerName: "Anthropic",
        modelId: "claude-sonnet-4",
        displayName: "Claude Sonnet 4",
        available: true,
        reasoningEffortOptions: ["low", "medium", "high"],
      },
    ],
    lastAcceptedModel: {
      model: { providerId: "openai", modelId: "gpt-5.4" },
      reasoningEffort: "high",
    },
  };

  const taskChannelResponse: TaskChannelResponse = {
    taskId: weeklyTaskFull.id,
    channelSequence: 3,
    data: weeklyChannelMessages,
    hasMore: false,
    nextSequence: 3,
  };

  const taskRunsResponsePage1: WorkbenchManagedTaskRunsResult = {
    data: weeklyRunsPage1,
    hasMore: true,
    nextCursor: "cursor-run-2",
    runCount: 3,
  };

  const taskRunsResponsePage2: WorkbenchManagedTaskRunsResult = {
    data: weeklyRunsPage2,
    hasMore: false,
    nextCursor: null,
    runCount: 3,
  };

  const host: ShellHostAdapter = {
    authority: () => ({
      capabilities: {
        canManage: !options.readOnly,
        canSend: options.canSend ?? !options.readOnly,
        canStopTaskRun: options.canStopTaskRun ?? !options.readOnly,
        canAnswerTask: options.canAnswer ?? !options.readOnly,
        hostRestartRequired: false,
        scopedSettingsCapabilities: false,
        writeMethods: ["manage.command", "desktop.command", "task.question.reply"],
      },
    }),
    connectionIdentity: () => ({
      connectionId,
      generation: "gw-tasks-s4",
      principal: "local-desktop",
    }),
    workbenchRead: async <T,>(method: string, params: Record<string, unknown>): Promise<T> => {
      if (method === "tasks.read") {
        const pid = String(params.projectId ?? "");
        const limit = typeof params.limit === "number" ? params.limit : 50;
        if (options.empty) {
          const res: WorkbenchTasksReadResult = {
            data: [],
            errors: [],
            owners: [
              {
                projectId: "proj-core",
                executionProjectId: "proj-core",
                projectName: "AReaL Core",
                status: "ready",
                source: "live",
                coverage: { kind: "complete" },
              },
            ],
            hasMore: false,
            projectId: pid || "proj-core",
          };
          return res as unknown as T;
        }
        if (pid === "proj-docs") {
          const res: WorkbenchTasksReadResult = {
            data: docsCatalogRows,
            errors: [],
            owners: [
              {
                projectId: "proj-docs",
                executionProjectId: "proj-docs",
                projectName: "Docs Pipeline",
                status: "ready",
                source: "live",
                coverage: { kind: "complete" },
              },
            ],
            hasMore: false,
            projectId: "proj-docs",
          };
          return res as unknown as T;
        }
        const expanded = limit > 50;
        const rows = expanded
          ? [...coreCatalogRowsPage1, coreCatalogRowExtra]
          : [...coreCatalogRowsPage1, coreCatalogRowExtra];
        const res: WorkbenchTasksReadResult = {
          data: rows,
          errors: [],
          owners: [
            {
              projectId: "proj-core",
              executionProjectId: "proj-core",
              projectName: "AReaL Core",
              status: "ready",
              source: "live",
            },
          ],
          hasMore: !expanded,
          projectId: "proj-core",
        };
        return res as unknown as T;
      }

      if (method === "manage.read") {
        const op = String(params.operation ?? "");
        if (op === "task") {
          const found = fullById.get(String(params.taskId ?? "")) ?? weeklyTaskFull;
          return clone(found) as unknown as T;
        }
        if (op === "taskRuns") {
          const taskId = String(params.taskId ?? "");
          if (taskId && taskId !== weeklyTaskFull.id) {
            const other = fullById.get(taskId);
            const otherRuns = other?.runs ?? [];
            return clone({
              data: otherRuns,
              hasMore: false,
              nextCursor: null,
              runCount: other?.runCount ?? otherRuns.length,
            }) as unknown as T;
          }
          const cursor = params.cursor;
          if (cursor === "cursor-run-2") {
            return clone(taskRunsResponsePage2) as unknown as T;
          }
          return clone(taskRunsResponsePage1) as unknown as T;
        }
        if (op === "taskScheduleContext") {
          return clone(scheduleContextResult) as unknown as T;
        }
        if (op === "taskSchedulePreview") {
          const sched = params.schedule as { rule?: { localTime?: string; timeZone?: string } } | undefined;
          if (sched?.rule?.localTime === "02:30" && sched?.rule?.timeZone === "America/New_York") {
            return clone(dstGapSchedulePreviewResult) as unknown as T;
          }
          return clone(schedulePreviewResult) as unknown as T;
        }
      }

      if (method === "project.models" || method === "project.models.page") {
        return clone(projectModelsResponse) as unknown as T;
      }

      if (method === "desktop.command") {
        if (params.command === "connect") {
          const req = (params.request ?? {}) as Record<string, unknown>;
          return {
            projectId: String(req.projectId ?? "proj-docs"),
            state: "ready",
          } as unknown as T;
        }
        if (params.command === "projectless") {
          const req = (params.request ?? {}) as Record<string, unknown>;
          if (req.operation === "catalog") {
            return clone(projectModelsResponse) as unknown as T;
          }
          if (req.operation === "prepare") {
            return {
              projectId: "proj-independent-prepared",
              cwd: "/workspace/scratch/independent-draft",
            } as unknown as T;
          }
        }
        const req = (params.request ?? {}) as Record<string, unknown>;
        const op = String(req.operation ?? "");
        if (op === "taskChannel") {
          return clone(taskChannelResponse) as unknown as T;
        }
        if (op === "taskDraftStart") {
          return {
            threadId: draftView.threadId,
            requestId: String(req.draftId ?? "draft-req-1"),
          } as unknown as T;
        }
        if (op === "taskDraftSend") {
          return {
            threadId: draftView.threadId,
            turnId: "turn-draft-1",
          } as unknown as T;
        }
        if (op === "taskDraftRead") {
          return clone(draftView) as unknown as T;
        }
        if (op === "taskDraftConfirm") {
          return clone(weeklyTaskFull) as unknown as T;
        }
        if (op === "taskDraftHistory") {
          return {
            threadId: draftView.threadId,
            timeZone: draftView.timeZone,
            messages: draftView.messages,
          } as unknown as T;
        }
      }

      if (method === "task.question.read") {
        return clone(weeklyQuestionRead) as unknown as T;
      }

      throw new Error(`Unexpected fixture workbenchRead: ${method}`);
    },
    workbenchWrite: async <T,>(
      method: string,
      params: Record<string, unknown>,
      options?: { commandId?: string },
    ): Promise<T> => {
      const commandId = options?.commandId ?? String(params.requestId ?? "cmd-fixture-1");
      if (method === "manage.command") {
        const op = String(params.operation ?? "");
        const targetTask = fullById.get(String(params.taskId ?? "")) ?? weeklyTaskFull;
        if (op === "taskCreate") {
          return {
            commandId,
            method: "manage.command",
            admissionState: "accepted",
            submissionUnknown: false,
            receipt: { ...clone(weeklyTaskFull), id: "task-created-1", revision: 1 },
          } as unknown as T;
        }
        if (op === "taskRunNow") {
          return {
            commandId,
            method: "manage.command",
            admissionState: "accepted",
            submissionUnknown: false,
            receipt: {
              accepted: true,
              taskId: targetTask.id,
              runId: "run-weekly-4",
              revision: targetTask.revision + 1,
            },
          } as unknown as T;
        }
        return {
          commandId,
          method: "manage.command",
          admissionState: "accepted",
          submissionUnknown: false,
          receipt: {
            ...clone(targetTask),
            revision: targetTask.revision + 1,
          },
        } as unknown as T;
      }
      throw new Error(`Unexpected fixture workbenchWrite: ${method}`);
    },
    composerModels: async (projectId: string) => ({
      projectId,
      gatewayGeneration: "gw-tasks-s4",
      grantRevision: 1,
      ...clone(projectModelsResponse),
    }),
    readWorkbenchCommandReceipt: async () => ({
      status: "accepted" as const,
      receipt: { ...clone(weeklyTaskFull), revision: weeklyTaskFull.revision + 1 },
    }),
    resolveTaskRunThread: async (projectId: string, _taskId: string, _runId: string) => ({
      kind: "coreThread" as const,
      projectId,
      serviceGeneration: projectId === "proj-docs" ? "gen-docs-1" : "gen-core-1",
      threadId: "thread-task-weekly",
    }),
    readTaskQuestion: async () => clone(weeklyQuestionRead),
    replyTaskQuestion: async (
      _projectId: string,
      _serviceGeneration: string,
      payload: { taskId: string; runId: string; questionId: string },
      commandId: string,
    ) => ({
      commandId,
      method: "task.question.reply",
      admissionState: "accepted",
      submissionUnknown: false,
      target: {
        taskId: payload.taskId,
        runId: payload.runId,
        questionId: payload.questionId,
      },
      receipt: {
        accepted: true,
        taskId: payload.taskId,
        runId: payload.runId,
        messageId: "msg-reply-1",
        channelSequence: 4,
      },
    }),
    activateProject: async () => ({
      connectionId,
      serviceGeneration: "gen-docs-2",
    }),
    watchThread: async (projectId: string, threadId: string, serviceGeneration?: string) => ({
      identity: {
        connectionId,
        gatewayGeneration: "gw-tasks-s4",
        projectId,
        serviceGeneration: serviceGeneration ?? "gen-core-1",
        threadId,
        subscriptionId: `sub-${threadId}`,
        sequence: 1,
      },
      writable: false,
      access: { kind: "live" as const },
      snapshot: {
        thread: {
          id: threadId,
          title: "Scheduled PR Audit Stream",
          turns: [
            {
              id: "turn-s4-1",
              status: "completed",
              items: [
                {
                  id: "item-u1",
                  type: "userMessage",
                  content: [
                    {
                      type: "text",
                      text: "Run scheduled audit for open PRs and verify CI health before standup.",
                    },
                  ],
                },
                {
                  id: "item-a1",
                  type: "agentMessage",
                  text: "### Scheduled Audit Summary\n\n- **6 open PRs** inspected across `core/host` and `clients/nsh`\n- **2 flaky retries** isolated in `scheduler::misfire_window`\n- Worker `thread-worker-lint` completed with **0 warnings**\n\nWaiting on release branch confirmation before posting the summary comment.",
                },
              ],
            },
          ],
        },
        history: {
          view: "own",
          complete: false,
          nextCursor: "cursor-older-1",
        },
      },
    }),
    unwatchThread: async () => undefined,
    actions: (identity: Parameters<typeof sessionActions>[0]) =>
      sessionActions(
        identity,
        async <T,>(method: string): Promise<T> => {
          if (method === "session.history") {
            return {
              ...identity,
              view: "conversation",
              page: {
                snapshotId: "snap-older-1",
                complete: true,
                nextCursor: null,
                data: [],
              },
            } as unknown as T;
          }
          throw new Error(`Unexpected fixture action read: ${method}`);
        },
        async () => {
          throw new Error("Task conversation is read-only");
        },
      ),
    onWatchedSessionEvent: (_subscriptionId: string, listener: (event: unknown) => void) => {
      watchedListeners.add(listener);
      return () => {
        watchedListeners.delete(listener);
      };
    },
  } as unknown as ShellHostAdapter;

  return {
    host,
    projects,
    draftView,
    weeklyTaskFull,
    scheduleContextResult,
    schedulePreviewResult,
    taskRunsResponsePage1,
    taskChannelResponse,
    weeklyQuestionRead,
  };
}

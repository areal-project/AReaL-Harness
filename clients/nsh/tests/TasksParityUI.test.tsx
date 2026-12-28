import { expect, open, test } from "nsh/test";

function readStats(texts: string[]): Record<string, unknown> {
  const raw = texts.find((t) => t.startsWith('{"coreMaxLimit":'));
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

test("Slice 4 main workspace: 3 groups, retry recovery, Show more, search + clear, paused project resume", async () => {
  const app = await open("./visual/ProdTasksInteractionsApp.tsx", {
    platform: "macos",
    width: 1180,
    height: 1080,
    colorScheme: "light",
  });

  // Docs project fails once -> Retry button appears alongside Enabled/Finished groups & paused banner
  await app.waitFor("id:tasks.retry.proj-docs");
  await app.waitFor("id:tasks.group.enabled");
  await app.waitFor("id:tasks.group.finished");
  await app.waitFor("id:tasks.showMore.proj-core");
  await app.waitFor("id:tasks.projectPaused.proj-docs");

  // Retry recovers Docs project -> Paused group appears
  await app.press("id:tasks.retry.proj-docs");
  await app.waitFor("id:tasks.group.paused");
  await app.waitFor("id:tasks.row.task-monthly-docs");

  // Show more expands page window (> 50)
  await app.press("id:tasks.showMore.proj-core");
  await app.waitUntil(() => Number(readStats(app.texts()).coreMaxLimit ?? 0) > 50);

  // Search narrows rows; Clear button restores full list
  await app.type("id:tasks.search", "documentation parity");
  await app.waitUntil(() => app.texts().every((t) => !t.includes("Audit open pull requests")));
  await app.press("id:tasks.search.clear");
  await app.waitFor("id:tasks.row.task-weekly-audit");

  // Resume scheduling on paused project calls activateProject
  await app.press("id:tasks.resumeScheduling.proj-docs");
  await app.waitUntil(() => readStats(app.texts()).resumedDocs === true);
});

test("Slice 4 empty state: 6 built-in templates preview dialog -> Form and AI Draft prefill", async () => {
  const app = await open("./visual/ProdTasksEmptyApp.tsx", {
    platform: "macos",
    width: 1180,
    height: 980,
    colorScheme: "light",
  });

  await app.waitFor("id:tasks.empty");
  expect(app.count("id:tasks.empty.new")).toBe(0);
  for (let i = 0; i < 6; i++) {
    await app.waitFor(`id:tasks.template.${i}`);
  }

  // Template preview -> Open in form
  await app.press("id:tasks.template.0");
  await app.waitFor("id:tasks.template.dialog");
  await app.press("id:tasks.template.useForm");
  await app.waitFor("id:tasks.editor.dialog");
  await app.press("id:tasks.editor.cancel");

  // Template preview -> Refine with AI draft
  await app.press("id:tasks.template.1");
  await app.waitFor("id:tasks.template.dialog");
  await app.press("id:tasks.template.useDraft");
  await app.waitFor("id:tasks.draft.panel");
  await app.waitFor("id:tasks.draft.input");
});

test("Slice 4 TaskDraftPanel: send -> poll -> proposal confirm UNKNOWN lock -> Check receipt", async () => {
  const app = await open("./visual/ProdTasksInteractionsApp.tsx", {
    platform: "macos",
    width: 1180,
    height: 1080,
    colorScheme: "light",
  });

  await app.waitFor("id:tasks.draft.open");
  await app.press("id:tasks.draft.open");
  await app.waitFor("id:tasks.draft.panel");
  await app.type("id:tasks.draft.input", "Summarize open PRs every Mon/Wed/Fri at 09:30");
  await app.press("id:tasks.draft.send");

  // Polls running -> settled proposal with clean April 09:30 RFC3339 preview (no bogus DST warning)
  await app.waitFor("id:tasks.draft.proposal");
  await app.waitFor("id:tasks.draft.preview");
  expect(app.texts().some((t) => t.includes("2026-04-22T09:30:00-04:00"))).toBe(true);
  expect(app.texts().some((t) => t.includes("daylight saving"))).toBe(false);
  await app.waitFor("id:tasks.draft.confirm");

  // Confirm loses ack -> UNKNOWN lock (never double submits)
  await app.press("id:tasks.draft.confirm");
  await app.waitFor("id:tasks.draft.pendingLock");
  await app.waitFor("id:tasks.draft.checkPending");
  expect(readStats(app.texts()).draftConfirmCalls).toBe(1);

  // Check queries tasks.read/receipt -> confirms & unlocks without re-submitting
  await app.press("id:tasks.draft.checkPending");
  await app.waitUntil(() => readStats(app.texts()).draftReceiptChecks === 1);
  expect(readStats(app.texts()).draftConfirmCalls).toBe(1);
});

test("Slice 4 TaskEditorDialog: full detail load, unavailable bound model warning, live preview & no-op 0 RPC", async () => {
  const app = await open("./visual/ProdTasksInteractionsApp.tsx", {
    platform: "macos",
    width: 1180,
    height: 1080,
    colorScheme: "light",
  });

  await app.waitFor("id:tasks.row.task-weekly-audit");
  await app.press("id:tasks.row.task-weekly-audit.details");
  await app.waitFor("id:tasks.detail.edit");
  await app.press("id:tasks.detail.edit");

  await app.waitFor("id:tasks.editor.dialog");
  await app.waitFor("id:tasks.editor.modelUnavailable");
  await app.waitFor("id:tasks.editor.weekdays");
  await app.waitFor("id:tasks.editor.preview");
  await app.waitFor("id:tasks.editor.previewWarnings");
  expect(Number(readStats(app.texts()).previewCalls ?? 0)).toBeGreaterThan(0);

  // Unavailable bound model blocks save explicitly with ZERO RPC writes
  await app.press("id:tasks.editor.submit");
  await app.waitFor("id:tasks.editor.error");
  expect(readStats(app.texts()).writeCount).toBe(0);
  await app.press("id:tasks.editor.cancel");

  // Task with available bound model: no-op save closes cleanly with ZERO RPC writes
  const app2 = await open("./visual/ProdTasksInteractionsApp.tsx", {
    platform: "macos",
    width: 1180,
    height: 1080,
    colorScheme: "light",
  });
  await app2.waitFor("id:tasks.row.task-ci-watch");
  await app2.press("id:tasks.row.task-ci-watch.details");
  await app2.waitFor("id:tasks.detail.edit");
  await app2.press("id:tasks.detail.edit");
  await app2.waitFor("id:tasks.editor.dialog");
  await app2.press("id:tasks.editor.submit");
  await app2.waitUntil(() => app2.texts().every((t) => t !== "Save changes"));
  expect(readStats(app2.texts()).writeCount).toBe(0);
});

test("Slice 4 TaskDetailSheet: run pagination, GoalUsage no-fabricated-0, Stop UNKNOWN Check, ChannelQuestion UNKNOWN Check & Embedded Conversation", async () => {
  const app = await open("./visual/ProdTasksInteractionsApp.tsx", {
    platform: "macos",
    width: 1180,
    height: 1080,
    colorScheme: "light",
  });

  await app.waitFor("id:tasks.row.task-weekly-audit");
  await app.press("id:tasks.row.task-weekly-audit.details");
  await app.waitFor("id:tasks.detail.sheet");

  // GoalUsageCard expands & renders "Unknown" for omitted cachedInputTokens + incomplete warning
  await app.press("id:tasks.run.usageToggle.run-weekly-3");
  await app.waitFor("id:tasks.run.usageDetails.run-weekly-3");
  await app.waitFor("id:tasks.run.usageIncomplete.run-weekly-3");
  expect(app.texts().some((t) => t === "Unknown")).toBe(true);
  // Raw reason enum never leaks
  expect(app.texts().some((t) => t === "approvalExpired")).toBe(false);

  // RunParticipants renders both workers
  await app.waitFor("id:tasks.run.participants.run-weekly-3");
  await app.waitFor("id:tasks.run.worker.thread-worker-lint");
  await app.waitFor("id:tasks.run.worker.thread-worker-bench");

  // Run history pagination ("Show more runs") loads run-weekly-1
  await app.waitFor("id:tasks.detail.runs.more");
  await app.press("id:tasks.detail.runs.more");
  await app.waitFor("id:tasks.run.run-weekly-1");

  // Stop run loses ack -> UNKNOWN lock -> Check queries command.read
  await app.press("id:tasks.detail.stopRun");
  await app.waitFor("id:tasks.detail.actionPending");
  await app.waitFor("id:tasks.detail.actionCheck");
  expect(readStats(app.texts()).stopCalls).toBe(1);
  await app.press("id:tasks.detail.actionCheck");
  await app.waitUntil(() => readStats(app.texts()).stopChecked === 1);

  // Inline ChannelQuestionForm: option + free text -> lost ack -> UNKNOWN lock -> Check
  await app.waitFor("id:tasks.question.q-weekly-1");
  await app.press("id:tasks.question.opt.q-weekly-1.target_branch.release/0.9-beta");
  await app.type("id:tasks.question.input.q-weekly-1.notify_note", "Include benchmark table");
  await app.press("id:tasks.question.submit.q-weekly-1");
  await app.waitFor("id:tasks.question.pending.q-weekly-1");
  await app.waitFor("id:tasks.question.check.q-weekly-1");
  expect(readStats(app.texts()).replyCalls).toBe(1);
  await app.press("id:tasks.question.check.q-weekly-1");
  await app.waitUntil(() => readStats(app.texts()).replyChecked === 1);

  // Conversation tab: pinned summary + Load earlier + Open in Chat + single-watch disposal
  await app.press("id:tasks.detail.tab.conversation");
  await app.waitFor("id:tasks.conversation.panel");
  await app.waitFor("id:tasks.conversation.pinnedSummary");
  await app.waitFor("id:tasks.conversation.loadEarlier");
  await app.press("id:tasks.conversation.loadEarlier");
  await app.waitUntil(() => readStats(app.texts()).historyLoads === 1);
  await app.press("id:tasks.conversation.openInChat");
  await app.waitUntil(() => readStats(app.texts()).jumpedWeekly === true);

  await app.press("id:tasks.detail.tab.overview");
  await app.waitUntil(() => Number(readStats(app.texts()).unwatchCalls ?? 0) >= 1);
});

test("Slice 4 Embedded Conversation delivery=newThread: collapsible per-run playback & single-watch disposal", async () => {
  const app = await open("./visual/ProdTasksInteractionsApp.tsx", {
    platform: "macos",
    width: 1180,
    height: 1080,
    colorScheme: "light",
  });

  await app.waitFor("id:tasks.row.task-ci-watch");
  await app.press("id:tasks.row.task-ci-watch.details");
  await app.waitFor("id:tasks.detail.sheet");
  await app.press("id:tasks.detail.tab.conversation");
  await app.waitFor("id:tasks.conversation.runList");
  await app.waitFor("id:tasks.conversation.runToggle.run-ci-1");

  // Auto-expanded run watches thread-ci-run-1; collapsing disposes watch; re-expanding restores timeline
  await app.waitUntil(() => readStats(app.texts()).watchedCiRun === true);
  await app.waitFor("id:tasks.conversation.timeline");
  await app.press("id:tasks.conversation.runToggle.run-ci-1");
  await app.waitUntil(() => Number(readStats(app.texts()).unwatchCalls ?? 0) >= 1);
  await app.press("id:tasks.conversation.runToggle.run-ci-1");
  await app.waitFor("id:tasks.conversation.timeline");
});

test("Slice 4 permission gating: readOnly blocks Stop run and Question submit writes", async () => {
  const app = await open("./visual/ProdTasksReadOnlyApp.tsx", {
    platform: "macos",
    width: 1180,
    height: 1080,
    colorScheme: "light",
  });

  await app.waitFor("id:tasks.readonly.notice");
  await app.waitFor("id:tasks.row.task-weekly-audit");
  await app.press("id:tasks.row.task-weekly-audit.details");
  await app.waitFor("id:tasks.detail.sheet");
  await app.waitFor("id:tasks.question.q-weekly-1");
  let stopDisabled = false;
  try {
    await app.press("id:tasks.detail.stopRun");
  } catch (e) {
    stopDisabled = String(e).includes("disabled");
  }
  expect(stopDisabled).toBe(true);
  let submitDisabled = false;
  try {
    await app.press("id:tasks.question.submit.q-weekly-1");
  } catch (e) {
    submitDisabled = String(e).includes("disabled");
  }
  expect(submitDisabled).toBe(true);
  expect(readStats(app.texts()).stopCalls).toBe(0);
  expect(readStats(app.texts()).replyCalls).toBe(0);
});

test("Partial Host Tasks notice agrees with run controls and question choices", async () => {
  const app = await open("./PartialTasksProbe.tsx", { platform: "macos", width: 1180, height: 1080 });
  await app.waitFor("id:tasks.olderHost");
  await app.waitFor("id:tasks.row.task-weekly-audit.details");
  await app.press("id:tasks.row.task-weekly-audit.details");
  const option = "id:tasks.question.opt.q-weekly-1.target_branch.release/0.9-beta";
  await app.waitFor(option);
  expect(app.accessibility(option)?.disabled).toBe(true);
  expect(app.accessibility("id:tasks.detail.stopRun")?.disabled).toBe(true);
});

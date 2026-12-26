import { expect, open, test } from "nsh/test";

function readTrace(texts: string[]): Record<string, unknown> {
  const raw = texts.find((t) => t.startsWith('{"prepareCalls":'));
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

test("[P1-1] Independent draft with coexisting projects prepares scratch and targets prepared owner across Start/Send/Confirm", async () => {
  const app = await open("./visual/ProdTasksR1DraftCoexistApp.tsx", {
    platform: "macos",
    width: 1080,
    height: 900,
    colorScheme: "light",
  });

  await app.waitFor("id:tasks.draft.project");
  await app.press("id:tasks.draft.project");
  await app.press("Independent");

  await app.type("id:tasks.draft.input", "Run weekly independent audit");
  await app.press("id:tasks.draft.send");
  await app.waitFor("id:tasks.draft.confirm");
  await app.press("id:tasks.draft.confirm");
  await app.waitFor("id:tasks.draft.notice");

  const t = readTrace(app.texts());
  expect(t.prepareCalls).toBe(1);
  const frames = t.draftFrames as Array<{ op: string; projectId: string; cwd?: string }>;
  const startFrame = frames.find((f) => f.op === "taskDraftStart");
  const sendFrame = frames.find((f) => f.op === "taskDraftSend");
  const confirmFrame = frames.find((f) => f.op === "taskDraftConfirm");
  expect(startFrame).toEqual({
    op: "taskDraftStart",
    projectId: "proj-scratch-frozen",
    cwd: "/workspace/scratch/frozen-1",
  });
  expect(sendFrame?.projectId).toBe("proj-scratch-frozen");
  expect(confirmFrame?.projectId).toBe("proj-scratch-frozen");
  expect(frames.every((f) => f.projectId === "proj-scratch-frozen")).toBe(true);
});

test("[P1-1] Independent draft with zero projects prepares scratch and targets prepared owner", async () => {
  const app = await open("./visual/ProdTasksR1DraftEmptyApp.tsx", {
    platform: "macos",
    width: 1080,
    height: 900,
    colorScheme: "light",
  });

  await app.waitFor("id:tasks.draft.input");
  await app.type("id:tasks.draft.input", "Draft without any repository");
  await app.press("id:tasks.draft.send");
  await app.waitFor("id:tasks.draft.confirm");
  await app.press("id:tasks.draft.confirm");
  await app.waitFor("id:tasks.draft.notice");

  const t = readTrace(app.texts());
  expect(t.prepareCalls).toBe(1);
  const frames = t.draftFrames as Array<{ op: string; projectId: string }>;
  expect(frames.filter((f) => f.op === "taskDraftStart").length).toBe(1);
  expect(frames.every((f) => f.projectId === "proj-scratch-frozen")).toBe(true);
});

test("[P1-1] Independent draft prepare failure blocks writes and never falls back to ordinary project", async () => {
  const app = await open("./visual/ProdTasksR1DraftFailApp.tsx", {
    platform: "macos",
    width: 1080,
    height: 900,
    colorScheme: "light",
  });

  await app.waitFor("id:tasks.draft.project");
  await app.press("id:tasks.draft.project");
  await app.press("Independent");
  await app.type("id:tasks.draft.input", "Should fail on prepare");
  await app.press("id:tasks.draft.send");
  await app.waitFor("id:tasks.draft.error");

  const t = readTrace(app.texts());
  expect(t.prepareCalls).toBe(1);
  expect((t.draftFrames as unknown[]).length).toBe(0);
});

test("[R2 P1-4] Unresolved independent draft preserves prepare ID, owner/cwd, and Check lock across remount without re-preparing", async () => {
  const app = await open("./visual/ProdTasksR1DraftRemountApp.tsx", {
    platform: "macos",
    width: 1080,
    height: 900,
    colorScheme: "light",
  });

  // 1. Switch to Independent, prepare proj-scratch-distinct-1, send, confirm -> lost ack (UNKNOWN)
  await app.waitFor("id:tasks.draft.project");
  await app.press("id:tasks.draft.project");
  await app.press("Independent");
  await app.type("id:tasks.draft.input", "Create independent task with lost confirm ack");
  await app.press("id:tasks.draft.send");
  await app.waitFor("id:tasks.draft.confirm");
  await app.press("id:tasks.draft.confirm");
  await app.waitFor("id:tasks.draft.pendingLock");
  expect(readTrace(app.texts()).prepareCalls).toBe(1);

  // 2. Unmount and mount a brand new TaskDraftPanel instance on the same Host
  await app.press("id:probe.remount");
  await app.waitFor("id:tasks.draft.project");
  await app.press("id:tasks.draft.project");
  await app.press("Independent");

  // 3. Pending lock & Check entry MUST restore immediately for original proj-scratch-distinct-1 with ZERO second prepare
  await app.waitFor("id:tasks.draft.pendingLock");
  await app.waitFor("id:tasks.draft.checkPending");
  expect(readTrace(app.texts()).prepareCalls).toBe(1);

  // 4. Clicking Check reconciles the original owner projectId and settles cleanly
  await app.press("id:tasks.draft.checkPending");
  await app.waitFor("id:tasks.draft.notice");
  const finalTrace = readTrace(app.texts());
  expect(finalTrace.prepareCalls).toBe(1);
  const checks = finalTrace.receiptChecks as Array<{ projectId: string; requestId: string }>;
  expect(checks.length).toBe(1);
  expect(checks[0].projectId).toBe("proj-scratch-distinct-1");
  expect(checks[0].requestId.length).toBeGreaterThan(10);
});

test("[R3 P1-4] Rejected Start then unknown retry restores only the retry receipt on remount", async () => {
  const app = await open("./visual/ProdTasksR1DraftRetryApp.tsx", {
    platform: "macos",
    width: 1080,
    height: 900,
    colorScheme: "light",
  });
  await app.waitFor("id:tasks.draft.project");
  await app.press("id:tasks.draft.project");
  await app.press("Independent");
  await app.type("id:tasks.draft.input", "Retry the rejected draft");
  await app.press("id:tasks.draft.send");
  await app.waitFor("id:tasks.draft.error");
  await app.press("id:tasks.draft.send");
  await app.waitFor("id:tasks.draft.pendingLock");
  const starts = readTrace(app.texts()).starts as string[];
  expect(starts.length).toBe(2);
  expect(starts[1].length).toBeGreaterThan(10);
  expect(starts[0] === starts[1]).toBe(false);

  await app.press("id:probe.remount");
  await app.waitFor("id:tasks.draft.project");
  await app.press("id:tasks.draft.project");
  await app.press("Independent");
  await app.waitFor("id:tasks.draft.checkPending");
  await app.press("id:tasks.draft.checkPending");
  await app.waitFor("id:tasks.draft.error");
  const trace = readTrace(app.texts());
  const projectId = "proj-scratch-distinct-1";
  const start = { op: "taskDraftStart", projectId, cwd: "/workspace/scratch/distinct-1" };
  expect(trace.prepareCalls).toBe(1);
  expect(trace.draftFrames).toEqual([start, start]);
  expect(trace.receiptChecks).toEqual([{ projectId, requestId: starts[1] }]);
});

test("[P2-1] Switching draft project while starting/sending/confirming resets busy state and old models", async () => {
  const app = await open("./visual/ProdTasksR1DraftBusyApp.tsx", {
    platform: "macos",
    width: 1080,
    height: 900,
    colorScheme: "light",
  });

  // In-flight starting on Alpha -> switch to Beta -> Beta can send immediately with Beta's model
  await app.waitFor("id:probe.busy.starting");
  await app.press("id:probe.busy.starting");
  await app.type("id:tasks.draft.input", "Blocked start on alpha");
  await app.press("id:tasks.draft.send");

  // Switch workspace to Beta Repo while Alpha start is still pending
  await app.press("id:tasks.draft.project");
  await app.press("Beta Repo");
  await app.press("id:probe.releaseHold");

  // Beta should have reset busy flags and loaded Anthropic / Claude Sonnet 4
  await app.waitUntil(() => app.texts().some((t) => t.includes("Claude Sonnet 4")));
  await app.press("id:probe.busy.none");
  await app.type("id:tasks.draft.input", "Fresh send on beta");
  await app.press("id:tasks.draft.send");
  await app.waitFor("id:tasks.draft.confirm");

  const frames = readTrace(app.texts()).draftFrames as Array<{ op: string; projectId: string }>;
  expect(frames.some((f) => f.op === "taskDraftStart" && f.projectId === "proj-beta")).toBe(true);
  expect(frames.some((f) => f.op === "taskDraftSend" && f.projectId === "proj-beta")).toBe(true);
});

test("[P1-2][P2-4] Editing unbound past-once task preserves unbound model & unchanged once rule; invalid input rejected without clamping; catalog error blocks bound task save", async () => {
  const app = await open("./visual/ProdTasksR1WorkspaceApp.tsx", {
    platform: "macos",
    width: 1180,
    height: 1080,
    colorScheme: "light",
  });

  // Open unbound past-once task (task-monthly-docs), edit only objective -> saves cleanly with NO model/scheduleV2
  await app.waitFor("id:tasks.row.task-monthly-docs.details");
  await app.press("id:tasks.row.task-monthly-docs.details");
  await app.waitFor("id:tasks.detail.edit");
  await app.press("id:tasks.detail.edit");
  await app.waitFor("id:tasks.editor.dialog");
  await app.type("id:tasks.editor.objective", " revised");
  await app.press("id:tasks.editor.submit");
  await app.waitUntil(() => app.texts().every((t) => t !== "Save changes"));

  const updates = readTrace(app.texts()).updatePayloads as Array<Record<string, unknown>>;
  expect(updates.length).toBe(1);
  expect(Object.hasOwn(updates[0], "model")).toBe(false);
  expect(Object.hasOwn(updates[0], "parameters")).toBe(false);
  expect(Object.hasOwn(updates[0], "scheduleV2")).toBe(false);

  // Catalog error on bound task (task-weekly-audit) blocks saving instead of silently submitting unverified binding
  const app2 = await open("./visual/ProdTasksR1WorkspaceApp.tsx", {
    platform: "macos",
    width: 1180,
    height: 1080,
    colorScheme: "light",
  });
  await app2.waitFor("id:probe.failCatalog");
  await app2.press("id:probe.failCatalog");
  await app2.waitFor("id:tasks.row.task-weekly-audit.details");
  await app2.press("id:tasks.row.task-weekly-audit.details");
  await app2.waitFor("id:tasks.detail.edit");
  await app2.press("id:tasks.detail.edit");
  await app2.waitFor("id:tasks.editor.modelsError");
  await app2.press("id:tasks.editor.submit");
  await app2.waitFor("id:tasks.editor.error");
  expect((readTrace(app2.texts()).updatePayloads as unknown[]).length).toBe(0);

  // Invalid numeric maxLateness rejected explicitly (never silently clamped to 0)
  const app3 = await open("./visual/ProdTasksR1WorkspaceApp.tsx", {
    platform: "macos",
    width: 1180,
    height: 1080,
    colorScheme: "light",
  });
  await app3.waitFor("id:tasks.row.task-weekly-audit.details");
  await app3.press("id:tasks.row.task-weekly-audit.details");
  await app3.waitFor("id:tasks.detail.edit");
  await app3.press("id:tasks.detail.edit");
  await app3.waitFor("id:tasks.editor.maxLateness");
  await app3.type("id:tasks.editor.maxLateness", "abc");
  await app3.press("id:tasks.editor.submit");
  await app3.waitFor("id:tasks.editor.error");
  expect((readTrace(app3.texts()).updatePayloads as unknown[]).length).toBe(0);
});

test("[P1-3][P2-2] Direct accepted Stop run resets runActionBusy for subsequent actions, and detail reread failure aborts control cleanly", async () => {
  const app = await open("./visual/ProdTasksR1WorkspaceApp.tsx", {
    platform: "macos",
    width: 1180,
    height: 1080,
    colorScheme: "light",
  });

  // Arm failure on the 6th taskDetail load (reread inside the 3rd Stop click)
  await app.waitFor("id:probe.armFailDetail6");
  await app.press("id:probe.armFailDetail6");

  await app.waitFor("id:tasks.row.task-weekly-audit.details");
  await app.press("id:tasks.row.task-weekly-audit.details");
  await app.waitFor("id:tasks.detail.stopRun");

  // First Stop succeeds (accepted) -> openTaskDetails bumps detailEpoch -> runActionBusy MUST reset!
  await app.press("id:tasks.detail.stopRun");
  await app.waitUntil(() => readTrace(app.texts()).stopCalls === 1);
  // Wait for detail reload to settle, then press Stop a second time -> MUST NOT stay stuck busy!
  await app.waitFor("id:tasks.detail.stopRun");
  await app.press("id:tasks.detail.stopRun");
  await app.waitUntil(() => readTrace(app.texts()).stopCalls === 2);

  // 3rd Stop hits detail reread failure (6th load) -> aborts with explicit actionError and 0 extra stop writes
  await app.waitFor("id:tasks.detail.stopRun");
  await app.press("id:tasks.detail.stopRun");
  await app.waitFor("id:tasks.detail.actionError");
  expect(readTrace(app.texts()).stopCalls).toBe(2);

  // Opening task details when authoritative taskDetail fails surfaces explicit detailError without swallowing
  const app2 = await open("./visual/ProdTasksR1WorkspaceApp.tsx", {
    platform: "macos",
    width: 1180,
    height: 1080,
    colorScheme: "light",
  });
  await app2.waitFor("id:probe.failDetail");
  await app2.press("id:probe.failDetail");
  await app2.press("id:tasks.row.task-weekly-audit.details");
  await app2.waitFor("id:tasks.detail.error");
});

test("[P1-4][P2-5] constructor/prototype/__proto__ UI answers submit cleanly, and lost ack transitioning to answered retains independent Check entry with 1 write", async () => {
  const app = await open("./visual/ProdTasksR1WorkspaceApp.tsx", {
    platform: "macos",
    width: 1180,
    height: 1080,
    colorScheme: "light",
  });

  await app.waitFor("id:tasks.row.task-weekly-audit.details");
  await app.press("id:tasks.row.task-weekly-audit.details");
  await app.waitFor("id:tasks.question.q-weekly-1");

  // Answer all 3 prototype-named question IDs through real UI
  await app.press("id:tasks.question.opt.q-weekly-1.constructor.strict");
  await app.type("id:tasks.question.input.q-weekly-1.prototype", "verified proto note");
  await app.press("id:tasks.question.opt.q-weekly-1.__proto__.safe");
  await app.press("id:tasks.question.submit.q-weekly-1");

  // Ack lost -> UNKNOWN lock appears; server simultaneously flipped question to answered
  await app.waitFor("id:tasks.question.pending.q-weekly-1");
  const afterSubmit = readTrace(app.texts());
  expect(afterSubmit.replyCalls).toBe(1);
  expect(afterSubmit.questionAnswerEntries).toEqual([
    ["constructor", "strict"],
    ["prototype", "verified proto note"],
    ["__proto__", "safe"],
  ]);

  // Trigger a refresh (via Stop run accepted -> openTaskDetails) so channel reloads with q-weekly-1 status="answered"
  await app.press("id:tasks.detail.stopRun");
  await app.waitUntil(() => readTrace(app.texts()).stopCalls === 1);

  // Even though pending ChannelQuestionCard is now gone, independent task-level Check MUST stay visible!
  await app.waitFor("id:tasks.detail.questionPending.q-weekly-1");
  await app.waitFor("id:tasks.detail.questionCheck.q-weekly-1");
  await app.press("id:tasks.detail.questionCheck.q-weekly-1");
  await app.waitUntil(() => readTrace(app.texts()).questionChecks === 1);

  const finalTrace = readTrace(app.texts());
  expect(finalTrace.replyCalls).toBe(1);
  expect((finalTrace.questionCheckIds as string[]).length).toBe(1);
  expect((finalTrace.questionCheckIds as string[])[0].length).toBeGreaterThan(10);
});

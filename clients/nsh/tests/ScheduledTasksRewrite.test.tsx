import { expect, open, test } from "nsh/test";

function readStats(texts: string[]): {
  subscribeCalls: number;
  listCalls: number;
  readCalls: number;
  editCalls: number;
  editedTitle?: string;
  createCalls: number;
  createdProject?: string;
  readProject?: string;
  createId?: string;
  receiptIds?: string[];
  receiptCalls: number;
  runHistoryCalls: number;
  openedThreads: string[];
  copiedTexts: string[];
} {
  const raw = texts.find((t) => t.startsWith('{"subscribeCalls":'));
  return raw
    ? JSON.parse(raw)
    : {
        subscribeCalls: 0,
        listCalls: 0,
        readCalls: 0,
        editCalls: 0,
        createCalls: 0,
        receiptCalls: 0,
        runHistoryCalls: 0,
        openedThreads: [],
        copiedTexts: [],
      };
}

const mac = { platform: "macos" as const, width: 1280, height: 900, colorScheme: "dark" as const };

test("1. Single schedules.subscribe on mount (0 redundant schedules.list) + live schedules.changed seq advance & epoch gap resubscribe", async () => {
  const app = await open("./ScheduledTasksRewriteProbe.tsx", {
    ...mac,
    storage: { scenario: "default" },
  });
  await app.waitFor("id:tasks.table");
  await app.waitFor("id:tasks.row.task-active");

  const initial = readStats(app.texts());
  expect(initial.subscribeCalls).toBe(1);
  expect(initial.listCalls).toBe(0);

  // Sequential schedules.changed triggers list refresh without resubscribe
  await app.press("id:probe.pushSeqAdvance");
  await app.waitFor("id:tasks.row.task-pushed-seq");
  const afterSeq = readStats(app.texts());
  expect(afterSeq.subscribeCalls).toBe(1);
  expect(afterSeq.listCalls).toBe(1);

  // Epoch/seq gap triggers clean resubscribe
  await app.press("id:probe.pushEpochGap");
  await app.waitUntil(() => readStats(app.texts()).subscribeCalls === 2);
});

test("2. Status filter (all/enabled/paused + active dot) & search (clear button)", async () => {
  const app = await open("./ScheduledTasksRewriteProbe.tsx", {
    ...mac,
    storage: { scenario: "default" },
  });
  await app.waitFor("id:tasks.row.task-active");
  await app.waitFor("id:tasks.row.task-review");
  expect(app.count("id:tasks.list.filter.activeDot")).toBe(0);

  // Filter to paused -> only task-review remains + active dot shows
  await app.press("id:tasks.list.filter");
  await app.waitFor("id:tasks.filter.paused");
  await app.press("id:tasks.filter.paused");
  await app.waitFor("id:tasks.list.filter.activeDot");
  expect(app.count("id:tasks.row.task-review")).toBe(1);
  expect(app.count("id:tasks.row.task-active")).toBe(0);

  // Reset to all
  await app.press("id:tasks.list.filter");
  await app.waitFor("id:tasks.filter.all");
  await app.press("id:tasks.filter.all");
  await app.waitFor("id:tasks.row.task-active");
  expect(app.count("id:tasks.list.filter.activeDot")).toBe(0);

  // Search narrows rows and clear restores all
  await app.type("id:tasks.search", "安全公告");
  await app.waitUntil(() => app.count("id:tasks.row.task-review") === 0);
  expect(app.count("id:tasks.row.task-active")).toBe(1);
  await app.press("id:tasks.search.clear");
  await app.waitFor("id:tasks.row.task-review");
});

test("3. Master-Detail split (380px / 296px / single-pane) & close button returns to 3-column table", async () => {
  const app = await open("./ScheduledTasksRewriteProbe.tsx", {
    ...mac,
    storage: { scenario: "default" },
  });
  await app.waitFor("id:tasks.table");
  await app.press("id:tasks.row.task-review");
  await app.waitFor("id:tasks.inspector.root");
  await app.waitFor("id:tasks.compactList");
  const rail1280 = app.layout("id:tasks.masterDetail.left")!;
  expect(Math.round(rail1280.width)).toBe(380);

  // Close returns to full-width 3-column table
  await app.press("id:tasks.inspector.close");
  await app.waitFor("id:tasks.table");
  expect(app.count("id:tasks.inspector.root")).toBe(0);

  // 1024px viewport -> 296px left rail
  const app1024 = await open("./ScheduledTasksRewriteProbe.tsx", {
    ...mac,
    width: 1024,
    storage: { scenario: "width-1024" },
  });
  await app1024.waitFor("id:tasks.row.task-review");
  await app1024.press("id:tasks.row.task-review");
  await app1024.waitFor("id:tasks.inspector.root");
  const rail1024 = app1024.layout("id:tasks.masterDetail.left")!;
  expect(Math.round(rail1024.width)).toBe(296);

  // 640px viewport -> single pane (left rail hidden while inspector open)
  const app640 = await open("./ScheduledTasksRewriteProbe.tsx", {
    ...mac,
    width: 640,
    storage: { scenario: "width-640" },
  });
  await app640.waitFor("id:tasks.row.task-review");
  await app640.press("id:tasks.row.task-review");
  await app640.waitFor("id:tasks.inspector.root");
  expect(app640.count("id:tasks.masterDetail.left")).toBe(0);
});

test("4. unknown_historical does NOT show Stop Run; only genuinely active runs show Stop Run in overflow menu", async () => {
  const app = await open("./ScheduledTasksRewriteProbe.tsx", {
    ...mac,
    storage: { scenario: "with-global-and-running" },
  });
  await app.waitFor("id:tasks.row.task-review");
  await app.press("id:tasks.row.task-review");
  await app.waitFor("id:tasks.inspector.more");
  await app.press("id:tasks.inspector.more");
  await app.waitFor("id:tasks.inspector.action.runNow");
  // task-review only has unknown_historical/failed/completed/cancelled -> NO Stop Run!
  expect(app.count("id:tasks.inspector.action.stopRun")).toBe(0);
  // Over-budget task disables Run Now
  expect(app.accessibility("id:tasks.inspector.action.runNow")?.disabled).toBe(true);
  // Close menu and select task with genuinely active running run
  await app.press("id:tasks.inspector.more");
  await app.press("id:tasks.row.task-running-live");
  await app.waitFor("id:tasks.inspector.more");
  await app.press("id:tasks.inspector.more");
  await app.waitFor("id:tasks.inspector.action.stopRun");
});

test("5. Over-budget notice -> Adjust Budget opens Edit modal with Advanced expanded & submit disabled until dirty", async () => {
  const app = await open("./ScheduledTasksRewriteProbe.tsx", {
    ...mac,
    storage: { scenario: "default" },
  });
  await app.waitFor("id:tasks.row.task-review");
  await app.press("id:tasks.row.task-review");
  await app.waitFor("id:tasks.inspector.budgetNotice");
  expect(app.texts().some((t) => t.includes("90.4M / 200K"))).toBe(true);

  await app.press("id:tasks.inspector.adjustBudget");
  await app.waitFor("id:tasks.modal.dialog");
  await app.waitFor("id:tasks.modal.advancedPanel");
  await app.waitFor("id:tasks.modal.budgetRow");
  await app.waitFor("id:tasks.modal.budgetHint");
  await app.waitFor("id:tasks.modal.maxTurnsRow");
  expect(app.accessibility("id:tasks.modal.submit")?.disabled).toBe(true);
});

test("6. Revision conflict on schedules.edit reloads latest task and shows conflict notice", async () => {
  const app = await open("./ScheduledTasksRewriteProbe.tsx", {
    ...mac,
    storage: { scenario: "conflict" },
  });
  await app.waitFor("id:tasks.row.task-active");
  await app.press("id:tasks.row.task-active");
  await app.waitFor("id:tasks.inspector.edit");
  await app.press("id:tasks.inspector.edit");
  await app.waitFor("id:tasks.modal.dialog");
  await app.type("id:tasks.modal.title", "本地修改后的标题");
  await app.press("id:tasks.modal.submit");
  await app.waitFor("id:tasks.modal.error");
  expect(app.texts().some((t) => t.includes("已在别处修改"))).toBe(true);
  expect(readStats(app.texts()).editCalls).toBe(1);
});

test("7. Network drop on write queries schedules.receipt once and never replays create", async () => {
  const app = await open("./ScheduledTasksRewriteProbe.tsx", {
    ...mac,
    storage: { scenario: "drop-create" },
  });
  await app.waitFor("id:tasks.new");
  await app.press("id:tasks.new");
  await app.waitFor("id:tasks.modal.dialog");
  await app.type("id:tasks.modal.objective", "每日构建检查");
  await app.press("id:tasks.modal.submit");
  await app.waitFor("id:tasks.modal.dialog", { state: "gone" });
  const st = readStats(app.texts());
  expect(st.createCalls).toBe(1);
  expect(st.receiptCalls).toBe(1);
});

test("8. schedulesRecovery banner dismissal persists per [backupPath, recoveredAt] and reappears on new timestamp", async () => {
  const app1 = await open("./ScheduledTasksRewriteProbe.tsx", {
    ...mac,
    storage: { scenario: "recovery-v1" },
  });
  await app1.waitFor("id:tasks.recovery.banner");
  await app1.press("id:tasks.recovery.dismiss");
  await app1.waitFor("id:tasks.recovery.banner", { state: "gone" });

  // Reopen with same recovery timestamp -> stays dismissed
  const savedStorage = app1.storage();
  const app2 = await open("./ScheduledTasksRewriteProbe.tsx", {
    ...mac,
    storage: { ...savedStorage, scenario: "recovery-v1" },
  });
  await app2.waitFor("id:tasks.table");
  expect(app2.count("id:tasks.recovery.banner")).toBe(0);

  // Reopen with NEW recovery timestamp -> reappears
  const app3 = await open("./ScheduledTasksRewriteProbe.tsx", {
    ...mac,
    storage: { ...savedStorage, scenario: "recovery-v2" },
  });
  await app3.waitFor("id:tasks.recovery.banner");
});

test("9. Project run click calls openResolvedThread; global_internal run expands schedules.runHistory inline", async () => {
  const app = await open("./ScheduledTasksRewriteProbe.tsx", {
    ...mac,
    storage: { scenario: "with-global-and-running" },
  });
  await app.waitFor("id:tasks.row.task-review");
  await app.press("id:tasks.row.task-review");
  await app.waitFor("id:tasks.run.open.run-review-2");
  await app.press("id:tasks.run.open.run-review-2");
  await app.waitUntil(() => readStats(app.texts()).openedThreads.includes("proj-areal:thread-review-2"));

  // Switch to global_internal task and expand inline runHistory
  await app.press("id:tasks.row.task-global-history");
  await app.waitFor("id:tasks.run.history.run-global-1");
  await app.press("id:tasks.run.history.run-global-1");
  await app.waitFor("id:tasks.run.history.messages.run-global-1");
  expect(app.texts().some((t) => t.includes("巡检完成"))).toBe(true);
  expect(readStats(app.texts()).runHistoryCalls).toBe(1);
});

test("10. View instructions collapsed by default, expands with prose and working Copy button", async () => {
  const app = await open("./ScheduledTasksRewriteProbe.tsx", {
    ...mac,
    storage: { scenario: "default" },
  });
  await app.waitFor("id:tasks.row.task-review");
  await app.press("id:tasks.row.task-review");
  await app.waitFor("id:tasks.inspector.instructionToggle");
  expect(app.count("id:tasks.inspector.instructionProse")).toBe(0);

  await app.press("id:tasks.inspector.instructionToggle");
  await app.waitFor("id:tasks.inspector.instructionProse");
  await app.waitFor("id:tasks.inspector.copyObjective");
  await app.press("id:tasks.inspector.copyObjective");
  await app.waitUntil(() => readStats(app.texts()).copiedTexts.length === 1);
  expect(readStats(app.texts()).copiedTexts[0]).toContain("/workspace/AReaL-Harness");
});

test("11. In-thread ScheduledTriggerNotice & ScheduledTaskCard render cleanly in zh-CN", async () => {
  const app = await open("./ScheduledTasksRewriteProbe.tsx", {
    ...mac,
    width: 920,
    height: 420,
    storage: { scenario: "in-thread" },
  });
  await app.waitFor("id:probe.inThread");
  await app.waitFor("id:chat.scheduledTriggerNotice");
  await app.waitFor("id:chat.scheduledTaskCard.task-active");
  await app.waitFor("id:chat.scheduledTaskCard.task-review");
  expect(app.texts().some((t) => t.includes("由定时任务「每日依赖与安全公告巡检」触发"))).toBe(
    true,
  );
  expect(app.texts().some((t) => t.includes("已启用"))).toBe(true);
  expect(app.texts().some((t) => t.includes("已暂停"))).toBe(true);
});

test("editing only the objective preserves all 68 characters of the title", async () => {
  const app = await open("./ScheduledTasksRewriteProbe.tsx", { ...mac, storage: { scenario: "long-title" } });
  await app.waitFor("id:tasks.row.task-active");
  await app.press("id:tasks.row.task-active");
  await app.waitFor("id:tasks.inspector.edit");
  await app.press("id:tasks.inspector.edit");
  await app.type("id:tasks.modal.objective", "updated instructions");
  await app.press("id:tasks.modal.submit");
  await app.waitFor("id:tasks.modal.dialog", { state: "gone" });
  expect(readStats(app.texts()).editedTitle).toBe("a".repeat(68));
});

test("unconfirmed creation stays locked across remounts and checks only the original receipt", async () => {
  const app = await open("./ScheduledTasksRewriteProbe.tsx", { ...mac, storage: { scenario: "unsettled" } });
  await app.waitFor("id:tasks.new");
  await app.press("id:tasks.new");
  await app.type("id:tasks.modal.objective", "check builds");
  await app.press("id:tasks.modal.submit");
  await app.waitUntil(() => readStats(app.texts()).receiptCalls === 1);
  const original = readStats(app.texts()).createId;
  expect(Boolean(original)).toBe(true);
  if (app.count("id:tasks.modal.cancel")) await app.press("id:tasks.modal.cancel");
  await app.press("id:probe.away");
  await app.press("id:probe.back");
  await app.waitFor("id:tasks.new");
  expect(app.accessibility("id:tasks.new")?.disabled).toBe(true);
  await app.press("id:tasks.create.check");
  await app.waitUntil(() => readStats(app.texts()).receiptCalls === 2);
  expect(app.accessibility("id:tasks.new")?.disabled).toBe(true);
  await app.press("id:tasks.create.check");
  await app.waitFor("id:tasks.create.check", { state: "gone" });
  expect(Boolean(app.accessibility("id:tasks.new")?.disabled)).toBe(false);
  const result = readStats(app.texts());
  expect(result.createCalls).toBe(1);
  expect(result.receiptIds).toEqual(Array(3).fill("create:" + original));
});

test("project creation and reread use the registered project, never its navigation alias", async () => {
  const app = await open("./ScheduledTasksRewriteProbe.tsx", { ...mac, storage: { scenario: "alias" } });
  await app.waitFor("id:tasks.new");
  await app.press("id:tasks.new");
  await app.type("id:tasks.modal.objective", "check builds");
  await app.press("id:tasks.modal.advancedToggle");
  await app.press("id:tasks.modal.scope");
  await app.press("text:Bound Project");
  await app.press("id:tasks.modal.submit");
  await app.waitFor("id:tasks.modal.dialog", { state: "gone" });
  expect(readStats(app.texts()).createdProject).toBe("canonical");
  await app.waitFor("id:tasks.inspector.root");
  expect(readStats(app.texts()).readProject).toBe("canonical");
});

for (const scenario of ["en", "zh-CN"]) {
  test("ScheduleRunHistory separates duration from the localized conversation link in " + scenario, async () => {
    const app = await open("./ScheduledTasksRewriteProbe.tsx", { ...mac, storage: { scenario } });
    await app.press("id:tasks.row.task-review");
    await app.waitFor("id:tasks.run.action.run-review-2");
    const duration = app.layout("id:tasks.run.duration.run-review-2")!;
    const action = app.layout("id:tasks.run.action.run-review-2")!;
    expect(action.x).toBeGreaterThanOrEqual(duration.x + duration.width + 4);
    expect(app.layout("id:tasks.run.duration.run-review-3")!.x).toBe(duration.x);
  });
}

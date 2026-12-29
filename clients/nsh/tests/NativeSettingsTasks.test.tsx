import { expect, open, test } from "nsh/test";
import { olderHostMessage } from "../features/settings/copy";
import { resolveSurfaceRuntimeMode } from "../app-shell/AppShell";
import {
  NATIVE_SETTINGS_PAGE_IDS,
  SETTINGS_NAV_GROUPS,
  executeGuardedSettingsWrite,
  reconcilePendingSettingsWrite,
  resolveNativeSettingsCapabilities,
  settingsCopy,
  type PendingSettingsUnknown,
} from "../features/settings";
import {
  buildScheduleV2FromForm,
  canWriteNativeTasks,
  checkPendingTaskCreateReceipt,
  createNativeTask,
  dismissPendingTaskCreateNotice,
  formatScheduleSummary,
  getPendingTaskCreate,
  loadNativeTasksCatalog,
  mutateNativeTask,
  reconcilePendingTaskCreate,
  resetPendingTaskCreateStoreForTests,
  resolveNativeTaskRunJump,
  resolveNativeTaskWriteCapabilities,
  setPendingTaskCreate,
} from "../features/tasks";
import {
  interpretDesktopCommandWriteResponse,
  isNotDispatchedError,
  prepareDesktopCommandWriteParams,
} from "../transports/localHostTransport";
import { SAMPLE_TASKS, createMockWorkbenchHost } from "./NativeSettingsTasksProbe";

test("P1-1: Settings capabilities strictly match dispatched wire methods and real Host scopedSettingsCapabilities", async () => {
  // 1. Ordinary parent connection without desktop.command -> canChooseTaskFolder stays false even when library write is enabled.
  const noDesktopCmdHost = createMockWorkbenchHost({
    writeMethods: ["library.command", "worktree.command", "providers.command", "session.control"],
  });
  const noDesktopCaps = resolveNativeSettingsCapabilities({
    capabilities: noDesktopCmdHost.authority?.()?.capabilities,
    hasSetProjectlessDirectory: true,
  });
  expect(noDesktopCaps.canWriteLibrary).toBe(true);
  expect(noDesktopCaps.canChooseTaskFolder).toBe(false);
  expect(noDesktopCaps.canWriteSessionConfig).toBe(true);
  // Plugins page dispatches plugins.command -> omitting plugins.command keeps canWritePlugins false.
  expect(noDesktopCaps.canWritePlugins).toBe(false);

  // 2. Granting manage.command WITHOUT plugins.command MUST NOT enable canWritePlugins (page dispatches plugins.command!).
  const manageOnlyHost = createMockWorkbenchHost({
    writeMethods: ["manage.command"],
  });
  const manageOnlyCaps = resolveNativeSettingsCapabilities({
    capabilities: manageOnlyHost.authority?.()?.capabilities,
    hasSetProjectlessDirectory: true,
  });
  expect(manageOnlyCaps.canWritePlugins).toBe(false);

  // 3. Explicit Host scopedSettingsCapabilities (real scoped_surface_settings.rs ops) ->
  //    only library/worktree/providers default ops can open via intersection; plugins, folder, session config stay fail-closed!
  const scopedHost = createMockWorkbenchHost({
    scopedSettingsCapabilities: {
      pages: ["general", "appearance", "session", "worktree", "plugins"],
      writableOps: ["library.command.settings", "worktree.command.worktreeSettings"],
    },
  });
  const scopedCaps = resolveNativeSettingsCapabilities({
    capabilities: scopedHost.authority?.()?.capabilities,
    hasSetProjectlessDirectory: true,
  });
  expect(scopedCaps.readOnly).toBe(false);
  expect(scopedCaps.canWriteLibrary).toBe(true);
  expect(scopedCaps.canWriteWorktree).toBe(true);
  expect(scopedCaps.canChooseTaskFolder).toBe(false);
  expect(scopedCaps.canWriteSessionConfig).toBe(false);
  expect(scopedCaps.canWritePlugins).toBe(false);
  expect(scopedCaps.canWriteProvidersDefault).toBe(false);
  expect(scopedCaps.canWriteProvidersApply).toBe(false);

  // 4. Even if scopedSettingsCapabilities lists an op, omitting the wire method from writeMethods fails closed (0 writes).
  const missingWireMethodHost = createMockWorkbenchHost({
    writeMethods: ["worktree.command"],
    scopedSettingsCapabilities: {
      pages: ["general", "worktree"],
      writableOps: ["library.command.settings", "worktree.command.worktreeSettings"],
    },
  });
  const missingWireCaps = resolveNativeSettingsCapabilities({
    capabilities: missingWireMethodHost.authority?.()?.capabilities,
    hasSetProjectlessDirectory: true,
  });
  expect(missingWireCaps.canWriteLibrary).toBe(false);
  expect(missingWireCaps.canWriteWorktree).toBe(true);

  const blocked = await executeGuardedSettingsWrite({
    host: missingWireMethodHost,
    allowed: missingWireCaps.canWriteLibrary,
    controlKey: "library:preventSleep",
    method: "library.command",
    payload: { operation: "settings", key: "preventSleep", value: false },
    isLocked: () => false,
    onUnknown: () => {},
  });
  expect(blocked.status).toBe("blocked");
  expect(missingWireMethodHost.writeCalls.length).toBe(0);

  // 5. Ordinary parent connection with full wire methods enables plugins, folder, and session config.
  const fullParentHost = createMockWorkbenchHost();
  const fullParentCaps = resolveNativeSettingsCapabilities({
    capabilities: fullParentHost.authority?.()?.capabilities,
    hasSetProjectlessDirectory: true,
  });
  expect(fullParentCaps.canWritePlugins).toBe(true);
  expect(fullParentCaps.canChooseTaskFolder).toBe(true);
  expect(fullParentCaps.canWriteSessionConfig).toBe(true);
});

test("P1-2: Tasks write gates enforce real Host method alignment, reject fake aliases, and require submit for canRunNow", async () => {
  // 1. Host with scopedSettingsCapabilities omitting task ops -> all 6 task writes blocked (0 writes).
  const scopedNoTasksHost = createMockWorkbenchHost({
    scopedSettingsCapabilities: {
      pages: ["general", "appearance"],
      writableOps: ["library.command.settings"],
    },
  });
  expect(resolveNativeTaskWriteCapabilities(scopedNoTasksHost)).toEqual({
    canCreate: false,
    canUpdate: false,
    canPause: false,
    canResume: false,
    canRunNow: false,
    canDelete: false,
    canWriteAny: false,
  });
  expect(canWriteNativeTasks(scopedNoTasksHost)).toBe(false);

  const blockedCreate = await createNativeTask({
    host: scopedNoTasksHost,
    values: {
      objective: "Blocked scoped create",
      projectId: "proj-areal",
      cwd: "",
      frequency: "daily",
      localTime: "08:00",
      intervalMinutes: 60,
      delivery: "thread",
    },
  });
  expect(blockedCreate.status).toBe("blocked");
  for (const operation of [
    "taskUpdate",
    "taskPause",
    "taskResume",
    "taskRunNow",
    "taskDelete",
  ] as const) {
    const res = await mutateNativeTask({
      host: scopedNoTasksHost,
      task: SAMPLE_TASKS[0],
      operation,
    });
    expect(res.status).toBe("blocked");
  }
  expect(scopedNoTasksHost.writeCalls.length).toBe(0);

  // 2. desktop.command-only mismatch (missing manage.command & manage.command.taskCreate, even with invented alias) -> canCreate === false!
  const desktopOnlyMismatchHost = createMockWorkbenchHost({
    writeMethods: ["desktop.command"],
    scopedSettingsCapabilities: {
      pages: ["general"],
      writableOps: ["desktop.command.manage.taskCreate"],
    },
  });
  expect(resolveNativeTaskWriteCapabilities(desktopOnlyMismatchHost).canCreate).toBe(false);
  const blockedMismatchCreate = await createNativeTask({
    host: desktopOnlyMismatchHost,
    values: {
      objective: "Should stay blocked without manage.command.taskCreate",
      projectId: "proj-areal",
      cwd: "",
      frequency: "daily",
      localTime: "08:00",
      intervalMinutes: 60,
      delivery: "thread",
    },
  });
  expect(blockedMismatchCreate.status).toBe("blocked");
  expect(desktopOnlyMismatchHost.writeCalls.length).toBe(0);

  // 3. Ordinary parent connection with manage + manage.command but WITHOUT submit (canSend: false) ->
  //    canRunNow MUST be false (workbench_route.rs:34-65) and dispatch 0 writes!
  const noSubmitHost = createMockWorkbenchHost({ canSend: false });
  const noSubmitCaps = resolveNativeTaskWriteCapabilities(noSubmitHost);
  expect(noSubmitCaps.canRunNow).toBe(false);
  expect(noSubmitCaps.canPause).toBe(true);
  expect(noSubmitCaps.canUpdate).toBe(true);
  expect(noSubmitCaps.canDelete).toBe(true);
  const blockedRunNoSubmit = await mutateNativeTask({
    host: noSubmitHost,
    task: SAMPLE_TASKS[0],
    operation: "taskRunNow",
  });
  expect(blockedRunNoSubmit.status).toBe("blocked");
  expect(noSubmitHost.writeCalls.length).toBe(0);

  // 4. Partial scoped authorization: only taskPause allowed -> every other action fails closed with 0 writes.
  const pauseOnlyHost = createMockWorkbenchHost({
    scopedSettingsCapabilities: {
      pages: ["general"],
      writableOps: ["manage.command.taskPause"],
    },
  });
  const pauseCaps = resolveNativeTaskWriteCapabilities(pauseOnlyHost);
  expect(pauseCaps.canPause).toBe(true);
  expect(pauseCaps.canResume).toBe(false);
  expect(pauseCaps.canCreate).toBe(false);
  expect(pauseCaps.canUpdate).toBe(false);
  expect(pauseCaps.canRunNow).toBe(false);
  expect(pauseCaps.canDelete).toBe(false);
  expect(pauseCaps.canWriteAny).toBe(true);

  const blockedRun = await mutateNativeTask({
    host: pauseOnlyHost,
    task: SAMPLE_TASKS[0],
    operation: "taskRunNow",
  });
  expect(blockedRun.status).toBe("blocked");
  expect(pauseOnlyHost.writeCalls.length).toBe(0);

  const allowedPause = await mutateNativeTask({
    host: pauseOnlyHost,
    task: SAMPLE_TASKS[0],
    operation: "taskPause",
    generateUuid: () => "77777777-7777-4777-8777-777777777777",
  });
  expect(allowedPause.status).toBe("accepted");
  expect(pauseOnlyHost.writeCalls.length).toBe(1);
});

test("taskCreate with a fractional revision locks repeat writes until the original receipt settles", async () => {
  resetPendingTaskCreateStoreForTests();
  const commandId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const projectId = "proj-areal";
  const host = createMockWorkbenchHost({
    taskReceiptOutcome: "accepted",
    onWrite(method, params, requestId) {
      expect(method).toBe("desktop.command");
      interpretDesktopCommandWriteResponse(
        {
          requestId,
          id: "task-unconfirmed",
          revision: 0.5,
          objective: "Nightly check",
          mode: "scheduled",
          paused: false,
          cancelled: false,
          runs: [],
        },
        requestId,
        "desktop.command",
        params,
      );
    },
  });
  const create = () => createNativeTask({
    host,
    values: {
      objective: "Nightly check",
      projectId,
      cwd: "",
      frequency: "daily",
      localTime: "04:00",
      intervalMinutes: 60,
      delivery: "thread",
    },
    generateUuid: () => commandId,
  });

  expect(await create()).toEqual({ status: "unknown", commandId, projectId });
  expect(getPendingTaskCreate(host)?.requestId).toBe(commandId);
  expect((await create()).status).toBe("blocked");
  expect(host.writeCalls.length).toBe(1);
  expect(await checkPendingTaskCreateReceipt(host)).toEqual({
    status: "accepted",
    taskId: "task-settled-900",
  });
  expect(host.taskReceiptCalls).toEqual([{ projectId, requestId: commandId }]);
  expect(getPendingTaskCreate(host)).toBe(null);
});

test("P1-3: desktop.command taskCreate validates real Core summary(task), rejects bare echoed requestId, locks duplicates on UNKNOWN, and reconciles via tasks.read receipt", async () => {
  const cmdId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const taskCreateParams = {
    command: "manage",
    request: { operation: "taskCreate", projectId: "proj-1", requestId: cmdId },
  };

  // 1. Omitted requestId is deterministically injected without mutating caller input.
  const originalRequest: Record<string, unknown> = { operation: "taskCreate", projectId: "proj-1" };
  const injected = prepareDesktopCommandWriteParams(
    { command: "manage", request: originalRequest },
    cmdId,
  );
  expect((injected.request as Record<string, unknown>).requestId).toBe(cmdId);
  expect(originalRequest.requestId).toBeUndefined();

  // 2. Mismatched requestId & missing request object are rejected fail-closed BEFORE dispatch (notDispatched=true).
  let mismatchErr: unknown = null;
  try {
    prepareDesktopCommandWriteParams(
      {
        command: "manage",
        request: { operation: "taskCreate", requestId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
      },
      cmdId,
    );
  } catch (err) {
    mismatchErr = err;
  }
  expect(isNotDispatchedError(mismatchErr)).toBe(true);

  let missingReqErr: unknown = null;
  try {
    prepareDesktopCommandWriteParams({ command: "manage" }, cmdId);
  } catch (err) {
    missingReqErr = err;
  }
  expect(isNotDispatchedError(missingReqErr)).toBe(true);

  // 3. Real Core summary(task) response WITHOUT echoed requestId/commandId -> accepted cleanly!
  const realCoreSummary = {
    id: "task-real-101",
    revision: 1,
    channelSequence: 0,
    owner: "local-desktop",
    mode: "scheduled",
    interactionMode: "interactive",
    objective: "Run daily nightly suite",
    threadId: "thread-task-101",
    schedule: null,
    nextRunAt: 1797865200,
    paused: false,
    cancelled: false,
    tokenBudget: null,
    maxTurns: null,
    maxActiveSeconds: null,
    runs: [],
    runCount: 0,
    archivedRunCount: 0,
    runsComplete: true,
    pendingQuestions: 0,
  };
  const okRealSummary = interpretDesktopCommandWriteResponse<{ id: string }>(
    realCoreSummary,
    cmdId,
    "desktop.command",
    taskCreateParams,
  );
  expect(okRealSummary.admissionState).toBe("accepted");
  expect(okRealSummary.submissionUnknown).toBe(false);
  expect(okRealSummary.receipt?.id).toBe("task-real-101");

  // 4. Bare { requestId } stub WITHOUT real task summary (or partial/mismatched/null) -> UNKNOWN!
  for (const invalidTaskCreateResp of [
    { requestId: cmdId },
    { commandId: cmdId },
    { id: "task-only-id-no-summary" },
    { ...realCoreSummary, requestId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" },
    { ...realCoreSummary, submissionUnknown: true },
    { ...realCoreSummary, accepted: false },
    {},
    null,
  ]) {
    let thrown: { submissionUnknown?: boolean; commandId?: string } | null = null;
    try {
      interpretDesktopCommandWriteResponse(
        invalidTaskCreateResp,
        cmdId,
        "desktop.command",
        taskCreateParams,
      );
    } catch (err) {
      thrown = err as { submissionUnknown?: boolean; commandId?: string };
    }
    expect(thrown?.submissionUnknown).toBe(true);
    expect(thrown?.commandId).toBe(cmdId);
  }

  // 5. Generic desktop.command write also rejects bare { requestId } stub without substantive receipt body.
  let bareGenericErr: { submissionUnknown?: boolean } | null = null;
  try {
    interpretDesktopCommandWriteResponse(
      { requestId: cmdId },
      cmdId,
      "desktop.command",
      { command: "projectless", request: { operation: "directory", requestId: cmdId } },
    );
  } catch (err) {
    bareGenericErr = err as { submissionUnknown?: boolean };
  }
  expect(bareGenericErr?.submissionUnknown).toBe(true);

  // 6. Dropped taskCreate response -> UNKNOWN persists lock in cross-navigation store, second click dispatches 0 writes,
  //    dismissing notice hides banner ONLY without releasing lock, and reconcilePendingTaskCreate settles via tasks.read receipt!
  resetPendingTaskCreateStoreForTests();
  const dropHost = createMockWorkbenchHost({
    unknownNextWrite: true,
    taskReceiptOutcome: "accepted",
  });
  const firstAttempt = await createNativeTask({
    host: dropHost,
    values: {
      objective: "Nightly drop recovery test",
      projectId: "proj-areal",
      cwd: "",
      frequency: "daily",
      localTime: "04:00",
      intervalMinutes: 60,
      delivery: "thread",
    },
    generateUuid: () => cmdId,
  });
  expect(firstAttempt).toEqual({
    status: "unknown",
    commandId: cmdId,
    projectId: "proj-areal",
  });
  expect(dropHost.writeCalls.length).toBe(1);
  expect(getPendingTaskCreate(dropHost)?.requestId).toBe(cmdId);

  // Even without passing pendingLock explicitly (simulating remount after Chat round-trip) AND after dismissing notice,
  // createNativeTask reads the cross-navigation store and dispatches 0 new writes!
  dismissPendingTaskCreateNotice(dropHost);
  expect(getPendingTaskCreate(dropHost)?.noticeDismissed).toBe(true);
  let secondUuidGenerated = false;
  const secondClick = await createNativeTask({
    host: dropHost,
    values: {
      objective: "Nightly drop recovery test",
      projectId: "proj-areal",
      cwd: "",
      frequency: "daily",
      localTime: "04:00",
      intervalMinutes: 60,
      delivery: "thread",
    },
    generateUuid: () => {
      secondUuidGenerated = true;
      return "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    },
  });
  expect(secondClick.status).toBe("blocked");
  expect(secondUuidGenerated).toBe(false);
  expect(dropHost.writeCalls.length).toBe(1);

  // Authoritative checkPendingTaskCreateReceipt via tasks.read(operation="receipt") settles & releases lock!
  const settled = await checkPendingTaskCreateReceipt(dropHost);
  expect(settled).toEqual({ status: "accepted", taskId: "task-settled-900" });
  expect(dropHost.taskReceiptCalls).toEqual([{ projectId: "proj-areal", requestId: cmdId }]);
  expect(getPendingTaskCreate(dropHost)).toBe(null);

  // Late / stale receipt response from an earlier request MUST NOT clear or corrupt a newer lock!
  let releaseLateReceipt!: () => void;
  const staleCheckHost = createMockWorkbenchHost();
  const origStaleRead = staleCheckHost.workbenchRead!.bind(staleCheckHost);
  staleCheckHost.workbenchRead = async <T = Record<string, unknown>>(
    method: Parameters<NonNullable<typeof staleCheckHost.workbenchRead>>[0],
    params?: Record<string, unknown>,
    context?: { projectId?: string; serviceGeneration?: string },
  ): Promise<T> => {
    if (method === "tasks.read" && params?.operation === "receipt") {
      await new Promise<void>((resolve) => {
        releaseLateReceipt = resolve;
      });
      return {
        requestId: params.requestId,
        submissionUnknown: false,
        receipt: { id: "task-late-settled" },
      } as T;
    }
    return origStaleRead<T>(method, params, context);
  };
  setPendingTaskCreate(staleCheckHost, {
    projectId: "proj-areal",
    requestId: cmdId,
    objective: "First pending create",
  });
  const latePromise = checkPendingTaskCreateReceipt(staleCheckHost);
  const newerReqId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  setPendingTaskCreate(staleCheckHost, {
    projectId: "proj-areal",
    requestId: newerReqId,
    objective: "Newer lock",
  });
  releaseLateReceipt();
  expect(await latePromise).toEqual({ status: "stale" });
  expect(getPendingTaskCreate(staleCheckHost)?.requestId).toBe(newerReqId);
  resetPendingTaskCreateStoreForTests();

  // Direct reconcilePendingTaskCreate check for stillUnknown & definitive rejection.
  const pendingRef = { projectId: "proj-areal", requestId: cmdId };
  const stillPendingHost = createMockWorkbenchHost({ taskReceiptOutcome: "stillUnknown" });
  expect(await reconcilePendingTaskCreate({ host: stillPendingHost, pending: pendingRef })).toEqual({
    status: "stillUnknown",
  });

  const rejectedHost = createMockWorkbenchHost({ taskReceiptOutcome: "rejected" });
  const rejectedRes = await reconcilePendingTaskCreate({ host: rejectedHost, pending: pendingRef });
  expect(rejectedRes.status).toBe("rejected");
});

test("routing seam locks Settings/Tasks to native and keeps Bots/Trajectory on on-demand Mode A WebView", () => {
  expect(resolveSurfaceRuntimeMode("settings")).toBe("native");
  expect(resolveSurfaceRuntimeMode("tasks")).toBe("native");
  expect(resolveSurfaceRuntimeMode("bots")).toBe("mode_a_webview");
  expect(resolveSurfaceRuntimeMode("trajectory")).toBe("mode_a_webview");
});

test("native Settings exposes all 15 Electron-parity pages and maintains clean EN / zh-CN locale parity", () => {
  expect(NATIVE_SETTINGS_PAGE_IDS).toEqual([
    "general",
    "appearance",
    "usage",
    "plugins",
    "snapshots",
    "browser",
    "worktree",
    "hooks",
    "models",
    "session",
    "cloud",
    "trajectory",
    "mobile",
    "labs",
    "diagnostics",
  ]);
  expect(NATIVE_SETTINGS_PAGE_IDS.length).toBe(15);

  const en = settingsCopy("en");
  const zh = settingsCopy("zh-CN");
  for (const id of NATIVE_SETTINGS_PAGE_IDS) {
    expect(en.nav[id].length > 0).toBe(true);
    expect(zh.nav[id].length > 0).toBe(true);
    expect(en.subtitles[id].length > 0).toBe(true);
    expect(zh.subtitles[id].length > 0).toBe(true);
  }
});

test("Settings capabilities strictly enforce fail-closed readOnly and older-Host zero-write gating", async () => {
  const roHost = createMockWorkbenchHost({ readOnly: true });
  const roCaps = resolveNativeSettingsCapabilities({
    capabilities: roHost.authority?.()?.capabilities,
    readOnly: true,
    hasSetProjectlessDirectory: true,
  });
  expect(roCaps.readOnly).toBe(true);
  expect(roCaps.canWriteLibrary).toBe(false);
  expect(roCaps.canWriteWorktree).toBe(false);
  expect(roCaps.canWriteProvidersDefault).toBe(false);
  expect(roCaps.canWritePlugins).toBe(false);
  expect(roCaps.canChooseTaskFolder).toBe(false);

  const blocked = await executeGuardedSettingsWrite({
    host: roHost,
    allowed: roCaps.canWriteLibrary,
    controlKey: "library:preventSleep",
    method: "library.command",
    payload: { operation: "settings", key: "preventSleep", value: false },
    isLocked: () => false,
    onUnknown: () => {},
  });
  expect(blocked.status).toBe("blocked");
  expect(roHost.writeCalls.length).toBe(0);

  // Older Host (hostRestartRequired) disables all writes fail-closed.
  const olderHost = createMockWorkbenchHost({ olderHost: true });
  const olderCaps = resolveNativeSettingsCapabilities({
    capabilities: olderHost.authority?.()?.capabilities,
    hasSetProjectlessDirectory: true,
  });
  expect(olderCaps.olderHost).toBe(true);
  expect(olderCaps.readOnly).toBe(true);
  const limited = resolveNativeSettingsCapabilities({
    capabilities: { ...olderHost.authority!()!.capabilities, hostRestartRequired: false, managementRestartRequired: true },
  });
  expect(limited.readOnly).toBe(true);
  expect(limited.olderHost).toBe(true);
  expect(olderCaps.canWriteLibrary).toBe(false);
  expect(olderCaps.canWriteWorktree).toBe(false);
  expect(olderCaps.canWriteProvidersDefault).toBe(false);
  expect(canWriteNativeTasks(olderHost)).toBe(false);
  expect(olderHost.writeCalls.length).toBe(0);

  // scopedSettingsCapabilities from Host restricts writableOps precisely.
  const scopedCaps = resolveNativeSettingsCapabilities({
    capabilities: {
      canSend: true,
      canLoadHistory: false,
      canCheckReceipt: true,
      canManage: true,
      canManageSurface: true,
      scopedSettingsCapabilities: {
        pages: ["general", "appearance", "browser"],
        writableOps: ["library.command.settings"],
      },
    },
    hasSetProjectlessDirectory: false,
  });
  expect(scopedCaps.canWriteLibrary).toBe(true);
  expect(scopedCaps.canWriteWorktree).toBe(false);
  expect(scopedCaps.canWriteProvidersDefault).toBe(false);
  expect(scopedCaps.canWritePlugins).toBe(false);
});

test("Settings write guard preserves commandId lock on submissionUnknown and reconciles via readWorkbenchCommandReceipt", async () => {
  const host = createMockWorkbenchHost({
    unknownNextWrite: true,
    reconcileStatus: "stillUnknown",
  });
  const pending: Record<string, PendingSettingsUnknown> = {};
  const cmdId = "11111111-1111-4111-8111-111111111111";

  const first = await executeGuardedSettingsWrite({
    host,
    allowed: true,
    controlKey: "library:preventSleep",
    method: "library.command",
    payload: { operation: "settings", key: "preventSleep", value: false },
    isLocked: (k) => Boolean(pending[k]),
    onUnknown: (entry) => {
      pending[entry.controlKey] = entry;
    },
    generateUuid: () => cmdId,
  });
  expect(first.status).toBe("unknown");
  expect(pending["library:preventSleep"]?.commandId).toBe(cmdId);
  expect(host.writeCalls.length).toBe(1);

  // Repeat write while locked MUST be blocked with zero extra dispatch.
  const second = await executeGuardedSettingsWrite({
    host,
    allowed: true,
    controlKey: "library:preventSleep",
    method: "library.command",
    payload: { operation: "settings", key: "preventSleep", value: true },
    isLocked: (k) => Boolean(pending[k]),
    onUnknown: () => {},
  });
  expect(second.status).toBe("blocked");
  expect(host.writeCalls.length).toBe(1);

  // Reconcile while stillUnknown preserves lock.
  const stillStatus = await reconcilePendingSettingsWrite({
    host,
    entry: pending["library:preventSleep"],
    canReconcile: true,
  });
  expect(stillStatus).toBe("stillUnknown");
  expect(host.reconcileCalls).toEqual([{ commandId: cmdId, method: "library.command" }]);

  // Reconcile returning accepted settles cleanly.
  const settledHost = createMockWorkbenchHost({ reconcileStatus: "accepted" });
  const acceptedStatus = await reconcilePendingSettingsWrite({
    host: settledHost,
    entry: pending["library:preventSleep"],
    canReconcile: true,
  });
  expect(acceptedStatus).toBe("accepted");
});

test("native Tasks controller handles list, create, update, pause/resume, runNow, delete, and read-only gating", async () => {
  const host = createMockWorkbenchHost();
  const catalog = await loadNativeTasksCatalog({
    host,
    projects: [{ projectId: "proj-areal", name: "AReaL-Harness" }],
    viewEpoch: 1,
  });
  expect(catalog.tasks.length).toBe(2);
  expect(formatScheduleSummary(catalog.tasks[0], "en")).toContain("Daily at 02:30");

  const schedule = buildScheduleV2FromForm({
    frequency: "interval",
    localTime: "09:00",
    intervalMinutes: 30,
  });
  expect(schedule.rule.kind).toBe("interval");

  const created = await createNativeTask({
    host,
    values: {
      objective: "Summarize open pull requests",
      frequency: "daily",
      localTime: "08:30",
      intervalMinutes: 60,
      projectId: "__independent__",
      cwd: "/workspace/custom-task-dir",
      delivery: "thread",
    },
    generateUuid: () => "22222222-2222-4222-8222-222222222222",
  });
  expect(created.status).toBe("accepted");
  expect(host.writeCalls[0].method).toBe("desktop.command");

  const paused = await mutateNativeTask({
    host,
    task: SAMPLE_TASKS[0],
    operation: "taskPause",
    generateUuid: () => "33333333-3333-4333-8333-333333333333",
  });
  expect(paused.status).toBe("accepted");

  const runNow = await mutateNativeTask({
    host,
    task: SAMPLE_TASKS[0],
    operation: "taskRunNow",
    generateUuid: () => "44444444-4444-4444-8444-444444444444",
  });
  expect(runNow.status).toBe("accepted");

  const updated = await mutateNativeTask({
    host,
    task: SAMPLE_TASKS[0],
    operation: "taskUpdate",
    patch: { objective: "Updated nightly objective", frequency: "daily", localTime: "03:00" },
    generateUuid: () => "55555555-5555-4555-8555-555555555555",
  });
  expect(updated.status).toBe("accepted");

  const deleted = await mutateNativeTask({
    host,
    task: SAMPLE_TASKS[0],
    operation: "taskDelete",
    generateUuid: () => "66666666-6666-4666-8666-666666666666",
  });
  expect(deleted.status).toBe("accepted");

  // Read-only host rejects mutations with zero writes.
  const roHost = createMockWorkbenchHost({ readOnly: true });
  const roRes = await mutateNativeTask({
    host: roHost,
    task: SAMPLE_TASKS[0],
    operation: "taskRunNow",
  });
  expect(roRes.status).toBe("blocked");
  expect(roHost.writeCalls.length).toBe(0);
});

test("resolveNativeTaskRunJump enforces navEpoch stale guard, opens coreThread, and falls back to inspector_only", async () => {
  // 1. Happy path -> navigated
  let navEpoch = 0;
  let openedTarget: { projectId: string; threadId: string; serviceGeneration: string } | null =
    null;
  const host = createMockWorkbenchHost({ resolveTaskOutcome: "coreThread" });
  const ok = await resolveNativeTaskRunJump({
    host,
    sourceProjectId: "proj-areal",
    taskId: "task-nightly-bench",
    run: SAMPLE_TASKS[0].runs![0],
    allocateNavEpoch: () => ++navEpoch,
    getCurrentNavEpoch: () => navEpoch,
    isDisposed: () => false,
    getLiveServiceGeneration: () => "svc-1",
    openResolvedThread: async (target) => {
      openedTarget = target;
      return true;
    },
  });
  expect(ok.outcome).toBe("navigated");
  expect(openedTarget).toEqual({
    projectId: "proj-areal",
    serviceGeneration: "svc-1",
    threadId: "thread-task-101",
    expectedNavEpoch: 1,
  });

  // 2. Stale navEpoch across await -> rejected_stale, never calls openResolvedThread
  let staleNavEpoch = 10;
  let staleOpened = false;
  let releaseResolve!: () => void;
  const slowHost = createMockWorkbenchHost();
  slowHost.resolveTaskRunThread = async () => {
    await new Promise<void>((r) => {
      releaseResolve = r;
    });
    return {
      kind: "coreThread",
      projectId: "proj-areal",
      serviceGeneration: "svc-1",
      threadId: "thread-task-101",
    };
  };
  const jumpPromise = resolveNativeTaskRunJump({
    host: slowHost,
    sourceProjectId: "proj-areal",
    taskId: "task-nightly-bench",
    allocateNavEpoch: () => ++staleNavEpoch,
    getCurrentNavEpoch: () => staleNavEpoch,
    isDisposed: () => false,
    getLiveServiceGeneration: () => "svc-1",
    openResolvedThread: async () => {
      staleOpened = true;
      return true;
    },
  });
  // User navigates elsewhere while resolveTaskRunThread is in flight.
  staleNavEpoch += 1;
  releaseResolve();
  const staleRes = await jumpPromise;
  expect(staleRes.outcome).toBe("rejected_stale");
  expect(staleOpened).toBe(false);

  // 3. inspectorOnly -> returns inspector_only cleanly
  const inspHost = createMockWorkbenchHost({ resolveTaskOutcome: "inspectorOnly" });
  const inspRes = await resolveNativeTaskRunJump({
    host: inspHost,
    sourceProjectId: "proj-areal",
    taskId: "task-nightly-bench",
    run: SAMPLE_TASKS[0].runs![1],
    allocateNavEpoch: () => ++navEpoch,
    getCurrentNavEpoch: () => navEpoch,
    isDisposed: () => false,
    getLiveServiceGeneration: () => "svc-1",
    openResolvedThread: async () => true,
  });
  expect(inspRes.outcome).toBe("inspector_only");
});

test("headless UI: Native Settings preserves default model on project.models error, renders all 7 pages, and switches theme cleanly", async () => {
  const app = await open("./visual/ProdNativeSettingsModelsApp.tsx", {
    platform: "macos",
    width: 1040,
    height: 720,
    colorScheme: "light",
  });
  await app.waitFor("id:native.settings.shell");
  await app.waitFor("id:settings.models.projectDiagnostic");

  // All 15 nav entries present (Slice 5A full Electron parity).
  for (const pageId of SETTINGS_NAV_GROUPS.flatMap((g) => g.pages)) {
    expect(app.count(`id:settings.nav.${pageId}`)).toBe(1);
  }
  expect(app.count("id:settings.nav.usage")).toBe(1);
  expect(app.count("id:settings.nav.hooks")).toBe(1);
  expect(app.count("id:settings.nav.mobile")).toBe(1);

  // Diagnostic notice visible, provider list preserved, and standalone Default Model card removed.
  expect(app.texts().some((t) => t.includes("Anthropic"))).toBe(true);
  expect(app.count("id:settings.models.provider.anthropic")).toBe(1);
  expect(app.count("id:settings.models.default.select")).toBe(0);

  // Navigate to Worktree -> InlinePathField with native folder picker button exists.
  await app.press("id:settings.nav.worktree");
  await app.waitFor("id:settings.page.worktree");
  await app.waitFor("id:settings.worktree.root.field.browse");

  // Navigate to Browser -> runtime status & provider mode visible.
  await app.press("id:settings.nav.browser");
  await app.waitFor("id:settings.page.browser");
  await app.waitFor("id:settings.browser.runtimePhase");
  await app.waitFor("id:settings.browser.effectiveMode");

  // Navigate to Session Config -> inspected model & permission selector visible.
  await app.press("id:settings.nav.session");
  await app.waitFor("id:settings.page.session");
  await app.waitFor("id:settings.session.permission");

  // Navigate to Plugins / MCP -> plugins, MCP servers, skills visible across tabs.
  await app.press("id:settings.nav.plugins");
  await app.waitFor("id:settings.page.plugins");
  await app.waitFor("id:settings.plugins.item.plugin-review");
  await app.press("id:settings.plugins.tab.mcp");
  await app.waitFor("id:settings.mcp.item.mcp-github");
  expect(app.accessibility("id:settings.plugins.tab.mcp")?.selected).toBe(true);
  expect(app.accessibility("id:settings.plugins.tab.plugins")?.selected).toBe(false);

  // Navigate to Appearance -> toggle dark theme.
  await app.press("id:settings.nav.appearance");
  await app.waitFor("id:settings.page.appearance");
  await app.press("id:settings.appearance.theme.dark");
  await app.waitFor("id:settings.appearance.fontSize");
});

test("headless UI: AppShell toggles Chat <-> native Tasks without unmounting or killing running TerminalPane PTY, and opens native Settings window", async () => {
  const app = await open("./visual/ProdNativeTasksApp.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    colorScheme: "light",
  });
  await app.waitFor("id:workspace.titlebar");

  // Start terminal pane and confirm it mounts.
  await app.press("id:terminal.toggle");
  await app.waitFor("id:terminal.pane");

  // Toggle Chat -> native Tasks -> Back to Chat on same thread: TerminalPane stays mounted & alive!
  await app.press("id:surface.tasks");
  await app.waitFor("id:native.tasks.root");
  await app.waitFor("id:tasks.row.task-nightly-bench");
  await app.press("id:tasks.backToChat");
  await app.waitFor("id:workspace.titlebar");
  await app.waitFor("id:terminal.pane");
  expect(app.count("id:terminal.pane")).toBe(1);

  // Re-enter native Tasks -> open detail sheet -> click inspectorOnly run -> click coreThread run!
  await app.press("id:surface.tasks");
  await app.waitFor("id:native.tasks.root");
  await app.press("id:tasks.row.task-nightly-bench.details");
  await app.waitFor("id:tasks.detail.sheet");
  await app.waitFor("id:tasks.run.open.run-100");
  await app.press("id:tasks.run.open.run-100");
  await app.waitFor("id:tasks.detail.inspectorOnly");

  // Click coreThread run jumps smoothly back to Chat on thread-task-101!
  await app.press("id:tasks.run.open.run-101");
  await app.waitFor("id:workspace.titlebar");
  await app.waitFor("id:terminal.pane");
  expect(app.count("id:native.tasks.root")).toBe(0);
  expect(app.count("id:terminal.pane")).toBe(1);
});

test("headless UI (P1-2): Host with manage surface but missing task write ops in scopedSettingsCapabilities disables all Tasks write controls", async () => {
  const app = await open("./ScopedTasksReadOnlyProbe.tsx", {
    platform: "macos",
    width: 1120,
    height: 740,
    colorScheme: "light",
  });
  await app.waitFor("id:native.tasks.root");
  await app.waitFor("id:tasks.readonly.notice");
  await app.waitFor("id:tasks.detail.sheet");

  expect(app.accessibility("id:tasks.new")?.disabled).toBe(true);
  expect(app.accessibility("id:tasks.row.task-nightly-bench.toggle")?.disabled).toBe(true);
  expect(app.accessibility("id:tasks.row.task-nightly-bench.runNow")?.disabled).toBe(true);
  expect(app.accessibility("id:tasks.detail.edit")?.disabled).toBe(true);
  expect(app.accessibility("id:tasks.detail.delete")?.disabled).toBe(true);
  expect(app.accessibility("id:tasks.detail.runNow")?.disabled).toBe(true);
});

test("headless UI (P1-3): dropped taskCreate lock survives Tasks -> Chat -> Tasks round-trip, Hide notice preserves lock, and matching receipt settles cleanly", async () => {
  const app = await open("./TasksPendingLockProbe.tsx", {
    platform: "macos",
    width: 1440,
    height: 900,
    colorScheme: "light",
  });
  await app.waitFor("id:workspace.titlebar");

  // 1. Enter Tasks, create a task whose response drops (UNKNOWN).
  await app.press("id:surface.tasks");
  await app.waitFor("id:native.tasks.root");
  await app.press("id:tasks.new");
  await app.waitFor("id:tasks.editor.dialog");
  await app.type("id:tasks.editor.objective", "Nightly cross-nav lock test");
  await app.press("id:tasks.editor.submit");
  await app.waitFor("id:tasks.editor.pendingCreate");
  expect(app.accessibility("id:tasks.editor.submit")?.disabled).toBe(true);

  // 2. Close dialog, navigate Tasks -> Chat (unmount) -> Tasks (remount): lock MUST survive!
  await app.press("id:tasks.editor.cancel");
  await app.press("id:tasks.backToChat");
  await app.waitFor("id:workspace.titlebar");
  await app.press("id:surface.tasks");
  await app.waitFor("id:native.tasks.root");
  await app.waitFor("id:tasks.pendingCreate.notice");
  expect(app.accessibility("id:tasks.new")?.disabled).toBe(true);
  expect(app.accessibility("id:tasks.lock.probe.stats")?.name).toBe(
    "creates=1 checks=0 sameId=false",
  );

  // 3. First receipt check returns stillUnknown -> click Hide notice -> notice hides ONLY, lock stays active!
  await app.press("id:tasks.pendingCreate.check");
  await app.waitFor("id:tasks.pendingCreate.dismiss");
  await app.press("id:tasks.pendingCreate.dismiss");
  await app.waitFor("id:tasks.pendingCreate.reopen");
  expect(app.count("id:tasks.pendingCreate.notice")).toBe(0);
  expect(app.accessibility("id:tasks.new")?.disabled).toBe(true);
  expect(app.accessibility("id:tasks.lock.probe.stats")?.name).toBe(
    "creates=1 checks=1 sameId=false",
  );

  // 4. Reopen notice and check receipt again -> authoritative accepted settles and unlocks New task,
  //    confirming total create writes stayed 1 and both receipt checks queried the EXACT original requestId!
  await app.press("id:tasks.pendingCreate.reopen");
  await app.waitFor("id:tasks.pendingCreate.notice");
  await app.press("id:tasks.pendingCreate.check");
  await app.waitFor("id:tasks.pendingCreate.notice", { state: "gone" });
  expect(app.accessibility("id:tasks.new")?.disabled).toBe(false);
  expect(app.accessibility("id:tasks.lock.probe.stats")?.name).toBe(
    "creates=1 checks=2 sameId=true",
  );
});

test("An older Host explains all settings pages without permission notices", async () => {
  const app = await open("./OldHostSettingsProbe.tsx", { platform: "macos", width: 1120, height: 900 });
  await app.waitFor("id:native.settings.shell");
  for (const id of NATIVE_SETTINGS_PAGE_IDS) {
    if (id === "diagnostics") { await app.press("id:settings.nav.general"); await app.press("id:settings.general.openDiagnostics"); }
    else await app.press(`id:settings.nav.${id}`);
    expect(app.count("id:settings.olderHost")).toBe(1);
    expect(app.count("id:settings.readonly.notice")).toBe(0);
    expect(app.count("id:settings.plugins.readOnly")).toBe(0);
    expect(app.count("id:settings.browser.olderHost")).toBe(0);
  }
});

test("Thirteen project failures collapse and retain per-project retries", async () => {
  const app = await open("./OldHostTasksProbe.tsx", { platform: "macos", width: 1120, height: 900 });
  await app.waitFor("id:tasks.row.task-nightly-bench");
  expect(app.count("id:tasks.olderHost")).toBe(1);
  expect(app.texts().some(t => t.includes("Desktop app owns this Host."))).toBe(true);
  expect(app.count("id:tasks.readonly.notice")).toBe(0);
  expect(app.count("id:tasks.syncSummary")).toBe(1);
  expect(app.count("id:tasks.retry.12")).toBe(0);
  await app.press("id:tasks.toggleFailures");
  await app.waitFor("id:tasks.retry.12");
  expect(app.texts().some(text => text.includes("Host write failed"))).toBe(false);
});

test("Labs Bots switch updates the live sidebar in both directions", async () => {
  const app = await open("./visual/ProdNativeTasksApp.tsx", { platform: "macos", width: 1280, height: 900 });
  await app.waitFor("id:surface.settings");
  expect(app.count("id:surface.bots")).toBe(0);
  await app.press("id:surface.settings");
  await app.press("id:settings.nav.labs");
  await app.press("id:settings.labs.bots.switch");
  await app.window("native-settings").pressClose();
  await app.waitFor("id:surface.bots");
  await app.press("id:surface.bots");
  await app.waitFor("id:slot.surface.bots");
  await app.press("id:surface.settings");
  await app.waitUntil(() => app.windowIds().includes("native-settings"));
  await app.press("id:settings.nav.labs");
  await app.waitFor("id:settings.labs.bots.switch");
  await app.press("id:settings.labs.bots.switch");
  await app.waitUntil(() => app.count("id:surface.bots") === 0);
  expect(app.count("id:slot.surface.bots")).toBe(0);
  await app.press("id:settings.labs.bots.switch");
  await app.waitFor("id:surface.bots");
  await app.press("id:settings.labs.reset");
  expect(app.count("id:surface.bots")).toBe(0);
  const reopened = await open("./visual/ProdNativeTasksApp.tsx", { platform: "macos", storage: app.storage() });
  await reopened.waitFor("id:surface.settings");
  expect(reopened.count("id:surface.bots")).toBe(0);
});

test("Partial Host keeps supported Settings writable and explains only missing methods", async () => {
  const caps = resolveNativeSettingsCapabilities({
    capabilities: createMockWorkbenchHost({ partialHost: true }).authority!()!.capabilities,
    hasSetProjectlessDirectory: true,
  });
  expect(caps.readOnly).toBe(false);
  expect(caps.canWriteLibrary && caps.canWriteWorktree && caps.canWriteSessionConfig).toBe(true);
  expect(caps.canWriteProvidersApply && caps.canWriteProvidersDefault && caps.canChooseTaskFolder).toBe(true);
  expect(caps.canWritePlugins).toBe(false);
  const app = await open("./PartialSettingsProbe.tsx", { platform: "macos", width: 1120, height: 900 });
  await app.waitFor("id:settings.models.workbench");
  expect(app.count("id:settings.models.default.select")).toBe(0);
  expect(app.count("id:settings.olderHost")).toBe(0);
  await app.press("id:settings.nav.plugins");
  await app.waitFor("id:settings.olderHost");
  expect(app.count("id:settings.plugins.readOnly")).toBe(0);
  expect(app.texts().some(t => t.includes("Desktop app owns this Host."))).toBe(true);
  await app.press("id:settings.nav.worktree");
  expect(app.count("id:settings.olderHost")).toBe(0);
});

test("Compact unsupported native controls have short bilingual labels", async () => {
  const app = await open("./OldHostSettingsProbe.tsx", { platform: "macos", width: 900, height: 720 });
  await app.press("id:settings.nav.snapshots");
  await app.waitFor("id:settings.snapshots.registerShortcut.unavailable");
  expect(app.texts()).toContain("Not supported");
  expect(settingsCopy("zh-CN").nativeUnavailableLabel).toBe("暂不支持");
});

test("A partial Host keeps independent controls on a mixed page available", () => {
  const caps = resolveNativeSettingsCapabilities({
    capabilities: createMockWorkbenchHost({ partialHost: true, writeMethods: ["feedback.command"] }).authority!()!.capabilities,
    page: "trajectory",
  });
  expect(caps.olderHost).toBe(true);
  expect(caps.readOnly).toBe(false);
  expect(caps.missingMethod("feedback.command")).toBe(false);
  expect(caps.missingMethod("trajectory.command")).toBe(true);
  expect(olderHostMessage("zh-CN", "Desktop app owns this Host. Restart it from that app when idle. NSH will reconnect automatically."))
    .toContain("通过原桌面应用重启服务");
});

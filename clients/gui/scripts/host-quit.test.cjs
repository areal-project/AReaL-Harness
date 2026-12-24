"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { confirmHostStop, hostActivityLabel } = require("../app/src/core/host-quit.cjs");
const { setNativeLocale } = require("@areal/workbench/node/native-i18n");
const { validateShellResponse } = require("@areal/workbench/shell-ipc");

const operation = { requestId: "stop-request", kind: "stopHost", phase: "completed", targets: [] };

function fixture(activity, choices = []) {
  const dialogs = [];
  const stops = [];
  return {
    dialogs,
    stops,
    backend: {
      desktopOwner: { target: { home: "home", hostId: "id", generation: "gen" } },
      readHostActivity: async () => {
        if (activity instanceof Error) throw activity;
        return activity;
      },
      requestHostStop: async (request) => {
        stops.push(request);
        return { stopped: true, operation, receipt: { private: true } };
      },
    },
    notify: async (options) => {
      dialogs.push(options);
      assert.ok(choices.length, "no unexpected native confirmation");
      return { response: choices.shift() };
    },
  };
}
const idle = {
  complete: true,
  projects: [{ projectId: "cli-only", state: "observed", activeTurns: 0, idleAllowed: true }],
  totalActiveTasks: 0,
};
const active = {
  complete: true,
  projects: [{ projectId: "cli-only", state: "observed", activeTurns: 1, idleAllowed: false }],
  totalActiveTasks: 0,
};

function quitFixture(overrides = {}) {
  const { EventEmitter } = require("node:events");
  const { createQuitCoordinator } = require("../app/src/core/generated/quit-coordinator.cjs");
  const events = [];
  const relaunched = [];
  const exited = [];
  const dialogs = [];
  let release;
  const ready = new Promise((resolve) => {
    release = resolve;
  });
  const frame = { url: "areal-ui://app/" };
  const owner = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    mainFrame: frame,
  });
  const win = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    webContents: owner,
  });
  let alive = overrides.alive ?? true;
  let responsive = overrides.responsive ?? true;
  let preloadFailed = overrides.preloadFailed ?? false;
  let preloadActive = overrides.preloadActive ?? true;
  let quitCalls = 0;
  let shutdownCalls = 0;
  let prepareQuitCalls = 0;
  let completeQuitCalls = [];
  let settleWindowCalls = 0;
  let customSettleWindow = async () => {
    settleWindowCalls++;
  };
  const dialogResponses = Array.isArray(overrides.dialogResponses)
    ? [...overrides.dialogResponses]
    : null;
  const coordinator = createQuitCoordinator({
    now: overrides.now,
    releasePackageForInstall: overrides.releasePackageForInstall,
    app: {
      isPackaged: false,
      getPath: () => "/tmp/areal-quit-test",
      quit: () => {
        quitCalls++;
      },
      relaunch: (opts) => {
        relaunched.push(opts);
      },
      exit: (code) => {
        exited.push(code);
      },
    },
    dialog: {
      showMessageBox: async (parent, options) => {
        const opts = options ?? parent;
        if (options) assert.equal(parent, win);
        overrides.onParent?.(options && parent);
        dialogs.push(opts);
        if (overrides.onDialog) return overrides.onDialog(opts);
        if (dialogResponses?.length) return { response: dialogResponses.shift() };
        if (overrides.assertIdleBeforeDialog !== false) {
          assert.equal(
            events.at(-1)?.value?.state,
            "idle",
            "native confirmation replaces progress",
          );
        }
        return { response: overrides.dialogResponse ?? 2 };
      },
    },
    showMessageBox: async (opts) => {
      dialogs.push(opts);
      if (overrides.onDialog) return overrides.onDialog(opts);
      if (dialogResponses?.length) return { response: dialogResponses.shift() };
      if (overrides.assertIdleBeforeDialog !== false) {
        assert.equal(events.at(-1)?.value?.state, "idle", "native confirmation replaces progress");
      }
      return { response: overrides.dialogResponse ?? 2 };
    },
    diagnostics: { record: () => {} },
    confirmHostStop: overrides.confirmHostStop ?? confirmHostStop,
    sendDesktopEvent: (target, channel, value) => {
      events.push({ channel, value });
      if (channel === "areal-core:quit-request") {
        if (overrides.rendererReply) {
          queueMicrotask(() => {
            coordinator.handleQuitDecision(
              { sender: target, senderFrame: frame },
              { id: value, ...overrides.rendererReply },
            );
          });
        } else if (overrides.autoAllowRenderer !== false) {
          queueMicrotask(() => {
            coordinator.handleQuitDecision(
              { sender: target, senderFrame: frame },
              { id: value, allowed: true },
            );
          });
        }
      }
    },
    getWindow: () => (overrides.noWindow ? undefined : win),
    isRendererAlive: () => alive,
    isRendererResponsive: () => responsive,
    hasPreloadFailed: () => preloadFailed,
    isPreloadActive: () => preloadActive,
    preloadReplyTimeoutMs: overrides.preloadReplyTimeoutMs,
    revealWindow: (opts) => {
      overrides.onReveal?.(opts);
    },
    announceWindowOpened: () => events.push({ channel: "opened" }),
    settleWindow: async (ownerWin, deadline) => customSettleWindow(ownerWin, deadline),
    getBackend: () =>
      overrides.backend ??
      (overrides.noBackend
        ? undefined
        : {
            desktopOwner: {
              target: overrides.target ?? { home: "home", hostId: "id", generation: "gen" },
            },
            serviceExited: overrides.serviceExited,
            abortLifecycle: overrides.abortLifecycle,
            installReadiness: overrides.installReadiness ?? (async () => "ready"),
            connecting: overrides.starting ? ready : undefined,
            releaseWhenUnused: overrides.releaseWhenUnused ?? (async () => {}),
            requestHostStop: overrides.stop ?? (async () => ({ stopped: true, operation })),
            waitForApplicationReady: () => (overrides.immediateReady ? Promise.resolve() : ready),
            readHostActivity: async () => overrides.activity ?? active,
            prepareQuit: async () => {
              prepareQuitCalls++;
              if (overrides.prepareQuitError) throw overrides.prepareQuitError;
            },
            completeApplicationQuit: async (opts) => {
              completeQuitCalls.push(opts);
              await overrides.releaseBoundary?.();
            },
            shutdown: async (options) => {
              overrides.onShutdown?.(options);
              shutdownCalls++;
            },
            reportLifecycleError: overrides.reportLifecycleError ?? (() => {}),
          }),
  });
  return {
    coordinator,
    context: {
      requestQuit: (intent, execPath) => coordinator.requestQuit(intent, execPath),
      get settleWindow() {
        return customSettleWindow;
      },
      set settleWindow(fn) {
        customSettleWindow = fn;
      },
      get quitting() {
        return coordinator.isQuitting();
      },
      get quitAttempt() {
        return coordinator.getQuitAttempt();
      },
      get exitReady() {
        return coordinator.isExitReady();
      },
    },
    owner,
    win,
    frame,
    events,
    dialogs,
    release,
    relaunched,
    exited,
    setAlive: (v) => {
      alive = v;
    },
    setResponsive: (v) => {
      responsive = v;
    },
    counts: () => ({
      quitCalls,
      shutdownCalls,
      prepareQuitCalls,
      completeQuitCalls,
      settleWindowCalls,
    }),
  };
}

test("application quit settles within four seconds after authenticated Host SIGKILL", async (t) => {
  const { hostLossQuit } = require("./support/lifecycle-fault-matrix.mts");
  const { SharedCoreBackend } = require("../app/src/core/service-client.cjs");
  const { HostClient } = require("@areal/client/node");
  const { spawn } = require("node:child_process");
  const { once } = require("node:events");
  const { mkdtemp, realpath, rm } = require("node:fs/promises");
  const { join } = require("node:path");
  const { setTimeout: delay } = require("node:timers/promises");
  const binary = process.env.AREAL_CORE_BIN ?? join(__dirname, "../../../target/debug/areal");
  const home = await realpath(await mkdtemp("/tmp/ah-quit-"));
  const host = spawn(binary, ["host", "run"], {
    env: { HOME: home, AREAL_HARNESS_HOME: home },
    stdio: "ignore",
  });
  const client = new HostClient();
  const done = once(host, "exit");
  t.after(async () => {
    client.close();
    if (host.exitCode === null && host.signalCode === null) host.kill();
    await done;
    await rm(home, { recursive: true, force: true });
  });
  const deadline = Date.now() + 15000;
  while (!require("node:fs").existsSync(join(home, "host/host.json"))) {
    assert.ok(host.exitCode === null && Date.now() < deadline, "isolated Host did not start");
    await delay(25);
  }
  const backend = new SharedCoreBackend({
    app: { getPath: () => home },
    home,
    hostHome: home,
    guiProfile: home,
    binary,
  });
  await backend.desktopOwner.connect(client, home, binary);
  const f = quitFixture({ backend });
  const result = await hostLossQuit(host, client.identity.pid, () => f.context.requestQuit());
  assert.deepEqual(result, { stopped: false, quitting: true });
  assert.ok(backend.disposed && f.context.exitReady);
  assert.deepEqual(f.dialogs, []);
});

test("explicit stop publishes the original blocker and leaves the application running", async () => {
  const failures = [];
  const refusal = { ...operation, phase: "blocked", blocker: { blockerRequestId: "original" } };
  const f = quitFixture({
    immediateReady: true,
    dialogResponse: 1,
    stop: async () => ({ stopped: false, operation: refusal }),
    reportLifecycleError: (error) => failures.push(error.operation),
  });
  await assert.rejects(f.coordinator.requestQuit("stop"), { code: "LIFECYCLE_INCOMPLETE" });
  assert.deepEqual(failures, [refusal]);
  assert.equal(f.coordinator.isQuitting(), false);
  assert.equal(f.counts().shutdownCalls, 0);
  assert.equal(f.dialogs.length, 1);
});

test("quit reports checking before backend readiness and disconnects after readiness", async () => {
  const f = quitFixture();
  const pending = f.context.requestQuit();
  await new Promise(setImmediate);
  assert.ok(
    f.events.some((event) => event.value?.phase === "checking"),
    "a pending backend must not leave quit without feedback",
  );
  assert.equal(f.context.requestQuit(), pending, "repeated quit joins the same attempt");
  f.release();
  assert.deepEqual(await pending, { stopped: false, quitting: true });
  assert.equal(f.counts().shutdownCalls, 1);
});

test("quit shows feedback before window cleanup and restores presentation on failure", async () => {
  const f = quitFixture();
  let fail;
  f.context.settleWindow = () =>
    new Promise((_resolve, reject) => {
      fail = reject;
    });
  const pending = f.context.requestQuit();
  await new Promise(setImmediate);
  assert.equal(f.events.at(-1).value.phase, "checking");
  assert.equal(f.context.quitting, false, "window cleanup retains IPC access");
  fail(new Error("window cleanup failed"));
  await assert.rejects(pending, /window cleanup failed/);
  assert.equal(f.events.at(-1).value.state, "idle");
  assert.equal(f.context.quitAttempt, null);
});

for (const [name, activity] of Object.entries({
  idle,
  active,
  tasks: { ...idle, totalActiveTasks: 1 },
  unknown: { ...idle, complete: false },
})) {
  test("ordinary quit disconnects without a stop or prompt: " + name, async () => {
    let releases = 0;
    const f = quitFixture({
      activity,
      immediateReady: true,
      stop: assert.fail,
      releaseWhenUnused: async () => {
        releases++;
      },
    });
    assert.deepEqual(await f.context.requestQuit(), { stopped: false, quitting: true });
    assert.equal(f.counts().shutdownCalls, 1);
    assert.equal(releases, 1);
    assert.deepEqual(f.dialogs, []);
  });
}
test("explicit stop keeps the generation shown before confirmation", async () => {
  const f = fixture(active);
  const expectedTarget = f.backend.desktopOwner.target;
  await confirmHostStop(f.backend, async () => {
    f.backend.desktopOwner.target = { ...expectedTarget, generation: "other" };
    return { response: 1 };
  });
  assert.deepEqual(f.stops, [{ strategy: "cancel", expectedTarget }]);
});
test("confirmed stop returns a validated quit operation", async () => {
  const f = fixture(active, [1]);
  const result = await confirmHostStop(f.backend, f.notify);
  assert.deepEqual(result, { stopped: true, operation });
  validateShellResponse("hostLifecycle", { operation: "quitInterface" }, result);
});
test("updater stop uses the same confirmed operation and incomplete cleanup stays visible", async () => {
  const f = fixture(active, [1]);
  f.backend.requestHostStop = async (request) => {
    f.stops.push(request);
    return { stopped: false, operation: { phase: "settlementIncomplete" } };
  };
  await assert.rejects(confirmHostStop(f.backend, f.notify), { code: "LIFECYCLE_INCOMPLETE" });
  assert.equal(f.dialogs.length, 1);
  assert.equal(f.stops.length, 1);
});
test("menu counts tasks and Turns separately and labels partial observations", () => {
  setNativeLocale("en");
  try {
    assert.equal(hostActivityLabel(active), "1 conversation turn is running");
    assert.equal(hostActivityLabel({ ...active, totalActiveTasks: 2 }), "2 tasks are running");
    assert.equal(
      hostActivityLabel({ ...active, complete: false, totalActiveTasks: 2 }),
      "At least 2 running tasks, some status unknown",
    );
    assert.equal(hostActivityLabel(idle), "Currently idle");
  } finally {
    setNativeLocale("zh-CN");
  }
});

test("quit succeeds when preload reports noSubscriber before React mounts quit guard", async () => {
  const f = quitFixture({
    alive: true,
    rendererReply: { allowed: false, reason: "noSubscriber" },
    immediateReady: true,
    activity: idle,
  });
  const result = await f.context.requestQuit("application");
  assert.deepEqual(result, { stopped: false, quitting: true });
  assert.equal(f.context.exitReady, true);
  assert.equal(f.counts().settleWindowCalls, 0, "noSubscriber skips renderer window-close gate");
  assert.equal(f.counts().prepareQuitCalls, 1);
  assert.equal(f.counts().shutdownCalls, 1);
  assert.deepEqual(f.counts().completeQuitCalls, [undefined]);
});

test("quit asks native Wait vs Discard on unresponsive renderer instead of silently discarding drafts", async () => {
  const f = quitFixture({
    alive: true,
    autoAllowRenderer: false,
    immediateReady: true,
    activity: idle,
    assertIdleBeforeDialog: false,
    dialogResponses: [0, 1],
  });
  const pending = f.context.requestQuit("application");
  await new Promise(setImmediate);
  // 第一次选“继续等待”，不能绕过草稿确认强退。
  f.win.emit("unresponsive");
  await new Promise(setImmediate);
  assert.equal(f.context.exitReady, false);
  assert.equal(f.coordinator.shouldPreventUnload(f.owner), false);
  // 第二次显式选“放弃未保存修改并退出”，才允许覆盖 unload 阻止并退出。
  f.win.emit("unresponsive");
  const result = await pending;
  assert.deepEqual(result, { stopped: false, quitting: true });
  assert.equal(f.context.exitReady, true);
  assert.equal(f.coordinator.shouldPreventUnload(f.owner), true);
});

test("relaunch preserves unsaved draft cancellation and never exits on cleanup failure", async () => {
  const canceled = quitFixture({
    alive: true,
    rendererReply: { allowed: false },
    immediateReady: true,
    activity: idle,
  });
  assert.deepEqual(
    await canceled.context.requestQuit(
      "relaunch",
      "/Applications/AReaL Harness GUI.app/Contents/MacOS/AReaL Harness GUI",
    ),
    { canceled: true },
  );
  assert.deepEqual(canceled.relaunched, []);
  assert.deepEqual(canceled.exited, []);
  assert.equal(canceled.context.exitReady, false);

  const failed = quitFixture({
    alive: false,
    immediateReady: true,
    activity: idle,
    prepareQuitError: new Error("GUI terminal cleanup unconfirmed"),
  });
  await assert.rejects(
    failed.context.requestQuit(
      "relaunch",
      "/Applications/AReaL Harness GUI.app/Contents/MacOS/AReaL Harness GUI",
    ),
    /GUI terminal cleanup unconfirmed/,
  );
  assert.deepEqual(failed.relaunched, []);
  assert.deepEqual(failed.exited, []);
  assert.equal(failed.context.exitReady, false);

  const succeeded = quitFixture({
    alive: false,
    immediateReady: true,
    activity: idle,
  });
  const ok = await succeeded.context.requestQuit(
    "relaunch",
    "/Applications/AReaL Harness GUI.app/Contents/MacOS/AReaL Harness GUI",
  );
  assert.deepEqual(ok, { stopped: false, quitting: true });
  assert.deepEqual(succeeded.relaunched, [
    { execPath: "/Applications/AReaL Harness GUI.app/Contents/MacOS/AReaL Harness GUI" },
  ]);
  assert.deepEqual(succeeded.exited, [0]);
});

test("quit exits cleanly even before backend initialization finishes", async () => {
  const f = quitFixture({ noBackend: true, alive: false });
  const result = await f.context.requestQuit("application");
  assert.deepEqual(result, { stopped: false, quitting: true });
  assert.equal(f.context.exitReady, true);
});

test("bundle guard ignores transient missing files and relaunches only when new bundle is complete", async () => {
  const { createBundleGuard } = require("../app/src/core/generated/bundle-guard.cjs");
  let diskText = JSON.stringify({ version: 1, identity: "a".repeat(64) });
  let binExists = true;
  const requestedExecPaths = [];
  const guard = createBundleGuard({
    isPackaged: true,
    resourcesPath: "/Applications/AReaL Harness GUI.app/Contents/Resources",
    execPath: "/opt/backup.app/Contents/MacOS/AReaL Harness GUI",
    platform: "darwin",
    readText: () => {
      if (diskText === null) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return diskText;
    },
    pathExists: (target) =>
      binExists &&
      target === "/Applications/AReaL Harness GUI.app/Contents/MacOS/AReaL Harness GUI",
  });
  assert.equal(guard.checkReplaced().replaced, false);
  // 覆盖安装短暂缺文件视为可重试态，不提前退出。
  diskText = null;
  assert.deepEqual(guard.checkReplaced(), {
    replaced: false,
    transient: true,
    reason: "desktop-build.json temporarily missing or unreadable",
  });
  // 新指纹已出现但可执行文件尚未到位，也不提前退出。
  diskText = JSON.stringify({ version: 1, identity: "b".repeat(64) });
  binExists = false;
  assert.equal(guard.checkReplaced().replaced, false);
  assert.equal(guard.checkReplaced().transient, true);
  assert.equal(guard.canStartHost(), false);
  // 新指纹与可执行文件都就绪后，幂等进入重拉；若用户取消，后续允许重试。
  binExists = true;
  assert.equal(guard.checkReplaced().replaced, true);
  let resolveFirst;
  const hooks = {
    isBusy: () => false,
    requestRelaunchQuit: (execPath) => {
      requestedExecPaths.push(execPath);
      return new Promise((resolve) => {
        resolveFirst = resolve;
      });
    },
  };
  assert.equal(guard.triggerRelaunchIfReplaced(hooks), true);
  assert.equal(guard.triggerRelaunchIfReplaced(hooks), true);
  assert.equal(requestedExecPaths.length, 1);
  assert.equal(
    requestedExecPaths[0],
    "/Applications/AReaL Harness GUI.app/Contents/MacOS/AReaL Harness GUI",
  );
  resolveFirst({ canceled: true });
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(guard.triggerRelaunchIfReplaced(hooks), true);
  assert.equal(requestedExecPaths.length, 2);
});

test("bundle replacement relaunch waits for the same local cleanup boundary as quit", async () => {
  const { createBundleGuard } = require("../app/src/core/generated/bundle-guard.cjs");
  let identity = "a".repeat(64);
  const guard = createBundleGuard({
    isPackaged: true,
    resourcesPath: "/installed/Resources",
    execPath: "/installed/MacOS/App",
    platform: "darwin",
    pathExists: () => true,
    readText: () => JSON.stringify({ version: 1, identity }),
  });
  assert.equal(guard.canStartHost(), true);
  identity = "b".repeat(64);
  const release = Promise.withResolvers();
  const fixture = quitFixture({
    activity: idle,
    immediateReady: true,
    releaseBoundary: () => release.promise,
  });
  let result;
  assert.equal(
    guard.triggerRelaunchIfReplaced({
      isBusy: () => false,
      requestRelaunchQuit: (path) => (result = fixture.context.requestQuit("relaunch", path)),
    }),
    true,
  );
  await new Promise(setImmediate);
  assert.deepEqual(fixture.relaunched, []);
  assert.equal(fixture.counts().completeQuitCalls.length, 1);
  release.resolve();
  assert.deepEqual(await result, { stopped: false, quitting: true });
  assert.deepEqual(fixture.relaunched, [{ execPath: "/installed/MacOS/App" }]);
});

test("committed main frame survives aborted navigation did-fail-load and keeps draft quit guard", async () => {
  const { EventEmitter } = require("node:events");
  const { createWindowController } = require("../app/src/core/generated/window-controller.cjs");
  const { createQuitCoordinator } = require("../app/src/core/generated/quit-coordinator.cjs");
  const mainFrame = { url: "areal-ui://app/" };
  const sent = [];
  const exited = [];
  let fakeWin;
  class FakeBrowserWindow extends EventEmitter {
    static getAllWindows() {
      return fakeWin ? [fakeWin] : [];
    }
    constructor() {
      super();
      fakeWin = this;
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame,
        isDestroyed: () => false,
        setWindowOpenHandler: () => {},
      });
    }
    isDestroyed() {
      return false;
    }
    isMinimized() {
      return false;
    }
    show() {}
    focus() {}
    hide() {}
    restore() {}
    async loadURL() {
      this.webContents.emit("did-finish-load");
    }
  }
  let quitCoordinator;
  const controller = createWindowController({
    BrowserWindow: FakeBrowserWindow,
    diagnostics: { record: () => {} },
    sendDesktopEvent: (_owner, channel, value) => sent.push({ channel, value }),
    isQuitting: () => quitCoordinator.isQuitting(),
    isExitReady: () => quitCoordinator.isExitReady(),
    hasActiveQuitPhase: () => quitCoordinator.hasActiveQuitPhase(),
    shouldPreventUnload: (contents) => quitCoordinator.shouldPreventUnload(contents),
    onDidFailLoad: () => {
      void quitCoordinator.requestRelaunchQuit(
        "/Applications/AReaL Harness GUI.app/Contents/MacOS/AReaL Harness GUI",
      );
      return true;
    },
  });
  quitCoordinator = createQuitCoordinator({
    app: {
      isPackaged: true,
      getPath: () => "/tmp/areal-test",
      quit: () => {},
      relaunch: () => {},
      exit: (code) => exited.push(code),
    },
    dialog: { showMessageBox: async () => ({ response: 0 }) },
    diagnostics: { record: () => {} },
    showMessageBox: async () => ({ response: 0 }),
    confirmHostStop,
    sendDesktopEvent: (_owner, channel, value) => sent.push({ channel, value }),
    getWindow: () => controller.getWindow(),
    isRendererAlive: () => controller.isRendererAlive(),
    isRendererResponsive: () => controller.isRendererResponsive(),
    hasPreloadFailed: () => controller.hasPreloadFailed(),
    isPreloadActive: () => controller.isPreloadActive(),
    revealWindow: (opts) => controller.revealWindow(opts),
    announceWindowOpened: () => controller.announceWindowOpened(),
    settleWindow: (owner) => controller.settleWindow(owner),
    getBackend: () => ({
      waitForApplicationReady: async () => {},
      readHostActivity: async () => idle,
      prepareQuit: async () => {},
      completeApplicationQuit: async () => {},
      shutdown: async () => {},
      reportLifecycleError: () => {},
    }),
  });

  await controller.createWindow();
  assert.equal(controller.isRendererAlive(), true);
  // 模拟已有草稿页通过 beforeunload 拒绝临时导航：did-fail-load 触发但原主 frame 仍在。
  fakeWin.webContents.emit("did-fail-load", {}, -3, "ERR_ABORTED", "areal-ui://app/other", true);
  await new Promise(setImmediate);
  assert.equal(controller.isRendererAlive(), true);
  assert.equal(
    sent.filter((item) => item.channel === "areal-core:quit-request").length,
    1,
    "alive committed frame must still receive quit-request before relaunch",
  );
  assert.deepEqual(exited, [], "must not exit without renderer draft confirmation");
  // 用户取消草稿退出后，保持旧进程不退出。
  const reqId = sent.find((item) => item.channel === "areal-core:quit-request").value;
  quitCoordinator.handleQuitDecision(
    { sender: fakeWin.webContents, senderFrame: mainFrame },
    { id: reqId, allowed: false },
  );
  await new Promise(setImmediate);
  assert.deepEqual(exited, []);
});

test("startup load failure awaits in-flight relaunch and handles transient bundle replacement", async () => {
  const { createBundleGuard } = require("../app/src/core/generated/bundle-guard.cjs");
  let diskText = JSON.stringify({ version: 1, identity: "a".repeat(64) });
  const guard = createBundleGuard({
    isPackaged: true,
    resourcesPath: "/Applications/AReaL Harness GUI.app/Contents/Resources",
    execPath: "/opt/backup.app/Contents/MacOS/AReaL Harness GUI",
    platform: "darwin",
    readText: () => {
      if (diskText === null) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return diskText;
    },
    pathExists: () => true,
  });

  // 场景 1：did-fail-load 已发起异步重拉，recoverStartupLoadFailure 必须等待其清理完成并返回 handled。
  diskText = JSON.stringify({ version: 1, identity: "b".repeat(64) });
  let finishRelaunch;
  let exitReady = false;
  let relaunchCalls = 0;
  const hooks = {
    isBusy: () => !exitReady && relaunchCalls > 0,
    isExitReady: () => exitReady,
    getPendingQuit: () => null,
    requestRelaunchQuit: () => {
      relaunchCalls++;
      return new Promise((resolve) => {
        finishRelaunch = () => {
          exitReady = true;
          resolve({ stopped: false, quitting: true });
        };
      });
    },
  };
  assert.equal(guard.triggerRelaunchIfReplaced(hooks), true);
  const recoveryPromise = guard.recoverStartupLoadFailure(hooks, {
    maxAttempts: 2,
    retryDelayMs: 5,
  });
  await new Promise(setImmediate);
  finishRelaunch();
  assert.equal(await recoveryPromise, "handled");
  assert.equal(relaunchCalls, 1);

  // 场景 2：启动瞬间处于 transient 缺文件，随后新包落盘完成，应触发重拉并等待完成。
  let transientReads = 0;
  let exitReady2 = false;
  const guard2 = createBundleGuard({
    isPackaged: true,
    resourcesPath: "/Applications/AReaL Harness GUI.app/Contents/Resources",
    execPath: "/Applications/AReaL Harness GUI.app/Contents/MacOS/AReaL Harness GUI",
    platform: "darwin",
    readText: () => {
      transientReads++;
      if (transientReads === 1) return JSON.stringify({ version: 1, identity: "c".repeat(64) });
      if (transientReads === 2) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      return JSON.stringify({ version: 1, identity: "d".repeat(64) });
    },
    pathExists: () => true,
  });
  const outcome2 = await guard2.recoverStartupLoadFailure(
    {
      isBusy: () => false,
      isExitReady: () => exitReady2,
      getPendingQuit: () => null,
      requestRelaunchQuit: async () => {
        exitReady2 = true;
        return { stopped: false, quitting: true };
      },
    },
    { maxAttempts: 4, retryDelayMs: 5 },
  );
  assert.equal(outcome2, "handled");
});

test("repeated quit reprompts sustained unresponsive window and handles preload failure without losing drafts", async () => {
  // 1) 持续无响应：选“继续等待”后再次按 ⌘Q（无第二次 unresponsive 事件），应重新弹窗并复用同一 attempt。
  const hung = quitFixture({
    alive: true,
    responsive: false,
    autoAllowRenderer: false,
    immediateReady: true,
    activity: idle,
    assertIdleBeforeDialog: false,
    dialogResponses: [0, 1],
  });
  const firstPromise = hung.context.requestQuit("application");
  await new Promise(setImmediate);
  assert.equal(hung.dialogs.length, 1);
  assert.equal(hung.context.exitReady, false);
  // 再次按 ⌘Q，不依赖 Electron 再次发 unresponsive 事件。
  const secondPromise = hung.context.requestQuit("application");
  assert.equal(secondPromise, firstPromise);
  const result = await firstPromise;
  assert.equal(hung.dialogs.length, 2);
  assert.deepEqual(result, { stopped: false, quitting: true });
  assert.equal(hung.context.exitReady, true);
  assert.equal(hung.coordinator.shouldPreventUnload(hung.owner), true);

  // 2) preload 加载失败但页面仍 responsive：首次 ⌘Q 即提供原生等待/放弃选择，不锁死也不静默丢草稿。
  const brokenPreload = quitFixture({
    alive: true,
    responsive: true,
    preloadFailed: true,
    preloadActive: false,
    autoAllowRenderer: false,
    immediateReady: true,
    activity: idle,
    assertIdleBeforeDialog: false,
    dialogResponses: [0, 1],
  });
  const preloadQuit = brokenPreload.context.requestQuit("application");
  await new Promise(setImmediate);
  assert.equal(brokenPreload.dialogs.length, 1);
  assert.equal(brokenPreload.context.exitReady, false);
  assert.equal(brokenPreload.context.requestQuit("application"), preloadQuit);
  assert.deepEqual(await preloadQuit, { stopped: false, quitting: true });
  assert.equal(brokenPreload.dialogs.length, 2);
  assert.equal(brokenPreload.context.exitReady, true);
});

test("normal window close still requests window-closing settlement when mounted renderer is unresponsive", async () => {
  const { EventEmitter } = require("node:events");
  const { createWindowController } = require("../app/src/core/generated/window-controller.cjs");
  const mainFrame = { url: "areal-ui://app/" };
  const sent = [];
  let hidden = 0;
  let fakeWin;
  class FakeBrowserWindow extends EventEmitter {
    static getAllWindows() {
      return fakeWin ? [fakeWin] : [];
    }
    constructor() {
      super();
      fakeWin = this;
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame,
        isDestroyed: () => false,
        setWindowOpenHandler: () => {},
      });
    }
    isDestroyed() {
      return false;
    }
    show() {}
    focus() {}
    hide() {
      hidden++;
    }
    async loadURL() {
      this.webContents.emit("did-finish-load");
    }
  }
  const controller = createWindowController({
    BrowserWindow: FakeBrowserWindow,
    diagnostics: { record: () => {} },
    sendDesktopEvent: (_owner, channel, value) => sent.push({ channel, value }),
    isQuitting: () => false,
    isExitReady: () => false,
    hasActiveQuitPhase: () => false,
    shouldPreventUnload: () => false,
  });
  await controller.createWindow();
  fakeWin.emit("unresponsive");
  assert.equal(controller.isRendererResponsive(), false);
  let prevented = false;
  fakeWin.emit("close", { preventDefault: () => (prevented = true) });
  await new Promise(setImmediate);
  assert.equal(prevented, true);
  assert.equal(
    sent.filter((item) => item.channel === "areal-core:window-closing").length,
    1,
    "normal close must still ask renderer to settle Host resources",
  );
  assert.equal(hidden, 0, "window must stay open until window-closing is acknowledged");
  // 清理待决的 windowCloseGate 定时，避免阻塞测试进程退出。
  const closeReqId = sent.find((item) => item.channel === "areal-core:window-closing").value;
  controller.decideWindowClose(
    { sender: fakeWin.webContents, senderFrame: mainFrame },
    { id: closeReqId, allowed: false },
  );
  await new Promise(setImmediate);
  assert.equal(hidden, 0);
});

test("handleBeforeQuit failure with unresponsive renderer shows quit.failed instead of startupFailed", async () => {
  setNativeLocale("zh-CN");
  const { coordinator, dialogs } = quitFixture({
    alive: false,
    responsive: false,
    immediateReady: true,
    assertIdleBeforeDialog: false,
    prepareQuitError: new Error("QUIT_BOOM"),
  });
  let prevented = false;
  coordinator.handleBeforeQuit({
    preventDefault: () => {
      prevented = true;
    },
  });
  assert.equal(prevented, true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(dialogs.length, 1);
  assert.equal(dialogs[0].message, "退出 AReaL Harness 时出错");
  assert.equal(dialogs[0].detail, "应用尚未完成退出准备，请稍后重试。");
});

test("forceQuit only exits during an active quit attempt and is rejected when idle", async () => {
  const idleFix = quitFixture();
  assert.deepEqual(idleFix.coordinator.forceQuit(), { canceled: true });
  assert.deepEqual(idleFix.exited, []);

  let aborted = 0;
  const activeFix = quitFixture({ abortLifecycle: () => aborted++ });
  void activeFix.context.requestQuit();
  await new Promise(setImmediate);
  assert.equal(activeFix.coordinator.hasActiveQuitPhase(), true);
  const res = activeFix.coordinator.forceQuit();
  assert.deepEqual(res, { stopped: false, quitting: true });
  assert.deepEqual(activeFix.exited, [0]);
  assert.equal(aborted, 1);
  validateShellResponse("hostLifecycle", { operation: "forceQuit" }, res);
});

test("an incomplete explicit stop never forces quit or consumes a later ordinary quit", async () => {
  const f = quitFixture({
    immediateReady: true,
    dialogResponse: 1,
    stop: async () => ({
      stopped: false,
      operation: { ...operation, phase: "settlementIncomplete" },
    }),
  });
  await assert.rejects(f.context.requestQuit("stop"), { code: "LIFECYCLE_INCOMPLETE" });
  assert.equal(f.counts().shutdownCalls, 0);
  assert.deepEqual(await f.context.requestQuit(), { stopped: false, quitting: true });
  assert.equal(f.dialogs.length, 1);
});

test("desktop startup respects browser preparation opt-out and isolated test profiles", () => {
  const { browserPrefetchArguments } = require("../app/src/core/generated/window-controller.cjs");
  const space = { AREAL_SPACE_ID: "default", AREAL_GUI_USER_DATA: "profile" };
  assert.deepEqual(browserPrefetchArguments(space), []);
  assert.deepEqual(browserPrefetchArguments({}), []);
  for (const env of [
    { ...space, AREAL_DISABLE_BROWSER_PREFETCH: "1" },
    { ...space, AREAL_GUI_SMOKE: "1" },
    { ...space, AREAL_SPACES_TEST_ROOT: "test" },
    { AREAL_GUI_USER_DATA: "fixture" },
  ])
    assert.deepEqual(browserPrefetchArguments(env), ["--disable-browser-prefetch"]);
});

test("quit during startup waits for source handoff before disconnect", async () => {
  const f = quitFixture({ starting: true, stop: assert.fail });
  const result = f.context.requestQuit();
  await new Promise(setImmediate);
  assert.equal(f.counts().shutdownCalls, 0);
  f.release();
  assert.deepEqual(await result, { stopped: false, quitting: true });
  assert.equal(f.counts().shutdownCalls, 1);
});
test("external runtime can be handed off only after package proof and draft approval", async () => {
  const opts = { immediateReady: true, target: { bundleDigest: "digest" }, stop: assert.fail };
  const f = quitFixture({ ...opts, releasePackageForInstall: async () => {} });
  assert.deepEqual(await f.context.requestQuit("install"), {
    stopped: false,
    quitting: true,
    clientQuitPrepared: true,
    packageUsersReleased: true,
    hostStopped: false,
  });
  const blocked = quitFixture({
    ...opts,
    releasePackageForInstall: async () => {
      throw new Error("other profile");
    },
  });
  await assert.rejects(blocked.context.requestQuit("install"), /other profile/);
  assert.equal(blocked.counts().shutdownCalls, 0);
  const drafts = quitFixture({
    ...opts,
    rendererReply: { allowed: false },
    releasePackageForInstall: assert.fail,
  });
  assert.deepEqual(await drafts.context.requestQuit("install"), { canceled: true });
});
test("install cannot borrow a regular quit while renderer approval is pending", async () => {
  const f = quitFixture({ activity: idle, immediateReady: true });
  const quit = f.coordinator.requestQuit();
  const install = f.coordinator.requestQuit("install");
  assert.deepEqual(await install, { canceled: true });
  assert.deepEqual(await quit, { stopped: false, quitting: true });
  assert.equal(f.counts().shutdownCalls, 1);
});

test("only install reports preparation after package users are released", async () => {
  let released = false;
  const f = quitFixture({
    activity: idle,
    immediateReady: true,
    releasePackageForInstall: async () => {
      released = true;
    },
  });
  const result = await f.coordinator.requestQuit("install");
  assert.equal(released, true);
  assert.equal(result.clientQuitPrepared, true);
  assert.equal(result.packageUsersReleased, true);
  assert.equal(result.hostStopped, true);
});

function quitClock(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  return async (ms) => {
    t.mock.timers.tick(ms);
    await new Promise(setImmediate);
  };
}

for (const stage of ["draft", "window", "release"]) {
  test("quit offers a bounded native escape during " + stage, async (t) => {
    const tick = quitClock(t);
    const stalled = Promise.withResolvers();
    const f = quitFixture({
      now: Date.now,
      autoAllowRenderer: stage !== "draft",
      immediateReady: true,
      releaseWhenUnused: stage === "release" ? () => stalled.promise : undefined,
      stop: assert.fail,
      dialogResponses: [0, 1],
    });
    if (stage === "window") {
      const { WindowCloseGate } = require("../app/src/ipc/generated/window-close.cjs");
      const gate = new WindowCloseGate(() => {});
      f.context.settleWindow = (win, deadline) => gate.request(win.webContents, deadline);
    }
    const quit = f.context.requestQuit();
    await tick(3999);
    assert.equal(f.dialogs.length, 0);
    await tick(1);
    assert.equal(f.dialogs.length, 1);
    assert.equal(f.dialogs[0].defaultId, 0);
    assert.deepEqual(f.exited, []);
    await tick(4000);
    assert.deepEqual(f.exited, [0]);
    assert.deepEqual(await quit, { stopped: false, quitting: true });
    stalled.resolve();
    await tick(4000);
    assert.equal(f.counts().quitCalls, 0);
    assert.equal(f.dialogs.length, 2);
  });
}

test("window settlement and backend share one deadline and native dwell pauses completion", async (t) => {
  const tick = quitClock(t);
  const answer = Promise.withResolvers();
  const window = Promise.withResolvers();
  const f = quitFixture({ now: Date.now, onDialog: () => answer.promise });
  f.context.settleWindow = () => window.promise;
  const pending = f.context.requestQuit();
  await tick(3000);
  window.resolve();
  await tick(999);
  assert.equal(f.dialogs.length, 0);
  await tick(1);
  assert.equal(f.dialogs.length, 1);
  f.release();
  await tick(60000);
  assert.equal(f.dialogs.length, 1);
  assert.equal(f.context.exitReady, false);
  answer.resolve({ response: 0 });
  assert.deepEqual(await pending, { stopped: false, quitting: true });
});

test("explicit stop confirmation excludes human time and preserves the remaining budget", async (t) => {
  const tick = quitClock(t);
  const answer = Promise.withResolvers();
  const f = quitFixture({
    now: Date.now,
    onDialog: () => (f.dialogs.length === 1 ? answer.promise : { response: 1 }),
    stop: () => new Promise(() => {}),
  });
  const pending = f.context.requestQuit("stop");
  await tick(1500);
  f.release();
  await tick(0);
  await tick(60000);
  assert.equal(f.dialogs.length, 1);
  assert.deepEqual(f.exited, []);
  answer.resolve({ response: 1 });
  await tick(0);
  await tick(2499);
  assert.equal(f.dialogs.length, 1);
  await tick(1);
  assert.deepEqual(f.exited, [0]);
  assert.deepEqual(await pending, { stopped: false, quitting: true });
});

test("offline install still requires draft approval and bundle checks, never claims a Host stop", async () => {
  const calls = [];
  const opts = {
    installReadiness: async () => "offline",
    stop: assert.fail,
    releaseWhenUnused: assert.fail,
    releasePackageForInstall: async ({ offline }) => {
      assert.equal(offline, true);
      calls.push("package");
      return async () => calls.push("recheck");
    },
    onShutdown: (options) => calls.push(options),
  };
  const canceled = quitFixture({ ...opts, rendererReply: { allowed: false } });
  assert.deepEqual(await canceled.context.requestQuit("install"), { canceled: true });
  assert.deepEqual(calls, []);
  const f = quitFixture(opts);
  const admission = await f.context.requestQuit("install");
  assert.equal(admission.hostStopped, false);
  assert.equal(f.counts().settleWindowCalls, 0);
  await admission.recheckPackage();
  assert.deepEqual(calls, ["package", { offlineInstall: true }, "recheck"]);
  const busy = quitFixture({ ...opts, installReadiness: async () => "blocked" });
  await assert.rejects(busy.context.requestQuit("install"), { code: "LIFECYCLE_BLOCKED" });
  assert.equal(busy.counts().shutdownCalls, 0);
});

test("quit takes over the outstanding window close timer while the native dialog is open", async (t) => {
  const tick = quitClock(t);
  const answer = Promise.withResolvers();
  const f = quitFixture({ now: Date.now, immediateReady: true, onDialog: () => answer.promise });
  const { WindowCloseGate } = require("../app/src/ipc/generated/window-close.cjs");
  const requests = [];
  const gate = new WindowCloseGate((_owner, id) => requests.push(id));
  const closing = gate.request(f.owner);
  f.context.settleWindow = (win, deadline) => gate.request(win.webContents, deadline);
  const quitting = f.context.requestQuit();
  await tick(0);
  await tick(4000);
  await tick(60000);
  assert.equal(f.dialogs.length, 1);
  assert.deepEqual(requests, [1]);
  assert.deepEqual(f.coordinator.forceQuit(), { canceled: true });
  gate.decide({ sender: f.owner, senderFrame: f.frame }, { id: 1, allowed: true });
  assert.equal(await closing, true);
  assert.equal(f.counts().prepareQuitCalls, 0);
  answer.resolve({ response: 0 });
  assert.deepEqual(await quitting, { stopped: false, quitting: true });
});

function reportQuit(f, payload) {
  f.coordinator.handleQuitDecision(
    { sender: f.owner, senderFrame: f.frame },
    { id: f.context.quitAttempt.id, ...payload },
  );
}

test("renderer prompt pauses only human dwell and resumes for saving, with English parented escape", async (t) => {
  setNativeLocale("en");
  t.after(() => setNativeLocale("zh-CN"));
  const tick = quitClock(t);
  let parent;
  const f = quitFixture({
    now: Date.now,
    autoAllowRenderer: false,
    dialogResponses: [1],
    onParent: (value) => {
      parent = value;
    },
  });
  const pending = f.context.requestQuit();
  await tick(1300);
  reportQuit(f, { prompting: true });
  await tick(60000);
  assert.equal(f.dialogs.length, 0);
  reportQuit(f, { prompting: false });
  await tick(2699);
  assert.equal(f.dialogs.length, 0);
  await tick(1);
  assert.equal(parent, f.win);
  assert.deepEqual(f.dialogs[0].buttons, ["Keep Waiting", "Discard Changes and Quit"]);
  assert.match(f.dialogs[0].message, /quit/i);
  assert.match(f.dialogs[0].detail, /unsaved/i);
  assert.deepEqual(await pending, { stopped: false, quitting: true });
});

test("renderer prompt cannot hide a crash or an unresponsive window", async (t) => {
  const tick = quitClock(t);
  for (const gone of [true, false]) {
    const f = quitFixture({
      now: Date.now,
      autoAllowRenderer: false,
      immediateReady: true,
      dialogResponses: [1],
    });
    const pending = f.context.requestQuit();
    reportQuit(f, { prompting: true });
    if (gone) f.owner.emit("render-process-gone");
    else f.win.emit("unresponsive");
    await tick(0);
    assert.equal(f.dialogs.length, gone ? 0 : 1);
    assert.deepEqual(await pending, { stopped: false, quitting: true });
  }
});

test("stale renderer progress cannot suppress the deadline", async (t) => {
  const tick = quitClock(t);
  const f = quitFixture({ now: Date.now, autoAllowRenderer: false, dialogResponses: [1] });
  const pending = f.context.requestQuit();
  reportQuit(f, { id: 99, prompting: true });
  f.coordinator.handleQuitDecision(
    { sender: f.owner, senderFrame: { ...f.frame } },
    { id: f.context.quitAttempt.id, prompting: true },
  );
  await tick(4000);
  assert.deepEqual(f.exited, [0]);
  await pending;
});

test("keeping an unresponsive draft open renews the full automatic budget", async (t) => {
  const tick = quitClock(t);
  const f = quitFixture({ now: Date.now, autoAllowRenderer: false, dialogResponses: [0, 1] });
  const pending = f.context.requestQuit();
  await tick(3950);
  f.win.emit("unresponsive");
  await tick(0);
  await tick(3999);
  assert.equal(f.dialogs.length, 1);
  await tick(1);
  assert.equal(f.dialogs.length, 2);
  await pending;
});

test("an install cannot be forced through the quit command", async () => {
  const ready = Promise.withResolvers();
  const f = quitFixture({ installReadiness: () => ready.promise });
  const pending = f.context.requestQuit("install");
  await new Promise(setImmediate);
  assert.equal(f.context.quitting, true);
  assert.deepEqual(f.coordinator.forceQuit(), { canceled: true });
  assert.deepEqual(f.exited, []);
  ready.resolve("blocked");
  await assert.rejects(pending, { code: "LIFECYCLE_BLOCKED" });
});

test("deadline serializes queued confirmations and rejects abandoned requests on close", async (t) => {
  const { QuitDeadline } = require("../app/src/core/quit-deadline.ts");
  const tick = quitClock(t);
  const budget = new QuitDeadline(assert.fail, Date.now);
  const gates = Array.from({ length: 3 }, () => Promise.withResolvers());
  const opened = [];
  const pending = gates.map((gate, i) =>
    budget.confirm(() => {
      opened.push(i);
      return gate.promise;
    }),
  );
  gates[0].resolve();
  await tick(0);
  assert.deepEqual(opened, [0, 1]);
  const closed = assert.rejects(pending[2], /ended/);
  budget.close();
  gates[1].resolve();
  await Promise.all([pending[0], pending[1], closed]);
  await tick(5000);
  assert.deepEqual(opened, [0, 1]);
});

test("preload limits human prompt updates to the active quit subscription and request", async () => {
  const ipcRenderer = new (require("node:events").EventEmitter)();
  const sent = [];
  ipcRenderer.send = (channel, value) => sent.push([channel, { ...value }]);
  let bridge;
  const contextBridge = {
    exposeInMainWorld: (_, value) => {
      bridge = value;
    },
  };
  require("node:vm").runInNewContext(
    require("node:fs").readFileSync(require.resolve("../app/src/core/preload.cjs"), "utf8"),
    { require: () => ({ ipcRenderer, contextBridge }), process: { argv: [] } },
  );
  let progress;
  const answer = Promise.withResolvers();
  const off = bridge.onQuitRequested((report) => {
    progress = report;
    return answer.promise;
  });
  ipcRenderer.emit("areal-core:quit-request", {}, 21);
  await new Promise(setImmediate);
  progress(true);
  progress(false);
  answer.resolve(true);
  await new Promise(setImmediate);
  ipcRenderer.emit("areal-core:quit-request", {}, 22);
  progress(true);
  off();
  assert.deepEqual(
    sent.map(([channel, value]) => {
      assert.equal(channel, "areal-core:quit-decision");
      return value;
    }),
    [
      { id: 21, prompting: true },
      { id: 21, prompting: false },
      { id: 21, allowed: true },
      { id: 22, allowed: false },
    ],
  );
});

test("a previous exit receipt cannot bypass admission while a new connection starts", async () => {
  const f = quitFixture({
    serviceExited: true,
    installReadiness: async () => "blocked",
    releasePackageForInstall: assert.fail,
  });
  await assert.rejects(f.context.requestQuit("install"), { code: "LIFECYCLE_BLOCKED" });
  assert.equal(f.counts().shutdownCalls, 0);
});

test("renderer recovery restores human dwell and native dialog failures do not wedge the prompt", async (t) => {
  const tick = quitClock(t);
  const f = quitFixture({
    now: Date.now,
    autoAllowRenderer: false,
    onDialog: async () => {
      if (f.dialogs.length === 1) throw new Error("dialog failed");
      return { response: 0 };
    },
  });
  const pending = f.context.requestQuit();
  reportQuit(f, { prompting: true });
  f.win.emit("unresponsive");
  await tick(0);
  f.win.emit("unresponsive");
  await tick(0);
  assert.equal(f.dialogs.length, 2);
  f.win.emit("responsive");
  await tick(5000);
  assert.equal(f.dialogs.length, 2);
  reportQuit(f, { allowed: false });
  assert.deepEqual(await pending, { canceled: true });
  assert.equal(f.win.listenerCount("responsive"), 0);
});

test("a rejected escape prompt is observed and a subsequent timeout can still detach", async (t) => {
  const tick = quitClock(t);
  const f = quitFixture({
    now: Date.now,
    autoAllowRenderer: false,
    onDialog: async () => {
      if (f.dialogs.length === 1) throw new Error("dialog failed");
      return { response: 1 };
    },
  });
  const pending = f.context.requestQuit();
  await tick(4000);
  assert.deepEqual(f.exited, []);
  await tick(4000);
  assert.deepEqual(f.exited, [0]);
  await pending;
});

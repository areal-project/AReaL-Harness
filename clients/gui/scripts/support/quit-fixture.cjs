"use strict";
const assert = require("node:assert/strict");
const { confirmHostStop } = require("../../app/src/core/host-quit.cjs");

const operation = { requestId: "stop-request", kind: "stopHost", phase: "completed", targets: [] };

const active = {
  complete: true,
  projects: [{ projectId: "cli-only", state: "observed", activeTurns: 1, idleAllowed: false }],
  totalActiveTasks: 0,
};

function quitFixture(overrides = {}) {
  const { EventEmitter } = require("node:events");
  const { createQuitCoordinator } = require("../../app/src/core/generated/quit-coordinator.cjs");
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

module.exports = { active, operation, quitFixture };

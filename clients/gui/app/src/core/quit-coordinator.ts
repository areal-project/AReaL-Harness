import { QuitDeadline } from "./quit-deadline.js";
import type {
  BrowserWindow,
  Event as ElectronEvent,
  IpcMainEvent,
  MessageBoxOptions,
  MessageBoxReturnValue,
  WebContents,
  WebFrameMain,
} from "electron";

const { nativeText } =
  require("@areal/workbench/node/native-i18n") as typeof import("@areal/workbench/node/native-i18n");
const { modelRecord } =
  require("@areal/workbench/core-model-contract") as typeof import("@areal/workbench/core-model-contract");

export type QuitIntent = "application" | "stop" | "install" | "relaunch";
export type QuitPhase = "checking" | "stopping" | "finishing" | null;
export type QuitResult =
  | import("@areal/workbench/desktop-contract/desktop-control").LifecycleResult
  | { kind?: string; canceled: boolean }
  | {
      stopped: boolean;
      quitting: true;
      clientQuitPrepared?: true;
      packageUsersReleased?: true;
      hostStopped?: boolean;
      recheckPackage?: () => Promise<void>;
    };

export interface QuitAttempt {
  id: number;
  intent: QuitIntent;
  relaunchExecPath?: string;
  owner: WebContents | null;
  frame: WebFrameMain | null;
  decide:
    | ((decision: { allowed: boolean; forced?: boolean; noSubscriber?: boolean }) => void)
    | null;
  reprompt: (() => void) | null;
  approved: boolean;
  rendererApproved: boolean;
  rendererPrompting?: boolean;
  forceDiscardUnload: boolean;
  skipWindowSettle: boolean;
  phase: QuitPhase;
  startedAt: number;
  promise: Promise<QuitResult>;
}

export interface QuitCoordinatorOptions {
  app: Pick<import("electron").App, "isPackaged" | "getPath" | "quit" | "relaunch" | "exit">;
  dialog: Pick<import("electron").Dialog, "showMessageBox">;
  diagnostics: Pick<typeof import("@areal/workbench/node/diagnostics"), "record">;
  showMessageBox: (options: MessageBoxOptions) => Promise<MessageBoxReturnValue>;
  confirmHostStop: typeof import("./host-quit.cjs").confirmHostStop;
  sendDesktopEvent: typeof import("./desktop-ipc.cjs").sendDesktopEvent;
  getWindow: () => BrowserWindow | undefined;
  rendererUrl?: string;
  isRendererAlive: () => boolean;
  isRendererResponsive: () => boolean;
  hasPreloadFailed?: () => boolean;
  isPreloadActive?: () => boolean;
  preloadReplyTimeoutMs?: number;
  now?: () => number;
  quitTimeoutMs?: number;
  revealWindow: (options?: { checkBundle?: boolean }) => void;
  announceWindowOpened: () => void;
  settleWindow: (owner: BrowserWindow, quitDeadline: boolean) => Promise<void>;
  getBackend: () =>
    | InstanceType<typeof import("./service-client.cjs").SharedCoreBackend>
    | undefined;
  beforePackageRelease?: () => Promise<void> | undefined;
  afterPackageReleaseCanceled?: () => void;
  releasePackageForInstall?: (params: {
    backend: unknown;
    offline: boolean;
    packaged: boolean;
    profile: string;
  }) => Promise<void | (() => Promise<void>)>;
  platform?: string;
}

/**
 * 显式退出与重拉协调器：
 * 1. 先同步登记 quitAttempt 与 promise，再执行任何回调，杜绝普通退出与覆盖重拉并发夺权。
 * 2. preload 显式区分 noSubscriber（未挂载草稿保护）与用户拒绝，黑屏时绝不静默取消 ⌘Q。
 * 3. 已挂载窗口暂时无响应时弹出原生“继续等待 / 放弃未保存修改并退出”，绝不静默丢弃草稿。
 * 4. 覆盖安装重拉由协调器独占最终 relaunch/exit，只有本次重拉清理成功才重启，取消或失败保留旧进程。
 */
export function createQuitCoordinator(options: QuitCoordinatorOptions) {
  const platform = options.platform ?? process.platform;
  let quitting = false;
  let exitReady = false;
  let lastQuitIntent: QuitIntent | null = null;
  let quitRequestSequence = 0;
  let quitAttempt: QuitAttempt | null = null;
  let deadline: QuitDeadline | undefined;
  let resolveForce: ((value: QuitResult) => void) | undefined;

  function isQuitting() {
    return quitting;
  }

  function isExitReady() {
    return exitReady;
  }

  function getQuitAttempt() {
    return quitAttempt;
  }

  function isBusy() {
    return quitting || exitReady || Boolean(quitAttempt);
  }

  function hasActiveQuitPhase() {
    return Boolean(quitAttempt?.phase);
  }

  function shouldPreventUnload(webContents: WebContents) {
    return Boolean(
      exitReady &&
      quitAttempt?.approved &&
      (quitAttempt.rendererApproved || quitAttempt.forceDiscardUnload) &&
      quitAttempt.owner === webContents &&
      quitAttempt.frame === webContents.mainFrame,
    );
  }

  async function confirmForceDiscard(
    reason: "unresponsive" | "preloadFailed" | "noResponse" | "deadline",
  ): Promise<boolean> {
    const parent = options.getWindow();
    const prompt: MessageBoxOptions = {
      type: "warning",
      buttons: [nativeText("quit.wait"), nativeText("quit.discard")],
      defaultId: 0,
      cancelId: 0,
      message: nativeText(
        reason === "deadline"
          ? "quit.delayed"
          : reason === "unresponsive"
            ? "quit.unresponsive"
            : "quit.noResponse",
      ),
      detail: nativeText(reason === "deadline" ? "quit.delayedDetail" : "quit.draftDetail"),
    };
    const answer =
      parent && !parent.isDestroyed()
        ? await options.dialog.showMessageBox(parent, prompt)
        : await options.dialog.showMessageBox(prompt);
    if (answer.response !== 1) deadline?.renew();
    return answer.response === 1;
  }

  function confirmRendererQuit(attempt: QuitAttempt): Promise<boolean> {
    const window = options.getWindow();
    if (!window || window.isDestroyed()) {
      attempt.skipWindowSettle = true;
      return Promise.resolve(attempt.intent !== "install");
    }
    const owner = window.webContents;
    const frame = owner.mainFrame;
    const rendererOrigin = options.rendererUrl ?? "areal-ui://app/";
    if (
      owner.isDestroyed() ||
      !frame.url.startsWith(rendererOrigin) ||
      !options.isRendererAlive()
    ) {
      // 未加载成功/已崩溃窗口不存在未保存表单草稿，允许用户退出或重拉新版。
      attempt.skipWindowSettle = true;
      return Promise.resolve(attempt.intent !== "install");
    }
    attempt.owner = owner;
    attempt.frame = frame;
    return new Promise((resolveDecision) => {
      let promptOpen = false;
      let noPreloadTimer: ReturnType<typeof setTimeout> | null = null;
      const cancel = () => finish({ allowed: false });
      const onGone = () => {
        attempt.skipWindowSettle = true;
        finish({ allowed: attempt.intent !== "install", forced: attempt.intent !== "install" });
      };
      const promptNativeFallback = (reason: "unresponsive" | "preloadFailed" | "noResponse") => {
        if (
          attempt.intent === "install" ||
          deadline?.paused ||
          promptOpen ||
          attempt.decide !== finish
        )
          return;
        promptOpen = true;
        deadline?.setRendererPrompt(false);
        const ask = () => confirmForceDiscard(reason);
        void (deadline ? deadline.confirm(ask) : ask())
          .then((discard) => {
            if (discard && attempt.decide === finish) {
              attempt.skipWindowSettle = true;
              finish({ allowed: true, forced: true });
            }
          })
          .catch(() => {
            if (attempt.decide === finish) console.warn("Quit confirmation unavailable");
          })
          .finally(() => {
            promptOpen = false;
          });
      };
      const onUnresponsive = () => promptNativeFallback("unresponsive");
      const onResponsive = () => {
        if (attempt.rendererPrompting) deadline?.setRendererPrompt(true);
      };
      const onNavigate = () => cancel();
      const finish = (decision: { allowed: boolean; forced?: boolean; noSubscriber?: boolean }) => {
        if (attempt.decide !== finish) return;
        deadline?.setRendererPrompt(false);
        attempt.decide = null;
        attempt.reprompt = null;
        if (noPreloadTimer) {
          clearTimeout(noPreloadTimer);
          noPreloadTimer = null;
        }
        owner.removeListener("destroyed", onGone);
        owner.removeListener("render-process-gone", onGone);
        owner.removeListener("did-navigate", onNavigate);
        window.removeListener("unresponsive", onUnresponsive);
        window.removeListener("responsive", onResponsive);
        if (decision.allowed) {
          if (decision.forced) attempt.forceDiscardUnload = true;
          else attempt.rendererApproved = true;
        }
        if (decision.noSubscriber) attempt.skipWindowSettle = true;
        resolveDecision(decision.allowed);
      };
      attempt.decide = finish;
      attempt.reprompt = () => {
        if (attempt.decide !== finish || deadline?.paused) return;
        if (!options.isRendererResponsive()) {
          promptNativeFallback("unresponsive");
          return;
        }
        if (options.hasPreloadFailed?.()) {
          promptNativeFallback("preloadFailed");
          return;
        }
        options.revealWindow({ checkBundle: false });
        // preload 静默失效时页面仍保持 responsive；用户再次按 ⌘Q 时允许重新选择等待或放弃退出。
        if (options.isPreloadActive && !options.isPreloadActive()) {
          promptNativeFallback("noResponse");
        }
      };
      owner.once("destroyed", onGone);
      owner.once("render-process-gone", onGone);
      owner.on("did-navigate", onNavigate);
      window.on("unresponsive", onUnresponsive);
      window.on("responsive", onResponsive);
      // 退出确认期间的 reveal 不能重入触发 bundleGuard 重拉。
      options.revealWindow({ checkBundle: false });
      options.sendDesktopEvent(owner, "areal-core:quit-request", attempt.id);
      if (!options.isRendererResponsive()) {
        promptNativeFallback("unresponsive");
      } else if (options.hasPreloadFailed?.()) {
        promptNativeFallback("preloadFailed");
      } else if (options.isPreloadActive && !options.isPreloadActive()) {
        const timeoutMs = options.preloadReplyTimeoutMs ?? 1500;
        noPreloadTimer = setTimeout(() => {
          noPreloadTimer = null;
          if (attempt.decide === finish && !options.isPreloadActive?.()) {
            promptNativeFallback("noResponse");
          }
        }, timeoutMs);
        noPreloadTimer.unref?.();
      }
    });
  }

  function setQuitProgress(attempt: QuitAttempt, phase: QuitPhase) {
    if (quitAttempt !== attempt || attempt.intent === "install") return;
    attempt.phase = phase;
    if (attempt.owner && !attempt.owner.isDestroyed() && attempt.owner.mainFrame === attempt.frame)
      options.sendDesktopEvent(
        attempt.owner,
        "areal-core:quit-progress",
        phase ? { state: "quitting", phase } : { state: "idle" },
      );
  }

  function recordQuitStage(
    attempt: QuitAttempt,
    stage: Extract<
      import("@areal/workbench/node/diagnostics").Incident,
      { type: "quit-stage" }
    >["stage"],
    error?: unknown,
  ) {
    if (quitAttempt !== attempt) return;
    options.diagnostics.record({
      type: "quit-stage",
      attempt: attempt.id,
      elapsedMs: Math.floor(performance.now() - attempt.startedAt),
      stage,
      ...(modelRecord(error) ? { code: error.code, blockers: error.blockers } : {}),
    });
  }

  function handleQuitDecision(event: IpcMainEvent, decision: unknown) {
    const attempt = quitAttempt;
    if (
      !attempt?.decide ||
      !modelRecord(decision) ||
      decision.id !== attempt.id ||
      event.sender !== attempt.owner ||
      event.senderFrame !== attempt.frame ||
      event.senderFrame !== event.sender.mainFrame ||
      !event.senderFrame.url.startsWith(options.rendererUrl ?? "areal-ui://app/")
    )
      return;
    if (typeof decision.prompting === "boolean" && !("allowed" in decision)) {
      attempt.rendererPrompting = decision.prompting;
      deadline?.setRendererPrompt(decision.prompting && options.isRendererResponsive());
      return;
    }
    if (typeof decision.allowed !== "boolean") return;
    const noSubscriber = decision.reason === "noSubscriber";
    if (noSubscriber) {
      attempt.decide({
        allowed: attempt.intent !== "install",
        noSubscriber: true,
      });
      return;
    }
    attempt.decide({ allowed: decision.allowed });
  }

  function requestQuit(
    intent: QuitIntent = "application",
    relaunchExecPath?: string,
  ): Promise<QuitResult> {
    if (quitAttempt) {
      if (quitAttempt.intent !== intent) return Promise.resolve({ canceled: true });
      if (intent !== "install") quitAttempt.reprompt?.();
      return quitAttempt.promise;
    }
    if (quitting || exitReady) return Promise.resolve({ canceled: true });
    let resolveAttempt!: (value: QuitResult) => void;
    let rejectAttempt!: (reason?: unknown) => void;
    const promise = new Promise<QuitResult>((resolve, reject) => {
      resolveAttempt = resolve;
      rejectAttempt = reject;
    });
    const attempt: QuitAttempt = {
      id: ++quitRequestSequence,
      intent,
      relaunchExecPath,
      owner: null,
      frame: null,
      decide: null,
      reprompt: null,
      approved: false,
      rendererApproved: false,
      forceDiscardUnload: false,
      skipWindowSettle: false,
      phase: null,
      startedAt: performance.now(),
      promise,
    };
    // 在任何同步回调前先登记本次 attempt 及其 Promise，防止重入覆盖。
    quitAttempt = attempt;

    const escape = async () => {
      const discard = await confirmForceDiscard("deadline");
      if (discard && quitAttempt === attempt && !exitReady) {
        attempt.approved = true;
        attempt.forceDiscardUnload = true;
        quitting = true;
        forceQuit(attempt);
      }
    };
    // 安装要取得完整准入回执，不能用强退代替。
    const budget =
      intent === "install"
        ? undefined
        : new QuitDeadline(escape, options.now, options.quitTimeoutMs);
    deadline = budget;
    resolveForce = resolveAttempt;
    const wait = <T>(operation: Promise<T>) => (budget ? budget.wait(operation) : operation);

    const beginQuit = (phase: QuitPhase) => {
      attempt.approved = true;
      quitting = true;
      setQuitProgress(attempt, phase);
    };

    const notify = async (messageOptions: MessageBoxOptions) => {
      recordQuitStage(attempt, "native-confirmation");
      setQuitProgress(attempt, null);
      const ask = () =>
        platform === "darwin" && intent !== "install"
          ? options.dialog.showMessageBox(messageOptions)
          : options.showMessageBox(messageOptions);
      return budget ? budget.confirm(ask) : ask();
    };

    let releasingPackage = false;
    const runQuit = async (): Promise<QuitResult> => {
      const backend = options.getBackend();
      if (!backend) {
        if (intent === "install") throw new Error(nativeText("lifecycle.preparing"));
        beginQuit("finishing");
        exitReady = true;
        recordQuitStage(attempt, "exit-ready");
        if (intent === "relaunch") {
          options.app.relaunch(relaunchExecPath ? { execPath: relaunchExecPath } : undefined);
          options.app.exit(0);
        } else {
          setImmediate(() => options.app.quit());
        }
        return { stopped: false, quitting: true };
      }
      if (!(await wait(confirmRendererQuit(attempt)))) {
        recordQuitStage(attempt, "canceled");
        return { canceled: true };
      }
      if (quitting) {
        recordQuitStage(attempt, "canceled");
        return { canceled: true };
      }
      const window = options.getWindow();
      if (intent === "install" && (!window || window.isDestroyed())) return { canceled: true };
      // 检查和窗口清理也可能等待；先反馈，但保留清理所需的 IPC 准入。
      let offline = false;
      let cancelTarget: typeof backend.desktopOwner.target;
      if (intent === "install") {
        beginQuit("checking");
        recordQuitStage(attempt, "checking");
        const readiness = await backend.installReadiness();
        if (readiness === "blocked")
          throw Object.assign(new Error(nativeText("lifecycle.activeWork")), {
            code: "LIFECYCLE_BLOCKED",
          });
        if (readiness === "busy") {
          const target = backend.desktopOwner.target;
          const activity = await backend.readHostActivity();
          if (
            !target ||
            target !== backend.desktopOwner.target ||
            !activity.complete ||
            (!activity.totalActiveTasks &&
              activity.projects.every((p) => p.state === "observed" && p.idleAllowed))
          )
            throw Object.assign(new Error(nativeText("lifecycle.activeWork")), {
              code: "LIFECYCLE_BLOCKED",
            });
          const { hostActivityLabel } =
            require("./host-quit.cjs") as typeof import("./host-quit.cjs");
          const answer = await notify({
            type: "warning",
            message: nativeText("update.busyTitle"),
            detail: [hostActivityLabel(activity), nativeText("host.stopImpact")].join("\n"),
            buttons: [nativeText("update.postpone"), nativeText("update.stopAndInstall")],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          });
          if (answer.response !== 1) return { canceled: true };
          cancelTarget = target;
        }
        offline = readiness === "offline";
      } else {
        setQuitProgress(attempt, "checking");
        recordQuitStage(attempt, "checking");
      }
      // 草稿已获准。离线时无法通过原连接确认 side.closeOwned，禁止以重连重放清理。
      if (!offline && window && !window.isDestroyed() && !attempt.skipWindowSettle) {
        await wait(options.settleWindow(window, !!budget));
      }
      recordQuitStage(attempt, "readiness");
      if (!offline) await wait(backend.waitForApplicationReady());
      let stopped = (intent === "install" || intent === "stop") && backend.serviceExited === true;
      if (intent === "stop" && !stopped) {
        const decision = await wait(
          options.confirmHostStop(backend, notify, () => beginQuit("stopping")),
        );
        if ("canceled" in decision) {
          recordQuitStage(attempt, "canceled");
          return { canceled: true };
        }
        stopped = decision.stopped === true;
        if (!stopped) throw new Error(nativeText("lifecycle.stopIncomplete"));
      }
      if (cancelTarget && backend.desktopOwner.target !== cancelTarget)
        throw Object.assign(new Error(nativeText("lifecycle.activeWork")), {
          code: "CONFIRMATION_STALE",
        });
      if (
        intent === "install" &&
        !offline &&
        !stopped &&
        !backend.desktopOwner.target?.bundleDigest
      ) {
        const target = backend.desktopOwner.target;
        if (
          !target ||
          !(
            await backend.requestHostStop({
              strategy: cancelTarget ? "cancel" : "ifIdle",
              expectedTarget: target,
              install: !cancelTarget,
            })
          ).stopped
        )
          throw Object.assign(new Error(nativeText("lifecycle.stopIncomplete")), {
            code: "LIFECYCLE_INCOMPLETE",
          });
        stopped = true;
      }
      beginQuit("finishing");
      setQuitProgress(attempt, "finishing");
      recordQuitStage(attempt, "terminal");
      if (!offline) {
        await wait(backend.prepareQuit());
      }
      let recheckPackage;
      if (intent === "install") {
        releasingPackage = true;
        await options.beforePackageRelease?.();
        const release =
          options.releasePackageForInstall ??
          (require("../../update/package-users.cjs").releasePackageForInstall as NonNullable<
            QuitCoordinatorOptions["releasePackageForInstall"]
          >);
        recheckPackage = await release({
          backend,
          offline,
          packaged: options.app.isPackaged,
          profile: options.app.getPath("userData"),
        });
      }
      recordQuitStage(attempt, "finalizing");
      recordQuitStage(attempt, "disconnect");
      if (intent === "application")
        await wait(
          backend.releaseWhenUnused().catch((error) => {
            console.warn("host release during application quit failed", error);
          }),
        );
      await wait(backend.shutdown({ offlineInstall: offline }));
      lastQuitIntent = intent;
      exitReady = true;
      recordQuitStage(attempt, "exit-ready");
      if (intent === "relaunch") {
        options.app.relaunch(relaunchExecPath ? { execPath: relaunchExecPath } : undefined);
        options.app.exit(0);
      } else if (intent !== "install") {
        setImmediate(() => options.app.quit());
      }
      if (intent === "install")
        return {
          stopped,
          quitting: true,
          clientQuitPrepared: true,
          packageUsersReleased: true,
          hostStopped: stopped,
          ...(recheckPackage ? { recheckPackage } : {}),
        };
      return { stopped, quitting: true };
    };

    const cleanup = () => {
      budget?.close();
      resolveForce = undefined;
      deadline = undefined;
      if (!exitReady && quitAttempt === attempt) {
        if (releasingPackage) resumePackageUsers();
        options.announceWindowOpened();
        if (attempt.approved) quitting = false;
        setQuitProgress(attempt, null);
        quitAttempt = null;
      }
    };

    void runQuit().then(
      (result) => {
        cleanup();
        resolveAttempt(result);
      },
      (error) => {
        if (exitReady) return;
        recordQuitStage(attempt, "failed", error);
        // 菜单退出与设置页退出共用主进程状态，关闭设置不丢失拒绝原因。
        if (attempt.intent === "application" || attempt.intent === "stop")
          options.getBackend()?.reportLifecycleError(error);
        cleanup();
        rejectAttempt(error);
      },
    );

    return promise;
  }

  function resumePackageUsers() {
    try {
      options.afterPackageReleaseCanceled?.();
    } catch {
      console.warn("Unable to resume package users after canceled install");
    }
  }

  /**
   * 仅当安装前准备已完成（exitReady 且 intent === "install"）但原生安装准备失败时，
   * 显式撤销退出覆盖页与退出门闩，允许上层执行后台恢复或重拉应用。
   */
  function recoverFromInstallFailure(): boolean {
    if (!exitReady || lastQuitIntent !== "install") return false;
    exitReady = false;
    quitting = false;
    lastQuitIntent = null;
    quitAttempt = null;
    resumePackageUsers();
    const window = options.getWindow();
    if (window && !window.isDestroyed()) {
      options.sendDesktopEvent(window.webContents, "areal-core:quit-progress", { state: "idle" });
    }
    options.announceWindowOpened();
    return true;
  }

  function handleBeforeQuit(event: ElectronEvent) {
    if (exitReady) return;
    event.preventDefault();
    if (quitting) return;
    void requestQuit().catch(() => {
      if (options.isRendererAlive() && options.isRendererResponsive()) {
        options.revealWindow({ checkBundle: false });
      } else {
        void options.dialog.showMessageBox({
          type: "warning",
          message: nativeText("quit.failed"),
          detail: nativeText("quit.cleanupIncomplete"),
        });
      }
    });
  }

  // 仅在活跃退出排空卡顿时允许强退逃生口立即退出，防止空闲态误触发。
  function forceQuit(confirmed?: QuitAttempt): QuitResult {
    if (
      exitReady ||
      quitAttempt?.intent === "install" ||
      (deadline?.paused && confirmed !== quitAttempt) ||
      (!quitting && !hasActiveQuitPhase())
    ) {
      return { canceled: true };
    }
    options.diagnostics.record({
      type: "quit-stage",
      attempt: quitAttempt?.id ?? 0,
      elapsedMs: quitAttempt ? Math.floor(performance.now() - quitAttempt.startedAt) : 0,
      stage: "exit-ready",
    });
    exitReady = true;
    deadline?.close();
    options.getBackend()?.abortLifecycle?.();
    quitAttempt?.decide?.({ allowed: false });
    resolveForce?.({ stopped: false, quitting: true });
    options.app.exit(0);
    return { stopped: false, quitting: true };
  }

  return {
    isQuitting,
    isExitReady,
    isBusy,
    getQuitAttempt,
    hasActiveQuitPhase,
    shouldPreventUnload,
    handleQuitDecision,
    requestQuit,
    requestStopAndQuit: () => requestQuit("stop"),
    requestRelaunchQuit: (execPath: string) => requestQuit("relaunch", execPath),
    forceQuit: () => forceQuit(),
    recoverFromInstallFailure,
    handleBeforeQuit,
  };
}

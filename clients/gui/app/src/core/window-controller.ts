import type {
  BrowserWindow,
  IpcMainEvent,
  IpcMainInvokeEvent,
  WebContents,
  WebFrameMain,
} from "electron";
import { join } from "node:path";

const { startupTrace } =
  require("@areal/workbench/node/startup-timing") as typeof import("@areal/workbench/node/startup-timing");
const { nativeText } =
  require("@areal/workbench/node/native-i18n") as typeof import("@areal/workbench/node/native-i18n");
const { WindowCloseGate } =
  require("../../ipc/generated/window-close.cjs") as typeof import("../ipc/window-close.js");

export function browserPrefetchArguments(env: NodeJS.ProcessEnv) {
  // 常规桌面由空间引导设置 SPACE_ID。隔离验收使用独立数据目录，默认不访问下载源。
  return env.AREAL_DISABLE_BROWSER_PREFETCH === "1" ||
    env.AREAL_GUI_SMOKE === "1" ||
    env.AREAL_SPACES_TEST_ROOT ||
    (env.AREAL_GUI_USER_DATA && !env.AREAL_SPACE_ID)
    ? ["--disable-browser-prefetch"]
    : [];
}

export interface WindowControllerOptions {
  BrowserWindow: typeof import("electron").BrowserWindow;
  diagnostics: typeof import("@areal/workbench/node/diagnostics");
  sendDesktopEvent: typeof import("./desktop-ipc.cjs").sendDesktopEvent;
  preloadPath?: string;
  /** 仅非打包开发态允许接入本机回环 HMR 服务，默认固定为 areal-ui://app/。 */
  rendererUrl?: string;
  /** 启动兜底超时毫秒数，默认 15000ms（测试可注入更短值验证提交后未 present-ready 的兜底行为）。 */
  startupFallbackMs?: number;
  isQuitting: () => boolean;
  isExitReady: () => boolean;
  hasActiveQuitPhase: () => boolean;
  shouldPreventUnload: (contents: WebContents) => boolean;
  onBeforeReveal?: () => boolean;
  onDidFailLoad?: () => boolean;
  onWindowBlur?: () => void;
  onRendererReset?: () => void;
  onReportLifecycleError?: (error: unknown) => void;
}

/**
 * 独占主窗口生命周期、首屏展示门控、渲染器加载状态与 IPC 来源校验。
 * 快照请求与首屏展示各自独立，不把“拉过快照”误判成“已挂载退出确认监听”。
 */
export function createWindowController(options: WindowControllerOptions) {
  const preloadPath = options.preloadPath ?? join(__dirname, "..", "preload.cjs");
  const rendererUrl = options.rendererUrl ?? "areal-ui://app/";
  const startupFallbackMs = options.startupFallbackMs ?? 15_000;
  const trustedRendererUrl = (url: string | undefined) =>
    Boolean(url && url.startsWith(rendererUrl));
  let window: BrowserWindow | undefined;
  let browserWindowClosed = false;
  let windowClosePromise: Promise<void> | null = null;
  let startupPresentation: "requested" | "presented" | "suppressed" = "requested";
  let startupPainted = false;
  let startupReady = false;
  let loadedFrame: WebFrameMain | null = null;
  let preloadFailedFrame: WebFrameMain | null = null;
  let preloadActiveFrame: WebFrameMain | null = null;
  let rendererResponsive = true;
  let focusRequested = false;
  let navigationGeneration = 0;
  let startupFallbackTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingRecoveryUrl: string | null = null;
  let committedRecoveryUrl: string | null = null;
  let startupRecoveryPromise: Promise<boolean> | null = null;
  let rendererCrashTimestamps: number[] = [];
  let startupShowTrace: ReturnType<typeof startupTrace> | undefined;
  let startupPaintTrace: ReturnType<typeof startupTrace> | undefined;
  let startupPresentTrace: ReturnType<typeof startupTrace> | undefined;
  const nativeStateOwners = new WeakMap<WebContents, { frame: WebFrameMain; last?: string }>();

  const windowCloseGate = new WindowCloseGate(
    (owner, id) => options.sendDesktopEvent(owner, "areal-core:window-closing", id),
    30000,
    rendererUrl,
  );

  function getWindow() {
    return window;
  }

  function isStartupPresented() {
    return startupPresentation === "presented";
  }

  /** 按当前已提交的主 frame 判断渲染页是否存活，避免被中止的临时导航误伤草稿页。 */
  function isRendererAlive() {
    if (!window || window.isDestroyed()) return false;
    const owner = window.webContents;
    if (owner.isDestroyed()) return false;
    const frame = owner.mainFrame;
    return loadedFrame !== null && frame === loadedFrame && trustedRendererUrl(frame?.url);
  }

  function isRendererResponsive() {
    return rendererResponsive;
  }

  function hasPreloadFailed() {
    if (!window || window.isDestroyed()) return false;
    const owner = window.webContents;
    if (owner.isDestroyed()) return false;
    return preloadFailedFrame !== null && preloadFailedFrame === owner.mainFrame;
  }

  function isPreloadActive() {
    if (!window || window.isDestroyed()) return false;
    const owner = window.webContents;
    if (owner.isDestroyed()) return false;
    return preloadActiveFrame !== null && preloadActiveFrame === owner.mainFrame;
  }

  function clearStartupFallbackTimer() {
    if (startupFallbackTimer !== undefined) {
      clearTimeout(startupFallbackTimer);
      startupFallbackTimer = undefined;
    }
  }

  /**
   * 仅作废尚未完成的异步导航/超时回调，不擦除已提交到窗口的离线恢复页身份，
   * 保证关窗到后台再重开后，恢复页上的两个重试按钮仍能由 Main 放行并导航。
   */
  function invalidatePendingNavigation() {
    navigationGeneration++;
    pendingRecoveryUrl = null;
    clearStartupFallbackTimer();
  }

  function invalidateNavigationGeneration() {
    invalidatePendingNavigation();
    committedRecoveryUrl = null;
  }

  function armStartupFallbackTimer(owner: BrowserWindow, generation: number) {
    clearStartupFallbackTimer();
    startupFallbackTimer = setTimeout(() => {
      void presentRecoveryIfCurrent(owner, generation, "STARTUP_PRESENT_TIMEOUT");
    }, startupFallbackMs);
    startupFallbackTimer.unref?.();
  }

  function buildOfflineRecoveryDataUrl(reason: string, generation: number): string {
    const safeReason = reason.replace(/[<>&"']/g, "");
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="areal-recovery-gen" content="${generation}"><title>AReaL Harness 恢复页</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#1b1b1c;color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,sans-serif;padding:24px}main{max-width:440px;width:100%;background:#242426;border:1px solid rgba(255,255,255,.14);border-radius:10px;padding:18px}h1{margin:0;font-size:16px}p{margin:10px 0 0;font-size:13px;line-height:1.5;color:#cbd5e1}code{font-size:11px;color:#94a3b8}.actions{margin-top:16px;display:flex;gap:8px;flex-wrap:wrap}button{padding:7px 12px;border-radius:6px;border:1px solid rgba(255,255,255,.2);background:#3b82f6;color:#fff;font-size:12px;cursor:pointer}button.secondary{background:transparent;color:#f4f4f5}</style></head><body><main role="alert"><h1>界面未能在预期时间内就绪</h1><p>已强制打开离线恢复页，避免应用停留在后台不可见状态。你可以重新加载，或以安全模式跳过上次会话（历史与草稿均保留）。</p><p><code>原因：${safeReason}</code></p><div class="actions"><button id="reload">重新加载</button><button id="safe" class="secondary">安全模式打开</button></div></main><script>document.getElementById("reload").onclick=()=>{window.location.href="areal-recovery://reload";};document.getElementById("safe").onclick=()=>{window.location.href="areal-recovery://safe-mode";};</script></body></html>`;
    return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
  }

  function navigateFromRecovery(owner: BrowserWindow, safeMode: boolean) {
    if (
      window !== owner ||
      owner.isDestroyed() ||
      options.isQuitting() ||
      options.isExitReady() ||
      windowClosePromise
    ) {
      return;
    }
    invalidateNavigationGeneration();
    const generation = navigationGeneration;
    startupReady = false;
    // BrowserWindow 的 once("ready-to-show") 在窗口生命周期内仅触发一次；
    // 已有窗口从恢复页重载不得重置 startupPainted，否则后续 markPresentReady 与 revealWindow 会被永久阻塞。
    startupPresentation = "requested";
    armStartupFallbackTimer(owner, generation);
    const destination = new URL(rendererUrl);
    if (safeMode) destination.searchParams.set("safeMode", "1");
    void owner.loadURL(destination.toString()).catch(() => {
      void presentRecoveryIfCurrent(owner, generation, "RECOVERY_RETRY_FAILED");
    });
  }

  function presentRecoveryIfCurrent(
    owner: BrowserWindow,
    expectedGeneration: number,
    reason: string,
  ): Promise<boolean> {
    if (
      window !== owner ||
      owner.isDestroyed() ||
      navigationGeneration !== expectedGeneration ||
      options.isQuitting() ||
      options.isExitReady() ||
      options.hasActiveQuitPhase() ||
      windowClosePromise ||
      browserWindowClosed ||
      startupPresentation !== "requested" ||
      startupReady
    ) {
      return Promise.resolve(false);
    }
    clearStartupFallbackTimer();
    if (reason !== "DID_FAIL_LOAD" && reason !== "PRELOAD_ERROR") {
      options.diagnostics.record({
        type: "operation",
        name: "startup-degraded",
        outcome: "failed",
        code: reason,
      });
    }
    // 只有收到明确的 present-ready（应用首帧或 main.tsx 恢复页已挂载）才展示主文档；
    // 任何未发出 present-ready 的超时一律切入 Main 离线恢复页，避免把空白未挂载壳展示给用户。
    const recoveryUrl = buildOfflineRecoveryDataUrl(reason, expectedGeneration);
    pendingRecoveryUrl = recoveryUrl;
    const promise = new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (shown: boolean) => {
        if (settled) return;
        settled = true;
        if (!owner.isDestroyed() && !owner.webContents.isDestroyed()) {
          owner.webContents.removeListener("did-finish-load", onRecoveryLoaded);
        }
        resolve(shown);
      };
      const onRecoveryLoaded = () => {
        if (
          window !== owner ||
          owner.isDestroyed() ||
          owner.webContents.isDestroyed() ||
          navigationGeneration !== expectedGeneration ||
          pendingRecoveryUrl !== recoveryUrl ||
          owner.webContents.getURL() !== recoveryUrl ||
          options.isQuitting() ||
          options.isExitReady() ||
          options.hasActiveQuitPhase() ||
          windowClosePromise ||
          browserWindowClosed ||
          startupPresentation !== "requested"
        ) {
          finish(false);
          return;
        }
        committedRecoveryUrl = recoveryUrl;
        pendingRecoveryUrl = null;
        startupPresentation = "presented";
        browserWindowClosed = false;
        owner.show();
        if (focusRequested) {
          focusRequested = false;
          owner.focus();
        }
        finish(true);
      };
      owner.webContents.on("did-finish-load", onRecoveryLoaded);
      void owner.loadURL(recoveryUrl).then(
        () => {
          // 某些测试替身直接 resolve loadURL 而不触发 did-finish-load：仅当当前 URL 精确等于 recoveryUrl 时收口。
          if (!settled && !owner.isDestroyed() && !owner.webContents.isDestroyed()) {
            if (owner.webContents.getURL() === recoveryUrl) {
              onRecoveryLoaded();
            }
          }
        },
        () => {
          if (pendingRecoveryUrl === recoveryUrl) pendingRecoveryUrl = null;
          finish(false);
        },
      );
    });
    startupRecoveryPromise = promise;
    return promise;
  }

  function markPresentReady() {
    clearStartupFallbackTimer();
    startupReady = true;
    startupPresentTrace?.finish("ok");
    presentStartup();
  }

  function resetRendererState(owner?: WebContents) {
    loadedFrame = null;
    preloadFailedFrame = null;
    preloadActiveFrame = null;
    if (owner) nativeStateOwners.delete(owner);
    options.onRendererReset?.();
  }

  let visibleOwner: BrowserWindow | undefined;
  function didShow(owner: BrowserWindow) {
    if (window !== owner || owner.isDestroyed() || visibleOwner === owner) return;
    visibleOwner = owner;
    browserWindowClosed = false;
    announceWindowOpened();
  }

  function announceWindowOpened() {
    if (window && !window.isDestroyed())
      options.sendDesktopEvent(window.webContents, "areal-core:window-opened");
  }

  async function settleWindow(owner: BrowserWindow, quitDeadline = false) {
    // 普通关窗必须保留 window-closing 结算（确认 Host side.closeOwned），
    // 只有没有已提交存活主 frame 时才能跳过。
    if (!isRendererAlive()) return;
    if (!(await windowCloseGate.request(owner.webContents, quitDeadline)))
      throw new Error("窗口资源尚未确认清理，请保留窗口并核对原操作");
  }

  function presentStartup() {
    if (
      startupPresentation !== "requested" ||
      options.isQuitting() ||
      windowClosePromise ||
      !window ||
      window.isDestroyed() ||
      !startupPainted ||
      !startupReady
    )
      return;
    startupPresentation = "presented";
    browserWindowClosed = false;
    window.show();
    if (focusRequested) {
      focusRequested = false;
      window.focus();
    }
  }

  function revealWindow(revealOptions?: { checkBundle?: boolean }) {
    if (options.isQuitting() || options.isExitReady()) return;
    if (revealOptions?.checkBundle !== false && options.onBeforeReveal?.()) return;
    if (windowClosePromise) {
      const owner = window;
      void windowClosePromise.then(() => {
        if (window === owner && owner && !owner.isDestroyed()) revealWindow(revealOptions);
      });
      return;
    }
    if (!window || window.isDestroyed()) {
      focusRequested = true;
      return;
    }
    if (startupPresentation !== "presented") {
      startupPresentation = "requested";
      focusRequested = true;
      presentStartup();
      return;
    }
    browserWindowClosed = false;
    if (window.isMinimized()) window.restore();
    // macOS 遮挡下 show() 已恢复窗口却可能没有 show 事件。按同一窗口的可见状态
    // 补发打开通知，使已结算的侧聊连接恢复；迟到的 show 不能重复开启。
    const owner = window;
    owner.show();
    if (owner.isDestroyed()) return;
    if (owner.isVisible?.()) didShow(owner);
    owner.focus();
  }

  function trustedSender(event: IpcMainEvent | IpcMainInvokeEvent) {
    if (
      !window ||
      event.sender !== window.webContents ||
      event.senderFrame !== window.webContents.mainFrame ||
      !trustedRendererUrl(event.senderFrame.url)
    )
      throw new Error(nativeText("boundary.untrustedSender"));
    preloadActiveFrame = event.senderFrame;
    return window;
  }

  function trusted(event: IpcMainEvent | IpcMainInvokeEvent) {
    if (options.isQuitting()) throw new Error(nativeText("boundary.quitting"));
    return trustedSender(event);
  }

  /** 先鉴权再执行 readNativeState，避免未授权请求触发 desktopSnapshot 副作用。 */
  function subscribeNativeState<T>(event: IpcMainInvokeEvent, readNativeState: () => T): T {
    const frame = trusted(event).webContents.mainFrame;
    const snapshot = readNativeState();
    const owner = { frame, last: JSON.stringify(snapshot) };
    nativeStateOwners.set(event.sender, owner);
    return snapshot;
  }

  function publishNativeState(readNativeState: () => unknown) {
    if (!window || window.isDestroyed()) return;
    const owner = window.webContents;
    const subscription = nativeStateOwners.get(owner);
    if (subscription?.frame !== owner.mainFrame) return;
    const snapshot = readNativeState();
    const fingerprint = JSON.stringify(snapshot);
    if (subscription.last === fingerprint) return;
    subscription.last = fingerprint;
    options.sendDesktopEvent(owner, "areal-core:native-state-changed", snapshot);
  }

  function decideWindowClose(event: IpcMainEvent, decision: unknown) {
    windowCloseGate.decide(event, decision);
  }

  async function createWindow(
    onCreated?: (createdWindow: BrowserWindow) => void,
  ): Promise<BrowserWindow> {
    const trace = startupTrace("gui.window");
    trace.advance("create");
    const showTrace = (startupShowTrace = startupTrace("gui.first_show"));
    startupShowTrace.advance("show");
    const paintTrace = (startupPaintTrace = startupTrace("gui.ready_to_show"));
    startupPaintTrace.advance("ready_to_show");
    startupPresentTrace = startupTrace("gui.present_ready");
    startupPresentTrace.advance("present_ready");
    try {
      browserWindowClosed = false;
      loadedFrame = null;
      preloadFailedFrame = null;
      preloadActiveFrame = null;
      rendererResponsive = true;
      const createdWindow = (window = new options.BrowserWindow({
        width: 1440,
        height: 900,
        minWidth: 980,
        minHeight: 620,
        show: false,
        title: "AReaL Harness",
        titleBarStyle: "hiddenInset",
        trafficLightPosition: { x: 14, y: 15 },
        backgroundColor: "#1b1b1c",
        webPreferences: {
          preload: preloadPath,
          additionalArguments: browserPrefetchArguments(process.env),
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
        },
      }));
      // Native recovery dialogs may reveal their parent before the normal gate.
      invalidateNavigationGeneration();
      startupRecoveryPromise = null;
      const generation = navigationGeneration;
      armStartupFallbackTimer(createdWindow, generation);
      createdWindow.once("show", () => {
        clearStartupFallbackTimer();
        startupPresentation = "presented";
        showTrace.finish("ok");
      });
      createdWindow.once("ready-to-show", () => {
        startupPainted = true;
        paintTrace.finish("ok");
        presentStartup();
      });
      onCreated?.(createdWindow);
      createdWindow.on("unresponsive", () => {
        rendererResponsive = false;
        options.diagnostics.record({ type: "renderer-unresponsive" });
      });
      createdWindow.on("responsive", () => {
        rendererResponsive = true;
        options.diagnostics.record({ type: "renderer-responsive" });
      });
      createdWindow.on("blur", () => options.onWindowBlur?.());
      const owner = createdWindow.webContents;
      // 只有新文档真正提交（did-navigate）时才清除旧主 frame 状态；
      // 临时导航被 beforeunload 阻止或中止不会销毁既有草稿页。
      owner.on("did-navigate", (_event, url) => {
        resetRendererState(owner);
        if (url !== pendingRecoveryUrl && url !== committedRecoveryUrl) {
          committedRecoveryUrl = null;
          // 首次可信主文档提交（尚未 present-ready）期间必须保留启动兜底定时器，
          // 防止主文档绘制后脚本卡死导致窗口永远隐藏。
          if (!trustedRendererUrl(url) || startupPresentation === "presented") {
            invalidatePendingNavigation();
          }
        }
      });
      owner.on("did-finish-load", () => {
        const frame = owner.mainFrame;
        loadedFrame = trustedRendererUrl(frame?.url) ? frame : null;
        options.diagnostics.record({
          type: "window-ready",
          windows: options.BrowserWindow.getAllWindows().length,
        });
      });
      owner.on(
        "did-fail-load",
        (_event, _errorCode, _errorDescription, _validatedURL, isMainFrame) => {
          if (!isMainFrame) return;
          const handoffStarted = options.onDidFailLoad?.() === true;
          if (handoffStarted) {
            invalidateNavigationGeneration();
            return;
          }
          const currentFrame = owner.mainFrame;
          const committedFrameAlive =
            loadedFrame !== null &&
            currentFrame === loadedFrame &&
            trustedRendererUrl(currentFrame?.url);
          if (!committedFrameAlive) {
            resetRendererState(owner);
            options.diagnostics.record({
              type: "operation",
              name: "startup-degraded",
              outcome: "failed",
              code: "DID_FAIL_LOAD",
            });
            void presentRecoveryIfCurrent(createdWindow, navigationGeneration, "DID_FAIL_LOAD");
          }
        },
      );
      owner.on("preload-error", (_event, _failedPreloadPath, error) => {
        preloadFailedFrame = owner.mainFrame;
        console.error("Desktop preload failed to load", error);
        options.diagnostics.record({
          type: "operation",
          name: "preload",
          outcome: "failed",
          code: "PRELOAD_ERROR",
        });
        void presentRecoveryIfCurrent(createdWindow, navigationGeneration, "PRELOAD_ERROR");
      });
      owner.on("console-message", (_event, _level, message) => {
        if (typeof message === "string" && message.startsWith("[startup-renderer] "))
          process.stderr.write(`${message}\n`);
      });
      owner.on("destroyed", () => {
        invalidateNavigationGeneration();
        resetRendererState(owner);
      });
      owner.on("render-process-gone", (_event, details) => {
        resetRendererState(owner);
        options.diagnostics.record({
          type: "renderer-gone",
          reason: details?.reason,
          exitCode: details?.exitCode,
        });
        if (window !== createdWindow || createdWindow.isDestroyed() || options.isQuitting()) return;
        const now = Date.now();
        rendererCrashTimestamps = rendererCrashTimestamps.filter((ts) => now - ts <= 30_000);
        rendererCrashTimestamps.push(now);
        invalidateNavigationGeneration();
        const crashGeneration = navigationGeneration;
        // 30 秒内首次崩溃带安全模式标记自动重载；连续 >=2 次停止自动重载，落入离线恢复页避免闪烁循环。
        if (rendererCrashTimestamps.length === 1) {
          startupReady = false;
          // once("ready-to-show") 已触发的窗口不会再次派发该事件，崩溃重载保留 startupPainted 避免永久阻塞后续关窗重开。
          startupPresentation = "requested";
          armStartupFallbackTimer(createdWindow, crashGeneration);
          const safeUrl = new URL(rendererUrl);
          safeUrl.searchParams.set("safeMode", "1");
          void createdWindow.loadURL(safeUrl.toString()).catch(() => {
            void presentRecoveryIfCurrent(
              createdWindow,
              crashGeneration,
              "RENDERER_GONE_RELOAD_FAILED",
            );
          });
        } else {
          startupReady = false;
          startupPresentation = "requested";
          void presentRecoveryIfCurrent(createdWindow, crashGeneration, "RENDERER_CRASH_LOOP");
        }
      });
      owner.setWindowOpenHandler(() => ({ action: "deny" }));
      owner.on("will-navigate", (event, url) => {
        event.preventDefault();
        const activeUrl = !owner.isDestroyed() ? owner.getURL() : "";
        const isRecoveryDoc = Boolean(committedRecoveryUrl && activeUrl === committedRecoveryUrl);
        const isTrustedDoc = trustedRendererUrl(activeUrl);
        if (
          (isRecoveryDoc &&
            (url === "areal-recovery://reload" || url === "areal-recovery://safe-mode")) ||
          (isTrustedDoc && url === "areal-recovery://safe-mode")
        ) {
          navigateFromRecovery(createdWindow, url === "areal-recovery://safe-mode");
        }
      });
      owner.on("will-prevent-unload", (event) => {
        if (options.shouldPreventUnload(owner)) event.preventDefault();
      });
      createdWindow.on("show", () => didShow(createdWindow));
      createdWindow.on("hide", () => {
        if (visibleOwner === createdWindow) visibleOwner = undefined;
      });
      createdWindow.on("close", (event) => {
        if (options.isExitReady()) return;
        event.preventDefault();
        if (options.isQuitting() || options.hasActiveQuitPhase() || windowClosePromise) return;
        browserWindowClosed = true;
        if (startupPresentation !== "presented") {
          startupPresentation = "suppressed";
          focusRequested = false;
        }
        invalidatePendingNavigation();
        const closingOwner = createdWindow;
        windowClosePromise = settleWindow(closingOwner)
          .then(() => {
            if (visibleOwner === closingOwner) visibleOwner = undefined;
            if (!closingOwner.isDestroyed()) closingOwner.hide();
          })
          .catch((error) => {
            browserWindowClosed = false;
            announceWindowOpened();
            options.onReportLifecycleError?.(error);
          })
          .finally(() => {
            windowClosePromise = null;
          });
      });
      trace.advance("load");
      try {
        await createdWindow.loadURL(rendererUrl);
      } catch (loadError) {
        // 首次加载被离线恢复页接管或恢复页已成功绘制时，按一次统一启动操作收口，避免 Main 触发 app.exit(1)。
        const recovered = startupRecoveryPromise ? await startupRecoveryPromise : false;
        if (!recovered && !createdWindow.isDestroyed()) {
          const fallbackShown = await presentRecoveryIfCurrent(
            createdWindow,
            navigationGeneration,
            "STARTUP_LOAD_FAILED",
          );
          if (!fallbackShown) throw loadError;
        } else if (!recovered) {
          throw loadError;
        }
      }
      trace.finish("ok");
      return createdWindow;
    } catch (error) {
      trace.finish("error", error);
      throw error;
    }
  }

  return {
    getWindow,
    isStartupPresented,
    isRendererAlive,
    isRendererResponsive,
    hasPreloadFailed,
    isPreloadActive,
    markPresentReady,
    resetRendererState,
    presentStartup,
    revealWindow,
    announceWindowOpened,
    settleWindow,
    decideWindowClose,
    trustedSender,
    trusted,
    subscribeNativeState,
    publishNativeState,
    invalidateNavigationGeneration,
    createWindow,
  };
}

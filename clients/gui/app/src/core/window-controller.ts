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

export interface WindowControllerOptions {
  BrowserWindow: typeof import("electron").BrowserWindow;
  diagnostics: typeof import("@areal/workbench/node/diagnostics");
  sendDesktopEvent: typeof import("./desktop-ipc.cjs").sendDesktopEvent;
  preloadPath?: string;
  /** 仅非打包开发态允许接入本机回环 HMR 服务，默认固定为 areal-ui://app/。 */
  rendererUrl?: string;
  isQuitting: () => boolean;
  isExitReady: () => boolean;
  hasActiveQuitPhase: () => boolean;
  shouldPreventUnload: (contents: WebContents) => boolean;
  onBeforeReveal?: () => boolean;
  onDidFailLoad?: () => boolean;
  onWindowBlur?: () => void;
  onRendererReset?: () => void;
  onDisposePreview?: () => Promise<void>;
  onReportLifecycleError?: (error: unknown) => void;
}

/**
 * 独占主窗口生命周期、首屏展示门控、渲染器加载状态与 IPC 来源校验。
 * 快照请求与首屏展示各自独立，不把“拉过快照”误判成“已挂载退出确认监听”。
 */
export function createWindowController(options: WindowControllerOptions) {
  const preloadPath = options.preloadPath ?? join(__dirname, "..", "preload.cjs");
  const rendererUrl = options.rendererUrl ?? "areal-ui://app/";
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

  function isBrowserWindowClosed() {
    return browserWindowClosed;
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

  function buildOfflineRecoveryDataUrl(reason: string): string {
    const safeReason = reason.replace(/[<>&"']/g, "");
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>AReaL Harness 恢复页</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#1b1b1c;color:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,sans-serif;padding:24px}main{max-width:440px;width:100%;background:#242426;border:1px solid rgba(255,255,255,.14);border-radius:10px;padding:18px}h1{margin:0;font-size:16px}p{margin:10px 0 0;font-size:13px;line-height:1.5;color:#cbd5e1}code{font-size:11px;color:#94a3b8}.actions{margin-top:16px;display:flex;gap:8px;flex-wrap:wrap}button{padding:7px 12px;border-radius:6px;border:1px solid rgba(255,255,255,.2);background:#3b82f6;color:#fff;font-size:12px;cursor:pointer}button.secondary{background:transparent;color:#f4f4f5}</style></head><body><main role="alert"><h1>界面未能在预期时间内就绪</h1><p>已强制打开离线恢复页，避免应用停留在后台不可见状态。你可以重新加载，或以安全模式跳过上次会话（历史与草稿均保留）。</p><p><code>原因：${safeReason}</code></p><div class="actions"><button id="reload">重新加载</button><button id="safe" class="secondary">安全模式打开</button></div></main><script>document.getElementById("reload").onclick=()=>location.replace(${JSON.stringify(rendererUrl)});document.getElementById("safe").onclick=()=>{const u=new URL(${JSON.stringify(rendererUrl)});u.searchParams.set("safeMode","1");location.replace(u.toString());};</script></body></html>`;
    return `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
  }

  function presentRecoveryIfCurrent(
    owner: BrowserWindow,
    expectedGeneration: number,
    reason: string,
  ) {
    if (
      window !== owner ||
      owner.isDestroyed() ||
      navigationGeneration !== expectedGeneration ||
      options.isQuitting() ||
      windowClosePromise ||
      startupPresentation === "presented" ||
      isRendererAlive()
    ) {
      return;
    }
    clearStartupFallbackTimer();
    options.diagnostics.record({
      type: "operation",
      name: "startup-fallback",
      outcome: "failed",
      code: reason,
    });
    const showWhenReady = () => {
      if (window !== owner || owner.isDestroyed() || options.isQuitting() || windowClosePromise)
        return;
      if (startupPresentation === "presented") return;
      startupPresentation = "presented";
      browserWindowClosed = false;
      owner.show();
      if (focusRequested) {
        focusRequested = false;
        owner.focus();
      }
    };
    owner.webContents.once("did-finish-load", showWhenReady);
    void owner.loadURL(buildOfflineRecoveryDataUrl(reason)).catch(() => {
      showWhenReady();
    });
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

  function announceWindowOpened() {
    if (window && !window.isDestroyed())
      options.sendDesktopEvent(window.webContents, "areal-core:window-opened");
  }

  async function settleWindow(owner: BrowserWindow) {
    // 普通关窗必须保留 window-closing 结算（确认 Host side.closeOwned），
    // 只有没有已提交存活主 frame 时才能跳过。
    if (!isRendererAlive()) return;
    if (!(await windowCloseGate.request(owner.webContents)))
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
    window.show();
    window.focus();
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
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
        },
      }));
      // Native recovery dialogs may reveal their parent before the normal gate.
      const generation = ++navigationGeneration;
      clearStartupFallbackTimer();
      startupFallbackTimer = setTimeout(() => {
        presentRecoveryIfCurrent(createdWindow, generation, "STARTUP_PRESENT_TIMEOUT");
      }, 5_000);
      startupFallbackTimer.unref?.();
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
      owner.on("did-navigate", () => {
        resetRendererState(owner);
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
          const currentFrame = owner.mainFrame;
          const committedFrameAlive =
            loadedFrame !== null &&
            currentFrame === loadedFrame &&
            trustedRendererUrl(currentFrame?.url);
          if (!committedFrameAlive) {
            resetRendererState(owner);
            presentRecoveryIfCurrent(createdWindow, generation, "DID_FAIL_LOAD");
          }
          options.onDidFailLoad?.();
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
        presentRecoveryIfCurrent(createdWindow, generation, "PRELOAD_ERROR");
      });
      owner.on("console-message", (_event, _level, message) => {
        if (typeof message === "string" && message.startsWith("[startup-renderer] "))
          process.stderr.write(`${message}\n`);
      });
      owner.on("destroyed", () => {
        clearStartupFallbackTimer();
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
        // 30 秒内首次崩溃带安全模式标记自动重载；连续 >=2 次停止自动重载，落入离线恢复页避免闪烁循环。
        if (rendererCrashTimestamps.length === 1) {
          const safeUrl = new URL(rendererUrl);
          safeUrl.searchParams.set("safeMode", "1");
          void createdWindow.loadURL(safeUrl.toString()).catch(() => {
            presentRecoveryIfCurrent(
              createdWindow,
              navigationGeneration,
              "RENDERER_GONE_RELOAD_FAILED",
            );
          });
        } else {
          startupPresentation = "requested";
          presentRecoveryIfCurrent(createdWindow, navigationGeneration, "RENDERER_CRASH_LOOP");
        }
      });
      owner.setWindowOpenHandler(() => ({ action: "deny" }));
      owner.on("will-navigate", (event) => event.preventDefault());
      owner.on("will-prevent-unload", (event) => {
        if (options.shouldPreventUnload(owner)) event.preventDefault();
      });
      createdWindow.on("show", () => {
        browserWindowClosed = false;
        announceWindowOpened();
      });
      createdWindow.on("close", (event) => {
        if (options.isExitReady()) return;
        event.preventDefault();
        if (options.isQuitting() || options.hasActiveQuitPhase() || windowClosePromise) return;
        // A close-to-background still ends this createdWindow's Browser ownership. Fence
        // native callbacks before hiding; reopening creates fresh Pages on demand.
        browserWindowClosed = true;
        if (startupPresentation !== "presented") {
          startupPresentation = "suppressed";
          focusRequested = false;
        }
        const closingOwner = createdWindow;
        windowClosePromise = settleWindow(closingOwner)
          .then(async () => {
            // 预览释放异常或挂起只记诊断，绝不锁死普通关窗动作。
            await Promise.race([
              Promise.resolve()
                .then(() => options.onDisposePreview?.())
                .catch((disposeError) => {
                  console.error("Preview dispose failed during window close", disposeError);
                }),
              new Promise<void>((resolve) => setTimeout(resolve, 4_000)),
            ]);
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
      await createdWindow.loadURL(rendererUrl);
      trace.finish("ok");
      return createdWindow;
    } catch (error) {
      trace.finish("error", error);
      throw error;
    }
  }

  return {
    getWindow,
    isBrowserWindowClosed,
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
    createWindow,
  };
}

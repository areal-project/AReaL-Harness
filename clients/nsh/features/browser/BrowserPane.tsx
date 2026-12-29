import { statusText, tr } from "../../shared/i18n";
import {
  Image,
  Storage,
  Text,
  View,
  cleanup,
  colorScheme,
  computed,
  effect,
  keymap,
  signal,
  untracked,
  type Accessor,
  type InputRef,
  type ViewRef,
} from "nsh";
import { Input } from "nsh/base";
import { Window } from "nsh/desktop";
import { Icon } from "nsh-icon";
import {
  ChevronLeft,
  ChevronRight,
  CornerDownLeft,
  Crosshair,
  Globe,
  LockKeyhole,
  PanelTopClose,
  Focus,
  Plus,
  RotateCw,
  X,
} from "nsh-icon-lucide";
import {
  Button,
  Empty,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Tooltip,
} from "nsh-longbridge";
import type {
  BrowserProviderEffective,
  BrowserRuntimeStatus,
} from "../../../client-ts/generated/host-protocol";
import { SurfaceButton } from "../../ui-kit/SurfacePrimitives";
import { TITLE_BAR_HEIGHT, calmNoticeColors, iconClassFor, navSelectedFill } from "../../ui-kit/design";
import { useLayerEntry } from "../../ui-kit/layerStack";
import { elevationLadder, hairlineTokens, surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import { displayBrowserHost, normalizeBrowserAddress } from "./address";
import { BrowserInputAdapter } from "./inputAdapter";
import { deadPage, fit, point, viewport, type Preview, type Viewport } from "./viewport";

/**
 * 诚实门禁开关：仅当 R6b 全部 5 项实机输入探针 + hybrid 解码 + 鉴权反例 + 同页对照 Electron P95 <= 100ms
 * 全部通过后方可置为 true；未全绿前严格保持 R6a“Host Chromium 远程预览与命令控制”诚实文案。
 */
export const R6B_INTERACTIVE_PARITY_VERIFIED = false;

export type BrowserPaneObserver = {
  onPaneReady?: (handle: {
    triggerClose: () => void;
    getViewport: () => Viewport | undefined;
    getInputAdapter: () => BrowserInputAdapter | null;
  }) => void;
};

export type BrowserPaneProps = {
  active?: Accessor<boolean>;
  browser?: Viewport;
  prepareCitation?: (browser: Viewport) => ((uri: string) => boolean) | undefined;
  connecting?: boolean;
  conversationKey?: string;
  activationError?: string;
  onReconnect?: () => void;
  providerEffective?: BrowserProviderEffective | null;
  onRestartHostWhenIdle?: () => void;
  close: () => void;
  onCloseFocusReturn?: () => void;
  onFocusAreaChange?: (area: "other") => void;
  observer?: BrowserPaneObserver;
};

/** 权威恢复卡片模型：严格消费 `browser.runtime.status.recoveryAction`，绝不凭 `(phase, canManage)` 猜测。 */
export type BrowserRecoveryView =
  | { kind: "ready" }
  | {
      kind: "repairBundle";
      title: string;
      message: string;
      reason?: string;
      showInstallOrImport: false;
      showRestartHost: false;
      allowCancel: false;
    }
  | {
      kind: "provisionStore";
      title: string;
      message: string;
      showInstallOrImport: true;
      showRestartHost: false;
      allowCancel: boolean;
    }
  | {
      kind: "installing";
      title: string;
      message: string;
      showInstallOrImport: false;
      showRestartHost: false;
      allowCancel: boolean;
    }
  | {
      kind: "unavailable";
      title: string;
      message: string;
      showInstallOrImport: false;
      showRestartHost: false;
      allowCancel: false;
    }
  | {
      kind: "restartHost";
      title: string;
      message: string;
      showInstallOrImport: false;
      showRestartHost: true;
      allowCancel: false;
    }
  | {
      kind: "olderHostReadOnly";
      title: string;
      message: string;
      showInstallOrImport: false;
      showRestartHost: false;
      allowCancel: false;
    };

function sanitizedRuntimeReason(reason: BrowserRuntimeStatus["reason"]): string | undefined {
  switch (reason) {
    case "cancelled":
      return "Installation was cancelled.";
    case "incompatible":
      return "Bundled runtime failed signature or compatibility checks.";
    case "revoked":
      return "Bundled runtime trust has been revoked.";
    case "blocked":
      return "Bundled runtime could not be verified.";
    case "failed":
      return "Runtime verification or startup failed.";
    default:
      return undefined;
  }
}

export type BrowserRecoveryViewOptions = {
  /** 仅在 Host 已被权威证明支持当前代 recoveryAction 投影时为 true；默认 false（严格 fail-closed）。 */
  hostSupportsRecoveryAction?: boolean;
};

export function resolveBrowserRecoveryView(
  status: BrowserRuntimeStatus | undefined,
  options?: BrowserRecoveryViewOptions,
): BrowserRecoveryView {
  if (!status || status.phase === "ready") {
    return { kind: "ready" };
  }
  const reasonText = sanitizedRuntimeReason(status.reason);
  switch (status.recoveryAction) {
    case "repairBundle":
      return {
        kind: "repairBundle",
        title: "Repair or reinstall signed app",
        message: reasonText
          ? `${reasonText} Repair or reinstall the signed AReaL Harness app bundle.`
          : "The bundled Host Chromium runtime is damaged. Repair or reinstall the signed AReaL Harness app bundle.",
        reason: status.reason,
        showInstallOrImport: false,
        showRestartHost: false,
        allowCancel: false,
      };
    case "provisionStore":
      return {
        kind: "provisionStore",
        title: "Install Host Chromium runtime",
        message: "About 193 MiB to download, 466 MiB installed. Download or import signed runtime media.",
        showInstallOrImport: true,
        showRestartHost: false,
        allowCancel: Boolean(status.operationId && status.canManage),
      };
    case "unavailable":
      return {
        kind: "unavailable",
        title: "Browser runtime unavailable",
        message: reasonText
          ? `${reasonText} Ask the local administrator or provide signed runtime media.`
          : "Host Chromium runtime is unavailable in this environment. Ask the local administrator to install signed runtime media.",
        showInstallOrImport: false,
        showRestartHost: false,
        allowCancel: false,
      };
    case "restartHost":
      return {
        kind: "restartHost",
        title: "Restart Host required",
        message:
          "The browser worker stopped and this session was cleared. Restart Host when idle to reconcile and reconnect.",
        showInstallOrImport: false,
        showRestartHost: true,
        allowCancel: false,
      };
    default:
      // 严格 fail-closed：绝不仅凭 phase==="installing" 推断为当前 Host。
      // 仅当 Host 已被权威证明支持当前代 recoveryAction 投影时才渲染活动安装态与取消按钮；旧 Host 一律只读且零写按钮。
      if (
        options?.hostSupportsRecoveryAction === true &&
        (status.phase === "installing" ||
          status.phase === "verified" ||
          status.phase === "starting")
      ) {
        const title =
          status.phase === "installing"
            ? "Installing Host Chromium runtime"
            : status.phase === "verified"
              ? "Verified Host Chromium runtime"
              : "Starting Host Chromium runtime";
        const message =
          status.phase === "installing"
            ? "Downloading and verifying signed Host Chromium runtime media."
            : status.phase === "verified"
              ? "Signed Host Chromium runtime verified. Preparing browser worker."
              : "Starting Host Chromium browser worker.";
        return {
          kind: "installing",
          title,
          message,
          showInstallOrImport: false,
          showRestartHost: false,
          allowCancel: Boolean(status.operationId && status.canManage),
        };
      }
      return {
        kind: "olderHostReadOnly",
        title: `Browser runtime · ${status.phase}`,
        message: reasonText
          ? `${reasonText} Connect to a newer Host for guided recovery.`
          : "Read-only diagnostic from an older Host. Update and restart Host when idle for guided recovery.",
        showInstallOrImport: false,
        showRestartHost: false,
        allowCancel: false,
      };
  }
}

/** 分离 5 维 BrowserProvider 投影摘要：严格区分磁盘 configuredMode 与当前运行 effectiveMode/reason，重启前绝不互相覆盖。 */
export type BrowserProviderSummary = {
  configuredLabel: string;
  effectiveLabel: string;
  agentToolsNotice?: string;
  manualPreviewNotice?: string;
  restartNotice?: string;
  isConfigInvalid: boolean;
  isDiskConfigInvalid: boolean;
  isAgentToolsDisabled: boolean;
};

export function resolveBrowserProviderSummary(
  effective: BrowserProviderEffective | null | undefined,
  runtimePhase: BrowserRuntimeStatus["phase"] | undefined,
): BrowserProviderSummary | null {
  if (!effective) return null;
  const isDiskConfigInvalid = effective.configuredMode === null;
  const isLiveConfigInvalid =
    effective.effectiveMode === "disabled" && effective.reason === "invalidConfig";
  const configuredLabel = isDiskConfigInvalid
    ? "Invalid configuration"
    : effective.configuredMode === "disabledForExternalMcp"
      ? "Disabled (external MCP)"
      : effective.configuredMode === "hostChromium"
        ? "Host Chromium (pinned)"
        : "Auto";
  const effectiveLabel = effective.effectiveMode === "hostChromium" ? "Host Chromium" : "Disabled";
  const isAgentToolsDisabled = effective.effectiveMode === "disabled";
  const agentToolsNotice = isLiveConfigInvalid
    ? "Built-in Agent browser tools are disabled because Host started with an invalid provider configuration (external MCP is not assumed installed or enabled)."
    : isAgentToolsDisabled
      ? "Built-in Agent browser tools are disabled by configuration (external MCP is not assumed installed or enabled)."
      : undefined;
  const manualPreviewNotice =
    isAgentToolsDisabled && runtimePhase === "ready"
      ? "Manual Host Chromium preview remains available."
      : undefined;
  const restartNotice = effective.restartRequiredToApply
    ? isDiskConfigInvalid
      ? "Provider configuration on disk is invalid. Restart Host when idle to apply (currently running with live settings)."
      : "Provider configuration changed on disk. Restart Host when idle to apply."
    : undefined;
  return {
    configuredLabel,
    effectiveLabel,
    agentToolsNotice,
    manualPreviewNotice,
    restartNotice,
    isConfigInvalid: isDiskConfigInvalid || isLiveConfigInvalid,
    isDiskConfigInvalid,
    isAgentToolsDisabled,
  };
}

/**
 * 统一计算地址栏展示值与 HTTPS 锁标：
 * - 失焦展示主机名与 HTTPS 锁标严格绑定同一已提交权威 URL，未提交跨协议草稿绝不伪造锁标。
 */
export function resolveBrowserLocationDisplay(options: {
  committedUrl: string;
  addressInput: string;
  focused: boolean;
  loading: boolean;
  awaitingCommit: boolean;
  pendingUrl: string;
}): { value: string; showHttpsLock: boolean } {
  const { committedUrl, addressInput, focused, loading, awaitingCommit, pendingUrl } = options;
  const inFlight = loading || awaitingCommit || Boolean(pendingUrl);
  const settledCommitted =
    !focused && !inFlight && Boolean(committedUrl) && addressInput === committedUrl;
  return {
    value: settledCommitted ? displayBrowserHost(committedUrl) || committedUrl : addressInput,
    showHttpsLock: settledCommitted && committedUrl.startsWith("https://"),
  };
}

export function createBrowserTextBridge(inputAdapter: BrowserInputAdapter) {
  // AppKit 会丢弃落后于原生编辑的清空请求。仅在原生回报后推进差分基线。
  const bridgeText = signal("");
  let lastNativeText = "";
  let clearTimer: ReturnType<typeof setTimeout> | undefined;
  function requestClear() {
    clearTimeout(clearTimer);
    clearTimer = setTimeout(() => {
      if (!inputAdapter.isComposing) bridgeText.set("");
    }, 0);
  }

  return {
    value: bridgeText,
    reset() {
      clearTimeout(clearTimer);
      lastNativeText = "";
      bridgeText.set("");
    },
    onCompositionChange(e: { composing: boolean; text: string }) {
      inputAdapter.handleCompositionChange(e);
      if (!e.composing) requestClear();
    },
    onSelectionChange({ start, end }: { start: number; end: number }) {
      // 成功应用受控空串时 AppKit 只通知选区归零，不会再发 onChange。
      if (!start && !end && !bridgeText() && !inputAdapter.isComposing) lastNativeText = "";
    },
    onChange(e: { value: string }) {
      const prior = lastNativeText;
      lastNativeText = e.value;
      bridgeText.set(e.value);
      if (!prior.startsWith(e.value)) {
        inputAdapter.handleInputChange({ value: e.value.startsWith(prior)
          ? e.value.slice(prior.length) : e.value });
      }
      if (!inputAdapter.isComposing) requestClear();
    },
  };
}

/**
 * 右侧 Host Chromium 浏览器面板（R6a / R6b）：
 * - 选区引用仅来自 Host 冻结帧，按不可信网页内容加入当前草稿；
 * - 严格按 Host 权威 `recoveryAction` 渲染四环境恢复卡片，并分离展示 5 维 `BrowserProvider` 状态；
 * - 协商 `browserInteractiveV1` 时接入 hybrid 60fps/4K 帧流与 View + 隐藏 `<Input>` 交互适配器，否则退化为 JPEG 预览与命令控制。
 */
export function BrowserPane(props: BrowserPaneProps) {
  const active = () => props.active?.() ?? true;
  const importOpen = signal(false);
  const view = signal<Preview>(props.browser?.view ?? { pages: [] });
  const busy = signal(false);
  const error = signal("");
  const runtime = signal<BrowserRuntimeStatus | undefined>(undefined);
  const address = signal("");
  const addressFocused = signal(false);
  const boxSize = signal({ width: 0, height: 0 });
  const retryOpen = signal(false);
  const queuedAddress = signal<{ key?: string; url: string } | undefined>(undefined);

  let alive = true;
  let boundBrowser: Viewport | undefined;
  let bindingGeneration = 0;
  let olderHostDetected = false;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let resizeTimer: ReturnType<typeof setTimeout> | undefined;
  let archive = "";
  let descriptor = "";
  let urlInputRef: InputRef | undefined;
  let hiddenInputRef: InputRef | undefined;
  let viewportRef: ViewRef | undefined;
  let inputActive = untracked(active);

  const state = () => view().state;
  const frameLabel = () => {
    const pic = view().picture;
    return pic ? `browser.frame:${pic.width}x${pic.height}:${pic.codec ?? "png"}:${pic.seq ?? 0}` : "";
  };
  const human = () => state()?.owner === "human";
  const unsettledPendingCommand = () => {
    const cmd = view().pendingCommand;
    return cmd && cmd.state !== "inFlight" ? cmd : undefined;
  };
  const hasPendingUnknown = () => Boolean(unsettledPendingCommand());
  const hostSupportsRecoveryAction = (vp?: Viewport) =>
    Boolean(vp?.supportsRecoveryAction || props.providerEffective);
  // 帧和输入回执会更新整个预览。只在可交互性变化时重建输入，保留原生焦点和组合文本。
  const hasPage = computed(() => Boolean(state()));
  const hasPicture = computed(() => Boolean(view().picture));
  const interactiveActive = computed(() =>
    Boolean(
      props.browser?.interactive &&
        state()?.phase === "ready" &&
        human() &&
        !hasPendingUnknown() &&
        !view().picture?.captureId,
    ));

  const inputAdapter = new BrowserInputAdapter({
    isEnabled: () => inputActive && interactiveActive(),
    getBoxSize: () => boxSize(),
    getPicture: () => view().picture,
    submit: (event, onSettled) => props.browser?.sendInput(event, onSettled) ?? false,
    onClearQueue: () => {
      props.browser?.clearInputQueue();
    },
    onClearNonReleaseQueue: () => {
      props.browser?.clearNonReleaseInputs();
    },
    focusInput: () => {
      hiddenInputRef?.focus();
    },
  });

  const stopWindowFocus = Window.get("main")?.on("focusChange", ({ focused }) => {
    if (!focused) {
      inputAdapter.reset(true);
    }
  });

  const bridge = createBrowserTextBridge(inputAdapter);

  async function run(action: () => Promise<unknown>, options?: { force?: boolean }) {
    const myGen = bindingGeneration;
    const myVp = boundBrowser;
    if (!options?.force && busy()) return;
    busy.set(true);
    retryOpen.set(false);
    error.set("");
    try {
      await action();
    } catch (e) {
      if (alive && bindingGeneration === myGen && boundBrowser === myVp) {
        const code = (e as { code?: string } | null)?.code;
        if (code === "CONTROL_BUSY") error.set(tr("The browser is in use. Retry after the other session releases it."));
        else if (!deadPage(e) || myVp?.view.state || myVp?.view.pendingCommand) error.set(String(e));
      }
    } finally {
      if (alive && bindingGeneration === myGen && boundBrowser === myVp) {
        busy.set(false);
      }
    }
  }

  const manage = (
    action: Parameters<Viewport["runtime"]>[0],
    params: Record<string, unknown> = {},
    options?: { force?: boolean },
  ) => {
    const vp = boundBrowser ?? props.browser;
    if (!vp) return;
    const myGen = bindingGeneration;
    void run(
      async () => {
        clearTimeout(refreshTimer);
        const next = await vp.runtime(action, params);
        if (!alive || bindingGeneration !== myGen || boundBrowser !== vp) return;
        const resolvedCard = resolveBrowserRecoveryView(next, {
          hostSupportsRecoveryAction: hostSupportsRecoveryAction(vp),
        });
        if (resolvedCard.kind === "olderHostReadOnly") {
          olderHostDetected = true;
        } else if (next.recoveryAction !== undefined) {
          olderHostDetected = false;
        }
        runtime.set(next);
        if (next.recoveryAction === "restartHost" || (next.phase === "draining" && next.restartRequired)) {
          inputAdapter.reset(false);
          await vp.clearForHostRestart();
          return;
        }
        if (!active()) return;
        if (next.phase === "ready") {
          await vp.showExisting(Storage);
        } else if (next.operationId && resolvedCard.kind !== "olderHostReadOnly") {
          refreshTimer = setTimeout(() => {
            if (alive && bindingGeneration === myGen && boundBrowser === vp) {
              manage("status", {}, { force: true });
            }
          }, 600);
        }
      },
      options,
    );
  };

  effect(() => {
    const vp = props.browser;
    if (boundBrowser === vp) return;
    untracked(() => {
      bindingGeneration += 1;
      const myGen = bindingGeneration;
      olderHostDetected = false;
      clearTimeout(refreshTimer);
      clearTimeout(resizeTimer);
      inputAdapter.reset(false);
      if (boundBrowser) {
        boundBrowser.onChange = undefined;
        boundBrowser.onRuntimeRefreshNeeded = undefined;
        void boundBrowser.hide().catch(() => console.warn("Failed to close previous browser subscription"));
      }
      boundBrowser = vp;
      retryOpen.set(false);
      runtime.set(undefined);
      error.set("");
      busy.set(false);
      address.set(queuedAddress()?.url ?? "");
      addressFocused.set(false);
      importOpen.set(false);
      archive = "";
      descriptor = "";
      if (!vp) {
        view.set({ pages: [] });
        return;
      }
      view.set(vp.view);
      if (!queuedAddress() && vp.view.navigation?.url && vp.view.navigation.url !== "about:blank") {
        address.set(vp.view.navigation.url);
      }
      vp.onRuntimeRefreshNeeded = () => {
        if (alive && active() && bindingGeneration === myGen && boundBrowser === vp && vp.runtimeAvailable) {
          manage("status", {}, { force: true });
        }
      };
      vp.onChange = (next) => {
        if (!alive || bindingGeneration !== myGen || boundBrowser !== vp) return;
        const prevState = view().state;
        const prevFence = prevState?.fence;
        const prevOwner = prevState?.owner;
        if (
          next.error !== "Browser disconnected" &&
          (prevOwner !== next.state?.owner ||
            JSON.stringify(prevFence) !== JSON.stringify(next.state?.fence))
        ) {
          inputAdapter.reset(false);
        }
        view.set(next);
        if (!queuedAddress() && !addressFocused() && next.navigation?.url && next.navigation.url !== "about:blank") {
          address.set(next.navigation.url);
        }
        // 面板已展开但此前无页面时，收到权威 Agent 建页通知后自动订阅帧流与事件。
        if (
          active() && !prevState &&
          next.state &&
          next.state.phase === "ready" &&
          !next.state.cleanupConfirmed &&
          !vp.hasActiveSubscription
        ) {
          void run(() => vp.show(), { force: true });
        }
      };
      if (!active()) return;
      if (vp.runtimeAvailable) {
        manage("status", {}, { force: true });
      } else if (vp.hasSubscriptionTarget) {
        void run(() => vp.show(), { force: true });
      }
    });
  });

  cleanup(() => {
    alive = false;
    bindingGeneration += 1;
    clearTimeout(refreshTimer);
    clearTimeout(resizeTimer);
    bridge.reset();
    stopWindowFocus?.();
    inputAdapter.reset(false);
    if (boundBrowser) {
      boundBrowser.onChange = undefined;
      boundBrowser.onRuntimeRefreshNeeded = undefined;
      void boundBrowser.hide().catch(() => console.warn("Failed to close browser subscription"));
      boundBrowser = undefined;
    }
  });

  const handleClose = () => {
    inputAdapter.reset(false);
    props.close();
    props.onCloseFocusReturn?.();
  };

  props.observer?.onPaneReady?.({
    triggerClose: handleClose,
    getViewport: () => props.browser,
    getInputAdapter: () => inputAdapter,
  });

  const command = (method: string, params: Record<string, unknown> = {}) => {
    const vp = props.browser;
    if (!vp) return;
    if (
      method === "browser.control.take" ||
      method === "browser.control.release" ||
      method === "browser.close"
    ) {
      // 仅软清非释放队列并幂等补齐释放事件，待 Viewport.command 在旧 fence 上排空至 Host ACK 后再切权。
      inputAdapter.reset(true);
    }
    void run(() => vp.command(method, params));
  };
  const page = (op: string, fields: Record<string, unknown> = {}) =>
    command("browser.page.command", { op, ...fields });

  function captureViewport() {
    command("browser.capture", { mode: "viewport", ...(props.browser?.interactive && { userIntent: true }) });
  }

  function citeElement() {
    const vp = boundBrowser;
    const generation = bindingGeneration;
    const selectionId = vp?.view.picture?.selectionId;
    if (!vp || !selectionId || !human()) return;
    void run(async () => {
      const attach = props.prepareCitation?.(vp);
      if (!attach) throw Error(tr("Could not add the element to the current draft."));
      const result = await vp.command("browser.capture", {
        mode: "element", selectionId, ...(vp.interactive && { userIntent: true }),
      });
      if (!alive || generation !== bindingGeneration || vp !== boundBrowser) return;
      if (!result.mediaRef || !attach(result.mediaRef))
        throw Error(tr("Could not add the element to the current draft."));
    });
  }

  const recovery = () =>
    resolveBrowserRecoveryView(runtime(), {
      hostSupportsRecoveryAction: hostSupportsRecoveryAction(props.browser),
    });
  const providerSummary = () =>
    resolveBrowserProviderSummary(props.providerEffective, runtime()?.phase);

  const canOpenPage = () => {
    const vp = props.browser;
    if (!vp || state() || busy() || hasPendingUnknown()) return false;
    return !vp.runtimeAvailable || runtime()?.phase === "ready";
  };
  const canNavigatePage = () =>
    Boolean(props.browser && state()) &&
    !busy() &&
    !hasPendingUnknown() &&
    human() &&
    !view().picture?.captureId;

  const submitAddress = () => {
    const mode = state() ? "navigate" : "open";
    const normalized = normalizeBrowserAddress(address());
    if (!normalized.ok) {
      error.set(normalized.reason);
      return;
    }
    if (!props.browser && props.onReconnect) {
      error.set("");
      queuedAddress.set({ key: props.conversationKey, url: normalized.url });
      if (!props.connecting) props.onReconnect();
      return;
    }
    if (mode === "open" && !canOpenPage()) {
      error.set("Host Chromium browser is not ready for this conversation");
      return;
    }
    if (mode === "navigate" && !canNavigatePage()) {
      error.set("Take over control before navigating");
      return;
    }
    error.set("");
    address.set(normalized.url);
    addressFocused.set(false);
    urlInputRef?.blur();
    if (mode === "open") {
      const vp = props.browser!;
      void run(async () => {
        try {
          await vp.open(normalized.url);
        } catch (err) {
          if (alive && vp === boundBrowser && !vp.view.pendingCommand && !vp.view.state &&
              (err as { code?: string })?.code === "CONTROL_BUSY") {
            retryOpen.set(true);
            throw Error(tr("The browser is in use. Retry after the other session releases it."));
          }
          throw err;
        }
      });
    } else {
      page("navigate", { url: normalized.url });
    }
  };

  // 连接后先完成运行时检查和原页面恢复。仅消费一次，仍由普通提交路径校验控制权。
  effect(() => {
    const queued = queuedAddress();
    if (!queued) return;
    if (queued.key !== props.conversationKey) {
      queuedAddress.set(undefined);
      address.set("");
      return;
    }
    const vp = props.browser;
    if (!active() || !vp || vp !== boundBrowser || busy() || props.connecting ||
        (vp.runtimeAvailable && runtime()?.phase !== "ready")) return;
    queuedAddress.set(undefined);
    untracked(() => {
      address.set(queued.url);
      submitAddress();
    });
  });

  const committedUrl = () => {
    const navUrl = view().navigation?.url;
    if (navUrl && navUrl !== "about:blank") return navUrl;
    return "";
  };

  const locationDisplay = () =>
    resolveBrowserLocationDisplay({
      committedUrl: committedUrl(),
      addressInput: address(),
      focused: addressFocused(),
      loading: busy(),
      awaitingCommit: false,
      pendingUrl: "",
    });

  const scheduleResize = (widthRaw: number, heightRaw: number) => {
    clearTimeout(resizeTimer);
    const vp = boundBrowser;
    if (!active() || !vp?.interactive || !state() || view().picture?.captureId) return;
    const width = Math.min(1920, Math.round(widthRaw));
    const height = Math.min(1080, Math.round(heightRaw));
    if (width < 1 || height < 1) return;
    const currentVp = view().picture?.viewport;
    if (currentVp && currentVp.width === width && currentVp.height === height) return;
    resizeTimer = setTimeout(() => {
      if (!alive || !active() || vp !== boundBrowser || !state() || view().picture?.captureId) return;
      vp.sendInput({ kind: "resize", width, height });
    }, 100);
  };

  const updateBounds = (size: { width: number; height: number }) => {
    if (!active() || !size.width || !size.height) return;
    boxSize.set(size);
    scheduleResize(size.width, size.height);
  };

  effect(() => {
    const visible = active();
    if (visible === inputActive) return;
    untracked(() => {
      if (!visible) {
        clearTimeout(resizeTimer);
        clearTimeout(refreshTimer);
        // 先按原控制权释放按键和鼠标，再关闭输入，避免跨标签卡键。
        inputAdapter.reset(true);
        bridge.reset();
        hiddenInputRef?.blur();
        urlInputRef?.blur();
        addressFocused.set(false);
      }
      inputActive = visible;
      const vp = boundBrowser;
      if (!visible || !vp) return;
      if (!busy() && !vp.view.pendingCommand && !vp.hasActiveSubscription) {
        if (vp.runtimeAvailable) manage("status", {}, { force: true });
        else if (vp.hasSubscriptionTarget) void run(() => vp.show());
      }
      const ref = viewportRef;
      void ref?.measure().then(layout => {
        if (alive && ref === viewportRef && vp === boundBrowser && layout) updateBounds(layout.bounds.size);
      });
    });
  });

  effect(() => {
    // hide 会清空截图并递增代际。冻结时 Viewport 已停止解码，未决命令须先由原订阅结算。
    if (active() || busy() || view().picture?.captureId || view().pendingCommand) return;
    const vp = props.browser;
    if (!vp?.hasActiveSubscription) return;
    void vp.flushReleasesBeforeControlChange().then(({ drained }) => {
      if (!drained || !alive || active() || vp !== boundBrowser || busy() ||
          vp.view.picture?.captureId || vp.view.pendingCommand || !vp.hasActiveSubscription) return;
      return vp.hide();
    }).catch(() => console.warn("Failed to pause browser subscription"));
  });

  const row = { flexDirection: "row", flexWrap: "wrap", gap: tokens.spacing.xs } as const;

  const selection = useLayerEntry({
    id: "browser.annotation.selection",
    kind: "popover",
    open: () => active() && Boolean(view().picture?.captureId),
    onDismiss: () => {
      const cid = view().picture?.captureId;
      if (active() && cid) {
        command("browser.annotation.command", { op: "endRegion", captureId: cid });
      }
    },
  });
  effect(() => {
    if (!active() || !selection.isTop() || busy() || hasPendingUnknown()) return;
    return keymap.bind("escape", () => selection.dismiss("escape-key"), { when: "always" });
  });

  return (
    <View
      testID="browser.pane"
      style={{
        flex: 1,
        backgroundColor: surfacePalette(colorScheme()).bg,
      }}
    >
      {/* 与主工作区 46pt TitleBar 齐平的 Inspector 顶栏（Route A+ 极简两行壳第 1 行） */}
      <View
        testID="inspector.header"
        style={{
          height: TITLE_BAR_HEIGHT,
          paddingLeft: 12,
          paddingRight: 8,
          borderBottomWidth: hairlineTokens(colorScheme()).width,
          borderColor: hairlineTokens(colorScheme()).resting,
          backgroundColor: elevationLadder(colorScheme()).L1,
          flexDirection: "row",
          alignItems: "center",
          gap: 6,
        }}
      >
        <Icon icon={Globe} size={15} class={iconClassFor(colorScheme(), "muted")} />
        <Text
          style={{
            flex: 1,
            fontSize: 13.5,
            fontWeight: "600",
            color: surfacePalette(colorScheme()).text,
            numberOfLines: 1,
            textOverflow: "ellipsis",
          }}
        >
          {tr("Browser")}
        </Text>
        {() => state() ? (
          <View testID="browser.controls" class="flex-row items-center gap-0.5">
            <Button testID="browser.control.toggle" variant={human() ? "outline" : "default"} size="xs"
              disabled={busy() || hasPendingUnknown()}
              onPress={() => command(human() ? "browser.control.release" : "browser.control.take", { userIntent: true })}>
              {human() ? tr("Return to agent") : tr("Take over")}
            </Button>
            {human() && !view().picture?.captureId ? (
              <Button variant="ghost" size="xs" iconOnly testID="browser.freeze"
                accessibilityLabel={tr("Freeze")} tooltip={<Tooltip>{tr("Freeze")}</Tooltip>}
                disabled={busy() || hasPendingUnknown()} onPress={captureViewport}>
                <Icon icon={Focus} size={14} class={iconClassFor(colorScheme(), "default")} />
              </Button>
            ) : null}
            <Button variant="ghost" size="xs" iconOnly testID="browser.refreshPreview"
              accessibilityLabel={tr("Refresh preview")} tooltip={<Tooltip>{tr("Refresh preview")}</Tooltip>}
              disabled={busy() || hasPendingUnknown()} onPress={() => void run(() => props.browser!.show())}>
              <Icon icon={RotateCw} size={14} class={iconClassFor(colorScheme(), "default")} />
            </Button>
            <Button variant="ghost" size="xs" iconOnly testID="browser.closePage"
              accessibilityLabel={tr("Close page")} tooltip={<Tooltip>{tr("Close page")}</Tooltip>}
              disabled={busy() || hasPendingUnknown()} onPress={() => command("browser.close", { scope: "page", userIntent: true })}>
              <Icon icon={PanelTopClose} size={14} class={iconClassFor(colorScheme(), "default")} />
            </Button>
          </View>
        ) : null}
        <Button
          variant="ghost"
          size="xs"
          iconOnly
          testID="browser.hide"
          accessibilityLabel={tr("Close browser")}
          tooltip={<Tooltip>{tr("Close")}</Tooltip>}
          onPress={handleClose}
        >
          <Icon icon={X} size={14} class={iconClassFor(colorScheme(), "muted")} />
        </Button>
      </View>

      {/* 单行紧凑工具栏（Route A+ 极简两行壳第 2 行：导航 + 地址栏 + 显式 ⌖ 选区按钮 + 新标签） */}
      <View
        testID="browser.toolbar"
        style={{
          height: 40,
          paddingLeft: 8,
          paddingRight: 8,
          gap: 2,
          flexDirection: "row",
          alignItems: "center",
          borderBottomWidth: hairlineTokens(colorScheme()).width,
          borderColor: hairlineTokens(colorScheme()).resting,
          backgroundColor: surfacePalette(colorScheme()).bg,
        }}
      >
        <Button
          variant="ghost"
          size="xs"
          iconOnly
          testID="browser.back"
          accessibilityLabel={tr("Back")}
          tooltip={<Tooltip>{tr("Back")}</Tooltip>}
          disabled={!canNavigatePage() || view().navigation?.canGoBack === false}
          onPress={() => page("back")}
        >
          <Icon icon={ChevronLeft} size={15} class={iconClassFor(colorScheme(), "muted")} />
        </Button>
        <Button
          variant="ghost"
          size="xs"
          iconOnly
          testID="browser.forward"
          accessibilityLabel={tr("Forward")}
          tooltip={<Tooltip>{tr("Forward")}</Tooltip>}
          disabled={!canNavigatePage() || view().navigation?.canGoForward === false}
          onPress={() => page("forward")}
        >
          <Icon icon={ChevronRight} size={15} class={iconClassFor(colorScheme(), "muted")} />
        </Button>
        <Button
          variant="ghost"
          size="xs"
          iconOnly
          testID="browser.reload"
          accessibilityLabel={tr("Reload")}
          tooltip={<Tooltip>{tr("Reload")}</Tooltip>}
          disabled={!canNavigatePage()}
          onPress={() => page("reload")}
        >
          <Icon icon={RotateCw} size={14} class={iconClassFor(colorScheme(), "muted")} />
        </Button>
        <View
          style={{
            width: 1,
            height: 16,
            marginLeft: 4,
            marginRight: 4,
            backgroundColor: surfacePalette(colorScheme()).borderStrong,
          }}
        />
        <View
          style={{
            flex: 1,
            minWidth: 0,
            height: 28,
            paddingLeft: 8,
            paddingRight: 4,
            gap: 6,
            flexDirection: "row",
            alignItems: "center",
            borderRadius: 8,
            borderCurve: "continuous",
            borderWidth: addressFocused() ? 1 : hairlineTokens(colorScheme()).width,
            borderColor: addressFocused()
              ? surfacePalette(colorScheme()).focusBorder
              : hairlineTokens(colorScheme()).resting,
            backgroundColor: addressFocused()
              ? surfacePalette(colorScheme()).bg
              : elevationLadder(colorScheme()).L2,
          }}
        >
          <View
            testID="browser.security.icon"
            accessibilityLabel={
              locationDisplay().showHttpsLock
                ? tr("HTTPS secure")
                : tr("Unverified or non-HTTPS address")
            }
          >
            <Icon
              icon={locationDisplay().showHttpsLock ? LockKeyhole : Globe}
              size={13}
              class={iconClassFor(colorScheme(), "muted")}
            />
          </View>
          <Input
            ref={(node) => {
              urlInputRef = node;
            }}
            testID="browser.url"
            role="textbox"
            accessibilityLabel={tr("Browser URL")}
            placeholder={tr("Enter URL or domain")}
            value={locationDisplay().value}
            onFocus={() => {
              props.onFocusAreaChange?.("other");
              addressFocused.set(true);
            }}
            onBlur={() => {
              addressFocused.set(false);
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                queuedAddress.set(undefined);
                address.set(committedUrl());
                urlInputRef?.blur();
              }
            }}
            onChange={(event) => {
              queuedAddress.set(undefined);
              error.set("");
              address.set(event.value);
            }}
            onSubmit={submitAddress}
            style={{
              flex: 1,
              minWidth: 0,
              fontSize: 12.5,
              color: surfacePalette(colorScheme()).text,
            }}
          />
          <Button
            variant="ghost"
            size="xs"
            iconOnly
            testID="browser.go"
            accessibilityLabel={tr("Go")}
            tooltip={<Tooltip>{tr("Go")}</Tooltip>}
            onPress={submitAddress}
          >
            <Icon
              icon={CornerDownLeft}
              size={12}
              class={iconClassFor(colorScheme(), "default")}
            />
          </Button>
        </View>
        <Button
          variant="ghost"
          size="xs"
          iconOnly
          testID="browser.picker"
          accessibilityLabel={view().picture?.captureId ? tr("End element picker") : tr("Pick element (⌖)")}
          tooltip={<Tooltip>{view().picture?.captureId ? tr("End element picker") : tr("Pick element")}</Tooltip>}
          disabled={!state() || busy() || hasPendingUnknown() || (!human() && !view().picture?.captureId)}
          style={{
            backgroundColor: view().picture?.captureId ? navSelectedFill(colorScheme()) : "transparent",
          }}
          onPress={() => {
            const cid = view().picture?.captureId;
            if (cid) {
              command("browser.annotation.command", { op: "endRegion", captureId: cid });
            } else captureViewport();
          }}
        >
          <Icon
            icon={Crosshair}
            size={14}
            class={iconClassFor(colorScheme(), "default")}
          />
        </Button>
        <Button
          variant="ghost"
          size="xs"
          iconOnly
          testID="browser.newTab"
          accessibilityLabel={tr("New tab")}
          tooltip={<Tooltip>{tr("New tab")}</Tooltip>}
          disabled={!canNavigatePage()}
          onPress={() => page("createTab")}
        >
          <Icon icon={Plus} size={14} class={iconClassFor(colorScheme(), "default")} />
        </Button>
      </View>

      {() => !props.browser && props.onReconnect ? (
        <View style={{ padding: tokens.spacing.sm, alignItems: "center" }}>
          <Button testID="browser.reconnect" variant="ghost" size="sm"
            disabled={props.connecting} onPress={props.onReconnect}>
            {props.connecting ? tr("Connecting…") : tr("Reconnect")}
          </Button>
        </View>
      ) : null}

      {/* 错误提示与未知回执只读对账栏（绝不重放） */}
      {() => {
        const err = error() || (!props.browser && props.activationError) || view().error;
        const pendingCmd = unsettledPendingCommand();
        const scheme = colorScheme();
        if (!err && !pendingCmd) return null;
        return (
          <View
            style={{
              paddingLeft: 10,
              paddingRight: 10,
              paddingTop: 6,
              paddingBottom: 6,
              gap: tokens.spacing.xs,
              borderBottomWidth: 1,
              borderColor: calmNoticeColors(scheme).border,
              backgroundColor: calmNoticeColors(scheme).bg,
            }}
          >
            {err ? (
              <Text
                testID="browser.error"
                role="alert"
                style={{
                  fontSize: tokens.typography.meta,
                  color: calmNoticeColors(scheme).text,
                }}
              >
                {statusText(err.replace(/^Error: /, ""))}
              </Text>
            ) : null}
            {retryOpen() && !pendingCmd && !state() ? (
              <SurfaceButton testID="browser.retryOpen" label={tr("Retry")} compact
                disabled={!canOpenPage()} onPress={submitAddress} />
            ) : null}
            {pendingCmd ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.xs }}>
                <Text
                  testID="browser.unknown.notice"
                  style={{
                    flex: 1,
                    fontSize: tokens.typography.meta,
                    color: calmNoticeColors(scheme).text,
                  }}
                >
                  {tr("Browser command outcome unknown · check original receipt (never replayed)")}
                </Text>
                <SurfaceButton
                  testID="browser.unknown.check"
                  label={tr("Check receipt")}
                  compact
                  disabled={busy()}
                  onPress={() => void run(() => props.browser!.checkPendingCommand())}
                />
              </View>
            ) : null}
          </View>
        );
      }}

      {/* 分离 5 维 BrowserProvider 有效状态栏（禁用、磁盘配置损坏或待重启生效时显式呈现） */}
      {() => {
        const summary = providerSummary();
        if (
          !summary ||
          (!summary.isAgentToolsDisabled && !summary.isDiskConfigInvalid && !summary.restartNotice)
        )
          return null;
        const palette = surfacePalette(colorScheme());
        return (
          <View
            testID="browser.provider.banner"
            style={{
              paddingLeft: 10,
              paddingRight: 10,
              paddingTop: 6,
              paddingBottom: 6,
              gap: 3,
              borderBottomWidth: 1,
              borderColor: palette.border,
              backgroundColor: palette.surface,
            }}
          >
            <Text style={{ fontSize: tokens.typography.meta, color: palette.text }}>
              {tr("Provider · configured: {0} · effective: {1}", statusText(summary.configuredLabel), statusText(summary.effectiveLabel))}
            </Text>
            {summary.agentToolsNotice ? (
              <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                {statusText(summary.agentToolsNotice)}
              </Text>
            ) : null}
            {summary.manualPreviewNotice ? (
              <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                {statusText(summary.manualPreviewNotice)}
              </Text>
            ) : null}
            {summary.restartNotice ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: tokens.spacing.xs }}>
                <Text style={{ flex: 1, fontSize: tokens.typography.micro, color: palette.muted }}>
                  {statusText(summary.restartNotice)}
                </Text>
                {props.onRestartHostWhenIdle ? (
                  <SurfaceButton
                    testID="browser.provider.restartHost"
                    label={tr("Restart Host when idle")}
                    compact
                    onPress={props.onRestartHostWhenIdle}
                  />
                ) : null}
              </View>
            ) : null}
          </View>
        );
      }}

      {/* 四环境权威 recoveryAction 恢复卡片与运行态管理 */}
      {() => {
        const vp = props.browser;
        if (!vp?.runtimeAvailable) return null;
        const value = runtime();
        const card = recovery();
        if (card.kind === "ready" && value) {
          const hasUnused =
            hostSupportsRecoveryAction(vp) &&
            !olderHostDetected &&
            value.canManage &&
            value.installedVersions.some((v) => v.digest !== value.digest);
          if (!hasUnused && !value.schedulePreflight) return null;
          return (
            <View
              testID="browser.runtime.maintenance"
              style={{
                padding: tokens.spacing.sm,
                gap: tokens.spacing.xs,
                borderBottomWidth: 1,
                borderColor: surfacePalette(colorScheme()).border,
              }}
            >
              {value.schedulePreflight ? (
                <Text style={{ fontSize: tokens.typography.meta, color: surfacePalette(colorScheme()).muted }}>
                  {tr("Install before scheduled tasks need the browser.")}
                </Text>
              ) : null}
              {hasUnused ? (
                <SurfaceButton
                  testID="browser.runtime.prune"
                  label={tr("Remove unused older versions")}
                  compact
                  disabled={busy()}
                  onPress={() => manage("prune")}
                />
              ) : null}
            </View>
          );
        }
        if (!value || card.kind === "ready") {
          return (
            <View style={{ padding: tokens.spacing.sm }}>
              <Text style={{ fontSize: tokens.typography.meta, color: surfacePalette(colorScheme()).muted }}>
                {tr("Checking browser runtime…")}
              </Text>
            </View>
          );
        }
        const palette = surfacePalette(colorScheme());
        const reason = sanitizedRuntimeReason(value.reason);
        const message = reason && card.message.startsWith(reason + " ")
          ? [statusText(reason), statusText(card.message.slice(reason.length + 1))].join(" ")
          : statusText(card.message);
        return (
          <View
            testID={`browser.recovery.${card.kind}`}
            style={{
              padding: tokens.spacing.md,
              gap: tokens.spacing.xs,
              borderBottomWidth: 1,
              borderColor: palette.border,
              backgroundColor: palette.surface,
            }}
          >
            <Text style={{ fontSize: tokens.typography.body, fontWeight: "600", color: palette.text }}>
              {card.kind === "provisionStore" ? tr("Browser runtime")
                : card.kind === "unavailable" ? tr("Browser runtime unavailable") : card.kind === "olderHostReadOnly" ? tr("Browser runtime") : statusText(card.title)}
            </Text>
            <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
              {card.kind === "provisionStore" ? tr("First use requires a 193 MiB download and 466 MiB of disk space.")
                : card.kind === "unavailable" && !value.reason ? tr("Ask your administrator to install signed browser media.")
                : message}
            </Text>
            {value.schedulePreflight ? (
              <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                {tr("Install before scheduled tasks need the browser.")}
              </Text>
            ) : null}
            {card.showRestartHost ? (
              props.onRestartHostWhenIdle ? (
                <SurfaceButton
                  testID="browser.recovery.restartHost"
                  label={tr("Restart Host when idle")}
                  disabled={busy()}
                  onPress={props.onRestartHostWhenIdle}
                />
              ) : (
                <Text style={{ fontSize: tokens.typography.micro, color: palette.muted }}>
                  {tr("Restart Host from its owner when idle.")}
                </Text>
              )
            ) : null}
            {card.showInstallOrImport ? (
              <View style={{ gap: tokens.spacing.xs }}>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: tokens.spacing.xs }}>
                <SurfaceButton
                  testID="browser.runtime.install"
                  label={tr("Download and install")}
                  disabled={busy()}
                  onPress={() => manage("install")}
                />
                <SurfaceButton testID="browser.runtime.dismiss" label={tr("Not now")} onPress={handleClose} />
                <SurfaceButton testID="browser.runtime.showImport"
                  label={tr("Import signed media")} disabled={busy()}
                  onPress={() => importOpen.set(!importOpen())} />
                </View>
                {() => importOpen() ? <View style={{ gap: tokens.spacing.xs }}>
                <Input
                  testID="browser.runtime.archive"
                  placeholder={tr("Full archive path")}
                  onChange={(e) => {
                    archive = e.value.trim();
                  }}
                />
                <Input
                  testID="browser.runtime.descriptor"
                  placeholder={tr("Full signed descriptor path")}
                  onChange={(e) => {
                    descriptor = e.value.trim();
                  }}
                />
                <SurfaceButton
                  testID="browser.runtime.import"
                  label={tr("Import signed media")}
                  disabled={busy()}
                  onPress={() => manage("import", { archive, descriptor })}
                />
                </View> : null}
              </View>
            ) : null}
            {value.operationId && card.kind !== "olderHostReadOnly" ? (
              <View style={{ gap: tokens.spacing.xs }}>
                <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
                  {tr("{0} MiB received", Math.floor(value.received / 1048576))}
                </Text>
                {card.allowCancel ? (
                  <SurfaceButton
                    testID="browser.runtime.cancel"
                    label={tr("Cancel installation")}
                    disabled={busy()}
                    onPress={() => manage("cancel", { operationId: value.operationId })}
                  />
                ) : null}
              </View>
            ) : null}
            {card.kind === "unavailable" ? (
              <SurfaceButton testID="browser.runtime.dismiss" label={tr("Not now")} onPress={handleClose} />
            ) : null}
            <SurfaceButton
              testID="browser.runtime.refresh"
              label={tr("Refresh status")}
              compact
              disabled={busy()}
              onPress={() => manage("status")}
            />
          </View>
        );
      }}

      {() => {
        const pic = view().picture;
        if (!state() || (!pic?.captureId && view().pages.length <= 1)) return null;
        const disabled = busy() || hasPendingUnknown();
        return (
          <View style={{ ...row, padding: tokens.spacing.xs }}>
            {pic?.captureId ? (
              <View style={row}>
                <SurfaceButton testID="browser.endSelection" label={tr("End selection")} compact disabled={disabled}
                  onPress={() => command("browser.annotation.command", { op: "endRegion", captureId: pic.captureId })} />
                {pic.selectionId && props.prepareCitation ? (
                  <SurfaceButton testID="browser.cite" label={tr("Add element to draft")} compact variant="primary"
                    disabled={!human() || disabled} onPress={citeElement} />
                ) : <Text style={{ fontSize: tokens.typography.micro, color: surfacePalette(colorScheme()).muted }}>
                  {tr("Select an element in the frozen capture")}
                </Text>}
              </View>
            ) : (
              <View style={row}>
                {view().pages.map((p, i) => (
                  <SurfaceButton testID={`browser.tab.${i + 1}`} label={tr("Tab {0}", i + 1)}
                    compact active={p.pageId === state()?.fence.page.pageId} disabled={disabled || !human()}
                    onPress={() => page("selectPage", { pageId: p.pageId })} />
                ))}
                {human() ? (
                  <SurfaceButton testID="browser.closeTab" label={tr("Close tab")} compact disabled={disabled}
                    onPress={() => page("closeTab", { pageId: state()?.fence.page.pageId })} />
                ) : null}
              </View>
            )}
          </View>
        );
      }}

      {/* 主视口：无页面时展示干净 Empty 态；有页面时渲染 Host Chromium 帧 + R6b 隐藏输入适配 */}
      {() => {
        if (!hasPage()) {
          const palette = surfacePalette(colorScheme());
          const card = recovery();
          if (props.browser?.runtimeAvailable && card.kind !== "ready") {
            return <View style={{ flex: 1 }} />;
          }
          return (
            <View
              testID="browser.empty"
              role="group"
              accessibilityLabel={tr("Browser")}
              accessibilityValue={{ text: canOpenPage() ? "ready" : "pending" }}
              style={{
                flex: 1,
                alignItems: "center",
                justifyContent: "center",
                padding: tokens.spacing.xl,
                backgroundColor: palette.bg,
              }}
            >
              <View style={{ width: "100%", maxWidth: 320, gap: tokens.spacing.sm }}>
                <Empty>
                  <EmptyHeader>
                    <EmptyMedia variant="icon">
                      <Icon
                        icon={Globe}
                        size={18}
                        class={iconClassFor(colorScheme(), "muted")}
                      />
                    </EmptyMedia>
                    <EmptyTitle>{tr("Browser")}</EmptyTitle>
                    <EmptyDescription>
                      {props.browser
                        ? tr("Enter a domain or URL above to browse alongside this conversation.")
                        : tr("Connect this conversation to open the browser.")}
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              </View>
            </View>
          );
        }

        return (
          <View
            testID="browser.viewport"
            ref={node => { viewportRef = node; }}
            focusable={false}
            style={{ flex: 1, overflow: "hidden", position: "relative" }}
            onLayout={e => updateBounds(e.bounds.size)}
            onPress={(e) => {
              if (!active()) return;
              const pic = view().picture;
              if (!pic?.captureId) return;
              const p = point(boxSize(), pic, e.position.x, e.position.y, pic.viewport);
              if (p) {
                const vp = boundBrowser;
                if (vp?.interactive) {
                  void run(() => vp.command("browser.capture", { mode: "viewport", userIntent: true }, p));
                  return;
                }
                command("browser.select", {
                  op: "pick",
                  captureId: pic.captureId,
                  point: p,
                });
              }
            }}
            onPressDown={(e) => {
              props.onFocusAreaChange?.("other");
              inputAdapter.handlePressDown(e);
            }}
            onPressUp={(e) => {
              inputAdapter.handlePressUp(e);
            }}
            onMouseMove={(e) => {
              inputAdapter.handleMouseMove(e);
            }}
            onMouseUp={(e) => {
              inputAdapter.handleMouseUp(e);
            }}
            onMouseLeave={(e) => {
              inputAdapter.handleMouseLeave(e);
            }}
            onContextMenu={(e) => {
              inputAdapter.handleContextMenu(e);
            }}
            onWheel={(e) => {
              inputAdapter.handleWheel(e);
            }}
          >
            {() =>
              active() && interactiveActive() ? (
                <Input
                  ref={(node) => {
                    hiddenInputRef = node;
                  }}
                  testID="browser.input.bridge"
                  accessibilityLabel={tr("Browser keyboard input")}
                  value={bridge.value()}
                  autoCorrect={false}
                  autoCapitalize="none"
                  multiline={false}
                  submitBehavior="submit"
                  pasteBehavior="report"
                  caret={false}
                  onFocus={() => {
                    props.onFocusAreaChange?.("other");
                  }}
                  onBlur={() => {
                    inputAdapter.reset(true);
                    bridge.reset();
                  }}
                  onCompositionChange={bridge.onCompositionChange}
                  onSelectionChange={bridge.onSelectionChange}
                  onChange={bridge.onChange}
                  onPaste={(e) => {
                    inputAdapter.handlePaste(e);
                  }}
                  onKeyPress={(e) => {
                    inputAdapter.handleInputKeyPress(e);
                  }}
                  onSubmit={() => {
                    inputAdapter.handleInputSubmit();
                  }}
                  onKeyDown={(e) => {
                    inputAdapter.handleKeyDown(e);
                  }}
                  onKeyUp={(e) => {
                    inputAdapter.handleKeyUp(e);
                  }}
                  style={{
                    position: "absolute",
                    left: 0,
                    top: 0,
                    width: 1,
                    height: 1,
                    opacity: 0,
                  }}
                />
              ) : null
            }
            {() => active() && hasPicture() ? (
              <Image
                testID="browser.frame"
                accessibilityLabel={frameLabel()}
                src={view().picture?.src ?? ""}
                fadeDuration={0}
                style={{ flex: 1, objectFit: "contain" }}
              />
            ) : null}
            {() => {
              const pic = view().picture;
              if (!pic?.rect) return null;
              const b = fit(boxSize(), pic);
              const r = pic.rect;
              const cssVp = pic.viewport ?? viewport;
              return b.width > 0 && b.height > 0 ? (
                <View
                  style={{
                    position: "absolute",
                    left: b.left + (r.x * b.width) / cssVp.width,
                    top: b.top + (r.y * b.height) / cssVp.height,
                    width: (r.width * b.width) / cssVp.width,
                    height: (r.height * b.height) / cssVp.height,
                    borderWidth: 2,
                    borderColor: surfacePalette(colorScheme()).accent,
                  }}
                />
              ) : null;
            }}
          </View>
        );
      }}
    </View>
  );
}

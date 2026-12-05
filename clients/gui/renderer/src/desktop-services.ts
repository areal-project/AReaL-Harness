import {
  readSnapShotState,
  readSnapShot,
  readPendingSnapShot,
  readSnapShotEvent,
} from "@areal/workbench/desktop-contract/snapshots";
import {
  commandResponseError,
  commandSemantics,
} from "@areal/workbench/desktop-contract/transport";
import type { ShellBridge, ShellRequests } from "@areal/workbench/shell-ipc";
export type { ShellBridge } from "@areal/workbench/shell-ipc";
import type { DesktopBridge, PreviewRequest } from "@areal/workbench/desktop-contract";
import type { PlatformServices, NativeServices, Snapshot, Data } from "./services.js";
import { recordRendererError, subscribeRendererErrors } from "./resilience/rendererErrorBuffer.js";
import { registerExternalOpener } from "./resilience/feedbackLinks.js";
import {
  readCommandResult,
  readFields,
  readFileOpenResult,
  readInstallation,
  readProjectDirectory,
  readPreviewResult,
  readProjectlessDirectory,
  readSnapshot,
  readTaskDirectory,
  readTheme,
  readUpdateState,
} from "./desktop-response.js";
export type { DesktopBridge } from "@areal/workbench/desktop-contract";
export type {
  ActionName as CommandName,
  CommandParams,
  CommandResponse,
  DesktopError,
  DesktopResult,
  NotificationTarget,
  OwnedPreviewRequest,
  PreviewRequest,
  PreviewViewport,
  QuitProgress,
  TrajectoryStatus,
} from "@areal/workbench/desktop-contract";
// 完整命令校验器包含管理协议；首次调用时加载，校验完成前不派发请求。
export async function validateCommand(
  ...args: Parameters<typeof import("@areal/workbench/desktop-contract").validateCommand>
) {
  const [name, params] = args;
  if (name === "serviceStatus" || name === "connectService") {
    const { isRequest } = await import("@areal/workbench/desktop-contract/desktop-control");
    if (!isRequest(name, params)) throw new Error("无效生命周期请求");
    return;
  }
  const contract: typeof import("@areal/workbench/desktop-contract") =
    await import("@areal/workbench/desktop-contract");
  contract.validateCommand(...args);
}
export async function validateCommandResponse(
  ...args: Parameters<typeof import("@areal/workbench/desktop-contract").validateCommandResponse>
) {
  const [name, , value] = args;
  if (name === "serviceStatus" || name === "connectService") {
    const control: typeof import("@areal/workbench/desktop-contract/desktop-control") =
      await import("@areal/workbench/desktop-contract/desktop-control");
    const validate: typeof control.validateResponse = control.validateResponse;
    validate(name, {}, value);
    return;
  }
  const contract: typeof import("@areal/workbench/desktop-contract") =
    await import("@areal/workbench/desktop-contract");
  contract.validateCommandResponse(...args);
}
export type { ObservedCatalogOwner } from "@areal/workbench/desktop-contract/catalog";
export type {
  Attachment,
  PluginCommandRef,
  SideAnchor,
  SideSelection,
} from "@areal/workbench/desktop-contract/conversation";
export {
  isRequest,
  sideAnchor,
  sideSelection,
} from "@areal/workbench/desktop-contract/conversation";
export type { SidebarItem } from "@areal/workbench/desktop-contract/library-media";
export { readLibraryRequest } from "@areal/workbench/desktop-contract/library-media";
export {
  hostPluginStoreParams,
  pluginStoreOperation,
} from "@areal/workbench/desktop-contract/plugin-store";
export type {
  ManagementRequest,
  ManagementRequestMap,
  ManagementResponse,
  ManagementResponseMap,
  PluginMutation,
  PluginStoreOperation,
} from "@areal/workbench/desktop-contract/management";
export { generationStats, modelUsage } from "@areal/workbench/desktop-contract/management-context";
export type {
  ChatGPTStatus,
  DiscoveryConnection,
  ModelParameters,
} from "@areal/workbench/desktop-contract/provider";
export type { Hook, ResourceRequest, Scope } from "@areal/workbench/desktop-contract/resource";
export { modelRecord } from "@areal/workbench/desktop-contract/shared";
export type {
  DesktopSnapShot,
  DesktopSnapShotState,
  SnapShotModifier,
  SnapShotServices,
  SnapShotSettings,
  SnapShotShortcut,
  SnapShotSource,
} from "@areal/workbench/desktop-contract/snapshots";
export {
  isModifierPairShortcut,
  isSnapShotSource,
  readSnapShotSettings,
  snapShotShortcutModifierPair,
} from "@areal/workbench/desktop-contract/snapshots";
export { commandResponseError } from "@areal/workbench/desktop-contract/transport";
export type { WorktreeOptions } from "@areal/workbench/desktop-contract/workspace";

export function initializeDesktopServices(
  getLocale: () => string,
  subscribeLocale: (listener: () => void) => () => void,
): NativeServices | undefined {
  const bridge = (window as unknown as { arealDesktop?: DesktopBridge }).arealDesktop;
  if (!bridge) return undefined;
  const syncNativeLocale = () => bridge.setInterfaceLocale(getLocale());
  const unsubscribeLocale = subscribeLocale(syncNativeLocale);
  syncNativeLocale();
  window.addEventListener("pagehide", unsubscribeLocale, { once: true });
  return createDesktopServices(bridge);
}

export function shellOperation(
  name: string,
  request: Record<string, unknown>,
): keyof ShellRequests | undefined {
  if (name === "serviceLifecycle" || name === "stopService" || name === "recoverResources")
    return "hostLifecycle";
  if (name === "hostUpdate" || name === "hostInstallation") return name;
  if (name === "bugReport" || name === "browserData" || name === "exportDiagnostics") return name;
  if (name === "providers" && request.operation === "revealKey") return "revealProviderKey";
  if (
    name === "manage" &&
    (request.operation === "pluginArchivePick" || request.operation === "pluginArchiveImport")
  )
    return "pluginArchive";
}

export async function callShell<N extends keyof ShellRequests>(
  bridge: ShellBridge,
  method: N,
  name: string,
  params: Record<string, unknown>,
) {
  const { readShellRequest, validateShellResponse } = await import("@areal/workbench/shell-ipc");
  let raw = params;
  if (name === "stopService" || name === "recoverResources") {
    if (Object.keys(params).length) throw new Error("无效生命周期请求");
    raw = { operation: name === "stopService" ? "stop" : "recover" };
  }
  const request = readShellRequest(method, raw);
  const write =
    (method === "hostLifecycle" && raw.operation !== "check") ||
    (method === "hostInstallation" && raw.operation !== "status") ||
    (method === "hostUpdate" && (raw.operation === "prepare" || raw.operation === "apply")) ||
    (method === "terminalProcess" &&
      raw.operation !== "owns" &&
      commandSemantics("manage", raw).effect === "mutation") ||
    method === "pluginArchive" ||
    (method === "browserData" && params.operation !== "status") ||
    (method === "bugReport" && (params.operation === "delete" || params.operation === "save"));
  const malformed = (error: unknown) =>
    commandResponseError(name, params, error, {
      effect: write ? "mutation" : "read",
      ...(write && typeof params.requestId === "string" && { requestId: "requestId" }),
    });
  let result;
  try {
    result = readCommandResult(await bridge[method](request));
  } catch (error) {
    throw malformed(error);
  }
  if (!result.ok) throw Object.assign(new Error(result.error.message), result.error); // raw-error-ok: 原生操作保留原错误回执
  try {
    validateShellResponse(method, request, result.value);
    return result.value;
  } catch (error) {
    throw malformed(error);
  }
}

let nativeDroppedFilePath: DesktopBridge["droppedFilePath"];

export function createDesktopServices(bridge: DesktopBridge): NativeServices {
  nativeDroppedFilePath = bridge.droppedFilePath;
  const listeners = new Set<(snapshot: Snapshot) => void>();
  let latest: Snapshot | undefined;
  async function snapshot(): Promise<Snapshot> {
    const before = latest;
    const baseline = await bridge.nativeState();
    return latest && latest !== before ? latest : readSnapshot(baseline);
  }
  const unsubscribe = bridge.onNativeState((raw) => {
    let value: Snapshot;
    try {
      value = readSnapshot(raw);
    } catch (cause) {
      recordRendererError({
        source: "session-observation",
        scope: "desktopServices.onNativeState",
        cause,
        errorCode: "NATIVE_STATE_INVALID",
      });
      return;
    }
    latest = value;
    for (const listener of listeners) listener(value);
  });
  const unsubscribeRendererErrors = bridge.reportRendererDiagnostic
    ? subscribeRendererErrors((record) => {
        bridge.reportRendererDiagnostic?.(record);
      })
    : () => {};
  const unregisterExternalOpener = bridge.openExternal
    ? registerExternalOpener(async (url) => {
        await bridge.openExternal!(url);
      })
    : () => {};
  window.addEventListener(
    "pagehide",
    () => {
      unsubscribe();
      unsubscribeRendererErrors();
      unregisterExternalOpener();
      listeners.clear();
    },
    { once: true },
  );
  async function preview(request: Exclude<PreviewRequest, { operation: "show" }>): Promise<Data>;
  async function preview(request: PreviewRequest): Promise<Data | null>;
  async function preview(request: PreviewRequest): Promise<Data | null> {
    const value = await bridge.preview(request);
    if (value === null && request.operation === "show") return null;
    return readPreviewResult(value);
  }
  const snapShots: PlatformServices["snapShots"] = bridge.getSnapShotState
    ? {
        getSnapShotState: async () => readSnapShotState(await bridge.getSnapShotState!()),
        requestSnapShotPermissions: async (value) => {
          await bridge.requestSnapShotPermissions!(value);
        },
        setupSnapShot: async (value) => {
          await bridge.setupSnapShot!(value);
        },
        captureSnapShot: async () => {
          await bridge.captureSnapShot!();
        },
        checkSnapShotShortcut: async (value) => {
          const result = await bridge.checkSnapShotShortcut!(value);
          if (
            !result ||
            typeof result !== "object" ||
            !("available" in result) ||
            typeof result.available !== "boolean" ||
            !("message" in result) ||
            !(result.message === null || typeof result.message === "string")
          )
            throw new Error("Invalid SnapShot shortcut availability");
          return { available: result.available, message: result.message };
        },
        setSnapShotShortcutSuppressed: async (value) => {
          await bridge.setSnapShotShortcutSuppressed!(value);
        },
        listPendingSnapShots: async () => {
          const value = await bridge.listPendingSnapShots!();
          if (!Array.isArray(value)) throw new Error("Invalid pending SnapShots");
          return value.map(readPendingSnapShot);
        },
        readSnapShot: async (id) => readSnapShot(await bridge.readSnapShot!(id)),
        setSnapShotAnimationDestination: async (value) => {
          await bridge.setSnapShotAnimationDestination!(value);
        },
        dismissSnapShotAnimation: async (id) => {
          await bridge.dismissSnapShotAnimation!(id);
        },
        acknowledgeSnapShot: async (id) => {
          await bridge.acknowledgeSnapShot!(id);
        },
        onSnapShotEvent: (listener) =>
          bridge.onSnapShotEvent!((value) => listener(readSnapShotEvent(value))),
      }
    : undefined;
  return {
    getHostTicket: bridge.getHostTicket,
    snapShots,
    snapshot,
    onState(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async presentReady() {
      await bridge.presentReady();
    },
    installCommandLineTools: async () => readInstallation(await bridge.installCommandLineTools()),
    shell: {
      hostLifecycle: bridge.hostLifecycle,
      hostInstallation: bridge.hostInstallation,
      hostUpdate: bridge.hostUpdate,
      terminalProcess: bridge.terminalProcess,
      bugReport: bridge.bugReport,
      browserData: bridge.browserData,
      exportDiagnostics: bridge.exportDiagnostics,
      pluginArchive: bridge.pluginArchive,
      revealProviderKey: bridge.revealProviderKey,
    },
    pickProjectDirectory: async (register) => {
      const root = readProjectDirectory(await bridge.chooseProjectDirectory());
      return root === null ? null : register(root);
    },
    chooseTaskDirectory: async () => readTaskDirectory(await bridge.chooseTaskDirectory()),
    chooseProjectlessDirectory: async () =>
      readProjectlessDirectory(await bridge.chooseProjectlessDirectory()),
    fileOpen: async (request) => readFileOpenResult(await bridge.fileOpen(request)),
    ...(bridge.openExternal && {
      openExternal: async (url: string) => {
        await bridge.openExternal!(url);
      },
    }),
    command: async (name, params) => {
      const value = await bridge.command(name, params);
      try {
        return readCommandResult(value);
      } catch (error) {
        throw commandResponseError(name, params, error);
      }
    },
    theme: async (id) => readTheme(await bridge.theme(id)),
    onTheme: (listener) => bridge.onTheme((value) => listener(readTheme(value))),
    preview,
    onPreviewEvent: (listener) => bridge.onPreviewEvent((value) => listener(readFields(value))),
    updateState: async () => readUpdateState(await bridge.updateState()),
    downloadUpdate: async () => readUpdateState(await bridge.downloadUpdate()),
    recoverUpdateResources: async () => readUpdateState(await bridge.recoverUpdateResources()),
    ...(bridge.retryNetworkPolicy && {
      retryNetworkPolicy: async () => bridge.retryNetworkPolicy!(),
    }),
    onUpdate: (listener) => bridge.onUpdate((value) => listener(readUpdateState(value))),
    onQuitRequested: bridge.onQuitRequested,
    onWindowClosing: bridge.onWindowClosing,
    onWindowOpened: bridge.onWindowOpened,
    onQuitProgress: bridge.onQuitProgress,
    onNotificationOpen: bridge.onNotificationOpen,
  };
}

// 仅桌面 preload 能从实际拖入的 File 解析原生路径。
export function droppedFilePath(file: File): string | null {
  const path: unknown = nativeDroppedFilePath?.(file);
  return typeof path === "string" && path.length ? path : null;
}

/** 判断当前是否处于桌面 Electron 壳环境；仅经 desktop-services 访问 preload。 */
export function isDesktopEnvironment(): boolean {
  if (typeof window === "undefined") return false;
  return Boolean((window as unknown as { arealDesktop?: DesktopBridge }).arealDesktop);
}

/** 挂载前恢复页写入 DOM 后通知桌面主进程解除首屏隐藏门禁；仅经 desktop-services 访问 preload。 */
export function notifyDesktopPresentReady(): void {
  const bridge = (window as unknown as { arealDesktop?: DesktopBridge }).arealDesktop;
  void bridge?.presentReady?.().catch(() => {});
}

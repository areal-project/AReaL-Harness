import { isOlderManagementHost } from "../../shared/managementHost";
import type { SettingsPageId } from "./copy";
import type {
  SessionCapabilities,
  ShellHostAdapter,
  WorkbenchCommandMethod,
  WorkbenchWriteMethod,
} from "../chat/types";
import type { SettingsLocale } from "../../components/settings-kit/types";

export type ScopedAppearancePreference = {
  theme: "light" | "dark" | "system";
  uiFontSize: number;
};

// 按页面实际使用的写接口提示升级。混合页面仅禁用缺失接口对应的控件。
const pageMethods: Record<SettingsPageId, string[]> = {
  general: ["library.command", "desktop.command"],
  appearance: ["library.command"],
  usage: ["analytics.sync"],
  plugins: ["plugins.command"],
  snapshots: ["library.command"],
  browser: ["library.command", "browser.runtime.install", "browser.runtime.import",
    "browser.runtime.cancel", "browser.runtime.prune", "browser.profile.command"],
  worktree: ["worktree.command"],
  hooks: ["desktop.command"],
  models: ["providers.command"],
  session: ["desktop.command"],
  cloud: ["desktop.command"],
  trajectory: ["feedback.command", "trajectory.command"],
  mobile: ["desktop.command"],
  diagnostics: ["manage.command", "diagnostics.collect"],
};

export type ResolvedNativeSettingsCapabilities = {
  missingMethod: (method: string) => boolean;
  readOnly: boolean;
  canWriteLibrary: boolean;
  canWriteWorktree: boolean;
  canWriteProvidersDefault: boolean;
  canWriteProvidersApply: boolean;
  canWritePlugins: boolean;
  canChooseTaskFolder: boolean;
  canWriteSessionConfig: boolean;
  canReconcile: boolean;
  olderHost: boolean;
};

/**
 * 统一解析原生设置的写能力边界（fail-closed）：
 * - 配对只读父连接（readOnly 或无 manage 权限）强制清空所有写能力；
 * - 若 Host 下发 scopedSettingsCapabilities，则按其 writableOps 精确门控；
 * - 旧版 Host 缺少目标写方法时，对应分区自动收敛为只读，绝不发出未授权写请求。
 */
export function resolveNativeSettingsCapabilities(params: {
  capabilities?: SessionCapabilities;
  page?: SettingsPageId;
  readOnly?: boolean;
  hasSetProjectlessDirectory?: boolean;
}): ResolvedNativeSettingsCapabilities {
  const caps = params.capabilities;
  const missingMethod = (method: string) => isOlderManagementHost(caps, method);
  const methods = params.page ? pageMethods[params.page] : undefined;
  const olderHost = caps?.hostRestartRequired === true ||
    (methods ? methods.some(missingMethod) : isOlderManagementHost(caps) && !caps?.writeMethods?.length);
  const hostReadOnly =
    params.readOnly === true ||
    !caps ||
    (caps.canManageSurface === false && caps.canReadOnlySettings === true) ||
    (caps.canManage === false && caps.canManageSurface === false);

  if (hostReadOnly) {
    return {
      readOnly: true,
      missingMethod,
      canWriteLibrary: false,
      canWriteWorktree: false,
      canWriteProvidersDefault: false,
      canWriteProvidersApply: false,
      canWritePlugins: false,
      canChooseTaskFolder: false,
      canWriteSessionConfig: false,
      canReconcile: false,
      olderHost,
    };
  }

  const scopedOps = caps.scopedSettingsCapabilities
    ? new Set(caps.scopedSettingsCapabilities.writableOps)
    : null;
  const writeMethods = caps.writeMethods ? new Set(caps.writeMethods) : null;
  const hasMethod = (method: string) => !missingMethod(method) && (!writeMethods || writeMethods.has(method));

  // 严格区分普通父连接与 Host 下发的显式限域 Settings 能力表（core/host/src/scoped_surface_settings.rs:18-25,84-89）：
  // - 显式限域表只支持 library.command.settings、worktree.command.worktreeSettings、providers.command.default / defaultAndApply；
  // - 插件页实际派发 plugins.command，绝不因仅授权 manage.command 而开放；
  // - 项目外任务目录写（desktop.command projectless/directory）与会话配置写（session.control）仅限普通父连接且具备实际 wire 方法，
  //   在显式限域表下恒为 fail-closed（不引入 Host 从未下发的虚构别名）。
  const canWriteLibrary =
    hasMethod("library.command") &&
    (!scopedOps || scopedOps.has("library.command.settings"));
  const canWriteWorktree =
    hasMethod("worktree.command") &&
    (!scopedOps || scopedOps.has("worktree.command.worktreeSettings"));
  const canWriteProvidersDefault =
    hasMethod("providers.command") &&
    (!scopedOps || scopedOps.has("providers.command.default"));
  const canWriteProvidersApply =
    hasMethod("providers.command") &&
    (!scopedOps || scopedOps.has("providers.command.defaultAndApply"));
  const canWritePlugins = !scopedOps && hasMethod("plugins.command");
  const canChooseTaskFolder =
    !scopedOps &&
    canWriteLibrary &&
    hasMethod("desktop.command") &&
    Boolean(params.hasSetProjectlessDirectory) &&
    caps.canChooseProjectlessDirectory === true;
  const canWriteSessionConfig =
    !scopedOps && caps.canSend === true && hasMethod("session.control");
  const canReconcile = caps.canCheckReceipt === true;

  return {
    readOnly: olderHost && (!methods || methods.every(missingMethod)),
    missingMethod,
    canWriteLibrary,
    canWriteWorktree,
    canWriteProvidersDefault,
    canWriteProvidersApply,
    canWritePlugins,
    canChooseTaskFolder,
    canWriteSessionConfig,
    canReconcile,
    olderHost,
  };
}

export type PendingSettingsUnknown = {
  controlKey: string;
  commandId: string;
  method: WorkbenchCommandMethod;
  checking: boolean;
  stillPending: boolean;
};

export type SettingsWriteOutcome<T = Record<string, unknown>> =
  | { status: "accepted"; commandId: string; receipt?: T }
  | { status: "unknown"; commandId: string; method: WorkbenchCommandMethod }
  | { status: "rejected"; error: string }
  | { status: "blocked"; reason: string };

export function isSubmissionUnknownError(error: unknown): {
  unknown: boolean;
  commandId?: string;
} {
  if (!error || typeof error !== "object") return { unknown: false };
  const record = error as { submissionUnknown?: unknown; commandId?: unknown };
  if (record.submissionUnknown === true) {
    return {
      unknown: true,
      commandId: typeof record.commandId === "string" ? record.commandId : undefined,
    };
  }
  return { unknown: false };
}

/**
 * 统一执行带 commandId 幂等与 submissionUnknown 锁保护的工作台写操作：
 * - 写前严格复验授权与未锁状态，未授权时返回 blocked 且零派发；
 * - 若底层返回或抛出 submissionUnknown，绝不视为成功，保留原 commandId 锁待核对。
 */
export async function executeGuardedSettingsWrite<T = Record<string, unknown>>(params: {
  host: ShellHostAdapter;
  allowed: boolean;
  controlKey: string;
  method: WorkbenchCommandMethod;
  payload: Record<string, unknown>;
  isLocked: (controlKey: string) => boolean;
  onUnknown: (entry: PendingSettingsUnknown) => void;
  generateUuid?: () => string;
}): Promise<SettingsWriteOutcome<T>> {
  if (!params.allowed) {
    return { status: "blocked", reason: "Read-only or permission unavailable" };
  }
  if (params.isLocked(params.controlKey)) {
    return { status: "blocked", reason: "Pending unconfirmed command on this control" };
  }
  if (!params.host.workbenchWrite) {
    return { status: "blocked", reason: "Host write transport unavailable" };
  }
  const commandId = (params.generateUuid ?? (() => crypto.randomUUID()))();
  const identity = params.host.connectionIdentity?.();
  try {
    const res = await params.host.workbenchWrite<T>(
      params.method as WorkbenchWriteMethod,
      params.payload,
      {
        commandId,
        expectedConnectionId: identity?.connectionId,
      },
    );
    if (res.submissionUnknown) {
      params.onUnknown({
        controlKey: params.controlKey,
        commandId: res.commandId || commandId,
        method: params.method,
        checking: false,
        stillPending: false,
      });
      return { status: "unknown", commandId: res.commandId || commandId, method: params.method };
    }
    return { status: "accepted", commandId: res.commandId || commandId, receipt: res.receipt };
  } catch (error) {
    const check = isSubmissionUnknownError(error);
    if (check.unknown) {
      const id = check.commandId || commandId;
      params.onUnknown({
        controlKey: params.controlKey,
        commandId: id,
        method: params.method,
        checking: false,
        stillPending: false,
      });
      return { status: "unknown", commandId: id, method: params.method };
    }
    return {
      status: "rejected",
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function reconcilePendingSettingsWrite(params: {
  host: ShellHostAdapter;
  entry: PendingSettingsUnknown;
  canReconcile: boolean;
}): Promise<"accepted" | "rejected" | "stillUnknown"> {
  const identity = params.host.connectionIdentity?.();
  if (!params.canReconcile || !params.host.readWorkbenchCommandReceipt || !identity) {
    return "stillUnknown";
  }
  try {
    const receipt = await params.host.readWorkbenchCommandReceipt(
      params.entry.commandId,
      params.entry.method,
      identity.connectionId,
    );
    return receipt.status;
  } catch {
    return "stillUnknown";
  }
}

export type NativeSettingsProjectItem = {
  state?: string;
  alias?: { projectId: string; sourceId: string };
  projectId: string;
  serviceGeneration?: string;
  name: string;
  threads: Array<{ threadId: string; title: string }>;
};

export function activeServiceGeneration(project?: NativeSettingsProjectItem) {
  return project?.state === "stopped" ? undefined : project?.serviceGeneration;
}

export type NativeSettingsSnapshot = {
  sourceId?: string;
  nativeDesktop?: boolean;
  librarySettings: Record<string, unknown>;
  browserProviderEffective?: Record<string, unknown> | null;
  projects: NativeSettingsProjectItem[];
  activeTarget?: { projectId: string; threadId: string } | null;
};

export type SkillDraftBinding = {
  text: string;
  skill: {
    id: string;
    revision: string;
    name: string;
    description: string;
    source: string;
  };
  standalone?: { projectId?: string };
  sourceId: string;
  targetProjectId?: string;
};

export type NativeSettingsCallbacks = {
  onAppearanceChange: (pref: ScopedAppearancePreference) => void;
  onLocaleChange: (locale: SettingsLocale) => void;
  onPickFolder?: () => Promise<string | null>;
  onRefreshShell?: () => Promise<void>;
  onTrySkillInDraft?: (binding: SkillDraftBinding) => void;
  onClose?: () => void;
};
export { SettingsReader, type SettingsTarget } from "./crud/session";
export * from "./crud/models";
export * from "./crud/plugins";
export * from "./crud/mcp";
export * from "./crud/skills";
export * from "./controls";

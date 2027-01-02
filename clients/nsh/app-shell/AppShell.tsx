import { watchProjectWorktrees, workbench, type Workbench } from "../features/worktree/model";
import type { WorktreeItem } from "../generated/domains/worktree";
import { LandingBar } from "../features/worktree/WorktreeBar";
import { NativeTrajectoryWorkspace } from "../features/trajectory/NativeTrajectoryWorkspace";
import { createStandaloneUpdater } from "./updater";
import { createNativeSettings } from "./nativeSettings";
import { hostDiagnosticText, statusText, tr, uiLocale } from "../shared/i18n";
import { restartConnectedHost } from "./hostRestart";
import type { StopDiagnostic } from "../shared/stopDiagnostic";
import { BrowserSlot } from "./BrowserSlot";
import { applyThreadDraftMutation, receiveCreatedDraft } from "../features/chat/drafts";
import type { DeferredMessage, PendingSend, ThreadDraftMutation } from "../features/chat/types";
import { LOWERCASE_UUID_PATTERN } from "../shared/commandIdentity";
import { isPlainRecord } from "../shared/hostRpcError";
import type { BrowserProviderEffective } from "../../client-ts/generated/host-protocol";
import { Application, FileDialog, Window, titleBar, windowState } from "nsh/desktop";
import { SessionBridge } from "areal-nsh-native";
import { ShellProjection } from "../../client-ts/src/session/navigation.ts";
import {
  Notifications,
  Scroll,
  Storage,
  wakeCount,
  Text,
  View,
  batch,
  cleanup,
  computed,
  effect,
  untracked,
  colorScheme,
  perfStats,
  setColorScheme,
  setFpsEnabled,
  setFpsMode,
  signal,
  type ViewRef,
} from "nsh";
import { Button as BaseButton, Input, ResizablePanel, ResizablePanelGroup, TitleBar } from "nsh/base";
import { Icon } from "nsh-icon";
import {
  Cloud,
  Folder,
  MoreHorizontal,
  PanelLeft,
  PanelRight,
  Settings,
  WifiOff,
} from "nsh-icon-lucide";
import {
  Accordion,
  AccordionItem,
  AccordionPanel,
  AccordionTrigger,
  Button,
  DropdownMenu,
  DropdownMenuItem,
  DropdownMenuShortcut,
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  Tooltip,
} from "nsh-longbridge";
import { installActions, shellActions } from "./actions";
import { commands } from "./commands";
import { keyOf, type Anchor, type ChatActions, type WorkbenchHost, type Target } from "./contracts";
import { WindowFocusGuard, type FocusRequest, type FocusToken } from "../shared/focusGuard";
import { createDesktopChrome } from "./desktopChrome";
import {
  NotificationDispatcher,
  createHostNoticeGate,
  notificationThreadKey,
} from "./notifications";
import type { HostNotice } from "../transports/nativeDesktop";
import { Sidebar, RestartNotice } from "../features/sidebar/Sidebar";
import {
  locate,
  ordered,
  navigationAfter,
  projectIndex,
  type Navigation,
  type ShellProjectRow,
} from "../features/sidebar/index";
import { windowChannel } from "../features/terminal/windowChannel";
import { TerminalPane, type TerminalChannelLike } from "../features/terminal/TerminalPane";
import {
  ReviewPane,
  readReview,
  summarizeReviewFiles,
  type ReviewFileStats,
  type ReviewTurnSummary,
} from "../features/diff/Review";
import { toolCategory } from "../features/chat/projection";
import type { TimelineItem } from "../features/chat/types";

function extractTurnPrompt(items?: readonly TimelineItem[]): string | undefined {
  if (!items) return undefined;
  for (const item of items) {
    if (item.type !== "userMessage") continue;
    const raw =
      (typeof item.text === "string" && item.text.trim()) ||
      (Array.isArray(item.content)
        ? item.content
            .map((part) => (typeof part === "string" ? part : part.text ?? ""))
            .filter(Boolean)
            .join(" ")
            .trim()
        : "");
    if (raw) return raw.replace(/\s+/g, " ").slice(0, 80);
  }
  return undefined;
}

function summarizeTurnForReview(
  turn: { id: string; items?: readonly TimelineItem[] },
  number: number,
): ReviewTurnSummary {
  const items = turn.items;
  const prompt = extractTurnPrompt(items);
  if (!items) {
    return { id: turn.id, number, prompt };
  }
  let mayHaveChanges = false;
  for (const item of items) {
    const toolName =
      item.type === "historyDeferred" && item.originalType === "dynamicToolCall"
        ? (typeof item.preview === "object" ? item.preview?.tool : undefined) ?? item.tool
        : item.tool;
    if (!toolName) continue;
    const cat = toolCategory(toolName);
    if (cat === "fileEdit" || cat === "command") {
      mayHaveChanges = true;
      break;
    }
  }
  return {
    id: turn.id,
    number,
    prompt,
    hasChanges: mayHaveChanges ? undefined : false,
  };
}
import { FilesPane } from "../features/files/FilesPane";
import type {
  ExternalFileOps,
  StreamFileTarget,
  StreamReviewTarget,
} from "../features/files/fileRouting";
import type { fetchHostWorkspaceMedia } from "../features/chat/hostMedia";
import { SidePane, type SidePaneObserver } from "../features/side/SidePane";
import {
  createSideChatStore,
  createSideParentOwner,
  type SideChatStore,
  type SideParentOwner,
} from "../features/side/sideController";
import { ManageUnavailableCard, type ManageSurface } from "./ManageUnavailableCard";
import type { ScopedAppearancePreference } from "../features/settings/settingsController";
type WorkspaceSurfaceOwner = "chat" | "tasks" | "trajectory";
import {
  NATIVE_SETTINGS_WINDOW_ID,
  NativeSettingsWindow,
  type ActiveSettingsPageId,
  type NativeSettingsSnapshot,
  type SkillDraftBinding,
} from "../features/settings";
import type { SettingsPageId } from "../features/settings/copy";
import {
  ScheduledTasksWorkspace,
  formatScheduleLabel,
  hasHostSchedules,
  watchSchedules,
} from "../features/tasks";
import { listSchedules, scheduleDomain, watchScheduleDomain } from "../features/tasks/scheduleDomain";
import { projectAutomations, scheduleRow, type NormalizedScheduleTask } from "../../client-ts/src/schedules/index.ts";
import {
  OverviewTitlebarTrigger,
  OverviewPanel,
  dismissOverviewState,
  filterContextualSchedules,
  projectContextualBackgroundTasks,
  resolveOverviewPresentation,
  resolveOverviewWorktreeChip,
  shouldShowOverviewAttentionDot,
  summarizeOverviewDiff,
  toggleOverviewState,
  type OverviewDiffSummary,
} from "../features/overview";
import { layerStack, useLayerEntry } from "../ui-kit/layerStack";
import { keymap } from "nsh";
import {
  createScopedSlotContext,
  type ManagedSlotContext,
  type SlotContext,
} from "../shared/slotContext";
import {
  resolveDeclarativeSlots,
  type FeaturePluginModule,
  type ResolvedCommandActionSlot,
  type ResolvedSettingsSectionSlot,
} from "../shared/slotRegistry";
import { createProjectlessDraft, ProjectlessEmptyComposer } from "../features/chat/ProjectlessEmptyComposer";
import type { SettingsLocale } from "../components/settings-kit/types";
import { createWorktreeController, type SettingsContext } from "../features/settings/controls";
import { buildSettingsContext } from "../features/settings/pages/slice5aSupport";
import { Notices, notify } from "../ui-kit/Workbench";
import { createDesktopSwarm, resolveSwarmLogicalProjectId } from "../features/swarm/desktop";
import { SwarmHeader, Sidecar } from "../features/swarm/Sidecar";
import { threadDrafts } from "../../client-ts/src/swarm/index.ts";
import {
  ChatFeature,
  type ChatComposerHandle,
  type ComposerChromeSnapshot,
} from "../features/chat/ChatFeature";
import { DraftComposerView } from "../features/chat/DraftComposerView";
import { creationParams, DraftComposer } from "../features/chat/composer/draft";
import { loadCatalog, type Catalog, type Project as ComposerProject } from "../features/chat/composer/catalog";
import type { BenchmarkMetrics } from "../features/chat/benchmarkFixtures";
import type { SessionCapabilities, ShellHostAdapter, ThreadPersistenceStore } from "../features/chat/types";
import { SurfaceButton, MetricRow, StatusPill } from "../ui-kit/SurfacePrimitives";
import {
  RIGHT_WORKBENCH_WIDTHS,
  RightWorkbenchTabBar,
  computeRightWorkbenchDefaultWidth,
  computeRightWorkbenchMaxWidth,
  shouldAutoCollapseRightWorkbench,
  type RightWorkbenchMode,
} from "./RightWorkbenchTabBar";
import {
  BREAKPOINTS,
  SIDEBAR_BACKDROP,
  SUBTLE_COLOR_TRANSITION,
  TITLE_BAR_HEIGHT,
  iconClassFor,
  sidebarSurfaceTint,
  workspaceHeaderPaddingLeft,
} from "../ui-kit/design";
import { surfacePalette, tokens } from "../ui-kit/desktopTokens";

export type ShellSlotProps = {
  adapter: ShellHostAdapter;
  projects: ShellProjectRow[];
  active: { projectId: string; threadId: string } | null;
  select(target: { projectId: string; threadId: string }): void;
};
export type AppShellBrowserObserver = {
  onPaneReady?: () => void;
  onShellControlsReady?: (controls: {
    openBrowser: () => void;
    closeBrowser: () => void;
    selectThread: (target: Target) => Promise<void>;
    openFind: () => void;
    closeFind: () => void;
    getFocusResponder: () => ReturnType<WindowFocusGuard["getFirstResponder"]>;
    flushStore: () => Promise<void>;
  }) => void;
  onComposerReady?: (threadKey: string, handle: ChatComposerHandle | null) => void;
  onComposerFocusOutcome?: (allowed: boolean, reason?: string) => void;
};

export type AppShellSideObserver = SidePaneObserver & {
  onShellControlsReady?: (controls: {
    openSide: () => void;
    closeSide: () => void;
    selectThread: (target: Target) => Promise<void>;
    openFind: () => void;
    closeFind: () => void;
    getFocusResponder: () => ReturnType<WindowFocusGuard["getFirstResponder"]>;
    isComposing: (owner?: Parameters<WindowFocusGuard["isComposing"]>[0]) => boolean;
  }) => void;
};

export type AppShellSlotObserver = {
  onSlotContextCreated?: (ctx: SlotContext, handle: ManagedSlotContext) => void;
  onCommandActionInvoked?: (actionId: string, ctx: SlotContext) => void;
  onSlotControlsReady?: (controls: {
    openRightPaneTab: (slotKey: `plugin:${string}`) => void;
    closeWorkbench: () => void;
    openSettingsSection: (slotKey: `plugin:${string}`) => Promise<void>;
    closeSettings: () => void;
    invokeCommandAction: (actionId: string) => Promise<boolean>;
    dispatchShortcut: (shortcut: string) => boolean;
    setComposerComposing: (composing: boolean) => void;
    selectThread: (target: Target) => Promise<void>;
    openPalette: () => void;
  }) => void;
};

export type AppShellProps = {
  slots?: Partial<
    Record<
      "sidebar" | "diff" | "surfaces",
      (props: ShellSlotProps) => ReturnType<typeof ChatFeature>
    >
  > & { chat?: typeof ChatFeature };
  adapter: ShellHostAdapter;
  demo: boolean;
  pickUploads?: () => Promise<string>;
  pickProjectlessDirectory?: () => Promise<string | null>;
  hostMediaLoader?: typeof fetchHostWorkspaceMedia;
  externalFileOps?: ExternalFileOps;
  browserObserver?: AppShellBrowserObserver;
  sideObserver?: AppShellSideObserver;
  slotObserver?: AppShellSlotObserver;
  /** 可选覆盖数据清单与插件模块表（默认解析 `clients/nsh/features/registry.json`）。 */
  featureRegistryManifest?: unknown;
  featureModules?: Readonly<Record<string, FeaturePluginModule>>;
  /** 可选注入持久化草稿/账本存储（测试延迟读盘与切换线程合并时使用）。 */
  store?: ReturnType<typeof createThreadPersistenceStore>;
  /** 可选注入旁聊草稿和窗口内的未决请求。 */
  sideStore?: SideChatStore;
  /** 可选终端预览态（仅用于离线视觉矩阵复现运行输出与诊断态）。 */
  terminalPreview?: Parameters<typeof TerminalPane>[0]["initialPreview"];
  /** 可选终端通道工厂（供集成测试验证切槽不终止运行中 PTY）。 */
  terminalChannelFactory?: () => TerminalChannelLike;
  /** 可选初始语言（用于原生 Settings 与 Tasks 统一文案）。 */
  nativeLocale?: SettingsLocale;
  /** 可选：接收 Host 推送的 host.notice 并经统一门控过滤后路由至壳层提示。 */
  registerNoticeHandler?: (handler: (notice: string | HostNotice) => void) => void;
};

export type { ShellProjectRow };
const MIN_SIDEBAR_WIDTH = 180;
const MAX_SIDEBAR_WIDTH = 420;

/** 仅在超窄窗口物理上无法容纳三栏最小宽度时，临时隐藏侧栏而不改写用户折叠开关。 */
export function canFitSidebarWithInspector(options: {
  windowWidth: number;
  sidebarWidth?: number;
  inspectorWidth?: number;
  demo: boolean;
}): boolean {
  if (options.demo) return options.windowWidth >= BREAKPOINTS.compactWidth;
  const minSidebar = BREAKPOINTS.prodMinSidebarWidth;
  const minInspector = Math.min(
    options.inspectorWidth ?? RIGHT_WORKBENCH_WIDTHS.min,
    RIGHT_WORKBENCH_WIDTHS.min,
  );
  return (
    options.windowWidth >=
    minSidebar + minInspector + RIGHT_WORKBENCH_WIDTHS.minChat
  );
}

/** 三栏并排时按可用空间弹性夹紧实际渲染侧栏宽度，保留用户偏好宽度以便收起右侧栏或拉宽窗口后自动恢复。 */
export function computeEffectiveSidebarWidth(options: {
  windowWidth: number;
  preferredWidth: number;
  inspectorOpen: boolean;
  demo: boolean;
}): number {
  const minSidebar = options.demo ? MIN_SIDEBAR_WIDTH : BREAKPOINTS.prodMinSidebarWidth;
  const preferred = Math.max(minSidebar, clampSidebarWidth(options.preferredWidth));
  if (options.demo || !options.inspectorOpen) return preferred;
  const maxAvailable =
    options.windowWidth - RIGHT_WORKBENCH_WIDTHS.min - RIGHT_WORKBENCH_WIDTHS.minChat;
  return Math.max(minSidebar, Math.min(preferred, Math.floor(maxAvailable)));
}

export function clampSidebarWidth(width: number): number {
  return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(width)));
}

function parseShellProjects(raw: string): ShellProjectRow[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ShellProjectRow[]) : [];
  } catch {
    return [];
  }
}

function formatMemoryMiB(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes <= 0) return "measuring…";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function isDeferredMessage(value: unknown): value is DeferredMessage {
  return (
    isPlainRecord(value) &&
    typeof value.text === "string" &&
    Object.keys(value).every((key) => key === "text" || key === "attachments") &&
    (value.attachments === undefined ||
      (Array.isArray(value.attachments) &&
        value.attachments.every(
          (file) =>
            isPlainRecord(file) &&
            (file.type === "image" || file.type === "audio" || file.type === "file") &&
            typeof file.url === "string" &&
            typeof file.mimeType === "string" &&
            (file.name === undefined || typeof file.name === "string"),
        )))
  );
}

function isPendingSend(value: unknown, projectId: string, threadId: string): value is PendingSend {
  const nonempty = (id: unknown) => typeof id === "string" && !!id.trim();
  const counter = (n: unknown) => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  return (
    isPlainRecord(value) &&
    typeof value.commandId === "string" &&
    LOWERCASE_UUID_PATTERN.test(value.commandId) &&
    value.commandId !== "00000000-0000-0000-0000-000000000000" &&
    nonempty(value.projectId) &&
    nonempty(value.connectionId) &&
    nonempty(value.executionProjectId) &&
    value.executionProjectId === projectId &&
    nonempty(value.threadId) &&
    value.threadId === threadId &&
    counter(value.draftRevision) &&
    (value.storedAtMs === undefined || counter(value.storedAtMs)) &&
    (value.receiptSequence === undefined || counter(value.receiptSequence)) &&
    (value.cancelRequested === undefined || typeof value.cancelRequested === "boolean") &&
    (value.presentation === undefined || value.presentation === "inline" || value.presentation === "queue") &&
    isDeferredMessage(value.message)
  );
}

export type DraftStorageBackend = {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
};

/** 草稿按线程串行保存。切换线程时只在内存中保留待核查的请求，回执归 Host 所有。 */
export function createThreadPersistenceStore(
  namespace: string,
  storage: DraftStorageBackend = Storage,
): ThreadPersistenceStore & {
  flush(): Promise<void>;
} {
  let pending = Promise.resolve();
  const track = <T,>(task: Promise<T>): Promise<T> => {
    const next = pending.then(() => task.then(() => {}, () => {}));
    pending = next;
    return task;
  };
  type Draft = Parameters<ThreadPersistenceStore["saveDraft"]>[2];
  const { entries: memoryDrafts, key: draftKey } = threadDrafts<Draft>(namespace);
  const serializeDraft = ({ files: _memoryOnly, ...rest }: Draft) => JSON.stringify(rest);
  const draftChains = new Map<string, Promise<Draft | null>>();
  // Editor revisions advance synchronously, even while an older storage write is suspended.
  const editVersions = new Map<string, number>();
  const readDraftFromStorage = async (
    key: string,
    projectId: string,
    threadId: string,
  ): Promise<Draft | null> => {
    if (memoryDrafts.has(key)) return memoryDrafts.get(key) ?? null;
    try {
      const raw = await storage.getItem(key);
      if (memoryDrafts.has(key)) return memoryDrafts.get(key) ?? null;
      if (!raw) return null;
      const parsed = JSON.parse(raw) as {
        text?: unknown;
        revision?: unknown;
        attachments?: unknown;
        pastedBlocks?: unknown;
        deferred?: unknown;
        deferredSends?: unknown;
        recalled?: unknown;
      };
      if (typeof parsed.text === "string" && typeof parsed.revision === "number") {
        const entry: Draft = {
          text: parsed.text,
          revision: parsed.revision,
          ...(isPendingSend(parsed.deferred, projectId, threadId) && { deferred: parsed.deferred }),
          ...(Array.isArray(parsed.deferredSends) && {
            deferredSends: parsed.deferredSends.filter(value => isPendingSend(value, projectId, threadId)),
          }),
          ...(isDeferredMessage(parsed.recalled) && { recalled: parsed.recalled }),
          // 线上的附件允许省略 MIME 类型，输入卡用空字符串表示未知类型。
          ...(Array.isArray(parsed.attachments) && {
            attachments: parsed.attachments.map((file) =>
              file && file.mimeType === undefined ? { ...file, mimeType: "" } : file,
            ),
          }),
          ...(Array.isArray(parsed.pastedBlocks) ? { pastedBlocks: parsed.pastedBlocks } : {}),
        };
        memoryDrafts.set(key, entry);
        return entry;
      }
    } catch {
      // 忽略损坏草稿。
    }
    return null;
  };

  const ensureDraftChain = (key: string, projectId: string, threadId: string): Promise<Draft | null> => {
    const existing = draftChains.get(key);
    if (existing) return existing;
    const initial = readDraftFromStorage(key, projectId, threadId);
    draftChains.set(key, initial);
    return initial;
  };

  return {
    flush: () => pending,
    submissions: new Map(),
    loadDraft(projectId, threadId) {
      const key = draftKey(projectId, threadId);
      return ensureDraftChain(key, projectId, threadId);
    },
    async saveDraft(projectId, threadId, draft) {
      const key = draftKey(projectId, threadId);
      const prev = ensureDraftChain(key, projectId, threadId);
      const next = prev.then(async () => {
        memoryDrafts.set(key, draft);
        await storage
          .setItem(key, serializeDraft(draft))
          .catch(() => notify(() => tr("Draft kept in memory. Storage unavailable.")));
        return draft;
      });
      draftChains.set(key, next);
      await track(next);
    },
    mutateDraft(projectId, threadId, mutation: ThreadDraftMutation) {
      const key = draftKey(projectId, threadId);
      const prev = ensureDraftChain(key, projectId, threadId);
      if (mutation.kind !== "progress" && mutation.kind !== "settle")
        editVersions.set(key, (editVersions.get(key) ?? 0) + 1);
      const version = editVersions.get(key);
      // 无论组件是否已卸载，所有正文/附件/引用变更都串联在按线程持久链上，合并完再落盘。
      const next = prev.then(async (current) => {
        if (mutation.kind === "set_attachments" && mutation.current && !mutation.current()) {
          return current ?? {text:"", revision:0};
        }
        let updated = applyThreadDraftMutation(current, mutation);
        // 发送前必须先持久化原命令号，失败时保持原稿和串行链可用。
        if (
          mutation.kind === "defer" ||
          mutation.kind === "settle" ||
          mutation.kind === "progress" ||
          mutation.kind === "recall"
        ) {
          try {
            await storage.setItem(key, serializeDraft(updated));
          } catch (error) {
            // Rapid text capture already advanced the editor. Keep that revision and the
            // unsent text in memory, without ever sending an unrecorded command.
            if (mutation.kind !== "defer" || mutation.pending.presentation === undefined) throw error;
            const recovered = applyThreadDraftMutation(updated, {
              kind: "settle", commandId: mutation.pending.commandId, accepted: false,
              edited: editVersions.get(key) !== version,
            });
            memoryDrafts.set(key, recovered);
            return recovered;
          }
          // The queued edit owns the next revision and will persist the recalled message with it.
          if (mutation.kind === "settle" && !mutation.accepted && editVersions.get(key) !== version)
            updated = applyThreadDraftMutation(current, { ...mutation, edited: true });
        } else {
          await storage
            .setItem(key, serializeDraft(updated))
            .catch(() => notify(() => tr("Draft kept in memory. Storage unavailable.")));
        }
        memoryDrafts.set(key, updated);
        return updated;
      });
      const tail = next.catch(() => prev);
      draftChains.set(key, tail);
      void tail.then(() => {
        if (draftChains.get(key) === tail) {
          draftChains.delete(key);
          editVersions.delete(key);
        }
      });
      return track(next);
    },
  };
}

/**
 * `app-shell` 是唯一组合根：负责装配传输适配、Rust Shell 状态投影、可拖动分栏、
 * 实时原生 FPS/内存观测与持久化账本。
 */
export function AppShell(props: AppShellProps) {
  const shellBridge = new ShellProjection();
  const appUpdates = createStandaloneUpdater().settings();
  cleanup(appUpdates.dispose);
  let threadStore: ReturnType<typeof createThreadPersistenceStore> = props.store!;
  let sideStore: SideChatStore | undefined = props.sideStore;
  const Chat: (
    props: Parameters<typeof ChatFeature>[0] & ChatActions,
  ) => ReturnType<typeof ChatFeature> = props.slots?.chat ?? ChatFeature;
  const host: WorkbenchHost = props.adapter;
  let activeComposer: { instance: number; key: string; handle: ChatComposerHandle } | undefined;
  const sidebarWidth = signal<number>(
    props.demo ? BREAKPOINTS.defaultSidebarWidth : BREAKPOINTS.prodSidebarWidth,
  );
  const sidebarCollapsed = signal(false);
  const inspectorMode = signal<RightWorkbenchMode>("files");
  const inspectorExpanded = signal(false);
  const rightPanePinned = signal(false);
  const sideMountNonce = signal(0);
  const filesTarget = signal<StreamFileTarget | null>(null);
  const reviewTarget = signal<StreamReviewTarget | null>(null);
  let targetRequestSeq = 0;
  const fileSelection = { id: 0 };
  function threadFileOps(target: Target): ExternalFileOps {
    const key = keyOf(target);
    return {
      ...props.externalFileOps,
      selection: fileSelection,
      current: () => !!active() && keyOf(active()!) === key && !draftTarget(),
      resolveRoot: async () => {
        if (!host.resolveWorkspace) throw Error("Workspace unavailable");
        return host.resolveWorkspace(target.projectId, target.threadId);
      },
    };
  }
  let lastTargetThreadKey = "";
  const browserOpen = () => inspectorMode() === "browser";
  const sideOpen = () => inspectorMode() === "side";
  const terminalMounted = signal(false);
  const terminalFocusRequest = signal(0);
  const terminalSummary = signal<{ tabCount: number; runningCount: number }>({
    tabCount: 0,
    runningCount: 0,
  });
  const browserSummary = signal<{ tabCount: number }>({ tabCount: 0 });
  const overviewOpen = signal(false);
  const overviewAnchorRef = signal<ViewRef | undefined>(undefined);
  const hostConnectionScope = signal("");
  const overviewSchedules = signal<NormalizedScheduleTask[]>([]);
  const overviewWorkspaceReview = signal<(ReviewFileStats & { scopeKey: string }) | null>(null);
  const overviewReviewRefreshSeq = signal(0);
  const selectedTaskIdForSurface = signal<string | null>(null);
  const missing = signal<readonly string[]>([]);
  const diagnostic = signal<Partial<SessionCapabilities> | undefined>(undefined);
  const restartingHost = signal(false);
  const restartDetail = signal<StopDiagnostic | undefined>(undefined);
  const manageUnavailable = signal<ManageSurface | null>(null);
  const canReadOnlySettingsSurface = () =>
    host.authority?.()?.capabilities.canReadOnlySettings === true;
  const managementUnavailable = () =>
    host.authority?.()?.capabilities.canManageSurface === false ||
    missing().includes("Management windows");
  const tasksUnavailable = () => managementUnavailable() &&
    host.authority?.()?.capabilities.canReadNativeTasks !== true;
  const settingsSurfaceUnavailable = () =>
    managementUnavailable() && !canReadOnlySettingsSurface();
  const restartHostWhenIdle = () => {
    if (disposed || restartingHost()) return;
    return restartConnectedHost(host, () => disposed, (busy) => restartingHost.set(busy), (text, detail) => {
      restartDetail.set(detail);
      diagnostic.set(detail ? { diagnostic: text } : host.authority?.()?.capabilities);
    });
  };
  const connectionPhase = signal<"connecting" | "connected" | "offline">("connecting");
  // 连接前没有可信项目或线程。只接收本窗内的临时输入，用户明确选择新会话后才交给草稿。
  const startupText = signal("");
  const startupEditing = signal(false);
  const startupComposing = signal(false);
  const hasStartupDraft = () =>
    startupText().length > 0 || startupComposing();
  const setStartupComposing = (composing: boolean) => {
    startupComposing.set(composing);
    focusGuard.setComposing(composing, "composer");
    startupEditing.set(composing || startupText().length > 0);
  };
  const clearStartupComposing = () => {
    if (!untracked(startupComposing)) return;
    startupComposing.set(false);
    focusGuard.clearComposingOwner("composer");
    startupEditing.set(untracked(startupText).length > 0);
  };
  const clearEmptyStartupDraft = () => {
    if (hasStartupDraft()) return;
    if (startupEditing()) startupEditing.set(false);
  };
  const rawError = signal("");
  const detailsOpen = signal<string[]>([]);
  const browserProviderEffective = signal<BrowserProviderEffective | null>(null);
  const syncActiveThreadGuard = (threadKey: string | null) =>
    threadKey ? focusGuard.setActiveThread(threadKey) : focusGuard.invalidateThread();
  // 按主线程持有跨面板 SideParentOwner（保存选中态、New 模式与可管理 V2 列表），卸载面板/重连均不丢 V2 结果。
  const sideOwnersByParent = new Map<string, SideParentOwner>();
  const getSideParentOwner = (parentKey: string): SideParentOwner => {
    let existing = sideOwnersByParent.get(parentKey);
    if (!existing) {
      existing = createSideParentOwner();
      sideOwnersByParent.set(parentKey, existing);
    }
    return existing;
  };

  props.browserObserver?.onShellControlsReady?.({
    openBrowser: () => {
      inspectorMode.set("browser");
      inspectorOpen.set(true);
    },
    closeBrowser: () => {
      inspectorOpen.set(false);
    },
    selectThread: (target) => select(target),
    openFind: () => {
      preOverlayToken = focusGuard.captureToken();
      focusGuard.setFirstResponder("find");
      findOpen.set(true);
    },
    closeFind: () => {
      findOpen.set(false);
      focusGuard.setFirstResponder("other");
      const token = preOverlayToken ?? focusGuard.captureToken();
      preOverlayToken = undefined;
      requestComposerFocus(token);
    },
    getFocusResponder: () => focusGuard.getFirstResponder(),
    flushStore: () => threadStore.flush(),
  });
  props.sideObserver?.onShellControlsReady?.({
    openSide: () => {
      inspectorMode.set("side");
      inspectorOpen.set(true);
    },
    closeSide: () => {
      inspectorOpen.set(false);
    },
    selectThread: (target) => select(target),
    openFind: () => {
      preOverlayToken = focusGuard.captureToken();
      focusGuard.setFirstResponder("find");
      findOpen.set(true);
    },
    closeFind: () => {
      findOpen.set(false);
      focusGuard.setFirstResponder("other");
      const token = preOverlayToken ?? focusGuard.captureToken();
      preOverlayToken = undefined;
      requestComposerFocus(token);
    },
    getFocusResponder: () => focusGuard.getFirstResponder(),
    isComposing: (owner?: Parameters<WindowFocusGuard["isComposing"]>[0]) =>
      focusGuard.isComposing(owner),
  });
  const inspectorOpen = signal(false);
  const fpsOverlay = signal(false);
  const active = signal<{ projectId: string; threadId: string } | null>(null);
  const projects = signal<ShellProjectRow[]>([]);
  // 首帧快照可能在 Host read_online 尚未完成前先返回 ready/starting 项目且 summaries.state="unknown"；
  // 此时继续保留本地启动输入框，避免闪出假空态并在首帧丢失输入能力。
  const awaitingInitialSummaries = computed(
    () =>
      !props.demo &&
      connectionPhase() === "connected" &&
      !active() &&
      projects().some(
        (p) =>
          (p.state === "ready" || p.state === "starting") &&
          p.summaries?.state === "unknown",
      ),
  );
  const startupVisible = computed(
    () =>
      !props.demo &&
      (connectionPhase() === "connecting" ||
        awaitingInitialSummaries() ||
        (startupEditing() && hasStartupDraft() && connectionPhase() === "connected")),
  );
  const status = signal(tr("Connecting to Host…"));
  const metrics = signal<BenchmarkMetrics>({ turnCount: 0, streaming: false });
  let disposed = false;

  // 只在离线演示中采样性能。
  try {
    setFpsEnabled(props.demo);
    setFpsMode("hidden");
  } catch {
    // headless 测试环境无图形性能监视器。
  }

  const navigation = signal<Navigation[]>([]);
  const groups = computed(() => projectIndex(projects(), navigation()));
  const palette = signal(false);
  const busy = signal("");
  const findOpen = signal(false);
  const step = signal<ChatActions["findStepSignal"]>(undefined);
  const focus = signal(0);
  const focusRequest = signal<FocusRequest | undefined>(undefined);
  const focusGuard = new WindowFocusGuard("main");
  const notifications = new NotificationDispatcher();
  const hostNoticeGate = createHostNoticeGate();
  const turns = signal<ReviewTurnSummary[]>([]);
  const anchors = new Map<string, Anchor>();
  let connection = "",
    generation = "";
  // 统一单调导航序号：覆盖用户选线程、主窗槽切换/退出、点击回跳 Chat、新建会话与断连，防止任何迟到 await 覆盖新导航。
  let navEpoch = 0;
  let focusRequestSeq = 0;
  type PendingCoreThreadJump = {
    navEpoch: number;
    projectId: string;
    serviceGeneration: string;
    threadId: string;
    scheduleTaskId?: string;
    resolve: (ok: boolean) => void;
    settled: boolean;
    result?: boolean;
  };
  let pendingCoreJump: PendingCoreThreadJump | null = null;
  let awaitingSummary: { target: Target; nav: number; serviceGeneration: string } | undefined;
  let nextChatInstanceId = 0;
  let activeChatInstanceId = 0;
  let composerMountGen = 0;
  function showBrowser() {
    overviewOpen.set(false);
    inspectorMode.set("browser");
    inspectorOpen.set(true);
  }
  // 仅绑定于当前仍存活且已通过 ChatFeature.onSessionOpened 安装成功的实例；卸载或进入主槽时立即失效。
  let openedThreadIdentity: {
    chatInstanceId: number;
    projectId: string;
    serviceGeneration: string;
    threadId: string;
    connectionId: string;
    gatewayGeneration: string;
  } | null = null;
  const openedThreadKey = signal("");
  const chatOpenNonce = signal(0);
  const threadComposerChrome = new Map<string, ComposerChromeSnapshot>();
  const projectComposerChrome = new Map<string, ComposerChromeSnapshot>();
  let lastComposerChrome: ComposerChromeSnapshot | undefined;

  const settleCoreJump = (jump: PendingCoreThreadJump | null, ok: boolean) => {
    if (!jump || jump.settled) return;
    jump.settled = true;
    jump.result = ok;
    if (pendingCoreJump === jump) pendingCoreJump = null;
    jump.resolve(ok);
  };
  const cancelPendingCoreJump = () => {
    settleCoreJump(pendingCoreJump, false);
  };

  const requestComposerFocus = (token = focusGuard.captureToken()) => {
    const decision = focusGuard.restoreIfSafe(
      token,
      () => {
        const id = ++focusRequestSeq;
        focusRequest.set({ id, token, targetResponder: "composer" });
        focus.set(id);
      },
      "composer",
    );
    props.browserObserver?.onComposerFocusOutcome?.(
      decision.allowed,
      decision.allowed ? undefined : decision.reason,
    );
    return decision;
  };

  const swarm = createDesktopSwarm(active, target => select(target), message => notify(message));
  const swarmVisible = () => inspectorOpen() && inspectorMode() === "swarm";
  const swarmRunning = () => {
    const snap = swarm.current();
    return Boolean(
      snap &&
        snap.status === "open" &&
        snap.members.some((m) => m.state === "working" || m.state === "starting"),
    );
  };
  const autoOpenedSwarms = new Set<string>();
  const swarmLaunchKey = (snap?: { swarmId: string; swarmGeneration: number }) =>
    snap ? `${snap.swarmId}:${snap.swarmGeneration}` : undefined;
  const markSwarmHandled = (snap = swarm.current()) => {
    const key = swarmLaunchKey(snap);
    if (key) autoOpenedSwarms.add(key);
  };
  const expandSwarm = () => {
    overviewOpen.set(false);
    markSwarmHandled();
    inspectorMode.set("swarm");
    inspectorOpen.set(true);
  };
  const revealNewSwarm = (snap = swarm.current()) => {
    if (!snap || snap.status !== "open") return false;
    const key = swarmLaunchKey(snap);
    if (!key || autoOpenedSwarms.has(key)) return false;
    autoOpenedSwarms.add(key);
    inspectorMode.set("swarm");
    inspectorOpen.set(true);
    return true;
  };
  const knownThread = (target: Target) => !!locate(groups(), target) || !!swarm.member(target);
  cleanup(swarm.stop);
  const select = async (target: Target, beforeSelect?: () => boolean): Promise<void> => {
    overviewOpen.set(false);
    const myNav = ++navEpoch;
    cancelPendingCoreJump();
    if (!knownThread(target)) return;
    if (surfaceOwner() !== "chat") {
      leaveWorkspaceSlot(false, myNav);
      if (disposed || navEpoch !== myNav || !knownThread(target)) return;
    }
    await threadStore.flush();
    if (disposed || navEpoch !== myNav || !knownThread(target)) return;
    if (beforeSelect && !beforeSelect()) return;
    // 切换线程关闭 Find 时仅清理 Find 自己的第一响应者与组合态，绝不清空其它输入框组合态。
    if (findOpen() || focusGuard.getFirstResponder() === "find") {
      findOpen.set(false);
      preOverlayToken = undefined;
      focusGuard.clearComposingOwner("find");
      if (focusGuard.getFirstResponder() === "find") {
        focusGuard.setFirstResponder("other");
      }
    }
    step.set(undefined);
    if (!active() || keyOf(active()!) !== keyOf(target)) {
      openedThreadIdentity = null;
      turns.set([]);
      swarm.reply.set(undefined);
      swarm.error.set("");
      active.set(target);
      syncActiveThreadGuard(keyOf(target));
    }
    clearEmptyStartupDraft();
    draftTarget.set(null);
    void notifications.clearThread(target.projectId, target.threadId);
    requestComposerFocus();
  };
  const mutations = commands(host, groups, select, (message) => {
    if (
      message === "Request declined" ||
      message.startsWith("Not sent") ||
      message.startsWith("Created ·") ||
      message.startsWith("Outcome unknown")
    ) {
      busy.set("");
      notify(message);
    } else busy.set(message);
  });
  let preOverlayToken: FocusToken | undefined;
  const projectless = createProjectlessDraft();
  const draftTarget = signal<{
    initialSubmission?: { catalog: Catalog; completion: Promise<boolean>; remainder: string };
    project: ComposerProject & { continuedFrom?: string };
    name: string;
    sourceRoot: string;
    navEpoch: number;
    initialText?: string;
    initialSkillBinding?: SkillDraftBinding;
  } | null>(null);
  const threadVisible = () => surfaceOwner() === "chat" && !draftTarget() && !!active();
  if (props.registerNoticeHandler) {
    props.registerNoticeHandler((notice) => {
      if (disposed) return;
      const focused = Window.get("main")?.state()?.focused ?? true;
      const currentTarget = threadVisible() ? active() : null;
      const navList = navigation() as Array<{ settings?: Record<string, unknown> }>;
      const rawSettings = (navList[0]?.settings ?? {}) as Record<string, unknown>;
      const formatted = hostNoticeGate.evaluate(notice, {
        focused,
        activeTarget: currentTarget
          ? { projectId: currentTarget.projectId, threadId: currentTarget.threadId }
          : null,
        settings: {
          taskNotifications:
            typeof rawSettings.taskNotifications === "boolean" ? rawSettings.taskNotifications : undefined,
          turnNotifications:
            rawSettings.turnNotifications === "always" ||
            rawSettings.turnNotifications === "unfocused" ||
            rawSettings.turnNotifications === "never"
              ? rawSettings.turnNotifications
              : undefined,
          permissionNotifications:
            typeof rawSettings.permissionNotifications === "boolean"
              ? rawSettings.permissionNotifications
              : undefined,
          questionNotifications:
            typeof rawSettings.questionNotifications === "boolean"
              ? rawSettings.questionNotifications
              : undefined,
          notificationSound:
            typeof rawSettings.notificationSound === "string" ? rawSettings.notificationSound : undefined,
        },
      });
      if (formatted) notify(formatted);
    });
  }
  let lastTerminalScopeKey = "";
  effect(() => {
    const current = active();
    const nextKey = current ? keyOf(current) : "";
    if (nextKey !== lastTargetThreadKey) {
      lastTargetThreadKey = nextKey;
      fileSelection.id++;
      untracked(() => {
        filesTarget.set(null);
        reviewTarget.set(null);
        overviewOpen.set(false);
      });
    }
  });
  effect(() => {
    const current = active();
    const owner = host.authority?.();
    const nextScopeKey =
      current && owner
        ? JSON.stringify([owner.hostId, owner.principal, current.projectId, current.threadId])
        : "";
    if (nextScopeKey !== lastTerminalScopeKey) {
      lastTerminalScopeKey = nextScopeKey;
      untracked(() => {
        const terminalCurrentlyVisible =
          inspectorOpen() &&
          inspectorMode() === "terminal" &&
          surfaceOwner() === "chat" &&
          !draftTarget();
        if (!nextScopeKey || !terminalCurrentlyVisible) {
          terminalMounted.set(false);
          terminalSummary.set({ tabCount: 0, runningCount: 0 });
        }
      });
    }
  });
  function enterDraft(draft: NonNullable<ReturnType<typeof draftTarget>>) {
    // 草稿首发前 active 仍指向原线程，未固定时收起右侧工作台并清理旧文件目标，避免展示上一线程内容或跨项目终端；
    // 已固定时保留 inspectorOpen 状态，切回会话或创建完成即恢复右侧面板。
    batch(() => {
      filesTarget.set(null);
      reviewTarget.set(null);
      overviewOpen.set(false);
      if (shouldAutoCollapseRightWorkbench(rightPanePinned())) {
        inspectorOpen.set(false);
        inspectorExpanded.set(false);
      }
      if (active()?.projectId !== draft.project.projectId) {
        terminalMounted.set(false);
        terminalSummary.set({ tabCount: 0, runningCount: 0 });
      }
      draftTarget.set(draft);
    });
  }
  const modelsCatalogRevision = signal(0);
  const addingProject = signal(false);
  const canAddProject = () => {
    if (props.demo || connectionPhase() !== "connected" || addingProject()) return false;
    const authCaps = host.authority?.()?.capabilities;
    if (!authCaps?.canManage) return false;
    if (authCaps.writeMethods && !authCaps.writeMethods.includes("worktree.project.add")) return false;
    return typeof (host as { settingsRequest?: unknown }).settingsRequest === "function";
  };
  const addProject = async () => {
    if (disposed || addingProject()) return;
    if (!canAddProject()) {
      notify(() => tr("Could not add project"));
      return;
    }
    const picker =
      props.pickProjectlessDirectory ??
      (() => FileDialog.openFolder({ title: tr("Open project") }));
    addingProject.set(true);
    try {
      const picked = await picker();
      if (disposed || !picked) return;
      const { context, transportAvailable } = buildSettingsContext({
        host,
        sourceId: settingsSource,
      });
      if (!transportAvailable) {
        notify(() => tr("Could not add project"));
        return;
      }
      busy.set(tr("Opening project…"));
      const wt = createWorktreeController(context);
      const ok = await wt.addProject(picked);
      if (disposed) return;
      if (!ok) {
        const errs = Object.values(wt.snapshot().errors);
        notify(() => errs[0] ? statusText(errs[0]) : tr("Could not add project"));
        return;
      }
      await host.refreshShell?.();
      notify(() => tr("Project added"));
    } catch (err) {
      if (!disposed) {
        notify(() =>
          err instanceof Error && err.message ? statusText(err.message) : tr("Could not add project"),
        );
      }
    } finally {
      if (!disposed) {
        addingProject.set(false);
        if (busy() === tr("Opening project…")) busy.set("");
      }
    }
  };
  // 按钮已有明确的主窗目标。全局菜单和快捷键仍由 shellActions 检查当前 key window。
  const newConversation = () => openProjectDraft();
  const openProjectDraft = (targetProjectId?: string, continuedFrom?: string) => {
    if (disposed || focusGuard.isComposing() || startupComposing()) return;
    // 无论当前处于 Chat 还是管理槽，均推进统一导航序号并取消在途点击回跳；新建入口进入 DraftComposerView 草稿态。
    const createNav = ++navEpoch;
    cancelPendingCoreJump();
    if (surfaceOwner() !== "chat") {
      leaveWorkspaceSlot(false, createNav);
    }
    const group = groups().find(g => g.project.projectId === (targetProjectId ?? active()?.projectId)) ?? (targetProjectId ? undefined : groups()[0]);
    const authCaps = host.authority?.()?.capabilities;
    if (!group) {
      if (canAddProject()) {
        void addProject();
        return;
      }
      return notify(() => tr("Select a project to start a conversation."));
    }
    if (!host.command || !authCaps?.canCreate)
      return notify(() => tr("New conversation unavailable"));
    // 本机 Host 在 gui-write-v1 下将 project.models 发布到 writeMethods。
    const supportsDraftCatalog = host.composerModels &&
      (!authCaps.readMethods || authCaps.readMethods.includes("project.models") ||
        authCaps.writeMethods?.includes("project.models"));
    if (supportsDraftCatalog) {
      const { projectId, serviceGeneration } = group.project;
      const owner = host.connectionIdentity?.();
      const current = () => !disposed && navEpoch === createNav &&
        host.connectionIdentity?.()?.connectionId === owner?.connectionId;
      const openDraft = async (generation: string) => {
        let root: string | undefined;
        if (host.authority?.()?.nativeDesktop && host.resolveWorkspace) {
          try {
            root = await host.resolveWorkspace(projectId);
          } catch (error) {
            if (current()) notify(String(error));
            return;
          }
        }
        if (!current() || focusGuard.isComposing() || startupComposing()) return;
        const latest = groups().find(g => g.project.projectId === projectId);
        if (!latest || latest.project.serviceGeneration !== generation ||
            !host.authority?.()?.capabilities.canCreate) {
          return notify(() => tr("New conversation unavailable"));
        }
        enterDraft({
          project: { projectId, serviceGeneration: generation, alias: latest.project.alias, continuedFrom },
          name: latest.name,
          sourceRoot: root ?? latest.project.workspace ?? "",
          navEpoch: createNav,
          initialText: startupText() || undefined,
        });
        startupText.set("");
        startupEditing.set(false);
      };
      if (serviceGeneration) return void openDraft(serviceGeneration);
      if (!host.activateProject) return notify(() => tr("New conversation unavailable"));
      void host.activateProject(projectId, current).then(result => {
        if (result.connectionId === owner?.connectionId) openDraft(result.serviceGeneration);
      }).catch(() => {
        if (current()) notify(() => tr("New conversation unavailable"));
      });
      return;
    }
    if (hasStartupDraft()) return notify(() => tr("New conversation unavailable"));
    clearEmptyStartupDraft();
    void mutations.run(group, undefined, {
      shouldSelect: () => !disposed && navEpoch === createNav,
    });
  };
  const openSearchPalette = () => {
    preOverlayToken = focusGuard.captureToken();
    focusGuard.setFirstResponder("palette");
    palette.set(true);
  };
  const actions = shellActions(
    openSearchPalette,
    newConversation,
    () => {
      preOverlayToken = focusGuard.captureToken();
      focusGuard.setFirstResponder("find");
      findOpen.set(true);
    },
    (direction) => {
      findOpen.set(true);
      step.set({ seq: (step()?.seq ?? 0) + 1, direction });
    },
    focusGuard,
  );
  const resolvedPluginSlots = resolveDeclarativeSlots({
    manifest: props.featureRegistryManifest,
    modules: props.featureModules,
  });
  const nativeSettingsOpen = signal(false);
  const nativeSettingsInitialPage = signal<ActiveSettingsPageId>("general");
  const nativeSettingsReadOnly = signal(false);
  const settingsLocale = uiLocale;
  if (props.nativeLocale) settingsLocale.set(props.nativeLocale);
  let languageChosen = false;
  const surfaceOwner = signal<WorkspaceSurfaceOwner>("chat");
  const nativeTrace = computed(() => surfaceOwner() === "trajectory" ? active() : null);
  const nativeTasksActive = computed(() => surfaceOwner() === "tasks");
  type NavHistoryEntry =
    | { kind: "thread"; target: Target }
    | { kind: "empty" | "tasks" };
  const navHistory = signal<NavHistoryEntry[]>([]);
  const navHistoryIndex = signal(-1);
  const navigatingHistory = signal(false);
  const currentEntry = (): NavHistoryEntry | undefined => {
    if (connectionPhase() !== "connected") return;
    const owner = surfaceOwner();
    if (owner === "tasks") return { kind: owner };
    if (owner !== "chat" || draftTarget()) return;
    const target = active();
    return target ? { kind: "thread", target } : { kind: "empty" };
  };
  const matches = (a?: NavHistoryEntry, b?: NavHistoryEntry) =>
    a && b && a.kind === b.kind && (a.kind !== "thread" || (b.kind === "thread" && keyOf(a.target) === keyOf(b.target)));
  const enabled = (entry: NavHistoryEntry) => {
    if (entry.kind === "tasks") return !tasksUnavailable();
    if (entry.kind === "thread") return !!locate(groups(), entry.target);
    return !active() && !draftTarget();
  };
  const historyIndex = (delta: -1 | 1) => {
    if (navigatingHistory() || connectionPhase() !== "connected") return -1;
    const list = navHistory();
    for (let i = navHistoryIndex() + delta; i >= 0 && i < list.length; i += delta) {
      if (enabled(list[i]) && !matches(list[i], currentEntry())) return i;
    }
    return -1;
  };
  const canGoBack = () => historyIndex(-1) >= 0;
  const canGoForward = () => historyIndex(1) >= 0;
  const navigateHistoryDelta = async (delta: -1 | 1) => {
    const index = historyIndex(delta);
    if (index < 0) return;
    const entry = navHistory()[index];
    navigatingHistory.set(true);
    try {
      if (entry.kind === "thread") await select(entry.target);
      else if (entry.kind === "empty") await leaveWorkspaceSlot();
      else await openSurface(entry.kind);
      if (!disposed && enabled(entry) && matches(entry, currentEntry())) navHistoryIndex.set(index);
    } finally {
      navigatingHistory.set(false);
    }
  };
  effect(() => {
    const entry = currentEntry();
    if (!entry || untracked(navigatingHistory)) return;
    queueMicrotask(() => {
      if (disposed || navigatingHistory() || !matches(entry, currentEntry())) return;
      const list = navHistory();
      const index = navHistoryIndex();
      if (matches(entry, list[index])) return;
      const next = [...list.slice(0, index + 1), entry].slice(-32);
      navHistory.set(next);
      navHistoryIndex.set(next.length - 1);
    });
  });
  void Storage.getItem("areal:nsh:settings-locale")
    .then((raw) => {
      if (!disposed && (raw === "en" || raw === "zh-CN") && !props.nativeLocale && !languageChosen) {
        settingsLocale.set(raw);
      }
    })
    .catch(() => {});
  const applySettingsLocale = (next: SettingsLocale) => {
    languageChosen = true;
    settingsLocale.set(next);
    void Storage.setItem("areal:nsh:settings-locale", next).catch(() => {});
  };
  const closeNativeSettings = (restoreFocus = false) => {
    if (!nativeSettingsOpen()) return;
    const closeSeq = ++settingsSequence;
    nativeSettingsOpen.set(false);
    const token = restoreFocus ? manageReturnToken : undefined;
    manageReturnToken = undefined;
    if (restoreFocus) restoreMainAfterManageClose(token, closeSeq);
  };
  const settingsNavigation = () => {
    const navList = navigation() as Array<{
      sourceId?: string;
      state?: string;
      settings?: Record<string, unknown>;
    }>;
    return navList.find((n) => n.state === "available") ?? navList[0];
  };
  const chatSource = computed(() => {
    const current = settingsNavigation();
    return navigation().length === 1 && current?.state === "available" ? current.sourceId : undefined;
  });
  const settingsSource = () => settingsNavigation()?.sourceId ?? groups()[0]?.project.alias?.sourceId ?? "local";
  const buildNativeSettingsSnapshot = (): NativeSettingsSnapshot => {
    const firstNav = settingsNavigation();
    const auth = host.authority?.();
    const projects: NativeSettingsSnapshot["projects"] = groups().map((g) => ({
      projectId: g.project.projectId,
      state: g.project.state,
      serviceGeneration: g.project.serviceGeneration,
      alias: g.project.alias,
      name: g.name,
      threads: g.rows.map((row) => ({
        threadId: row.summary.id,
        title: row.title,
      })),
    }));
    const target = active();
    const member = swarm.member(target);
    if (target && member && !locate(groups(), target)) {
      // 工作树成员可先于侧栏摘要出现，只为设置页补充当前执行项目和线程。
      const project = projects.find((p) => p.projectId === target.projectId);
      const thread = { threadId: target.threadId, title: member.memberId };
      if (project) project.threads.push(thread);
      else projects.push({
        projectId: target.projectId,
        name: target.projectId,
        serviceGeneration: member.target.serviceGeneration,
        threads: [thread],
      });
    }
    return {
      sourceId: settingsSource(),
      nativeDesktop: auth?.nativeDesktop === true,
      librarySettings: firstNav?.settings ?? {},
      browserProviderEffective: browserProviderEffective() as Record<string, unknown> | null,
      projects,
      activeTarget: target,
    };
  };
  let slotReturnToken: FocusToken | undefined;
  let appearanceEdited = false;
  const settingsAppearance = signal<ScopedAppearancePreference>({
    theme: "system",
    uiFontSize: 14,
  });
  const applySettingsAppearance = (
    pref: ScopedAppearancePreference,
    options?: { persist?: boolean },
  ) => {
    settingsAppearance.set(pref);
    try {
      setColorScheme(pref.theme);
    } catch {
      // 无图形运行环境忽略配色切换。
    }
    if (options?.persist !== false) {
      appearanceEdited = true;
      void Storage.setItem("areal:nsh:settings-appearance", JSON.stringify(pref)).catch(() => {});
    }
  };
  void Storage.getItem("areal:nsh:settings-appearance")
    .then((raw) => {
      if (disposed || appearanceEdited || !raw) return;
      const parsed = JSON.parse(raw) as { theme?: unknown; uiFontSize?: unknown };
      if (
        (parsed.theme === "light" || parsed.theme === "dark" || parsed.theme === "system") &&
        typeof parsed.uiFontSize === "number" &&
        Number.isInteger(parsed.uiFontSize) &&
        parsed.uiFontSize >= 12 &&
        parsed.uiFontSize <= 18
      ) {
        applySettingsAppearance(
          { theme: parsed.theme, uiFontSize: parsed.uiFontSize },
          { persist: false },
        );
      }
    })
    .catch(() => {});
  let settingsSequence = 0;
  let manageReturnToken: FocusToken | undefined;

  const restoreMainAfterManageClose = (
    token: FocusToken | undefined,
    closeSequence: number,
  ) => {
    const current = () => !disposed && closeSequence === settingsSequence &&
      !nativeSettingsOpen() && focusGuard.isAppActive();
    if (!token || !current()) return;
    const main = Window.get("main");
    const restore = () => {
      if (!current() || surfaceOwner() !== "chat") return;
      requestComposerFocus(token.threadGeneration === focusGuard.getThreadGeneration()
        ? token : focusGuard.captureToken());
    };
    if (main && !main.state()?.focused) {
      returning = async () => restore();
      main.focus();
    } else {
      restore();
    }
  };

  const restoreComposerAfterSlotExit = (
    token: FocusToken | undefined,
    expectedNavEpoch?: number,
  ) => {
    if (
      disposed ||
      surfaceOwner() !== "chat" ||
      (expectedNavEpoch !== undefined && navEpoch !== expectedNavEpoch)
    ) {
      return;
    }
    // 绝不在延迟退出回调里清空用户已开始的新 IME 组合态，也绝不从新打开的独立 Settings 窗口抢焦点。
    if (focusGuard.isComposing()) return;
    const restoreToken = token ?? focusGuard.captureToken();
    const mainWindow = Window.get("main");
    if (mainWindow && !mainWindow.state()?.focused) {
      if (nativeSettingsOpen() || !focusGuard.isAppActive()) return;
      returning = async () => {
        if (
          !disposed &&
          surfaceOwner() === "chat" &&
          (expectedNavEpoch === undefined || navEpoch === expectedNavEpoch) &&
          !focusGuard.isComposing()
        ) {
          requestComposerFocus(restoreToken);
        }
      };
      mainWindow.focus();
      return;
    }
    requestComposerFocus(restoreToken);
  };

  const leaveWorkspaceSlot = (restoreFocus = true, inheritedNavEpoch?: number) => {
    const token = slotReturnToken;
    slotReturnToken = undefined;
    if (surfaceOwner() === "chat") return;
    const myNav = inheritedNavEpoch ?? ++navEpoch;
    if (inheritedNavEpoch === undefined) cancelPendingCoreJump();
    surfaceOwner.set("chat");
    if (restoreFocus && !disposed && navEpoch === myNav && surfaceOwner() === "chat") {
      restoreComposerAfterSlotExit(token, myNav);
    }
  };

  const getLiveServiceGeneration = (projectId: string): string | null => {
    // 若适配器提供增量维护的 liveServiceGeneration，以其为唯一权威（含移除/离线返回 null），不回读陈旧列表。
    if (host.liveServiceGeneration) {
      return host.liveServiceGeneration(projectId);
    }
    const row = projects().find((p) => p.projectId === projectId);
    return typeof row?.serviceGeneration === "string" && row.serviceGeneration.length > 0
      ? row.serviceGeneration
      : null;
  };

  installActions(
    actions,
    props.demo
      ? undefined
      : [
          {
            id: "settings",
            get label() { return tr("Settings…"); },
            shortcut: "mod+,",
            onSelect: () => {
              if (!focusGuard.isComposing()) void openSurface("settings");
            },
          },
          { id: "tasks", get label() { return tr("Tasks"); }, onSelect: () => void openSurface("tasks") },
          { id: "trajectory", get label() { return tr("Trajectory"); }, onSelect: () => void openSurface("trajectory") },
        ],
  );

  let returning: (() => Promise<void>) | undefined;
  // 仅在用户打开停机项目的轨迹时唤醒 Core，读取不依赖 WebView 或票据。
  async function activateTrajectory(target: Target, stillCurrent: () => boolean) {
    const parent = connection, epoch = generation;
    // 启动中的 shell 更新会让 Chat 重订同一线程。轨迹归属由导航和目标决定，独立于 Chat 订阅。
    const current = () => {
      if (disposed || !stillCurrent()) return false;
      return active() === target && connection === parent && generation === epoch;
    };
    const result = await host.activateProject?.(target.projectId, current).catch(() => undefined);
    if (!current()) return false;
    if (
      !result ||
      result.connectionId !== parent ||
      result.serviceGeneration !== getLiveServiceGeneration(target.projectId)
    ) {
      manageUnavailable.set("trajectory");
      return false;
    }
    return true;
  }
  const openResolvedThreadFromNativeTasks = async (targetInfo: {
    scheduleTaskId?: string;
    projectId: string;
    serviceGeneration: string;
    threadId: string;
    expectedNavEpoch: number;
  }): Promise<boolean> => {
    const { projectId, serviceGeneration, threadId, expectedNavEpoch } = targetInfo;
    const stillValid = () =>
      !disposed &&
      navEpoch === expectedNavEpoch &&
      getLiveServiceGeneration(projectId) === serviceGeneration;
    if (!stillValid()) return false;

    cancelPendingCoreJump();
    let resolveJump!: (ok: boolean) => void;
    const jumpPromise = new Promise<boolean>((resolve) => {
      resolveJump = resolve;
    });
    const myJump: PendingCoreThreadJump = {
      scheduleTaskId: targetInfo.scheduleTaskId,
      navEpoch: expectedNavEpoch,
      projectId,
      serviceGeneration,
      threadId,
      resolve: resolveJump,
      settled: false,
    };
    pendingCoreJump = myJump;

    try {
      leaveWorkspaceSlot(false, expectedNavEpoch);
      if (!stillValid() || surfaceOwner() !== "chat") {
        settleCoreJump(myJump, false);
        return false;
      }
      const target: Target = { projectId, threadId };
      if (!locate(groups(), target)) {
        await host.refreshShell?.().catch(() => {});
        if (!stillValid() || surfaceOwner() !== "chat") {
          settleCoreJump(myJump, false);
          return false;
        }
      }
      await threadStore.flush();
      if (!stillValid() || surfaceOwner() !== "chat") {
        settleCoreJump(myJump, false);
        return false;
      }
      if (findOpen() || focusGuard.getFirstResponder() === "find") {
        findOpen.set(false);
        preOverlayToken = undefined;
        focusGuard.clearComposingOwner("find");
        if (focusGuard.getFirstResponder() === "find") {
          focusGuard.setFirstResponder("other");
        }
      }
      step.set(undefined);
      clearEmptyStartupDraft();
      const sameAsActive = Boolean(active() && keyOf(active()!) === keyOf(target));
      if (sameAsActive) {
        openedThreadIdentity = null;
        chatOpenNonce.set(chatOpenNonce() + 1);
      } else {
        openedThreadIdentity = null;
        turns.set([]);
        active.set(target);
        syncActiveThreadGuard(keyOf(target));
      }
      const openedOk = await jumpPromise;
      if (!openedOk || !stillValid() || surfaceOwner() !== "chat") return false;
      const verified = openedThreadIdentity as {
        chatInstanceId: number;
        projectId: string;
        serviceGeneration: string;
        threadId: string;
      } | null;
      if (
        !verified ||
        verified.chatInstanceId !== activeChatInstanceId ||
        verified.projectId !== projectId ||
        verified.threadId !== threadId ||
        verified.serviceGeneration !== serviceGeneration
      ) {
        return false;
      }
      void notifications.clearThread(projectId, threadId);
      restoreComposerAfterSlotExit(focusGuard.captureToken(), expectedNavEpoch);
      return true;
    } finally {
      if (pendingCoreJump === myJump) {
        settleCoreJump(myJump, false);
      }
    }
  };

  async function openNativeTrajectory() {
    const myNav = ++navEpoch;
    cancelPendingCoreJump();
    returning = undefined;
    const target = active();
    if (!target || !knownThread(target)) return notify(() => tr("Select a conversation"));
    if (!connection || !host.readExecutionTrace || !host.readExecutions) {
      manageUnavailable.set("trajectory");
      return;
    }
    const parent = connection, epoch = generation;
    const current = () => !disposed && navEpoch === myNav && active() === target && connection === parent && generation === epoch;
    if (!getLiveServiceGeneration(target.projectId) && !(await activateTrajectory(target, current))) return;
    if (!current()) return;
    focusGuard.clearComposingOwner("composer");
    slotReturnToken ??= focusGuard.captureToken();
    manageUnavailable.set(null);
    surfaceOwner.set("trajectory");
  }

  async function openNativeTasksView(selectedTaskId?: string) {
    ++navEpoch;
    cancelPendingCoreJump();
    returning = undefined;
    if (!connection || !host.authority?.()) return notify(() => tr("Reconnect to open management view"));
    if (tasksUnavailable()) {
      manageUnavailable.set("tasks");
      return;
    }
    overviewOpen.set(false);
    selectedTaskIdForSurface.set(selectedTaskId ?? null);
    if (surfaceOwner() === "tasks") {
      manageUnavailable.set(null);
      Window.get("main")?.focus();
      return;
    }
    focusGuard.clearComposingOwner("composer");
    slotReturnToken ??= focusGuard.captureToken();
    manageUnavailable.set(null);
    surfaceOwner.set("tasks");
  }

  async function openNativeSettingsWindow(initialPage: ActiveSettingsPageId = "general") {
    ++settingsSequence;
    returning = undefined;
    if (!connection || !host.authority?.()) return notify(() => tr("Reconnect to open management view"));
    if (host.authority?.()?.principal !== "local-desktop" && settingsSurfaceUnavailable()) {
      manageUnavailable.set("settings");
      return;
    }
    nativeSettingsInitialPage.set(initialPage);
    if (nativeSettingsOpen()) {
      manageUnavailable.set(null);
      Window.get(NATIVE_SETTINGS_WINDOW_ID)?.focus();
      return;
    }
    const returnToken = manageReturnToken ?? focusGuard.captureToken();
    const caps = host.authority?.()?.capabilities;
    const readOnly = caps?.canManage === false || caps?.canReadOnlySettings === true;
    manageReturnToken = returnToken;
    manageUnavailable.set(null);
    nativeSettingsReadOnly.set(readOnly);
    nativeSettingsOpen.set(true);
  }

  async function openSurface(kind: ManageSurface) {
    overviewOpen.set(false);
    if (kind === "trajectory") return openNativeTrajectory();
    if (kind === "settings") return openNativeSettingsWindow();
    return openNativeTasksView();
  }
  const desktop = props.demo ? undefined : createDesktopChrome({
    progress: busy => Window.get("main")?.set({ progress: busy ? { state: "indeterminate" } : null }),
    badge: count => void Notifications.setBadge(count).catch(() => {}),
    attention: () => Window.get("main")?.requestAttention({ critical: false }),
    refresh: async () => { await host.refreshShell?.(); },
  });
  effect(() => { void desktop?.wake(wakeCount()); });
  const stopFocus = Window.get("main")?.on("focusChange", ({ focused }) => {
    if (focused) desktop?.focus();
    if (!focused || !returning) return;
    const run = returning;
    returning = undefined;
    void run();
  });
  // Chat 主动激活时由 ensureLive 校验新代并原地换订阅，避免 shell 增量抢先卸载它。
  const chatActivations = new Set<{ target: Target }>();
  function chatAdapter(target: Target): WorkbenchHost {
    const activate = host.activateProject;
    return {
      ...host,
      activateProject: activate && (async (projectId, current) => {
        const operation = { target };
        chatActivations.add(operation);
        try {
          return await activate.call(host, projectId, current);
        } finally {
          chatActivations.delete(operation);
        }
      }),
      onSessionEvent(listener) {
        return host.onSessionEvent((raw) => {
          if (disposed || active() !== target) return;
          listener(raw);
          const event = JSON.parse(raw);
          if (event.event === "session.invalidated") {
            turns.set([]);
            return;
          }
          let shouldRefreshOverviewReview = false;
          for (const turn of event.patch?.turns ?? []) {
            const turnStatus = turn.head?.status ?? turn.status;
            if (
              turnStatus === "completed" ||
              turnStatus === "failed" ||
              turnStatus === "interrupted" ||
              turnStatus === "cancelled"
            ) {
              shouldRefreshOverviewReview = true;
            }
            if (
              !shouldRefreshOverviewReview &&
              Array.isArray(turn.items) &&
              turn.items.some((item: TimelineItem) => {
                if (item.status !== "completed") return false;
                if (item.type === "fileChange") return true;
                const cat = item.tool ? toolCategory(item.tool) : undefined;
                return cat === "fileEdit" || cat === "command";
              })
            ) {
              shouldRefreshOverviewReview = true;
            }
            const list = turns();
            const existingIdx = list.findIndex((entry) => entry.id === turn.id);
            if (turn.head?.id === turn.id && existingIdx < 0) {
              const summary = summarizeTurnForReview(
                { id: turn.id, items: turn.items },
                list.length + 1,
              );
              turns.set([summary, ...list]);
            } else if (existingIdx >= 0 && Array.isArray(turn.items) && turn.items.length > 0) {
              const prev = list[existingIdx];
              const nextSummary = summarizeTurnForReview(
                { id: turn.id, items: turn.items },
                prev.number ?? list.length - existingIdx,
              );
              const merged: ReviewTurnSummary = {
                ...prev,
                prompt: prev.prompt ?? nextSummary.prompt,
                hasChanges:
                  prev.hasChanges === false && nextSummary.hasChanges === false
                    ? false
                    : undefined,
              };
              const copy = list.slice();
              copy[existingIdx] = merged;
              turns.set(copy);
            }
          }
          if (shouldRefreshOverviewReview) {
            overviewReviewRefreshSeq.set(untracked(overviewReviewRefreshSeq) + 1);
          }
        });
      },
      async openThread(projectId, threadId, expectedGeneration) {
        const jump =
          pendingCoreJump &&
          !pendingCoreJump.settled &&
          pendingCoreJump.navEpoch === navEpoch &&
          pendingCoreJump.projectId === projectId &&
          pendingCoreJump.threadId === threadId
            ? pendingCoreJump
            : null;
        try {
          const opened = await host.openThread(projectId, threadId, jump?.serviceGeneration ?? expectedGeneration);
          if (!disposed && active() === target) {
            // 绝不在 installSession 之前提前写入 openedThreadIdentity；必须由 ChatFeature.onSessionOpened 在安装成功后唯一登记。
            const thread = opened.snapshot.thread as {
              turns?: Array<{ id: string; items?: TimelineItem[] }>;
            };
            const rawTurns = thread.turns ?? [];
            turns.set(rawTurns.map((t, idx) => summarizeTurnForReview(t, idx + 1)).reverse());
          }
          return opened;
        } catch (error) {
          if (!disposed && active() === target) {
            openedThreadIdentity = null;
          }
          throw error;
        }
      },
    };
  }
  const slotProps = (): ShellSlotProps => ({
    adapter: props.adapter,
    projects: projects(),
    active: active(),
    select,
  });
  let previous: ReturnType<typeof active> = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const reconnect = () => {
    clearTimeout(retry);
    if (disposed) return;
    void props.adapter
      .subscribeShell(({ snapshot, delta, ...identity }) => {
        if (disposed) return;
        const reconnected = snapshot && !connection;
        let owner: ReturnType<NonNullable<typeof props.adapter.authority>> | undefined;
        let nextBrowserProvider: BrowserProviderEffective | null | undefined;
        if (snapshot) {
          owner = props.adapter.authority?.();
          if (!props.demo && !owner) throw Error(tr("Missing Host identity"));
          threadStore ??= createThreadPersistenceStore(
            owner ? JSON.stringify([owner.hostId, owner.principal]) : "demo",
          );
          sideStore ??= createSideChatStore(
            owner ? JSON.stringify([owner.hostId, owner.principal]) : "demo",
          );
          shellBridge.installShellSnapshot(JSON.stringify(identity), JSON.stringify(snapshot));
          const rawProvider = snapshot.browserProviderEffective;
          nextBrowserProvider =
            rawProvider && typeof rawProvider === "object" && !Array.isArray(rawProvider)
              ? (rawProvider as BrowserProviderEffective)
              : null;
          connection = identity.connectionId;
          generation = identity.gatewayGeneration;
        } else if (
          !delta ||
          !shellBridge.applyShellDelta(JSON.stringify(identity), JSON.stringify(delta))
        )
          return;
        const nextNav = navigationAfter(untracked(navigation), snapshot, delta);
        const rows = parseShellProjects(shellBridge.shellProjectsJson);
        const currentTarget = untracked(active);
        const previousGeneration = untracked(projects).find(
          (p) => p.projectId === currentTarget?.projectId,
        )?.serviceGeneration;
        const nextGroups = projectIndex(rows, nextNav);
        // 创建和分叉的回执都可能先于侧栏摘要。只在原导航、原项目代际内等待首次列出。
        if (awaitingSummary) {
          const { target, nav, serviceGeneration } = awaitingSummary;
          const nextGeneration = host.liveServiceGeneration
            ? host.liveServiceGeneration(target.projectId)
            : rows.find(p => p.projectId === target.projectId)?.serviceGeneration;
          if (nav !== navEpoch || locate(nextGroups, target) || nextGeneration !== serviceGeneration)
            awaitingSummary = undefined;
        }
        const targetLost = Boolean(currentTarget && !locate(nextGroups, currentTarget) && !swarm.member(currentTarget) &&
          (!awaitingSummary || keyOf(currentTarget) !== keyOf(awaitingSummary.target)));
        const shouldReopenChat =
          Boolean(currentTarget) &&
          !targetLost &&
          previousGeneration !==
            rows.find((p) => p.projectId === currentTarget!.projectId)?.serviceGeneration &&
          ![...chatActivations].some((op) => op.target === currentTarget);
        let nextActive = targetLost ? null : currentTarget;
        if (!nextActive) {
          const restored = locate(nextGroups, previous);
          const first = nextGroups
            .filter((group) => !group.hidden)
            .flatMap((group) => ordered(group.rows, false, group.sort))
            .find((row) => !row.archived);
          nextActive = restored?.target ?? first?.target ?? null;
          previous = null;
        }
        // 原子提交侧栏项目、当前选中线程与连接态，保证首帧同批次绘制侧栏与输入区，消除项目早于输入框出现的竞态。
        batch(() => {
          if (snapshot) {
            rawError.set("");
            detailsOpen.set([]);
            if (reconnected) {
              restartDetail.set(undefined);
              restartingHost.set(false);
            }
            if (!untracked(restartDetail)) diagnostic.set(owner?.capabilities);
            missing.set(owner?.capabilities.unavailableFeatures ?? []);
            browserProviderEffective.set(nextBrowserProvider ?? null);
          }
          navigation.set(nextNav);
          projects.set(rows);
          // 轨迹页等外部入口切换项目代际时，旧会话仍需重新订阅。仅标题、排序等变化不影响会话。
          if (shouldReopenChat) {
            chatOpenNonce.set(untracked(chatOpenNonce) + 1);
          }
          if (targetLost) {
            navEpoch++;
            cancelPendingCoreJump();
            openedThreadIdentity = null;
            turns.set([]);
          }
          status.set(tr("No conversations available"));
          if (nextActive !== currentTarget) {
            active.set(nextActive);
            syncActiveThreadGuard(nextActive ? keyOf(nextActive) : null);
          }
          // 身份与初始选择同批次就绪后再切换连接态，避免先卸载本地草稿或分帧绘制。
          if (snapshot) {
            hostConnectionScope.set(`${identity.connectionId}:${identity.gatewayGeneration}`);
            connectionPhase.set("connected");
          }
        });
        if (snapshot) swarm.connect(host.swarm?.());
        mutations.updated();
        if (reconnected) mutations.reconnected();
        if (!props.demo) {
          const validThreads = new Set<string>();
          for (const group of nextGroups) {
            for (const row of group.rows) {
              validThreads.add(notificationThreadKey(row.target.projectId, row.target.threadId));
            }
          }
          notifications.pruneThreads(validThreads);
          const currentActiveKey = nextActive ? keyOf(nextActive) : null;
          const focused = Window.get("main")?.state()?.focused;
          desktop?.update(rows, focused);
          const windowFocused = focused ?? true;
          for (const group of nextGroups) {
            for (const row of group.rows) {
              if (!row.attention && !row.failed) continue;
              const isVisibleActive = windowFocused && keyOf(row.target) === currentActiveKey;
              if (isVisibleActive) continue;
              void notifications.dispatch(
                {
                  projectId: row.target.projectId,
                  threadId: row.target.threadId,
                  event: row.attention ? "needsYou" : "failed",
                },
                {
                  title: row.attention ? tr("Action needed in AReaL") : tr("Conversation failed"),
                  body: row.title,
                },
              );
            }
          }
        }
      })
      .catch((error) => {
        if (disposed) return;
        const text = String(error);
        batch(() => {
          hostConnectionScope.set("");
          connectionPhase.set("offline");
          rawError.set(text);
          status.set(text);
        });
        retry = setTimeout(reconnect, 5000);
      });
  };
  const stopObserving = props.adapter.onHostStopState?.((state) => {
    if (!state || disposed) return;
    if (state === "attachable") {
      if (restartDetail()?.category === "globalStopPending") restartDetail.set(undefined);
      diagnostic.set(host.authority?.()?.capabilities);
      return;
    }
    if (host.authority?.()?.capabilities.hostOwner !== "external_desktop_owner") return;
    if (["stopping", "acceptedPending", "completed", "changed"].includes(state))
      diagnostic.set({ diagnostic: tr("The desktop app is restarting Host. AReaL will reconnect automatically.") });
    else if (["partial", "unsettled", "settlementIncomplete", "admissionUnknown"].includes(state))
      diagnostic.set({ diagnostic: tr("The desktop app is checking the original Host stop. Keep that app open.") });
    else diagnostic.set(host.authority?.()?.capabilities);
  });
  const stop = props.adapter.onDisconnect?.(() => {
    swarm.connect(undefined);
    if (swarmVisible()) inspectorOpen.set(false);
    desktop?.disconnect();
    const disconnectNav = ++navEpoch;
    cancelPendingCoreJump();
    openedThreadIdentity = null;
    disposeAllPluginSlots();
    leaveWorkspaceSlot(false, disconnectNav);
    closeNativeSettings(false);
    previous = untracked(active);
    connection = "";
    mutations.reset();
    clearStartupComposing();
    batch(() => {
      restartingHost.set(false);
      restartDetail.set(undefined);
      missing.set([]);
      diagnostic.set({ diagnostic: tr("Host disconnected or stopped.") });
      terminalMounted.set(false);
      terminalSummary.set({ tabCount: 0, runningCount: 0 });
      browserSummary.set({ tabCount: 0 });
      overviewOpen.set(false);
      hostConnectionScope.set("");
      overviewSchedules.set([]);
      overviewWorkspaceReview.set(null);
      browserProviderEffective.set(null);
      if (untracked(browserOpen) || untracked(inspectorMode) === "terminal") {
        inspectorOpen.set(false);
        inspectorMode.set("files");
      }
      inspectorExpanded.set(false);
      turns.set([]);
      projects.set([]);
      active.set(null);
      syncActiveThreadGuard(null);
      connectionPhase.set("offline");
      rawError.set(tr("Local AReaL background service disconnected."));
      status.set(tr("Start AReaL Host or reconnect"));
    });
    retry = setTimeout(reconnect, 750);
  });
  reconnect();

  const unsubscribeQuit = Application.on("quit", async () => {
    leaveWorkspaceSlot(false);
    props.adapter.close();
    await Promise.all([threadStore?.flush(), sideStore?.flush()]);
  });
  cleanup(() => {
    cancelPendingCoreJump();
    disposeAllPluginSlots();
    unbindCommandShortcuts.forEach((unbind) => unbind());
    unbindOverviewShortcuts.forEach((unbind) => unbind());
    resolvedPluginSlots.disposeI18n();
    leaveWorkspaceSlot(false);
    closeNativeSettings(false);
    clearStartupComposing();
    focusGuard.bumpWindowGeneration();
    unsubscribeQuit();
    stopFocus?.();
    desktop?.dispose();
    disposed = true;
    clearTimeout(retry);
    stop?.();
    stopObserving?.();
    props.adapter.close();
  });

  const adjustSidebar = (delta: number) => {
    sidebarWidth.set(clampSidebarWidth(sidebarWidth() + delta));
  };

  const toggleTheme = () => {
    try {
      applySettingsAppearance({ ...settingsAppearance(), theme: colorScheme() === "dark" ? "light" : "dark" });
    } catch {
      // 忽略无外观切换能力的 headless 环境。
    }
  };

  const toggleFpsOverlay = () => {
    const next = !fpsOverlay();
    fpsOverlay.set(next);
    try {
      setFpsMode(next ? "collapsed" : "hidden");
    } catch {
      // 忽略无性能浮层的环境。
    }
  };

  const swarmAvailable = () => Boolean(swarm.api() && threadVisible());

  // 首次在新创建或刚启动的 Swarm 上自动展开右侧 Swarm 面板一次；用户手动收起后绝不再强行弹回。
  effect(() => {
    if (surfaceOwner() !== "chat" || draftTarget() || !swarmAvailable()) return;
    const snap = swarm.current();
    if (!snap || snap.status !== "open" || swarm.resumed()) return;
    untracked(() => {
      revealNewSwarm(snap);
    });
  });

  // 固定右侧面板时，从 Swarm 会话切换到不支持 Swarm 的会话自动回退到文件面板，避免面板静默消失。
  effect(() => {
    if (
      rightPanePinned() &&
      inspectorOpen() &&
      inspectorMode() === "swarm" &&
      threadVisible() &&
      !swarmAvailable()
    ) {
      untracked(() => inspectorMode.set("files"));
    }
  });

  const closeWorkbench = () => {
    overviewOpen.set(false);
    markSwarmHandled();
    inspectorOpen.set(false);
    inspectorExpanded.set(false);
    rightPanePinned.set(false);
  };

  const closeWorkbenchWithFocusReturn = () => {
    closeWorkbench();
    const currentResponder = focusGuard.getFirstResponder();
    if (currentResponder !== "find" && currentResponder !== "palette") {
      requestComposerFocus(focusGuard.captureToken());
    }
  };

  const selectWorkbenchMode = (mode: RightWorkbenchMode) => {
    overviewOpen.set(false);
    if (mode === "browser") {
      showBrowser();
      return;
    }
    if (mode === "terminal") {
      openTerminal();
      return;
    }
    inspectorMode.set(mode);
    inspectorOpen.set(true);
  };

  const toggleWorkbench = () => {
    overviewOpen.set(false);
    if (inspectorOpen()) {
      closeWorkbenchWithFocusReturn();
      return;
    }
    let mode = inspectorMode();
    if (mode === "swarm" && !swarmAvailable()) mode = "files";
    if (mode === "terminal" && terminalDisabled()) mode = "files";
    if ((mode === "files" || mode === "changes") && !threadVisible()) {
      mode = active()?.projectId ? "browser" : "side";
    }
    selectWorkbenchMode(mode);
  };

  // 同线程跨标签保留已挂载面板状态，切换线程/进入草稿/关窗或切换主槽时统一复位，杜绝跨线程状态泄漏。
  const paneScopeKey = computed(() => {
    if (props.demo || props.slots?.diff) return "";
    if (!inspectorOpen() || surfaceOwner() !== "chat" || draftTarget()) return "";
    const target = active();
    return target ? keyOf(target) : "__no_thread__";
  });
  // 工作区请求绑定执行项目和服务代际。重命名等元数据变化不重建编辑器。
  const workspaceProject = computed(() => {
    const target = active();
    return target ? projects().find(p => p.projectId === target.projectId) : undefined;
  }, {
    equals: (a, b) => a?.projectId === b?.projectId &&
      a?.serviceGeneration === b?.serviceGeneration &&
      a?.alias?.sourceId === b?.alias?.sourceId && a?.alias?.projectId === b?.alias?.projectId,
  });
  const worktreeModel = signal<Workbench | undefined>(undefined);
  effect(() => {
    const target = active();
    const ws = workspaceProject();
    const transport = host.domainTransport;
    if (!target || !ws || !transport || !host.authority?.()?.nativeDesktop ||
        connectionPhase() !== "connected" || !transport.getConnectionState().domainsV1Negotiated) return;
    const logical = ws.logicalProjectId ?? ws.projectId;
    const model = untracked(() => workbench(transport, logical, target.projectId, target.threadId));
    worktreeModel.set(model);
    cleanup(() => { model.dispose(); worktreeModel.set(undefined); });
  });
  const swarmWorktreeScope = computed(() =>
    resolveSwarmLogicalProjectId(swarm.current()?.logicalProjectId, projects()),
  );
  const swarmWorktrees = signal<readonly WorktreeItem[]>([]);
  effect(() => {
    const scopeId = swarmWorktreeScope();
    const transport = host.domainTransport;
    if (
      !scopeId ||
      !transport ||
      connectionPhase() !== "connected" ||
      !transport.getConnectionState().domainsV1Negotiated
    ) return;
    const handle = untracked(() =>
      watchProjectWorktrees(transport, scopeId, (rows) => swarmWorktrees.set(rows)),
    );
    cleanup(() => {
      handle.dispose();
      swarmWorktrees.set([]);
    });
  });
  const hasActiveProject = computed(() => Boolean(workspaceProject()));
  const retainedOwner = signal("");
  const mountedFiles = signal(false);
  const mountedChanges = signal(false);
  const mountedSide = signal(false);
  const mountedSwarm = signal(false);
  const mountedPluginTabs = signal<ReadonlySet<string>>(new Set());
  const pluginTabContexts = new Map<string, ManagedSlotContext>();
  const activeCommandContexts = new Set<ManagedSlotContext>();
  let activeSettingsSlotContext: ManagedSlotContext | null = null;
  let pluginPaneEpoch = 0;
  let pluginCommandEpoch = 0;
  let pluginSettingsEpoch = 0;

  const currentSlotProjectId = (): string | null =>
    active()?.projectId ?? draftTarget()?.project.projectId ?? null;
  const currentSlotServiceGeneration = (pid: string | null = currentSlotProjectId()): string | null => {
    const projected = pid
      ? (projects().find((p) => p.projectId === pid)?.serviceGeneration ?? null)
      : null;
    if (!pid) return null;
    return host.liveServiceGeneration ? host.liveServiceGeneration(pid) : projected;
  };

  const disposePluginTabContexts = () => {
    pluginPaneEpoch += 1;
    for (const handle of [...pluginTabContexts.values()]) {
      handle.dispose();
    }
    pluginTabContexts.clear();
  };
  const disposeCommandContexts = () => {
    pluginCommandEpoch += 1;
    for (const handle of [...activeCommandContexts]) {
      handle.dispose();
    }
    activeCommandContexts.clear();
  };
  const disposeSettingsPluginContext = () => {
    pluginSettingsEpoch += 1;
    const prev = activeSettingsSlotContext;
    activeSettingsSlotContext = null;
    prev?.dispose();
  };
  const disposeAllPluginSlots = () => {
    disposePluginTabContexts();
    disposeCommandContexts();
    disposeSettingsPluginContext();
  };

  const canRunPluginSlot = (req: { requiresProject: boolean; requiresLiveService: boolean }) => {
    const pid = currentSlotProjectId();
    if (req.requiresProject && !pid) return false;
    if (req.requiresLiveService && !currentSlotServiceGeneration(pid)) return false;
    return true;
  };

  const invokePluginCommandAction = async (
    action: ResolvedCommandActionSlot,
    viaShortcut = false,
  ): Promise<boolean> => {
    if (disposed) return false;
    if (viaShortcut) {
      if (focusGuard.isComposing()) return false;
      if (!focusGuard.canDispatchAction("create", focusGuard.getWindowGeneration()).allowed) {
        return false;
      }
    }
    if (!canRunPluginSlot(action)) return false;
    const pid = currentSlotProjectId();
    const svcGen = currentSlotServiceGeneration(pid);
    const epoch = ++pluginCommandEpoch + navEpoch;
    const currentEpochRef = () => pluginCommandEpoch + navEpoch;
    const expectedCombinedEpoch = currentEpochRef();
    const managed = createScopedSlotContext({
      featureId: action.featureId,
      slotKind: "CommandAction",
      slotId: action.id,
      projectId: pid,
      navigationEpoch: epoch,
      serviceGeneration: svcGen,
      focusGuard,
      getCurrentProjectId: currentSlotProjectId,
      getCurrentNavigationEpoch: () =>
        currentEpochRef() === expectedCombinedEpoch ? epoch : epoch + 1,
      getCurrentServiceGeneration: (p) => currentSlotServiceGeneration(p),
      isShellDisposed: () => disposed,
      requestComposerFocus: () => requestComposerFocus(focusGuard.captureToken()),
      baseTransport: host.domainTransport,
      i18nCatalog: action.i18nCatalog,
    });
    activeCommandContexts.add(managed);
    managed.context.onDispose(() => {
      activeCommandContexts.delete(managed);
    });
    props.slotObserver?.onSlotContextCreated?.(managed.context, managed);
    props.slotObserver?.onCommandActionInvoked?.(action.id, managed.context);
    await action.run(managed.context);
    return true;
  };

  const commandActionShortcutHandlers = new Map<string, () => void>();
  const unbindCommandShortcuts: Array<() => void> = [];
  for (const action of resolvedPluginSlots.commandActions) {
    if (!action.shortcut) continue;
    const normalized = action.shortcut.trim().toLowerCase();
    const trigger = () => {
      void invokePluginCommandAction(action, true);
    };
    commandActionShortcutHandlers.set(normalized, trigger);
    try {
      unbindCommandShortcuts.push(
        keymap.bind(action.shortcut.trim(), trigger, { when: "always" }),
      );
    } catch {
      // Headless environment without root keymap falls back to slotObserver.dispatchShortcut.
    }
  }

  const dispatchAnyPluginShortcut = (shortcut: string): boolean => {
    const normalized = shortcut.trim().toLowerCase();
    let handled = false;
    for (const handle of [...pluginTabContexts.values()]) {
      if (handle.dispatchShortcut(normalized)) handled = true;
    }
    if (activeSettingsSlotContext?.dispatchShortcut(normalized)) {
      handled = true;
    }
    for (const handle of [...activeCommandContexts]) {
      if (handle.dispatchShortcut(normalized)) handled = true;
    }
    const cmdTrigger = commandActionShortcutHandlers.get(normalized);
    if (cmdTrigger) {
      if (
        !focusGuard.isComposing() &&
        focusGuard.canDispatchAction("create", focusGuard.getWindowGeneration()).allowed
      ) {
        cmdTrigger();
        handled = true;
      }
    }
    return handled;
  };

  const combinedPaletteActions = () => [
    ...actions,
    ...resolvedPluginSlots.commandActions
      .filter((action) => canRunPluginSlot(action))
      .map((action) => ({
        get label() {
          return action.label();
        },
        shortcut: action.shortcut ?? "",
        onSelect: () => {
          void invokePluginCommandAction(action, false);
        },
      })),
  ];

  const createSettingsPluginSlotContext = (
    section: ResolvedSettingsSectionSlot,
  ): ManagedSlotContext => {
    disposeSettingsPluginContext();
    const pid = active()?.projectId ?? null;
    const svcGen = currentSlotServiceGeneration(pid);
    const mySettingsEpoch = ++pluginSettingsEpoch;
    const baseNav = navEpoch;
    const managed = createScopedSlotContext({
      featureId: section.featureId,
      slotKind: "SettingsSection",
      slotId: section.id,
      projectId: pid,
      navigationEpoch: baseNav + mySettingsEpoch,
      serviceGeneration: svcGen,
      focusGuard,
      getCurrentProjectId: () => active()?.projectId ?? null,
      getCurrentNavigationEpoch: () =>
        nativeSettingsOpen() && pluginSettingsEpoch === mySettingsEpoch
          ? baseNav + mySettingsEpoch
          : baseNav + mySettingsEpoch + 1,
      getCurrentServiceGeneration: (p) => currentSlotServiceGeneration(p),
      isShellDisposed: () => disposed,
      requestComposerFocus: () => requestComposerFocus(focusGuard.captureToken()),
      baseTransport: host.domainTransport,
      i18nCatalog: section.i18nCatalog,
    });
    activeSettingsSlotContext = managed;
    props.slotObserver?.onSlotContextCreated?.(managed.context, managed);
    return managed;
  };

  let prevCommandScopeSignature = "";
  effect(() => {
    const pid = currentSlotProjectId();
    const gen = currentSlotServiceGeneration(pid);
    const threadKey = active() ? keyOf(active()!) : "";
    const sig = JSON.stringify([threadKey, pid, gen, surfaceOwner()]);
    if (prevCommandScopeSignature && prevCommandScopeSignature !== sig) {
      untracked(() => {
        disposeCommandContexts();
        if (activeSettingsSlotContext) {
          disposeSettingsPluginContext();
        }
      });
    }
    prevCommandScopeSignature = sig;
  });

  effect(() => {
    if (!nativeSettingsOpen()) {
      untracked(() => {
        if (activeSettingsSlotContext) disposeSettingsPluginContext();
      });
    }
  });

  const pluginPaneScopeKey = computed(() => {
    const base = paneScopeKey();
    if (!base) return "";
    const pid = active()?.projectId ?? null;
    const gen = currentSlotServiceGeneration(pid);
    return JSON.stringify([base, pid, gen]);
  });
  const retainedPluginOwner = signal("");

  const resetMountedTabs = () => {
    mountedFiles.set(false);
    mountedChanges.set(false);
    mountedSide.set(false);
    mountedSwarm.set(false);
  };
  const resetMountedPluginTabs = () => {
    disposePluginTabContexts();
    mountedPluginTabs.set(new Set());
  };
  const markTabMounted = (mode: RightWorkbenchMode) => {
    if (mode === "files") mountedFiles.set(true);
    else if (mode === "changes") mountedChanges.set(true);
    else if (mode === "side") mountedSide.set(true);
    else if (mode === "swarm") mountedSwarm.set(true);
    else if (mode.startsWith("plugin:")) {
      const currentSet = mountedPluginTabs();
      if (!currentSet.has(mode)) {
        const next = new Set(currentSet);
        next.add(mode);
        mountedPluginTabs.set(next);
      }
    }
  };
  effect(() => {
    const scope = paneScopeKey();
    const pluginScope = pluginPaneScopeKey();
    const mode = inspectorMode();
    untracked(() => {
      batch(() => {
        if (retainedOwner() !== scope) {
          retainedOwner.set(scope);
          resetMountedTabs();
        }
        if (retainedPluginOwner() !== pluginScope) {
          retainedPluginOwner.set(pluginScope);
          resetMountedPluginTabs();
        }
        if (scope) {
          markTabMounted(mode);
        }
      });
    });
  });

  props.slotObserver?.onSlotControlsReady?.({
    openRightPaneTab: (slotKey) => {
      inspectorMode.set(slotKey);
      inspectorOpen.set(true);
    },
    closeWorkbench: () => closeWorkbenchWithFocusReturn(),
    openSettingsSection: (slotKey) => openNativeSettingsWindow(slotKey),
    closeSettings: () => closeNativeSettings(true),
    invokeCommandAction: async (actionId) => {
      const found = resolvedPluginSlots.commandActions.find((a) => a.id === actionId);
      if (!found) return false;
      return invokePluginCommandAction(found, false);
    },
    dispatchShortcut: (shortcut) => dispatchAnyPluginShortcut(shortcut),
    setComposerComposing: (composing) => focusGuard.setComposing(composing, "composer"),
    selectThread: (target) => select(target),
    openPalette: () => openSearchPalette(),
  });

  const swarmPatchVisible = () => swarmVisible() && swarm.wide();
  const inspectorVisible = () =>
    inspectorOpen() &&
    surfaceOwner() === "chat" &&
    !draftTarget() &&
    (!swarmVisible() || swarmAvailable());
  const inspectorMeasuredWidth = signal<number | undefined>(undefined);
  const inspectorPreferredWidth = signal<number | null>(null);
  effect(() => {
    inspectorExpanded();
    swarmPatchVisible();
    inspectorVisible();
    untracked(() => inspectorMeasuredWidth.set(undefined));
  });
  const noticeRightOffset = () => {
    if (!inspectorVisible()) return tokens.spacing.lg;
    const width =
      inspectorMeasuredWidth() ?? Math.min(inspectorDefaultWidth(), inspectorMaxWidth());
    return width + tokens.spacing.lg;
  };
  const inspectorDefaultWidth = () =>
    computeRightWorkbenchDefaultWidth({
      mode: inspectorMode(),
      expanded: inspectorExpanded(),
      windowWidth: windowState()?.contentBounds.size.width ?? 1120,
      swarmWide: swarmPatchVisible(),
      demo: props.demo,
      preferredWidth: inspectorPreferredWidth(),
    });

  const sidebarFitsWithInspector = () =>
    canFitSidebarWithInspector({
      windowWidth: windowState()?.contentBounds.size.width ?? 1120,
      sidebarWidth: sidebarWidth(),
      inspectorWidth: inspectorDefaultWidth(),
      demo: props.demo,
    });

  const sidebarVisible = () => {
    if (sidebarCollapsed()) return false;
    if (!inspectorVisible()) return true;
    return sidebarFitsWithInspector();
  };

  const renderedSidebarWidth = () =>
    computeEffectiveSidebarWidth({
      windowWidth: windowState()?.contentBounds.size.width ?? 1120,
      preferredWidth: sidebarWidth(),
      inspectorOpen: inspectorVisible(),
      demo: props.demo,
    });

  const inspectorMaxWidth = () =>
    !inspectorVisible()
      ? RIGHT_WORKBENCH_WIDTHS.max
      : computeRightWorkbenchMaxWidth({
          windowWidth: windowState()?.contentBounds.size.width ?? 1120,
          sidebarWidth: renderedSidebarWidth(),
          sidebarVisible: sidebarVisible(),
        });

  const overviewAvailable = () => !props.demo && threadVisible() && !startupVisible();

  const overviewPresentation = () =>
    overviewAvailable()
      ? resolveOverviewPresentation({ overviewOpen: overviewOpen() })
      : "closed";

  const toggleOverview = () => {
    if (!overviewAvailable() || focusGuard.isComposing()) return;
    const next = toggleOverviewState({ overviewOpen: overviewOpen() });
    overviewOpen.set(next.overviewOpen);
    if (next.overviewOpen) {
      overviewReviewRefreshSeq.set(untracked(overviewReviewRefreshSeq) + 1);
    }
  };
  const dismissOverviewPopover = (restoreFocus = false) => {
    const next = dismissOverviewState({ overviewOpen: overviewOpen() });
    if (next.overviewOpen !== overviewOpen()) {
      overviewOpen.set(next.overviewOpen);
    }
    if (restoreFocus && !focusGuard.isComposing()) {
      const currentResponder = focusGuard.getFirstResponder();
      if (currentResponder !== "find" && currentResponder !== "palette") {
        requestComposerFocus(focusGuard.captureToken());
      }
    }
  };
  const openOverviewTool = (mode: RightWorkbenchMode) => {
    overviewOpen.set(false);
    selectWorkbenchMode(mode);
  };

  const terminalDisabled = () =>
    !threadVisible() ||
    host.authority?.()?.capabilities.canTerminal === false ||
    missing().includes("Terminal");

  const openTerminal = () => {
    if (terminalDisabled()) {
      return;
    }
    overviewOpen.set(false);
    if (!focusGuard.isComposing()) {
      const current = focusGuard.getFirstResponder();
      if (current !== "palette" && current !== "find") {
        focusGuard.setFirstResponder("other");
      }
    }
    batch(() => {
      terminalMounted.set(true);
      inspectorMode.set("terminal");
      inspectorOpen.set(true);
      terminalFocusRequest.set(untracked(terminalFocusRequest) + 1);
    });
  };
  const closeTerminalCompletely = () => {
    const wasOnTerminal = inspectorOpen() && inspectorMode() === "terminal";
    batch(() => {
      terminalMounted.set(false);
      terminalSummary.set({ tabCount: 0, runningCount: 0 });
      if (wasOnTerminal) {
        markSwarmHandled();
        inspectorOpen.set(false);
        inspectorExpanded.set(false);
        rightPanePinned.set(false);
      }
    });
    const currentResponder = focusGuard.getFirstResponder();
    if (!focusGuard.isComposing() && currentResponder !== "find" && currentResponder !== "palette") {
      requestComposerFocus(focusGuard.captureToken());
    }
  };

  effect(() => {
    if (
      inspectorOpen() &&
      inspectorMode() === "terminal" &&
      threadVisible() &&
      active() &&
      !draftTarget() &&
      host.authority?.() &&
      !terminalDisabled()
    ) {
      untracked(() => {
        if (!terminalMounted()) {
          terminalMounted.set(true);
        }
      });
    }
  });

  const overviewLayer = useLayerEntry({
    id: "overview-popover",
    kind: "sheet",
    open: () => overviewPresentation() === "popover",
    dismissible: () => !focusGuard.isComposing(),
    onDismiss: (reason) => {
      dismissOverviewPopover(reason === "escape-key");
    },
  });

  const unbindOverviewShortcuts: Array<() => void> = [];
  if (!props.demo) {
    try {
      unbindOverviewShortcuts.push(
        keymap.bind(
          "mod+alt+o",
          () => {
            if (disposed || !threadVisible() || startupVisible() || focusGuard.isComposing()) return;
            if (!focusGuard.canDispatchAction("search", focusGuard.getWindowGeneration()).allowed) {
              return;
            }
            toggleOverview();
          },
          { when: "always" },
        ),
        keymap.bind(
          "mod+shift+b",
          () => {
            if (disposed || !threadVisible() || startupVisible() || focusGuard.isComposing()) return;
            if (!focusGuard.canDispatchAction("search", focusGuard.getWindowGeneration()).allowed) {
              return;
            }
            toggleWorkbench();
          },
          { when: "always" },
        ),
        keymap.bind(
          "mod+j",
          () => {
            if (disposed || !threadVisible() || startupVisible() || focusGuard.isComposing()) return;
            if (!focusGuard.canDispatchAction("search", focusGuard.getWindowGeneration()).allowed) {
              return;
            }
            openTerminal();
          },
          { when: "always" },
        ),
      );
    } catch {
      // Headless environment without root keymap.
    }
  }
  effect(() => {
    if (props.demo || overviewPresentation() !== "popover") return;
    let stopEscape: (() => void) | undefined;
    try {
      stopEscape = keymap.bind(
        "escape",
        () => {
          if (disposed || focusGuard.isComposing()) return;
          if (layerStack.top()?.id === overviewLayer.id) {
            layerStack.dismissTop("escape-key");
          } else {
            dismissOverviewPopover(true);
          }
        },
        { when: "always" },
      );
    } catch {
      // Headless environment without root keymap.
    }
    cleanup(() => stopEscape?.());
  });

  // Maintain a single live Host schedule subscription per active connection scope (even while Overview is closed)
  // so closed-state attention dots and open Scheduled Tracking rows stay live without polling timers.
  const schedulesProjectId = () => active()?.projectId ??
    (scheduleDomain(host)?.getConnectionState().nativeParent === false ? groups()[0]?.project.projectId : undefined);
  let overviewSchedulesGen = 0;
  effect(() => {
    const phase = connectionPhase();
    const connScope = hostConnectionScope();
    if (props.demo || phase !== "connected" || !connScope || !hasHostSchedules(host)) {
      overviewSchedulesGen++;
      if (untracked(overviewSchedules).length > 0) overviewSchedules.set([]);
      return;
    }
    const domain = scheduleDomain(host);
    const projectId = domain && !domain.getConnectionState().nativeParent ? schedulesProjectId() : undefined;
    const api = host.schedules;
    if (!api && !domain) {
      overviewSchedulesGen++;
      if (untracked(overviewSchedules).length > 0) overviewSchedules.set([]);
      return;
    }
    let activeSubscription = true;
    const scopeGen = ++overviewSchedulesGen;
    const refreshSchedules = async () => {
      const reqGen = ++overviewSchedulesGen;
      try {
        const tasks = domain ? await listSchedules(domain, [], projectId) :
          (await api!.call("schedules.list", {})).tasks;
        if (
          !activeSubscription ||
          disposed ||
          reqGen !== overviewSchedulesGen ||
          untracked(hostConnectionScope) !== connScope ||
          !Array.isArray(tasks)
        ) {
          return;
        }
        const projRefs = untracked(groups).map((g) => ({
          id: g.project.projectId,
          name: g.name,
          projectless: Boolean((g.project as { projectless?: boolean }).projectless),
          scheduling: {
            suppressed: Boolean(g.project.scheduleActivationSuppressed),
          },
        }));
        overviewSchedules.set(tasks.map((row) => "scheduleV2" in row ? row : scheduleRow(row, projRefs)));
      } catch {
        // Keep existing cached list on transient read error within this connection scope.
      }
    };
    let stopWatch: (() => void) | undefined;
    try {
      stopWatch = domain ? watchScheduleDomain(domain, () => void refreshSchedules(),
        () => overviewSchedules.set([]), projectId) : watchSchedules(
        host,
        () => {
          if (activeSubscription && !disposed) void refreshSchedules();
        },
        () => {
          // Transient subscribe failure leaves cached state untouched until reconnect.
        },
      );
    } catch {
      overviewSchedules.set([]);
      return;
    }
    cleanup(() => {
      activeSubscription = false;
      if (overviewSchedulesGen >= scopeGen) overviewSchedulesGen++;
      stopWatch?.();
      overviewSchedules.set([]);
    });
  });

  const overviewReviewScopeKeyFor = (
    target: Target | null,
    project: ShellProjectRow | undefined,
  ): string => {
    const auth = host.authority?.();
    if (!auth || !target || !project || project.projectId !== target.projectId) return "";
    return JSON.stringify([auth.hostId, auth.principal, target.projectId, target.threadId]);
  };
  const currentOverviewReviewScopeKey = () => {
    if (props.demo || connectionPhase() !== "connected" || draftTarget()) return "";
    return overviewReviewScopeKeyFor(active(), workspaceProject());
  };
  let overviewReviewGen = 0;
  effect(() => {
    const scopeKey = currentOverviewReviewScopeKey();
    hostConnectionScope();
    overviewReviewGen++;
    const prev = untracked(overviewWorkspaceReview);
    if (prev && prev.scopeKey !== scopeKey) {
      overviewWorkspaceReview.set(null);
    }
  });
  let overviewReviewWasRunning = false;
  effect(() => {
    const scopeKey = currentOverviewReviewScopeKey();
    const running = Boolean(metrics().streaming || activeRowInfo()?.row.running);
    if (!scopeKey) {
      overviewReviewWasRunning = false;
      return;
    }
    if (overviewReviewWasRunning && !running) {
      overviewReviewRefreshSeq.set(untracked(overviewReviewRefreshSeq) + 1);
    }
    overviewReviewWasRunning = running;
  });
  effect(() => {
    const overviewActive = overviewAvailable();
    const scopeKey = currentOverviewReviewScopeKey();
    const connScope = hostConnectionScope();
    const target = active();
    const project = workspaceProject();
    const readyKey = openedThreadKey();
    const serviceGen = project?.serviceGeneration ?? "";
    void overviewReviewRefreshSeq();
    if (
      props.demo ||
      !overviewActive ||
      !scopeKey ||
      !connScope ||
      !target ||
      !project ||
      project.projectId !== target.projectId ||
      readyKey !== keyOf(target) ||
      !host.request
    ) {
      return;
    }
    const reqGen = ++overviewReviewGen;
    let currentFetch = true;
    void untracked(() => readReview({ host, target, project }, "summary", "unstaged"))
      .then((review) => {
        if (
          !currentFetch ||
          disposed ||
          reqGen !== overviewReviewGen ||
          untracked(currentOverviewReviewScopeKey) !== scopeKey ||
          untracked(hostConnectionScope) !== connScope ||
          (untracked(workspaceProject)?.serviceGeneration ?? "") !== serviceGen
        ) {
          return;
        }
        const stats = summarizeReviewFiles(review.files);
        overviewWorkspaceReview.set({
          scopeKey,
          fileCount: stats.fileCount,
          additions: stats.additions,
          deletions: stats.deletions,
        });
      })
      .catch(() => {
        // Keep existing cached summary for this scope on transient read error.
      });
    cleanup(() => {
      currentFetch = false;
    });
  });

  const overviewWorktree = () =>
    resolveOverviewWorktreeChip(
      workspaceProject(),
      worktreeModel()?.tree()?.branchName ?? swarm.member()?.target.worktreeRef,
    );
  const overviewDiffSummary = (): OverviewDiffSummary => {
    const scopeKey = currentOverviewReviewScopeKey();
    const ws = overviewWorkspaceReview();
    if (ws && scopeKey && ws.scopeKey === scopeKey) {
      return {
        additions: ws.additions,
        deletions: ws.deletions,
        changedFiles: ws.fileCount,
        changedTurns: 0,
      };
    }
    return summarizeOverviewDiff(turns());
  };
  const overviewScheduledSection = () => {
    const target = active();
    const locale = settingsLocale();
    return filterContextualSchedules({
      scheduledTasks: overviewSchedules().map((task) => ({
        id: task.id,
        title: task.title,
        projectId: task.projectId,
        sourceThreadId: task.sourceThreadId,
        boundThreadId: task.threadId,
        paused: task.paused,
        healthState: task.healthState,
        cancelled: task.cancelled,
        deleteRequested: task.deleteRequested,
        completionState: task.completionState,
        progressSeq: task.progressSeq,
        readProgressSeq: task.readProgressSeq,
        cadenceLabel: formatScheduleLabel(task, locale),
        activeRunStatus: task.activeRun?.status ?? null,
      })),
      currentProjectId: target?.projectId ?? null,
      currentThreadId: target?.threadId ?? null,
    });
  };
  const overviewBackgroundSection = (expanded: boolean) => {
    const snap = swarm.current();
    const term = terminalSummary();
    return projectContextualBackgroundTasks({
      swarmState: snap
        ? {
            status: snap.status,
            members: snap.members.map((m) => ({
              memberId: m.memberId,
              role: m.role,
              state: m.state,
            })),
            openAsks: snap.openAsks.map((a) => ({
              askId: a.source === "board_ask" ? a.askId : a.interactionId,
              summary: a.summary,
              targetMemberId: a.source === "board_ask" ? a.targetMemberId : a.memberId,
            })),
          }
        : null,
      turnActive: Boolean(metrics().streaming || activeRowInfo()?.row.running),
      terminalRunningCount: term.runningCount,
      expanded,
    });
  };
  const showOverviewAttentionDot = () =>
    shouldShowOverviewAttentionDot({
      overviewOpen: overviewOpen(),
      overviewPresentation: overviewPresentation(),
      swarmOpenAsks: swarm.current()?.openAsks.length ?? 0,
      swarmRunning: swarmRunning(),
      contextualSchedulesAttention: overviewScheduledSection().attentionCount,
    });

  const activeRowInfo = () => {
    const target = active();
    if (!target) return null;
    for (const g of groups()) {
      if (g.project.projectId !== target.projectId) continue;
      const row = g.rows.find((r) => r.summary.id === target.threadId);
      if (row) return { group: g, row };
    }
    return null;
  };

  const canWorkProjectless = () => {
    const authCaps = host.authority?.()?.capabilities;
    return Boolean(
      host.prepareProjectless &&
        (authCaps?.canChooseProjectlessDirectory ||
          authCaps?.writeMethods?.includes("projectless.command")),
    );
  };
  const isProjectlessEmpty = () =>
    !active() &&
    !draftTarget() &&
    connectionPhase() === "connected" &&
    (groups().length === 0 || !!projectless.allocation()) &&
    canWorkProjectless();

  const startupInputMounted = computed(
    () => !props.demo && startupVisible() && !draftTarget(),
  );

  effect(() => {
    if (startupInputMounted() || !untracked(startupComposing)) return;
    queueMicrotask(() => {
      if (!disposed && !untracked(startupInputMounted)) clearStartupComposing();
    });
  });

  effect(() => {
    if (!startupEditing() || startupComposing() || !isProjectlessEmpty()) return;
    queueMicrotask(() => {
      if (disposed || !startupEditing() || startupComposing() || !isProjectlessEmpty()) return;
      batch(() => {
        projectless.change({ text: startupText() });
        startupText.set("");
        startupEditing.set(false);
      });
    });
  });

  const submitProjectless = async () => {
    const owner = host.connectionIdentity?.();
    const authority = host.authority?.();
    if (projectless.preparing() || !owner || !authority || !host.prepareProjectless || !isProjectlessEmpty()) return;
    const myNav = ++navEpoch;
    const sameHost = () => host.authority?.()?.hostId === authority.hostId && host.authority?.()?.principal === authority.principal;
    const current = () => !disposed && navEpoch === myNav && surfaceOwner() === "chat" && isProjectlessEmpty() && sameHost() &&
      connection === owner.connectionId && generation === owner.generation &&
      host.connectionIdentity?.()?.connectionId === owner.connectionId && host.connectionIdentity?.()?.generation === owner.generation;
    const submitted = projectless.snapshot();
    const allocation = projectless.allocation() ?? {
      requestId: crypto.randomUUID(), hostId: authority.hostId, principal: authority.principal,
    };
    if (allocation.hostId !== authority.hostId || allocation.principal !== authority.principal) {
      projectless.error.set(tr("New conversation unavailable"));
      return;
    }
    projectless.allocation.set(allocation);
    projectless.preparing.set(true);
    projectless.error.set("");
    try {
      if (!allocation.projectId) {
        const prepared = await host.prepareProjectless(allocation.requestId);
        if (disposed || !sameHost() || projectless.allocation() !== allocation || connection !== owner.connectionId) return;
        allocation.projectId = prepared.projectId;
      }
      if (!current()) return;
      const projectId = allocation.projectId;
      const latest = () => groups().find(g => g.project.projectId === projectId);
      if (!host.refreshShell || !host.composerModels || !host.command || !host.composerSend) throw Error("Unavailable");
      await host.refreshShell();
      if (!current()) return;
      let serviceGeneration = latest()?.project.serviceGeneration;
      if (!serviceGeneration) {
        if (!host.activateProject) throw Error("Activation unavailable");
        const result = await host.activateProject(projectId, current);
        if (!current()) return;
        if (result.connectionId !== owner.connectionId) throw Error("Connection changed");
        serviceGeneration = result.serviceGeneration;
      }
      const root = authority.nativeDesktop && host.resolveWorkspace ? await host.resolveWorkspace(projectId) : latest()?.project.workspace;
      if (!current()) return;
      if (!root || !serviceGeneration || latest()?.project.serviceGeneration !== serviceGeneration) throw Error("Workspace unavailable");
      const project = { projectId, serviceGeneration, alias: latest()?.project.alias };
      const catalog = await loadCatalog(host, project);
      if (!current()) return;
      const group = latest();
      const caps = host.authority?.()?.capabilities;
      if (!group || group.project.serviceGeneration !== serviceGeneration || getLiveServiceGeneration(projectId) !== serviceGeneration ||
          !caps?.canCreate || !caps.canSend || catalog.projectId !== projectId || catalog.serviceGeneration !== serviceGeneration)
        throw Error("Project changed");
      // 前置检查失败仍归无项目草稿。首发一经登记即由普通草稿控制器跨重挂载核对原回执。
      creationParams(submitted.draft, catalog);
      const ctrl = new DraftComposer(host, project, root);
      if (ctrl.phase !== "editing" || ctrl.submissions.pending) {
        ctrl.dispose();
        throw Error("Draft unavailable");
      }
      ctrl.change(submitted.draft);
      const completion = ctrl.submit(catalog, { preserveText: true, swarm }).then(result => !!result, () => false).finally(() => ctrl.dispose());
      if (!ctrl.submissions.pending) throw Error("Submission unavailable");
      const remainder = projectless.remainder(submitted);
      batch(() => {
        enterDraft({ project, name: group.name, sourceRoot: root, navEpoch: myNav,
          initialSubmission: { catalog, completion, remainder } });
        projectless.reset();
      });
    } catch {
      if (current()) projectless.error.set(tr("Could not prepare the workspace. Try again."));
    } finally {
      if (!disposed) projectless.preparing.set(false);
    }
  };

  const renderEmptyWorkspace = () => {
    const phase = connectionPhase();
    const scheme = colorScheme();
    const palette = surfacePalette(scheme);
    if (phase === "offline") {
      return (
        <View
          testID="workspace.offline"
          style={{
            flex: 1,
            alignItems: "center",
            justifyContent: "center",
            padding: tokens.spacing.xl,
          }}
        >
          <View style={{ width: "100%", maxWidth: 420, gap: tokens.spacing.md }}>
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <Icon icon={WifiOff} size={20} class={iconClassFor(scheme, "muted")} />
                </EmptyMedia>
                <EmptyTitle>{tr("AReaL background service is offline")}</EmptyTitle>
                <EmptyDescription>
                  {tr("Unable to reach the local AReaL service right now. Your conversations and unsent drafts are safely preserved on disk. Reconnect to resume.")}</EmptyDescription>
              </EmptyHeader>
              <EmptyContent>
                <View style={{ flexDirection: "row", justifyContent: "center" }}>
                  <Button
                    variant="default"
                    size="md"
                    testID="connection.reconnect"
                    onPress={reconnect}
                  >
                    {tr("Reconnect")}</Button>
                </View>
              </EmptyContent>
            </Empty>
            {rawError() ? (
              <View style={{ width: "100%", maxWidth: 340, alignSelf: "center" }}>
                <Accordion
                  value={detailsOpen()}
                  onChange={(e) => detailsOpen.set(e.value)}
                >
                  <AccordionItem value="details">
                    <AccordionTrigger
                      testID="connection.details.toggle"
                      labelStyle={{ fontSize: tokens.typography.meta, color: palette.muted }}
                    >
                      {tr("Technical details")}</AccordionTrigger>
                    <AccordionPanel>
                      <Text style={{ fontSize: tokens.typography.meta, color: palette.muted }}>
                        {statusText(rawError())}
                      </Text>
                    </AccordionPanel>
                  </AccordionItem>
                </Accordion>
              </View>
            ) : null}
          </View>
        </View>
      );
    }
    const primaryProject = groups()[0]?.name;
    const hasAnyProject = groups().length > 0;
    if (isProjectlessEmpty()) {
      return (
        <ProjectlessEmptyComposer
          host={host}
          canAddProject={canAddProject()}
          busy={!!busy()}
          onAddProject={() => void addProject()}
          onOpenModelsSettings={() => void openNativeSettingsWindow("models")}
          state={projectless}
          pickUploads={props.pickUploads}
          onSubmit={submitProjectless}
        />
      );
    }
    return (
      <View
        testID="workspace.empty"
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          padding: tokens.spacing.xl,
        }}
      >
        <View style={{ width: "100%", maxWidth: 420 }}>
          <Empty>
            <EmptyHeader>
              <Text style={{ fontSize: 26, fontWeight: "500", color: palette.text, textAlign: "center" }}>
                {primaryProject ? tr("What should we build in {0}?", primaryProject) : tr("What would you like to build?")}
              </Text>
            </EmptyHeader>
            <EmptyContent>
              <View style={{ flexDirection: "row", justifyContent: "center", gap: tokens.spacing.sm }}>
                {hasAnyProject ? (
                  <Button
                    variant="default"
                    size="md"
                    testID="empty.newConversation"
                    disabled={!!busy()}
                    onPress={newConversation}
                  >
                    {tr("New conversation")}
                  </Button>
                ) : (
                  <Button
                    variant="default"
                    size="md"
                    testID="empty.addProject"
                    disabled={!canAddProject() || !!busy()}
                    onPress={() => void addProject()}
                  >
                    {tr("Open project")}
                  </Button>
                )}
              </View>
            </EmptyContent>
          </Empty>
        </View>
      </View>
    );
  };

  const panelGroup = (
    <ResizablePanelGroup
      handleAccessibilityLabel={tr("Resize panel")}
      axis="horizontal"
      handleStyle={{
        backgroundColor: props.demo
          ? surfacePalette(colorScheme()).borderStrong
          : surfacePalette(colorScheme()).border,
        width: 1,
      }}
      style={{
        flex: 1,
        backgroundColor: surfacePalette(colorScheme()).bg,
      }}
    >
      <ResizablePanel
        fixed
        testID="sidebar.root"
        role="navigation"
        accessibilityLabel={tr("Conversations")}
        macos={{ backdrop: SIDEBAR_BACKDROP }}
        visible={sidebarVisible()}
        size={renderedSidebarWidth()}
        minSize={props.demo ? MIN_SIDEBAR_WIDTH : BREAKPOINTS.prodMinSidebarWidth}
        maxSize={Math.max(
          props.demo ? MIN_SIDEBAR_WIDTH : BREAKPOINTS.prodMinSidebarWidth,
          Math.min(
            MAX_SIDEBAR_WIDTH,
            (windowState()?.contentBounds.size.width ?? 1120) -
              (inspectorVisible() && !props.demo
                ? RIGHT_WORKBENCH_WIDTHS.min + RIGHT_WORKBENCH_WIDTHS.minChat
                : BREAKPOINTS.minMainWidth),
          ),
        )}
        onResize={(event) => {
          const next = clampSidebarWidth(event.size);
          // 仅当不是受三栏弹性上限被动夹紧时更新用户偏好宽度，保留关闭右侧栏或拉宽窗口后的自动恢复。
          if (inspectorVisible() && !props.demo && next === renderedSidebarWidth() && sidebarWidth() > next) {
            return;
          }
          sidebarWidth.set(next);
        }}
        style={
          props.demo
            ? {
                padding: tokens.spacing.md,
                gap: tokens.spacing.sm,
                backgroundColor: sidebarSurfaceTint(colorScheme(), windowState()?.focused ?? true),
              }
            : {
                padding: 0,
                backgroundColor: colorScheme() === "light" ? surfacePalette("light").sidebarPanel : sidebarSurfaceTint(colorScheme(), windowState()?.focused ?? true),
              }
        }
      >
        {props.demo && (
          <Text
            style={{
              fontSize: tokens.typography.title,
              fontWeight: "700",
              color: surfacePalette(colorScheme()).text,
            }}
          >
            AReaL Demo
          </Text>
        )}
        {props.demo && <StatusPill label={tr("Sidebar: {0}px", sidebarWidth())} />}
        {props.slots?.sidebar ? (
          () => props.slots!.sidebar!(slotProps())
        ) : (
          <Sidebar
            demo={props.demo}
            groups={groups()}
            active={draftTarget() ? null : active()}
            select={select}
            actions={combinedPaletteActions()}
            onSearch={openSearchPalette}
            newConversation={newConversation}
            onNewProjectConversation={openProjectDraft}
            onAddProject={props.demo ? undefined : () => void addProject()}
            canAddProject={canAddProject()}
            open={palette()}
            close={() => {
              palette.set(false);
              focusGuard.setFirstResponder("other");
              if (preOverlayToken) {
                const token = preOverlayToken;
                preOverlayToken = undefined;
                requestComposerFocus(token);
              }
            }}
            busy={busy()}
            manage={
              projects().length > 0 &&
              !!host.command &&
              !!host.authority?.()?.capabilities.canManage
            }
            onCollapseSidebar={
              props.demo
                ? undefined
                : () => {
                    overviewOpen.set(false);
                    sidebarCollapsed.set(true);
                  }
            }
            onOpenPlugins={props.demo ? undefined : () => void openNativeSettingsWindow("plugins")}
            canGoBack={props.demo ? undefined : canGoBack}
            canGoForward={props.demo ? undefined : canGoForward}
            onGoBack={props.demo ? undefined : () => navigateHistoryDelta(-1)}
            onGoForward={props.demo ? undefined : () => navigateHistoryDelta(1)}
            onOpenSurface={props.demo ? undefined : (kind) => void openSurface(kind)}
            activeSurface={surfaceOwner()}
            managementUnavailable={managementUnavailable()}
            tasksUnavailable={tasksUnavailable()}
            unreadSchedules={() => projectAutomations(overviewSchedules()).unread}
            change={(change) => {
              const group = groups().find(
                (g) => g.project.projectId === change.row.target.projectId,
              );
              if (group) void mutations.run(group, change);
            }}
          />
        )}
        {() =>
          !manageUnavailable() &&
          diagnostic()?.diagnostic ? (
            <RestartNotice
              demo={!!props.demo}
              message={hostDiagnosticText(diagnostic())}
              upgrade={diagnostic()?.hostRestartRequired}
              owner={diagnostic()?.hostOwner}
              detail={restartDetail()}
              projectName={groups().find(g => g.project.projectId === restartDetail()?.projectId)?.name}
              busy={restartingHost()}
              retry={(restartDetail() || diagnostic()?.hostRestartRequired) && host.authority?.()?.capabilities.canRestartHostWhenIdle && host.restartHostWhenIdle
                ? () => void restartHostWhenIdle() : undefined}
            />
          ) : null
        }
        {props.demo ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: tokens.spacing.xs }}>
            <SurfaceButton
              label={
                inspectorOpen() && !browserOpen() && !sideOpen()
                  ? tr("Hide Inspector")
                  : tr("Show Inspector")
              }
              active={inspectorOpen() && !browserOpen() && !sideOpen()}
              onPress={() => {
                if (inspectorOpen() && inspectorMode() === "changes") {
                  inspectorOpen.set(false);
                } else {
                  inspectorMode.set("changes");
                  inspectorOpen.set(true);
                }
              }}
            />
            <SurfaceButton
              label={colorScheme() === "dark" ? tr("Light Theme") : tr("Dark Theme")}
              onPress={toggleTheme}
            />
            <SurfaceButton label={tr("Narrow")} onPress={() => adjustSidebar(-24)} />
            <SurfaceButton testID="sidebar.resize" label={tr("Widen")} onPress={() => adjustSidebar(24)} />
            <SurfaceButton
              label={fpsOverlay() ? tr("Hide FPS Pill") : tr("FPS Overlay")}
              onPress={toggleFpsOverlay}
            />
          </View>
        ) : (
          <View
            testID="sidebar.footer"
            class="shrink-0 px-2 pb-2.5"
          >
            <View class="h-px mx-1 mb-2 bg-border" />
            <BaseButton
              testID="surface.settings"
              accessibilityLabel={tr("Settings")}
              onPress={() => void openSurface("settings")}
              class={`flex-row items-center gap-2 h-8 rounded-(--radius-nav) px-2.5 hover:bg-nav-hover ${SUBTLE_COLOR_TRANSITION}`}
              classList={{ "opacity-65": settingsSurfaceUnavailable() }}
            >
              <Icon icon={Settings} size={15} class={iconClassFor(colorScheme(), "muted")} />
              <Text class="flex-1 text-[13px] text-foreground truncate">
                {tr("Settings")}
              </Text>
            </BaseButton>
          </View>
        )}
      </ResizablePanel>

      <ResizablePanel class="flex-1 relative">
        {() => {
          const trace = nativeTrace();
          if (trace) {
            return <NativeTrajectoryWorkspace host={host} projectId={trace.projectId} threadId={trace.threadId}
              sidebarHidden={!sidebarVisible()} onExpandSidebar={() => sidebarCollapsed.set(false)}
              onClose={() => leaveWorkspaceSlot()} />;
          }
          if (nativeTasksActive()) {
            return (
              <ScheduledTasksWorkspace
                currentProjectId={schedulesProjectId()}
                host={host}
                initial={
                  selectedTaskIdForSurface()
                    ? { selectedTaskId: selectedTaskIdForSurface() }
                    : undefined
                }
                onRestartHostWhenIdle={host.authority?.()?.capabilities.canRestartHostWhenIdle && host.restartHostWhenIdle
                  ? () => void restartHostWhenIdle() : undefined}
                projects={groups().map((g) => ({
                  projectId: g.project.projectId,
                  alias: g.project.alias,
                  name: g.name,
                  projectless: Boolean(
                    (g.project as { projectless?: boolean }).projectless,
                  ),
                  scheduleActivationSuppressed: Boolean(
                    (g.project as { scheduleActivationSuppressed?: boolean })
                      .scheduleActivationSuppressed,
                  ),
                }))}
                locale={settingsLocale()}
                chrome={{
                  sidebarVisible: sidebarVisible(),
                  headerPaddingLeft: workspaceHeaderPaddingLeft({
                    sidebarVisible: sidebarVisible(),
                    windowMode: windowState()?.mode,
                    titleBarLeftInset: titleBar()?.left,
                  }),
                  onExpandSidebar: () => {
                    sidebarCollapsed.set(false);
                    if (inspectorVisible() && !sidebarFitsWithInspector()) {
                      inspectorOpen.set(false);
                    }
                  },
                  onBackToChat: () => leaveWorkspaceSlot(),
                  onPickFolder:
                    props.pickProjectlessDirectory ??
                    (() => FileDialog.openFolder({ title: tr("Choose Task Folder") })),
                }}
                navigation={{
                  allocateNavEpoch: () => {
                    cancelPendingCoreJump();
                    return ++navEpoch;
                  },
                  getCurrentNavEpoch: () => navEpoch,
                  getLiveServiceGeneration,
                  openResolvedThread: openResolvedThreadFromNativeTasks,
                }}
              />
            );
          }
          return (
            <View style={{ flex: 1 }}>
              {!props.demo ? (
                <TitleBar
                  testID="workspace.titlebar"
            style={{
              height: TITLE_BAR_HEIGHT,
              borderBottomWidth: active() || draftTarget() ? 1 : 0,
              borderColor: surfacePalette(colorScheme()).border,
              backgroundColor: surfacePalette(colorScheme()).bg,
              paddingLeft: workspaceHeaderPaddingLeft({
                nativeTitleBar: true,
                sidebarVisible: sidebarVisible(),
                windowMode: windowState()?.mode,
                titleBarLeftInset: titleBar()?.left,
              }),
              paddingRight: 12,
              alignItems: "center",
              gap: 8,
            }}
          >
            <View
              style={{
                flex: 1,
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                minWidth: 0,
              }}
            >
              {() =>
                !sidebarVisible() ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    iconOnly
                    testID="sidebar.expand"
                    accessibilityLabel={tr("Show sidebar")}
                    tooltip={<Tooltip>{tr("Show sidebar")}</Tooltip>}
                    onPress={() => {
                      overviewOpen.set(false);
                      sidebarCollapsed.set(false);
                      if (inspectorVisible() && !sidebarFitsWithInspector()) {
                        inspectorOpen.set(false);
                      }
                    }}
                  >
                    <Icon icon={PanelLeft} size={15} class={iconClassFor(colorScheme(), "muted")} />
                  </Button>
                ) : null
              }
              {() => {
                const target = active();
                if (!target) return null;
                const info = activeRowInfo();
                const member = !draftTarget() ? swarm.member(target) : undefined;
                const projectGroup =
                  info?.group ??
                  (member
                    ? groups().find((g) => g.project.projectId === member.target.logicalProjectId)
                    : undefined);
                const isCloud = Boolean(projectGroup?.project.alias);
                const title = draftTarget()
                  ? tr("New conversation")
                  : info?.row.title?.trim() || member?.memberId || tr("New conversation");
                return (
                  <View
                    style={{
                      flex: 1,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 6,
                      minWidth: 0,
                    }}
                  >
                    <Icon
                      icon={isCloud ? Cloud : Folder}
                      size={15}
                      class={iconClassFor(colorScheme(), "muted")}
                    />
                    {!(swarmVisible() && swarm.wide()) && (draftTarget()?.name || projectGroup?.name) ? (
                      <Text testID="workspace.project" style={{fontSize: 13, color: surfacePalette(colorScheme()).muted, maxWidth: 150, numberOfLines: 1, textOverflow: "ellipsis"}}>
                        {draftTarget()?.name ?? projectGroup?.name} /
                      </Text>
                    ) : null}
                    <Text
                      testID="workspace.title"
                      style={{
                        flex: 1,
                        fontSize: 14,
                        fontWeight: "500",
                        color: surfacePalette(colorScheme()).text,
                        numberOfLines: 1,
                        textOverflow: "ellipsis",
                      }}
                    >
                      {title}
                    </Text>
                  </View>
                );
              }}
            </View>
            <View
              testID="workspace.toolbar"
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 2,
              }}
            >
              {() =>
                overviewAvailable() ? (
                  <OverviewTitlebarTrigger
                    open={() => overviewPresentation() === "popover"}
                    showAttentionDot={showOverviewAttentionDot}
                    onToggle={toggleOverview}
                    anchorRef={(node) => overviewAnchorRef.set(node)}
                  />
                ) : null
              }
              {() =>
                !isProjectlessEmpty() ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    iconOnly
                    class="w-7 h-7"
                    testID="workbench.toggle"
                    accessibilityLabel={tr("Workbench")}
                    tooltip={<Tooltip>{`${tr("Workbench")} (⌘⇧B)`}</Tooltip>}
                    selected={inspectorVisible()}
                    disabled={!threadVisible()}
                    onPress={toggleWorkbench}
                  >
                    <Icon
                      icon={PanelRight}
                      size={16}
                      class={iconClassFor(colorScheme(), inspectorVisible() ? "default" : "muted")}
                    />
                  </Button>
                ) : null
              }
              <DropdownMenu
                placement="bottom"
                align="end"
                contentStyle={{
                  backgroundColor: surfacePalette(colorScheme()).surfaceElevated,
                  borderColor: surfacePalette(colorScheme()).borderStrong,
                  borderWidth: 1,
                }}
                trigger={
                  <Button
                    variant="ghost"
                    size="sm"
                    iconOnly
                    class="w-7 h-7"
                    testID="workspace.more"
                    accessibilityLabel={tr("More options")}
                    tooltip={<Tooltip>{tr("More")}</Tooltip>}
                  >
                    <Icon
                      icon={MoreHorizontal}
                      size={15}
                      class={iconClassFor(colorScheme(), "muted")}
                    />
                  </Button>
                }
              >
                <DropdownMenuItem
                  testID="surface.trajectory"
                  disabled={!active()}
                  labelStyle={{ color: surfacePalette(colorScheme()).text }}
                  onSelect={() => void openSurface("trajectory")}
                >
                  {tr("View Trajectory")}</DropdownMenuItem>
                <DropdownMenuItem
                  testID="workspace.find"
                  disabled={!active()}
                  labelStyle={{ color: surfacePalette(colorScheme()).text }}
                  onSelect={() => {
                    overviewOpen.set(false);
                    preOverlayToken = focusGuard.captureToken();
                    focusGuard.setFirstResponder("find");
                    findOpen.set(true);
                  }}
                >
                  {tr("Find in thread")}<DropdownMenuShortcut>⌘F</DropdownMenuShortcut>
                </DropdownMenuItem>
              </DropdownMenu>
            </View>
          </TitleBar>
        ) : null}
        <View class={props.demo ? "flex-1 relative" : "flex-1 relative flex-col min-h-0"}>
        {() => threadVisible() && swarm.current() ? (
          <SwarmHeader swarm={swarm} expand={swarmVisible() ? undefined : expandSwarm} />
        ) : null}
        <View class="flex-1 min-w-0 min-h-0 relative">
        {/* 固定双槽位（生产态由持久化 Chat 槽在前、启动草稿槽在后；demo 态直出不增包装层以守住布局预算）：
            配合 batch() 原子提交，确保逆序 AX 遍历与首帧交接在任意时序交错下均不会丢失输入框。 */}
        {(() => {
          const renderChatSlot = () => {
          const currentDraft = draftTarget();
          if (currentDraft && !props.demo) {
            activeChatInstanceId = 0;
            openedThreadIdentity = null;
            // 新建回执前可能先收到侧栏快照。引用候选只在打开草稿时取样，避免重挂载中断首发。
            const draftProject = () => projects().find(p => p.projectId === currentDraft.project.projectId);
            const draftGroup = untracked(() => groups()).find(
              (g) => g.project.projectId === currentDraft.project.projectId,
            );
            return (
              <DraftComposerView
                swarm={swarm}
                host={host}
                healthyConnection={() => connectionPhase() === "connected" ? connection : undefined}
                project={currentDraft.project}
                currentGeneration={() => draftProject() ? getLiveServiceGeneration(currentDraft.project.projectId) : null}
                projectName={currentDraft.name}
                sourceRoot={currentDraft.sourceRoot}
                initialWorktreeOpen={!!currentDraft.project.continuedFrom}
                initialText={currentDraft.initialText}
                initialSubmission={currentDraft.initialSubmission}
                initialSkillBinding={currentDraft.initialSkillBinding}
                projectThreads={ordered(draftGroup?.rows ?? [], false, "updated_at").map((row) => ({
                  threadId: row.summary.id,
                  title: row.title,
                }))}
                projectCatalogRevision={() => draftProject()?.modelCatalogRevision}
                modelsCatalogRevision={() => modelsCatalogRevision()}
                onOpenModelsSettings={() => void openNativeSettingsWindow("models")}
                onOpenWorktreeSettings={() => void openNativeSettingsWindow("worktree")}
                onCancel={() => draftTarget.set(null)}
                onCreated={async (created, preservedDraft, isCurrent, revealSwarm) => {
                  if (disposed) return false;
                  const remainder = currentDraft.initialSubmission?.remainder;
                  if (remainder) {
                    const draft = typeof preservedDraft === "string" ? { text: preservedDraft } : preservedDraft;
                    preservedDraft = { ...draft, text: (draft?.text ?? "") + remainder };
                  }
                  if (preservedDraft) await receiveCreatedDraft(threadStore, created, preservedDraft);
                  if (!isCurrent()) return false;
                  if (disposed || draftTarget() !== currentDraft) return true;
                  if (navEpoch === currentDraft.navEpoch && surfaceOwner() === "chat") {
                    if (revealSwarm) {
                      const launched = swarm.state().snapshot;
                      if (!revealNewSwarm(launched)) expandSwarm();
                    }
                    if (locate(groups(), created)) {
                      // flush 期间仍可输入或入队。旧修订不能卸载编辑器，交给同一次创建重新移交。
                      await select(created, () => {
                        if (isCurrent()) return true;
                        currentDraft.navEpoch = navEpoch;
                        return false;
                      });
                      return isCurrent();
                    } else {
                      const serviceGeneration = getLiveServiceGeneration(created.projectId);
                      if (serviceGeneration) awaitingSummary = { target: created, nav: navEpoch, serviceGeneration };
                      openedThreadIdentity = null;
                      turns.set([]);
                      active.set(created);
                      syncActiveThreadGuard(keyOf(created));
                      draftTarget.set(null);
                      requestComposerFocus();
                      void host.refreshShell?.().catch(error => {
                        if (!disposed && active() === created) notify(String(error));
                      });
                      return true;
                    }
                  }
                  draftTarget.set(null);
                  return true;
                }}
              />
            );
          }
          if (!props.demo && startupVisible()) return null;
          const target = active();
          const _openNonce = chatOpenNonce();
          void _openNonce;
          if (!target) {
            activeChatInstanceId = 0;
            openedThreadIdentity = null;
            return props.demo ? (
              <View style={{ flex: 1, padding: tokens.spacing.lg }}>
                <Text style={{ color: surfacePalette(colorScheme()).muted }}>{statusText(status())}</Text>
                <SurfaceButton label={tr("Reconnect")} onPress={reconnect} />
              </View>
            ) : (
              renderEmptyWorkspace()
            );
          }
          const chatInstanceId = ++nextChatInstanceId;
          activeChatInstanceId = chatInstanceId;
          openedThreadIdentity = null;
          openedThreadKey.set("");
          // 工作台增量只更新候选列表，不能卸载正在激活的历史会话。
          const activeGroup = () => groups().find((g) => g.project.projectId === target.projectId);
          const targetThreadKey = keyOf(target);
          // The list contains only the latest run. Read the selected task for older history jumps.
          const scheduleId = pendingCoreJump?.navEpoch === navEpoch &&
            pendingCoreJump.projectId === target.projectId && pendingCoreJump.threadId === target.threadId
            ? pendingCoreJump.scheduleTaskId : undefined;
          const schedules = hasHostSchedules(host) ? host.schedules : undefined;
          const exactChrome = threadComposerChrome.get(targetThreadKey);
          const fallbackChrome = projectComposerChrome.get(target.projectId) ?? lastComposerChrome;
          const initialComposerChrome: ComposerChromeSnapshot | undefined = exactChrome
            ? exactChrome
            : fallbackChrome
              ? {
                  permission: fallbackChrome.permission,
                  model: fallbackChrome.model,
                  effort: fallbackChrome.effort,
                  tier: fallbackChrome.tier,
                  catalog: fallbackChrome.catalog,
                  usage: { kind: "idle" },
                }
              : undefined;
          return (
            <Chat
              worktreeModel={worktreeModel}
              continueWorktree={() => openProjectDraft(workspaceProject()?.logicalProjectId ?? target.projectId, target.threadId)}
              adapter={chatAdapter(target)}
              onOpenScheduledTask={id => void openNativeTasksView(id)}
              loadScheduledTasks={schedules && !scheduleDomain(host) ? async () => {
                const rows = scheduleId
                  ? [(await schedules.call("schedules.read", { taskId: scheduleId })).task]
                  : (await schedules.call("schedules.list", {})).tasks;
                return rows.filter(row => row.scopeKind === "project" && row.projectId === target.projectId &&
                  (!scheduleId || row.taskId === scheduleId) && row.runs.some(run => run.threadId === target.threadId))
                  .map(row => scheduleRow(row));
              } : undefined}
              initialComposerChrome={initialComposerChrome}
              onComposerChromeChange={(chrome) => {
                threadComposerChrome.set(targetThreadKey, chrome);
                projectComposerChrome.set(target.projectId, chrome);
                lastComposerChrome = chrome;
              }}
              swarm={swarm}
              swarmAvailable={swarmAvailable}
              expandSwarm={expandSwarm}
              onSwarmLaunched={() => {
                revealNewSwarm();
              }}
              coldProject={host.deferred?.() ? {
                logicalProjectId: activeGroup()?.project.logicalProjectId,
                kind: activeGroup()?.project.kind,
                executionReady: activeGroup()?.project.executionReady,
                summary: activeGroup()?.project.summaries?.items?.find((item) => item.id === target.threadId),
              } : undefined}
              host={host}
              projectAlias={activeGroup()?.project.alias}
              workbenchSourceId={chatSource()}
              busyEnter={settingsNavigation()?.settings?.busyEnter === "steer" ? "steer" : "queue"}
              projectThreads={ordered(activeGroup()?.rows ?? [], false, "updated_at").map((row) => ({
                threadId: row.summary.id,
                title: row.title,
              }))}
              modelsCatalogRevision={() => modelsCatalogRevision()}
              onOpenModelsSettings={() => void openNativeSettingsWindow("models")}
              onOpenForkThread={async ({ projectId, threadId, sourceThreadId }) => {
                const serviceGeneration = getLiveServiceGeneration(projectId);
                if (!serviceGeneration || activeChatInstanceId !== chatInstanceId || sourceThreadId !== target.threadId) return false;
                const nav = ++navEpoch;
                const child = { projectId, threadId };
                awaitingSummary = { target: child, nav, serviceGeneration };
                const opened = await openResolvedThreadFromNativeTasks({
                  ...child, serviceGeneration, expectedNavEpoch: nav,
                }).catch(() => false);
                if (!opened && !disposed && navEpoch === nav && active()?.threadId === threadId && active()?.projectId === projectId) {
                  awaitingSummary = undefined;
                  active.set(target);
                  syncActiveThreadGuard(keyOf(target));
                }
                return opened;
              }}
              onOpenSideThread={({ threadId }) => {
                const key = keyOf(target);
                const parent = getSideParentOwner(key);
                const prev = parent.getSelection();
                parent.setSelection({
                  mode: "thread",
                  sideId: threadId,
                });
                if (mountedSide() && (prev?.mode !== "thread" || prev.sideId !== threadId)) {
                  sideMountNonce.update((n) => n + 1);
                }
                inspectorMode.set("side");
                inspectorOpen.set(true);
              }}
              workspaceRoot={activeGroup()?.project.workspace}
              hostMediaLoader={props.hostMediaLoader}
              externalFileOps={threadFileOps(target)}
              onOpenFile={(filePath, line) => {
                filesTarget.set({ path: filePath, line, requestId: ++fileSelection.id });
                inspectorMode.set("files");
                inspectorOpen.set(true);
              }}
              onOpenReview={(turnId, filePath) => {
                fileSelection.id++;
                reviewTarget.set({ turnId, path: filePath, requestId: ++targetRequestSeq });
                inspectorMode.set("changes");
                inspectorOpen.set(true);
              }}
              findOpen={findOpen()}
              findStepSignal={step()}
              onFindOpen={() => {
                preOverlayToken = focusGuard.captureToken();
                focusGuard.setFirstResponder("find");
                findOpen.set(true);
              }}
              onFindClose={() => {
                findOpen.set(false);
                focusGuard.setFirstResponder("other");
                const token = preOverlayToken ?? focusGuard.captureToken();
                preOverlayToken = undefined;
                requestComposerFocus(token);
              }}
              focusComposerSignal={focus()}
              focusComposerRequest={focusRequest()}
              focusGuard={focusGuard}
              onComposingChange={(composing, owner = "composer") =>
                focusGuard.setComposing(composing, owner)
              }
              onFocusAreaChange={(area) => {
                focusGuard.setFirstResponder(area);
                if (area === "composer") {
                  overviewOpen.set(false);
                }
              }}
              onAnchorChange={(anchor) => {
                if (active() === target) anchors.set(keyOf(target), anchor);
              }}
              restoreAnchor={
                anchors.has(keyOf(target))
                  ? { threadId: target.threadId, ...anchors.get(keyOf(target))! }
                  : null
              }
              projectId={target.projectId}
              threadId={target.threadId}
              onComposerObserver={(handle) => {
                if (activeChatInstanceId === chatInstanceId) composerMountGen++;
                if (handle && activeChatInstanceId === chatInstanceId)
                  activeComposer = { instance: chatInstanceId, key: keyOf(target), handle };
                else if (!handle && activeComposer?.instance === chatInstanceId)
                  activeComposer = undefined;
                props.browserObserver?.onComposerReady?.(keyOf(target), handle);
              }}
              onDispose={() => {
                if (openedThreadIdentity?.chatInstanceId === chatInstanceId) {
                  openedThreadIdentity = null;
                }
                if (activeChatInstanceId === chatInstanceId) {
                  openedThreadKey.set("");
                  activeChatInstanceId = 0;
                }
              }}
              onSessionOpened={(res) => {
                if (
                  !disposed &&
                  activeChatInstanceId === chatInstanceId &&
                  surfaceOwner() === "chat"
                ) {
                  openedThreadKey.set(
                    res.ok ? keyOf({ projectId: res.projectId, threadId: res.threadId }) : "",
                  );
                  if (
                    res.ok &&
                    res.serviceGeneration &&
                    res.connectionId &&
                    res.gatewayGeneration
                  ) {
                    openedThreadIdentity = {
                      chatInstanceId,
                      projectId: res.projectId,
                      serviceGeneration: res.serviceGeneration,
                      threadId: res.threadId,
                      connectionId: res.connectionId,
                      gatewayGeneration: res.gatewayGeneration,
                    };
                  } else {
                    openedThreadIdentity = null;
                  }
                }
                if (
                  pendingCoreJump &&
                  !pendingCoreJump.settled &&
                  pendingCoreJump.projectId === res.projectId &&
                  pendingCoreJump.threadId === res.threadId
                ) {
                  const matched =
                    res.ok &&
                    activeChatInstanceId === chatInstanceId &&
                    res.serviceGeneration === pendingCoreJump.serviceGeneration &&
                    navEpoch === pendingCoreJump.navEpoch &&
                    surfaceOwner() === "chat";
                  settleCoreJump(pendingCoreJump, matched);
                }
              }}
              demo={props.demo}
              store={threadStore}
              onBenchmarkMetrics={(next) => metrics.set(next)}
              capabilities={
                props.adapter.authority?.()?.capabilities ?? {
                  canSend: true,
                  canLoadHistory: false,
                  canCheckReceipt: true,
                }
              }
            />
          );
          };
          return props.demo ? (
            <>{() => renderChatSlot()}</>
          ) : (
            <View
              style={
                startupVisible() && !draftTarget()
                  ? { height: 0, overflow: "hidden" }
                  : { flex: 1 }
              }
            >
              {() => renderChatSlot()}
            </View>
          );
        })()}
        {!props.demo ? (
          <View
            style={
              startupVisible() && !draftTarget()
                ? { flex: 1 }
                : { height: 0, overflow: "hidden" }
            }
          >
            {() =>
              startupVisible() && !draftTarget() ? (
                <View testID="workspace.connecting" style={{ flex: 1, justifyContent: "flex-end", alignItems: "center", padding: 20 }}>
                  <View style={{
                    width: "100%", maxWidth: BREAKPOINTS.chatTrackWidth, padding: 12,
                    borderWidth: 1, borderRadius: 20, borderColor: surfacePalette(colorScheme()).border,
                    backgroundColor: surfacePalette(colorScheme()).surface,
                  }}>
                    <Input testID="workspace.startupDraft" role="textbox" multiline submitBehavior="newline"
                      accessibilityLabel={tr("New conversation")} placeholder={tr("Ask anything...")}
                      value={startupText()}
                      onCompositionChange={e => setStartupComposing(e.composing)}
                      onChange={e => {
                        startupText.set(e.value);
                        startupEditing.set(e.value.length > 0 || startupComposing());
                      }}
                      style={{ minHeight: 40, fontSize: tokens.typography.body, color: surfacePalette(colorScheme()).text }} />
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                      <Text style={{ flex: 1, fontSize: tokens.typography.meta, color: surfacePalette(colorScheme()).muted }}>
                        {() => connectionPhase() === "connecting" ? tr("Connecting to AReaL…") :
                          groups().find(g => g.project.projectId === active()?.projectId)?.name ?? groups()[0]?.name ?? ""}
                      </Text>
                      {() => connectionPhase() === "connected" ? (
                        <Button variant="ghost" size="sm" disabled={startupComposing()} onPress={() => {
                          startupText.set("");
                          startupEditing.set(false);
                        }}>{tr("Discard")}</Button>
                      ) : null}
                      <Button testID="workspace.startDraft" size="sm"
                        disabled={connectionPhase() !== "connected" || startupComposing() || !groups().length}
                        onPress={newConversation}>{tr("New conversation")}</Button>
                    </View>
                  </View>
                </View>
              ) : null
            }
          </View>
        ) : null}
        {() => props.slots?.surfaces?.(slotProps()) ?? null}
        {props.demo ? <Notices /> : null}
        {() => {
          if (props.demo || overviewPresentation() !== "popover") return null;
          return (
            <OverviewPanel
              anchor={overviewAnchorRef}
              worktree={overviewWorktree}
              diffSummary={overviewDiffSummary}
              terminalTabCount={() => terminalSummary().tabCount}
              terminalRunningCount={() => terminalSummary().runningCount}
              terminalDisabled={terminalDisabled}
              browserTabCount={() => browserSummary().tabCount}
              browserDisabled={() => !active()?.projectId}
              sideDisabled={() => !active()}
              swarmAvailable={swarmAvailable}
              swarmActiveCount={() =>
                (swarm.current()?.members ?? []).filter(
                  (m) => m.state === "working" || m.state === "starting",
                ).length
              }
              swarmRunning={swarmRunning}
              scheduledSection={overviewScheduledSection}
              backgroundSection={overviewBackgroundSection}
              onOpenChanges={() => openOverviewTool("changes")}
              onOpenFiles={() => openOverviewTool("files")}
              onOpenTerminal={openTerminal}
              onOpenBrowser={() => openOverviewTool("browser")}
              onOpenSide={() => openOverviewTool("side")}
              onOpenSwarm={() => {
                overviewOpen.set(false);
                expandSwarm();
              }}
              onInspectSchedule={(taskId) => {
                overviewOpen.set(false);
                void openNativeTasksView(taskId);
              }}
              onOpenAllSchedules={() => {
                overviewOpen.set(false);
                void openNativeTasksView();
              }}
              onClose={() => {
                if (disposed || focusGuard.isComposing()) return;
                if (layerStack.top()?.id === overviewLayer.id) {
                  layerStack.dismissTop("escape-key");
                } else {
                  dismissOverviewPopover(true);
                }
              }}
              onDismissOverlay={() => dismissOverviewPopover(false)}
            />
          );
        }}
        </View>
        </View>
            </View>
          );
        }}
        {() =>
          nativeSettingsOpen() ? (() => {
            const canRestart = Boolean(
              host.authority?.()?.capabilities.canRestartHostWhenIdle && host.restartHostWhenIdle,
            );
            const readPerms = () => {
              try {
                const parsed = JSON.parse(SessionBridge.checkMacosPermissions()) as {
                  screenAccess?: boolean;
                  accessibility?: boolean;
                };
                return {
                  screenAccess: parsed.screenAccess === true,
                  accessibility: parsed.accessibility === true,
                };
              } catch {
                return { screenAccess: false, accessibility: false };
              }
            };
            const settingsNative: SettingsContext["native"] = {
              ...createNativeSettings(),
              ...(canRestart
                ? {
                    relaunch: async () => {
                      await restartHostWhenIdle();
                      return { restarted: true };
                    },
                  }
                : {}),
              screenAccess: async () => ({ granted: readPerms().screenAccess }),
              accessibility: async () => ({ granted: readPerms().accessibility }),
            };
            return (
            <NativeSettingsWindow
              host={{...host, swarmReadOnly: swarm.readOnly}}
              native={settingsNative}
              appUpdates={appUpdates}
              onRestartHostWhenIdle={canRestart ? () => void restartHostWhenIdle() : undefined}
              snapshot={buildNativeSettingsSnapshot()}
              appearance={settingsAppearance()}
              locale={settingsLocale()}
              initialPage={nativeSettingsInitialPage()}
              readOnly={nativeSettingsReadOnly()}
              pluginSections={resolvedPluginSlots.settingsSections}
              createSettingsSlotContext={createSettingsPluginSlotContext}
              onAppearanceChange={(pref) => applySettingsAppearance(pref)}
              onLocaleChange={applySettingsLocale}
              onPickFolder={
                props.pickProjectlessDirectory ??
                (() => FileDialog.openFolder({ title: tr("Choose Folder") }))
              }
              onRefreshShell={host.refreshShell}
              onModelsChanged={() => modelsCatalogRevision.set(modelsCatalogRevision() + 1)}
              onTrySkillInDraft={(binding) => {
                if (disposed) return;
                const createNav = ++navEpoch;
                const wantedProjectId = binding.targetProjectId ?? binding.standalone?.projectId;
                const group = wantedProjectId
                  ? groups().find(
                      (g) =>
                        (g.project.projectId === wantedProjectId ||
                          g.project.alias?.projectId === wantedProjectId) &&
                        (!g.project.alias?.sourceId ||
                          g.project.alias.sourceId === binding.sourceId),
                    )
                  : groups().find((g) => g.project.projectId === active()?.projectId) ??
                    groups()[0];
                if (!group || !group.project.serviceGeneration) {
                  notify(() =>
                    wantedProjectId
                      ? tr("Target project is unavailable for this skill. Re-open the project and try again.")
                      : tr("Select an active project before starting a conversation."),
                    NATIVE_SETTINGS_WINDOW_ID,
                  );
                  return;
                }
                closeNativeSettings(false);
                if (surfaceOwner() !== "chat") {
                  leaveWorkspaceSlot(false, createNav);
                }
                enterDraft({
                  project: {
                    projectId: group.project.projectId,
                    serviceGeneration: group.project.serviceGeneration,
                    alias: group.project.alias,
                  },
                  name: group.name,
                  sourceRoot: group.project.workspace ?? "",
                  navEpoch: createNav,
                  initialText: binding.text,
                  initialSkillBinding: binding,
                });
              }}
              onClose={() => closeNativeSettings(true)}
            />
            );
          })() : null
        }
        {() => {
          const unavailable = manageUnavailable();
          if (!unavailable) return null;
          return (
            <ManageUnavailableCard
              surface={unavailable}
              onRetry={() => {

                manageUnavailable.set(null);
                void openSurface(unavailable);
              }}
              onDismiss={() => manageUnavailable.set(null)}
            />
          );
        }}
      </ResizablePanel>

      <ResizablePanel
        fixed
        testID="inspector.root"
        size={
          inspectorVisible()
            ? Math.min(inspectorDefaultWidth(), inspectorMaxWidth())
            : inspectorDefaultWidth()
        }
        minSize={RIGHT_WORKBENCH_WIDTHS.min}
        maxSize={inspectorMaxWidth()}
        visible={inspectorVisible()}
        onResize={(event) => {
          if (!inspectorVisible()) return;
          const next = Math.max(
            RIGHT_WORKBENCH_WIDTHS.min,
            Math.min(RIGHT_WORKBENCH_WIDTHS.max, Math.round(event.size)),
          );
          inspectorMeasuredWidth.set(next);
          if (props.demo || inspectorExpanded() || swarmPatchVisible()) return;
          const currentTarget = Math.min(inspectorDefaultWidth(), inspectorMaxWidth());
          const currentPreferred = inspectorPreferredWidth();
          // 仅当不是受窄窗上限被动夹紧时记录用户拖拽宽度，切页签与放宽窗口时无缝保留。
          if (next === currentTarget && currentPreferred !== null && currentPreferred > next) {
            return;
          }
          if (next !== currentTarget || currentPreferred !== null) {
            inspectorPreferredWidth.set(next);
          }
        }}
        style={
          props.demo
            ? {
                padding: tokens.spacing.md,
                gap: tokens.spacing.sm,
                backgroundColor: surfacePalette(colorScheme()).sidebarBg,
              }
            : {
                padding: 0,
                backgroundColor: surfacePalette(colorScheme()).bg,
              }
        }
      >
        {() => {
          if (props.demo) return null;
          if (props.slots?.diff) return props.slots.diff(slotProps());
          return (
            <View testID="workbench.container" class="flex-1 min-h-0">
              <RightWorkbenchTabBar
                activeMode={inspectorMode}
                threadVisible={threadVisible}
                hasActiveThread={() => Boolean(active())}
                terminalDisabled={terminalDisabled}
                terminalRunning={() => terminalSummary().runningCount > 0}
                browserDisabled={() => !active()?.projectId}
                swarmAvailable={swarmAvailable}
                swarmOpenAskCount={() => swarm.current()?.openAsks.length ?? 0}
                swarmRunning={swarmRunning}
                pinned={rightPanePinned}
                expanded={inspectorExpanded}
                swarmPatchVisible={swarmPatchVisible}
                panelWidth={() =>
                  inspectorMeasuredWidth() ?? Math.min(inspectorDefaultWidth(), inspectorMaxWidth())
                }
                pluginTabs={resolvedPluginSlots.rightPaneTabs.map((tab) => ({
                  slotKey: tab.slotKey,
                  iconName: tab.iconName,
                  label: tab.label,
                  disabled: () => !canRunPluginSlot(tab),
                }))}
                onSelectMode={selectWorkbenchMode}
                onTogglePin={() => {
                  overviewOpen.set(false);
                  rightPanePinned.set(!rightPanePinned());
                }}
                onToggleExpand={() => {
                  overviewOpen.set(false);
                  inspectorExpanded.set(!inspectorExpanded());
                }}
                onClose={closeWorkbenchWithFocusReturn}
              />
              <View testID="workbench.body" class="flex-1 min-h-0">
                <View
                  testID="workbench.slot.files"
                  class="flex-1 min-h-0"
                  classList={{ hidden: inspectorMode() !== "files" }}
                >
                  {() => {
                    const scope = retainedOwner();
                    if (!scope || !mountedFiles()) return null;
                    const target = untracked(active);
                    const project = workspaceProject();
                    if (target && openedThreadKey() !== keyOf(target)) return null;
                    return target && project ? (
                      <FilesPane
                        host={host}
                        target={target}
                        project={project}
                        targetFile={filesTarget}
                        hostMediaLoader={props.hostMediaLoader}
                        externalFileOps={threadFileOps(target)}
                        close={closeWorkbenchWithFocusReturn}
                      />
                    ) : (
                      <SurfaceButton
                        label={tr("Close files")}
                        onPress={closeWorkbenchWithFocusReturn}
                      />
                    );
                  }}
                </View>
                <View
                  testID="workbench.slot.changes"
                  class="flex-1 min-h-0"
                  classList={{ hidden: inspectorMode() !== "changes" }}
                >
                  {() => {
                    const model = worktreeModel();
                    return model && mountedChanges() && inspectorMode() === "changes" && model.tree()
                      ? <LandingBar model={model} /> : null;
                  }}
                  {() => {
                    const scope = retainedOwner();
                    if (!scope || !mountedChanges()) return null;
                    const target = untracked(active);
                    const project = workspaceProject();
                    return target && project ? (
                      <ReviewPane
                        host={host}
                        target={target}
                        project={project}
                        turns={turns()}
                        targetReview={reviewTarget}
                        threadReady={() => openedThreadKey() === keyOf(target)}
                        onWorkspaceSummary={(stats) => {
                          const expectedScope = overviewReviewScopeKeyFor(target, project);
                          if (
                            !expectedScope ||
                            untracked(currentOverviewReviewScopeKey) !== expectedScope
                          ) {
                            return;
                          }
                          overviewReviewGen++;
                          overviewWorkspaceReview.set({
                            scopeKey: expectedScope,
                            fileCount: stats.fileCount,
                            additions: stats.additions,
                            deletions: stats.deletions,
                          });
                        }}
                        close={closeWorkbenchWithFocusReturn}
                        onSendComments={(batch) =>
                          activeComposer?.instance === activeChatInstanceId &&
                          activeComposer.key === keyOf(target) &&
                          activeComposer.handle.sendReview(batch)
                        }
                      />
                    ) : (
                      <SurfaceButton
                        label={tr("Close changes")}
                        onPress={closeWorkbenchWithFocusReturn}
                      />
                    );
                  }}
                </View>
                <View
                  testID="workbench.slot.terminal"
                  class="flex-1 min-h-0"
                  classList={{ hidden: inspectorMode() !== "terminal" }}
                >
                  {() => {
                    // 终端归属在右侧工作台切换与折叠之外：隐藏仅保活 PTY，关闭最后标签、切线程（隐藏态）或断连时卸载并终止 PTY。
                    const target = active();
                    const owner = host.authority?.();
                    return terminalMounted() && target && owner ? (
                      <TerminalPane
                        visible={() =>
                          inspectorVisible() &&
                          inspectorMode() === "terminal" &&
                          threadVisible() &&
                          active() === target
                        }
                        focusRequest={terminalFocusRequest}
                        focusGuard={focusGuard}
                        hostId={owner.hostId}
                        principal={owner.principal}
                        projectId={target.projectId}
                        threadId={target.threadId}
                        onStateChange={(summary) =>
                          queueMicrotask(() => {
                            if (!disposed) terminalSummary.set(summary);
                          })
                        }
                        connectChannel={
                          props.terminalChannelFactory ??
                          (() =>
                            windowChannel(
                              host,
                              groups().find((g) => g.project.projectId === target.projectId)
                                ?.project.alias,
                              (error) => {
                                if (
                                  active() === target &&
                                  inspectorVisible() &&
                                  inspectorMode() === "terminal"
                                ) {
                                  notify(String(error));
                                }
                              },
                            ))
                        }
                        initialPreview={props.terminalPreview}
                        close={closeTerminalCompletely}
                      />
                    ) : null;
                  }}
                </View>
                <BrowserSlot
                  reveal={showBrowser}
                  preparePick={() => {
                    const owner = activeComposer, target = active(), mount = composerMountGen;
                    if (!owner || !target || owner.key !== keyOf(target) || owner.instance !== activeChatInstanceId) return;
                    return async (png, citation, viewCurrent) => {
                      const current = () => viewCurrent() && mount === composerMountGen && activeComposer === owner &&
                        activeChatInstanceId === owner.instance && !!active() && owner.key === keyOf(active()!);
                      if (!current()) return false;
                      const { x, y, width, height } = citation.rect;
                      const rect = [Math.max(0, Math.floor(x)), Math.max(0, Math.floor(y))].join(",") +
                        " " + Math.ceil(width) + "×" + Math.ceil(height);
                      return await owner.handle.attachBrowserPick?.(png, { ...citation, rect }, current) ?? false;
                    };
                  }}
                  projectId={() => active()?.projectId ?? null}
                  serviceGeneration={currentSlotServiceGeneration}
                  visible={() => inspectorOpen() && browserOpen() && surfaceOwner() === "chat" && !draftTarget()}
                  focusGuard={focusGuard}
                  transport={host.domainTransport}
                  observer={props.slotObserver?.onSlotContextCreated}
                  onMount={props.browserObserver?.onPaneReady}
                  onStateChange={(summary) => browserSummary.set(summary)}
                />
                <View
                  testID="workbench.slot.side"
                  class="flex-1 min-h-0"
                  classList={{ hidden: inspectorMode() !== "side" }}
                >
                  {() => {
                    const scope = retainedOwner();
                    const hasProject = hasActiveProject();
                    sideMountNonce();
                    if (!scope || !mountedSide()) return null;
                    const target = untracked(active);
                    if (!target) {
                      return (
                        <SurfaceButton
                          label={tr("Close Side Chat")}
                          onPress={closeWorkbenchWithFocusReturn}
                        />
                      );
                    }
                    const project = hasProject
                      ? untracked(() => projects().find((p) => p.projectId === target.projectId))
                      : undefined;
                    const parentKey = keyOf(target);
                    const parentOwner = getSideParentOwner(parentKey);
                    const targetProjectId = target.projectId;
                    return (
                      <SidePane
                        host={host}
                        target={target}
                        project={project}
                        getServiceGeneration={() =>
                          projects().find((p) => p.projectId === targetProjectId)?.serviceGeneration
                        }
                        store={sideStore}
                        owner={parentOwner}
                        observer={props.sideObserver}
                        close={closeWorkbench}
                        onFocusAreaChange={(area) => {
                          focusGuard.setFirstResponder(area);
                          if (area === "side") {
                            overviewOpen.set(false);
                          }
                        }}
                        onComposingChange={(composing) => focusGuard.setComposing(composing, "side")}
                        onCloseFocusReturn={() => {
                          const currentResponder = focusGuard.getFirstResponder();
                          if (currentResponder !== "find" && currentResponder !== "palette") {
                            requestComposerFocus(focusGuard.captureToken());
                          }
                        }}
                      />
                    );
                  }}
                </View>
                <View
                  testID="workbench.slot.swarm"
                  class="flex-1 min-h-0"
                  classList={{ hidden: inspectorMode() !== "swarm" }}
                >
                  {() => {
                    const scope = retainedOwner();
                    if (!scope || !mountedSwarm() || !swarmAvailable()) return null;
                    return (
                      <Sidecar
                        swarm={swarm}
                        worktrees={swarmWorktrees}
                        onOpenMemberChanges={() => selectWorkbenchMode("changes")}
                        collapse={closeWorkbench}
                      />
                    );
                  }}
                </View>
                {resolvedPluginSlots.rightPaneTabs.map((tab) => {
                  const tabMountKey = computed(() => {
                    const pluginScope = retainedPluginOwner();
                    if (!pluginScope || !mountedPluginTabs().has(tab.slotKey)) return "";
                    if (!canRunPluginSlot(tab)) return "";
                    return pluginScope;
                  });
                  return (
                    <View
                      testID={"workbench.slot." + tab.slotKey}
                      class="flex-1 min-h-0"
                      classList={{ hidden: inspectorMode() !== tab.slotKey }}
                    >
                      {() => {
                        const pluginScope = tabMountKey();
                        if (!pluginScope) return null;
                        return untracked(() => {
                          let managed = pluginTabContexts.get(tab.slotKey);
                          if (!managed || managed.isDisposed()) {
                            const pid = active()?.projectId ?? null;
                            const svcGen = currentSlotServiceGeneration(pid);
                            const myPaneEpoch = ++pluginPaneEpoch;
                            const baseNav = navEpoch;
                            managed = createScopedSlotContext({
                              featureId: tab.featureId,
                              slotKind: "RightPaneTab",
                              slotId: tab.id,
                              projectId: pid,
                              navigationEpoch: baseNav + myPaneEpoch,
                              serviceGeneration: svcGen,
                              focusGuard,
                              getCurrentProjectId: () => active()?.projectId ?? null,
                              getCurrentNavigationEpoch: () =>
                                retainedPluginOwner() === pluginScope &&
                                pluginTabContexts.get(tab.slotKey) === managed
                                  ? baseNav + myPaneEpoch
                                  : baseNav + myPaneEpoch + 1,
                              getCurrentServiceGeneration: (p) => currentSlotServiceGeneration(p),
                              isShellDisposed: () => disposed,
                              requestComposerFocus: () =>
                                requestComposerFocus(focusGuard.captureToken()),
                              baseTransport: host.domainTransport,
                              i18nCatalog: tab.i18nCatalog,
                            });
                            pluginTabContexts.set(tab.slotKey, managed);
                            props.slotObserver?.onSlotContextCreated?.(managed.context, managed);
                          }
                          return tab.render(managed.context);
                        });
                      }}
                    </View>
                  );
                })}
              </View>
            </View>
          );
        }}
        {props.demo && <SurfaceButton label={tr("Close")} onPress={() => inspectorOpen.set(false)} />}
        {props.demo && (
          <Scroll style={{ flex: 1 }}>
            <View style={{ gap: tokens.spacing.sm }}>
              <Text
                style={{
                  fontSize: tokens.typography.title,
                  color: surfacePalette(colorScheme()).text,
                }}
              >
                {tr("Inspector")}</Text>
              <StatusPill label={props.demo ? tr("Mode: offline demo") : tr("Mode: ordinary-host-ws")} />
              <Text
                style={{
                  fontSize: tokens.typography.micro,
                  color: surfacePalette(colorScheme()).muted,
                }}
              >
                {tr("LIVE TELEMETRY")}</Text>
              {() => {
                const stats = perfStats();
                const bench = metrics();
                const fpsLabel = stats
                  ? tr("{0} fps{1}", Math.round(stats.fps), stats.refreshRate ? ` / ${Math.round(stats.refreshRate)} Hz` : "")
                  : tr("waiting for frames…");
                const dropLabel = stats ? `${(stats.dropped * 100).toFixed(1)}%` : "—";
                return (
                  <View style={{ gap: tokens.spacing.xs }}>
                    <MetricRow
                      label={tr("Frame Rate")}
                      value={fpsLabel}
                      hint={tr("Dropped frames: {0}", dropLabel)}
                    />
                    <MetricRow
                      label={tr("App Physical Memory")}
                      value={formatMemoryMiB(stats?.memory)}
                      hint={tr("Electron renderer working set: 401–508 MiB")}
                    />
                    <MetricRow
                      label={tr("Loaded Turns (Native List)")}
                      value={`${bench.turnCount} turns`}
                      hint={
                        bench.installMs !== undefined
                          ? tr("Last install: {0} ms (Electron P50: 67.3 ms)", bench.installMs)
                          : tr("Click Load 1,500 Turns to measure")
                      }
                    />
                    <MetricRow
                      label={tr("64 KiB textAppend Stream")}
                      value={
                        bench.streamSteps !== undefined
                          ? `${bench.streamSteps}/${bench.streamTotalSteps ?? 200} · ${((bench.streamWireBytes ?? 0) / 1024).toFixed(1)} KB`
                          : tr("Idle")
                      }
                      hint={
                        bench.streamMs !== undefined
                          ? tr("Elapsed: {0} ms (Electron WS: 214.7 KB)", bench.streamMs)
                          : tr("Click Stream 64 KiB (Live) to watch Markdown stream")
                      }
                    />
                  </View>
                );
              }}
              <Text
                style={{
                  fontSize: tokens.typography.micro,
                  color: surfacePalette(colorScheme()).muted,
                  marginTop: tokens.spacing.xs,
                }}
              >
                {tr("WHAT TO CHECK VS ELECTRON")}</Text>
              <MetricRow
                label={tr("1. 1,500-Turn Markdown Scroll")}
                value="Load 1,500 Turns → scroll fast"
                hint={tr("Watch FPS & dropped % in this panel.")}
              />
              <MetricRow
                label={tr("2. Concurrent 64 KiB Stream + IME")}
                value="Stream 64 KiB → type Chinese"
                hint={tr("Verify Enter during Pinyin composition never sends early.")}
              />
              <MetricRow
                label={tr("3. Split Pane Resize")}
                value="Drag divider between panes"
                hint={tr("Compare native AppKit frame pacing against Electron.")}
              />
            </View>
          </Scroll>
        )}
      </ResizablePanel>
    </ResizablePanelGroup>
  );

  if (props.demo) return panelGroup;

  return (
    <View class="flex-1">
      {panelGroup}
      <Notices topOffset={116} rightOffset={noticeRightOffset} />
    </View>
  );
}

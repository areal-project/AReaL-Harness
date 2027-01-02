import { WorktreeBanner } from "../worktree/WorktreeBar";
import type { Workbench } from "../worktree/model";
import { setupGate } from "../../../client-ts/src/worktree/index.ts";
import type { NormalizedScheduleTask } from "../../../client-ts/src/schedules/index.ts";
import { localImage, rememberImage } from "./composer/thumbnails";
import { RichComposer, type ComposerRef } from "./RichComposer";
import { composerFileDrop, prepareFiles, type ComposerFiles } from "./composer/fileInput";
import { coldConfiguration, type ColdProject } from "./composer/coldConfiguration";
import { deferredDraft, type Selection as ConfigDelta } from "./composer/deferredDraft";
import type { ReviewBatch } from "../diff/reviewComments";
import { composerSuggestions } from "./composer/suggestions";
import { browserCitationPrefix } from "./projection";
import { statusText, tr } from "../../shared/i18n";
import { SessionBridge } from "../../shared/sessionStateRuntime";
import { SessionControls } from "./SessionControls";
import {
  ComposerEffortPopoverPanel,
  ComposerEffortTrigger,
  ComposerModeChips,
  ComposerModeMenuPanel,
  ComposerModeMenuTrigger,
  ComposerModelPopoverPanel,
  ComposerModelTrigger,
  ComposerPermissionPanel,
  ComposerPermissionTrigger,
  ContextMeterPopoverPanel,
  ContextMeterTrigger,
  PlanApprovalBar,
  type CatalogLoadState,
  type UsageViewState,
} from "./ComposerControls";
import { ComposerCandidateMenu, ComposerChipStrip } from "./ComposerTriggerMenu";
import { ComposerQueueBar } from "./ComposerQueueBar";
import {
  expand,
  isPlan,
  loadCatalog,
  modelGroups,
  modelAvailable,
  missingAttachments,
  paste,
  displayedPermission,
  permissionMenu,
  triggerAt,
  swarmBrief,
  swarmMessage,
  type Candidate,
  type Catalog,
  type Effort,
  type ModelOption,
  type Project,
} from "./composer/catalog";
import {
  Composer,
  History,
  Preferences,
  Submissions,
  scopeKey,
  type SubmissionEvent,
  promptHistory,
  type Config,
  type Edit,
} from "./composer/controller";
import {
  MAX_ATTACHMENTS,
  canApprovePlan,
  catalogSupportsGoals,
  composeFinalMessageText,
  computeModeRestrictions,
  createPastedBlockId,
  detectMiddlePaste,
  replaceTriggerRange,
  type PastedBlock,
  type SelectedReferenceChip,
} from "./composer/uiHelpers";
import {
  createAdvancedChat,
  type AdvancedSnapshot,
  type AdvancedTranscript,
} from "./advancedController";
import { FirstMessageBubble } from "./DraftComposerView";
import { sentPreview } from "./composer/draft";
import { ThreadOutbox, threadOutbox, publishedMessages } from "./composer/outgoing";
import {
  commitOptimisticSendTransaction,
  projectOptimisticTranscript,
} from "./composer/optimisticSend";
import { messageReceipt } from "./composer/controller";
import { canCapture, canDispatch, deferredCapture, composerActions, configurationRevision, ownsDraftRevision, pendingMessage, previewMatches } from "../../../client-ts/src/composer-session/index.ts";
import { promptText, type Selection, type TranscriptAnchor } from "./advancedProjection";
import { ForkErrorNotice, ForkUnknownNotice } from "./ForkActionAndInheritedHeader";
import { ModelTrajectoryInspector } from "./ModelTrajectoryInspector";
import { ComposerQuoteReferences, SelectionQuoteBar } from "./SelectionQuoteBar";
import { Transcript, type TranscriptAdvancedCallbacks } from "./Transcript";
import { TurnNavigationRail } from "./TurnNavigationRail";
import type { DesktopSwarm } from "../swarm/desktop";
import {
  COMPOSER_CLUSTER_GAPS,
  composerCardStyle,
  createActionHysteresis,
} from "./composerLook";
import { useLayerEntry } from "../../ui-kit/layerStack";
import type { ClipboardWriter } from "./copy";
import type { Anchor } from "./rows";
import type { Attachment, Model, Permission, ShellHostAdapter, Upload } from "./types";
import type { FirstResponderKind, FocusRequest, WindowFocusGuard } from "../../shared/focusGuard";
import { Icon } from "nsh-icon";
import { ArrowUp, Play, Send, Square, X } from "nsh-icon-lucide";
import { batch, computed, effect, Text, View, type ViewRef, cleanup, colorScheme, signal } from "nsh";
import { windowState } from "nsh/desktop";
import { Button as BaseButton } from "nsh/base";
import {
  Alert,
  AlertAction,
  AlertDescription,
  AlertTitle,
  Button,
  Tooltip,
} from "nsh-longbridge";
import { SurfaceButton, StatusPill } from "../../ui-kit/SurfacePrimitives";
import {
  BREAKPOINTS,
  calmNoticeColors,
  composerSurfaceColors,
  iconClassFor,
  transcriptHorizontalPadding,
} from "../../ui-kit/design";
import { surfacePalette, tokens } from "../../ui-kit/desktopTokens";
import {
  buildStreamingChunks64KiB,
  buildSyntheticTurns,
  type BenchmarkMetrics,
} from "./benchmarkFixtures";
import { ComposerController } from "./composerState";
import type {
  ChatHostAdapter,
  ReadingSnapshot,
  SessionCapabilities,
  ThreadDraftMutation,
  ThreadPersistenceStore,
} from "./types";
import { ExistingThreadWorkflow } from "./workflows";

export type ChatComposerHandle = {
  attachBrowserPick?: (png: string, citation: NonNullable<Attachment["browserCitation"]>, current: () => boolean) => Promise<boolean>;
  attachBrowserElement: (url: string, citation: NonNullable<Attachment["browserCitation"]>) => boolean;
  setDraft: (text: string) => void;
  pasteText: (text: string) => void;
  selectText: (selection: Selection) => void;
  send: () => void;
  sendReview: (batch: ReviewBatch) => boolean;
  checkReceipt: () => void;
  draftRevision: () => number;
  sending: () => boolean;
  draft: () => string;
  transcript: () => ReadingSnapshot;
};

export type ChatFeatureProps = {
  worktreeModel?: () => Workbench | undefined;
  continueWorktree?: () => void;
  swarm?: DesktopSwarm;
  expandSwarm?: () => void;
  onSwarmLaunched?: () => void;
  swarmAvailable?: () => boolean;
  adapter: ChatHostAdapter;
  /** 可选完整宿主适配器，供 Stage A Composer 控制器（模型目录/用量/队列/斜杠/旁聊）使用。 */
  host?: ShellHostAdapter;
  coldProject?: ColdProject;
  projectAlias?: Project["alias"];
  workbenchSourceId?: string;
  projectThreads?: { threadId: string; title: string }[];
  modelsCatalogRevision?: () => number;
  onOpenModelsSettings?: () => void;
  onOpenSideThread?: (info: { requestId: string; threadId: string }) => void;
  onOpenForkThread?: (handoff: {
    projectId: string;
    sourceThreadId: string;
    threadId: string;
    requestId: string;
  }) => Promise<boolean>;
  onAskInSideChat?: (
    quote: NonNullable<ReturnType<ReturnType<typeof createAdvancedChat>["takeQuote"]>>,
  ) => void;
  /** 当前工作区根目录绝对路径，用于校验对话流内的文件链接与外部打开。 */
  workspaceRoot?: string;
  /** 从对话流点击工作区文件（Markdown 链接、工具路径、文件汇总等）时在右侧 FilesPane 定位打开。 */
  onOpenFile?: (path: string, line?: number) => void;
  /** 从对话流点击轮次变更汇总的审查入口时在右侧 ReviewPane 按轮次/文件定位打开。 */
  onOpenReview?: (turnId?: string, path?: string) => void;
  /** 可选自定义 `/host/media` 加载器（主要用于无头测试注入，生产默认走 `fetchHostWorkspaceMedia`）。 */
  hostMediaLoader?: typeof import("./hostMedia").fetchHostWorkspaceMedia;
  /** 可选外部打开/访达定位注入（生产默认走 `nsh/desktop` 的 `openPath` / `revealPath`）。 */
  externalFileOps?: import("../files/fileRouting").ExternalFileOps;
  /** 可选项目定时任务列表，用于在会话流中渲染定时运行触发分隔提示。 */
  loadScheduledTasks?: () => Promise<NormalizedScheduleTask[]>;
  /** 点击会话内定时任务卡片时跳往定时任务详情。 */
  onOpenScheduledTask?: (taskId: string) => void;
  initialComposerOverlay?: "none" | "model" | "effort" | "permission" | "context" | "mode";
  busyEnter?: "queue" | "steer";
  projectId: string;
  threadId: string;
  capabilities: SessionCapabilities;
  demo?: boolean;
  findOpen?: boolean;
  onFindOpen?: () => void;
  onFindClose?: () => void;
  findStepSignal?: { seq: number; direction: "next" | "prev" };
  focusComposerSignal?: number;
  focusComposerRequest?: FocusRequest;
  focusGuard?: WindowFocusGuard;
  onComposingChange?: (composing: boolean, owner?: FirstResponderKind) => void;
  onFocusAreaChange?: (area: FirstResponderKind) => void;
  clipboardWriter?: ClipboardWriter;
  onAnchorChange?: (anchor: Anchor) => void;
  restoreAnchor?: (Anchor & { threadId: string }) | null;
  initialDraft?: string;
  onComposerObserver?: (handle: ChatComposerHandle | null) => void;
  /** 当本次会话打开完成或失败时回报实际权威三元组，供外层结算点击回跳回执。 */
  onSessionOpened?: (result: {
    ok: boolean;
    projectId: string;
    threadId: string;
    serviceGeneration?: string;
    subscriptionId?: string;
    connectionId?: string;
    gatewayGeneration?: string;
    error?: string;
  }) => void;
  /** 当当前 ChatFeature 实例卸载释放时回调，用于立即作废绑定于该实例的已打开会话身份缓存。 */
  onDispose?: () => void;
  /** 仅在实际对原生输入框执行 input.focus() 时回报。 */
  onComposerFocusApplied?: (applied: boolean) => void;
  /** 仅在原生输入框真实收到 AppKit onFocus / onBlur 事件时回报。 */
  onComposerFocusState?: (state: {
    focused: boolean;
    projectId: string;
    threadId: string;
  }) => void;
  store?: ThreadPersistenceStore;
  onBenchmarkMetrics?: (metrics: BenchmarkMetrics) => void;
  /** 切会话打开期间保留上次已知或已缓存会话的底部控件外观，消除 "Permissions" / "Select model" 与上下文环闪烁。 */
  initialComposerChrome?: ComposerChromeSnapshot;
  /** 当当前会话的配置、目录或上下文用量就绪后回报给外层壳层缓存，供后续切回或切会话防闪烁使用。 */
  onComposerChromeChange?: (chrome: ComposerChromeSnapshot) => void;
};

export type ComposerChromeSnapshot = {
  permission?: ReturnType<typeof displayedPermission>;
  model?: Model;
  effort?: Effort | "default";
  tier?: "default" | "fast";
  catalog?: Catalog | null;
  usage?: UsageViewState;
};

/**
 * Formats a human-friendly Composer attachment chip label for a picked browser element.
 * Keeps raw pixel coordinates and untrusted-data security framing strictly inside the model payload.
 */
export function formatBrowserElementChipLabel(
  citation: NonNullable<Attachment["browserCitation"]>,
): string {
  let host = "";
  if (citation.source) {
    try {
      const parsed = new URL(citation.source);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        host = parsed.host.replace(/^www\./, "");
      }
    } catch {
      host = "";
    }
  }
  return host ? tr("{0} · Element", host) : tr("Page element");
}

// commitBatch 对纯后缀只替换最后一轮和最后一个条目。其余状态或任意身份变化仍须通知所有订阅者。
function sameExcept<T extends object>(a: T, b: T, except: keyof T) {
  const keys = Object.keys(a) as (keyof T)[];
  return keys.length === Object.keys(b).length && keys.every(k => k === except || a[k] === b[k]);
}

function onlyReplyText(a: ReadingSnapshot, b: ReadingSnapshot) {
  const before = a.turns.at(-1), after = b.turns.at(-1);
  const first = before?.items.at(-1), last = after?.items.at(-1);
  return !!before && !!after && !!first && !!last && before.status === "inProgress" &&
    first.type === "agentMessage" && a.turns.length === b.turns.length &&
    before.items.length === after.items.length && sameExcept(a, b, "turns") &&
    sameExcept(before, after, "items") && sameExcept(first, last, "text") &&
    before.items.every((item, i) => i === before.items.length - 1 || after.items[i] === item) &&
    a.turns.every((turn, i) => i === a.turns.length - 1 || b.turns[i] === turn);
}

/**
 * `features/chat` 核心视图：只消费 `timeline + readingState + editor + availableActions`。
 * 禁止直接导入 `app-shell`、传输实现、Electron 或 `core/host`。
 */
export function ChatFeature(props: ChatFeatureProps) {
  const workflow = new ExistingThreadWorkflow(
    props.adapter,
    props.projectId,
    props.threadId,
    undefined,
    props.store,
  );
  const composer = new ComposerController(
    props.initialDraft ?? (props.demo ? tr("Hello from AReaL Demo") : ""),
  );
  const reading = signal<ReadingSnapshot>(workflow.readSnapshot());
  const snapshot = computed(() => reading(), { equals: props.demo ? undefined : onlyReplyText });
  const composerState = signal(composer.snapshot());
  const error = signal("");
  let input: ComposerRef | undefined;
  let lastConsumedFocusId = 0;
  effect(() => {
    const request = props.focusComposerRequest;
    // 过渡：到 0.2.0 删。兼容旧版回焦信号，统一调用方迁移后移除。
    const legacySignal = props.focusComposerSignal ?? 0;
    const requestId = request?.id ?? legacySignal;
    if (!requestId || requestId <= lastConsumedFocusId) return;
    // 每个回焦请求仅消费一次，防止窗口缩放、失焦重焦或重渲染时再次把焦点从 Find 抢回输入框。
    lastConsumedFocusId = requestId;
    if (composer.snapshot().isComposing) {
      props.onComposerFocusApplied?.(false);
      return;
    }
    const applyFocus = () => {
      if (!input) {
        props.onComposerFocusApplied?.(false);
        return;
      }
      input.focus();
      props.onComposerFocusApplied?.(true);
    };
    if (props.focusGuard && request) {
      const outcome = props.focusGuard.restoreIfSafe(
        request.token,
        applyFocus,
        request.targetResponder ?? "composer",
      );
      if (!outcome.allowed) props.onComposerFocusApplied?.(false);
    } else {
      applyFocus();
    }
  });
  const attachments = signal<Attachment[]>([]);
  const pendingUploads = signal<Upload[]>([]);
  // 未收到回执的本次选择只用于展示，和持久化草稿中等待重试的文件分开。
  const uploading = signal<Upload[]>([]);
  const fileCount = () => attachments().length + pendingUploads().length + uploading().length;
  const pastedBlocks = signal<PastedBlock[]>([]);
  const chips = signal<SelectedReferenceChip[]>([]);
  const cursorPos = signal(composer.snapshot().draft.length);
  const dismissedTrigger = signal<string | null>(null);
  const suggestionOwner = signal<ReturnType<ExistingThreadWorkflow["sessionIdentity"]>>(undefined);
  // Stage A 控制器状态（普通 TS 实例，变更均经 signal 发布）
  const shellHost: ShellHostAdapter | undefined =
    props.host ??
    ((props.adapter as ShellHostAdapter).composerModels
      ? (props.adapter as ShellHostAdapter)
      : undefined);
  const first = shellHost?.authority?.() && sentPreview(shellHost, props.projectId, props.threadId);
  const preview = signal(first?.preview);
  // Keep only geometry for this mounted thread. Bytes remain owned by the draft or preview cache.
  const imageSizes = new Map<string, { width: number; height: number }>();
  for (const image of first?.preview.images ?? [])
    if (image.uri && image.size) imageSizes.set(image.uri, image.size);
  const threadScope = shellHost?.authority?.() && scopeKey(shellHost, props, props.threadId);
  const outgoing = threadScope ? threadOutbox(threadScope) : undefined;
  const turns = outgoing ?? new ThreadOutbox();
  const outbox = props.store?.mutateDraft
    ? deferredDraft(props.store, props.projectId, props.threadId)
    : undefined;
  const changes = signal(0);
  const localRows = signal(turns.rows);
  const frame = computed(() => {
    localRows();
    changes();
    const local = turns.frame(reading());
    const saved = outbox?.frame();
    return {
      optimistic: local.optimistic ?? saved?.optimistic,
      queuedMessages: [...local.queuedMessages, ...(saved?.queuedMessages ?? [])],
    };
  });
  // Only the transcript sees the local bubble. Turn controls always use the live snapshot.
  const transcript = computed(() => projectOptimisticTranscript(reading(), frame().optimistic));
  const stoppingTurn = () => {
    localRows();
    return turns.turnStoppingSnapshot() || !!outbox?.stopping;
  };
  const dispatchStop = () => {
    if (!turns.stoppingTurn || !props.capabilities.canInterrupt) return;
    const actions = workflow.actions();
    if (actions) turns.dispatchStop((id, commandId) => actions.interrupt(id, commandId), {
      connectionId: workflow.sessionIdentity()?.connectionId,
    });
  };
  const unsubscribeRows = turns.subscribe(() => {
    localRows.set([...turns.rows]);
    const message = turns.takeStopError();
    if (message) error.set(message);
    dispatchStop();
  });
  const stopProject = props.projectId, stopThread = props.threadId;
  const dispatchAcceptedStop = (originalGeneration?: string) => {
    const generation = shellHost?.liveServiceGeneration?.(stopProject) ?? originalGeneration;
    if (!turns.stoppingTurn || !generation || !shellHost?.interruptAccepted) return;
    turns.dispatchStop((id, key) => shellHost.interruptAccepted!(stopProject, stopThread, generation, id, key), {
      connectionId: shellHost.connectionIdentity?.()?.connectionId, keepIfUnsent: true,
    });
  };
  workflow.onMessageReceipt = (id, receipt) => turns.reconcile(id, receipt);
  workflow.onTurnAccepted = (id, turnId, generation) => {
    const pending = turns.pendingStart;
    if (!pending?.stopOnAcceptance || pending.requestId !== id) return;
    turns.reconcile(id, { outcome: "accepted", turnId });
    dispatchAcceptedStop(generation);
  };
  const prefs = new Preferences();
  const catalogState = signal<CatalogLoadState>({ kind: "idle" });
  const inspectedConfig = signal<Config | null>(null);
  const usageState = signal<UsageViewState>({ kind: "idle" });
  const queuePending = signal<Composer["submissions"]["queuePending"]>([]);
  const submissionPending = signal<Composer["submissions"]["pending"]>(undefined);
  const sidePending = signal<Composer["pendingSide"]>(undefined);
  const compactPending = signal<Composer["pendingCompact"]>(undefined);
  const checkingSubmission = signal(false);
  const slowSend = signal<string | undefined>(undefined);
  let recovery: ReturnType<Submissions["watchSend"]>;
  let recoveryOwner: Composer | null = null;
  const recoveringSide = signal(false);
  const checkingCompact = signal(false);
  const goalMode = signal(false);
  const sendShortcut = signal<"enter" | "modifier">("enter");
  const busyMode = () => props.busyEnter ?? "queue";
  const openOverlay = signal<"none" | "model" | "effort" | "permission" | "context" | "mode">(
    props.initialComposerOverlay ?? "none",
  );
  const fileDrop = composerFileDrop(event => void pick(event));
  const composerFocused = signal(false);

  // 将输入区所有弹出浮层（model / effort / permission / context / mode）接入全局无头 layerStack，
  // 保障 ESC LIFO 关闭与关闭后焦点自动回落到输入框。
  useLayerEntry({
    id: `composer.overlay.${props.projectId}.${props.threadId}`,
    kind: "popover",
    open: () => openOverlay() !== "none",
    onDismiss: () => openOverlay.set("none"),
    restoreFocus: () => input?.focus(),
  });
  const cardWidth = signal(0);
  const cardHeight = signal(0);
  const cardAnchor = signal<ViewRef | undefined>(undefined);
  const bindCard = (node: ViewRef | undefined) => {
    queueMicrotask(() => {
      if (!disposed && cardAnchor() !== node) cardAnchor.set(node);
    });
  };
  const contextAnchor = signal<ViewRef | undefined>(undefined);
  const bindContextAnchor = (node: ViewRef | undefined) => {
    queueMicrotask(() => {
      if (!disposed && contextAnchor() !== node) contextAnchor.set(node);
    });
  };
  const infoNotice = signal("");
  const composerReady = signal(false);
  let stageAComposer: Composer | null = null;
  let boundOwner: ReturnType<ExistingThreadWorkflow["sessionIdentity"]> = undefined;
  let unsubscribeSubmissions: (() => void) | undefined;
  let advancedChat: ReturnType<typeof createAdvancedChat> | null = null;
  let unsubscribeAdvanced: (() => void) | undefined;
  let lastMergedHistoryId = "";
  let jumpSeq = 0;
  const advancedSnapshot = signal<AdvancedSnapshot | undefined>(undefined);
  const rowAnchors = signal<TranscriptAnchor[]>([]);
  const quoteFeedback = signal<string | undefined>(undefined);
  const lastSelection = signal<Selection | null>(null);
  const inspectedTurnId = signal<string | null>(null);
  const jumpRequest = signal<{ seq: number; row: number } | null>(null);
  let catalogRequest = 0;
  let activatingPanel: "model" | "context" | undefined;
  let historyTurnCount = -1;
  let promptHist = new History([]);

  let localMutationSeq = 0;
  const picking = signal(false),
    configuring = signal(false);
  const sending = signal(false);
  const benchmark = signal<BenchmarkMetrics>({
    turnCount: 0,
    streaming: false,
  });

  const currentCatalog = (): Catalog | null => {
    const s = catalogState();
    return s.kind === "ready" ? s.catalog : null;
  };
  const isOpening = (): boolean => !effectiveConfig() || !composerReady() || !stageAComposer;
  const previewChrome = (): ComposerChromeSnapshot | undefined =>
    isOpening() && !error() ? props.initialComposerChrome : undefined;
  const displayCatalog = (): Catalog | null => currentCatalog() ?? previewChrome()?.catalog ?? null;

  const providerName = (id: string) =>
    currentCatalog()?.models.find(m => m.providerId === id && m.providerName?.trim())?.providerName;

  const effectiveConfig = (): Config | undefined => {
    const projected = snapshot().desktop?.configuration as Config | undefined;
    const inspected = inspectedConfig();
    if (inspected && projected) {
      if (inspected.revision > projected.revision) return inspected;
      if (inspected.revision === projected.revision) {
        // 隐式默认由 Host 解析，不能把旧显式模型的参数或权限带到新投影。
        if (projected.model !== undefined && (projected.model?.providerId !== inspected.model?.providerId ||
            projected.model?.modelId !== inspected.model?.modelId)) return projected;
        return {
          ...projected,
          contextWindow: inspected.contextWindow ?? projected.contextWindow,
          parameters: inspected.parameters ?? projected.parameters,
          permissions: inspected.permissions ?? projected.permissions,
          profile: projected.profile?.readOnly ? projected.profile : inspected.profile ?? projected.profile,
          options: { ...inspected.options, ...projected.options },
        };
      }
      return projected;
    }
    return inspected ?? projected;
  };

  const gate = signal("");
  const deferredBusy = () => {
    changes();
    return !!outbox?.busy;
  };
  const cold = () => {
    changes();
    if (!outbox || !props.capabilities.canSend || !props.adapter.deferred?.()) return;
    return coldConfiguration(
      props.coldProject,
      snapshot(),
      effectiveConfig(),
      workflow.persisted(),
      outbox.delta,
      currentCatalog(),
    );
  };
  const local = () => !!cold()?.local;
  const pickerModel = () => {
    if (local()) return cold()?.model;
    const model = effectiveConfig()?.model;
    if (model !== null) return model;
    const fallback = currentCatalog()?.models.find(row => row.isDefault && modelAvailable(row));
    return fallback?.providerId ? { providerId: fallback.providerId, modelId: fallback.modelId } : undefined;
  };
  const pickerEffort = () =>
    ((local() ? cold()?.effort : effectiveConfig()?.parameters?.reasoningEffort) ?? "default") as
      Effort | "default";
  const pickerPermission = () =>
    local()
      ? (outbox?.delta?.options?.permissionPreset ?? displayedPermission(cold()?.base))
      : displayedPermission(effectiveConfig());
  const editLocal = (change: ConfigDelta, model?: ModelOption) => {
    const state = cold();
    if (!outbox || !state?.local || deferredBusy()) return;
    const revision = state.cold ? state.expectedConfigRevision : state.base?.revision;
    const next = { ...outbox.delta, ...change, expectedConfigRevision: revision };
    const effort = next.parameters?.reasoningEffort;
    if (model && effort && effort !== "default" && !model.efforts.includes(effort))
      delete next.parameters;
    outbox.edit(next);
    gate.set("");
  };
  const changeEffort = (reasoningEffort: Effort | "default") =>
    editLocal({ parameters: { reasoningEffort } });
  const blockFallback = () => {
    if (!outbox?.delta) return false;
    gate.set(
      tr(
        "This action cannot include unsaved settings. Remove references or reset the changes first.",
      ),
    );
    return true;
  };
  const syncSubmissionPending = () => {
    submissionPending.set(stageAComposer?.submissions.sendPending);
    queuePending.set(stageAComposer?.submissions.queuePending ?? []);
    sidePending.set(stageAComposer?.pendingSide);
    compactPending.set(stageAComposer?.pendingCompact);
  };

  // Wait for both publications: dispatch finally releases the in-flight flag before drain records UNKNOWN.
  effect(() => {
    const pending = submissionPending();
    const id = pending?.outboxId && !pending.sending && localRows().some(row =>
      row.id === pending.outboxId && row.status === "unknown" && row.requestId === pending.commandId)
      ? pending.commandId : undefined;
    if (recovery?.commandId === id && recoveryOwner === stageAComposer) return;
    recovery?.stop();
    recoveryOwner = stageAComposer;
    recovery = id && outgoing && stageAComposer?.submissions.key === threadScope
      ? stageAComposer?.submissions.watchSend(id, outgoing, () => slowSend.set(id))
      : undefined;
  });

  // A snapshot can win the race with the failed RPC, or arrive after remount.
  effect(() => {
    const live = snapshot();
    if (queuePending().some(p => !p.sending) && live.freshness === "fresh" && live.desktop?.queue &&
        shellHost?.authority?.() && stageAComposer && shellHost.composerLive?.(stageAComposer.owner)) {
      stageAComposer.submissions.reconcileQueue(live.threadId, live.desktop.queue);
    }
  });

  const refreshCatalog = async () => {
    const owner = boundOwner;
    if (disposed || !shellHost?.composerModels || (!owner && !local())) return;
    const request = ++catalogRequest;
    catalogState.set({ kind: "loading" });
    try {
      const cat = !owner ? await shellHost.composerModels(props.projectId, "") : await loadCatalog(shellHost, {
        projectId: owner.projectId,
        serviceGeneration: owner.serviceGeneration,
        alias: props.projectAlias,
      });
      if (disposed || boundOwner !== owner || request !== catalogRequest) return;
      catalogState.set({ kind: "ready", catalog: cat });
    } catch (e) {
      if (!disposed && boundOwner === owner && request === catalogRequest) {
        catalogState.set({
          kind: "error",
          message: e instanceof Error ? e.message : String(e),
        });
      }
    }
  };

  let lastModelsCatalogRev = props.modelsCatalogRevision?.() ?? 0;
  effect(() => {
    const rev = props.modelsCatalogRevision?.() ?? 0;
    if (rev !== lastModelsCatalogRev) {
      lastModelsCatalogRev = rev;
      queueMicrotask(() => {
        void refreshCatalog();
      });
    }
  });

  const applyInspectedConfig = (ctrl: Composer, config: Config) => {
    if (disposed || stageAComposer !== ctrl) return;
    // 首次检查可晚于用户切换模型的回执，不能把已确认的配置和用量退回旧版本。
    if (config.revision < (effectiveConfig()?.revision ?? -1)) return;
    inspectedConfig.set(config);
    void refreshUsage(false);
  };

  const refreshInspect = async () => {
    const ctrl = stageAComposer;
    if (disposed || !ctrl || !shellHost?.workbenchRead || !shellHost.composerLive?.(ctrl.owner)) return;
    try {
      const res = await ctrl.inspect();
      applyInspectedConfig(ctrl, res.configuration);
    } catch (e) {
      if (!disposed && stageAComposer === ctrl && shellHost.composerLive?.(ctrl.owner)) {
        error.set(e instanceof Error ? e.message : String(e));
      }
    }
  };

  let usageRequest = 0;
  let usageBasis = "";
  let retainedUsage:
    | {
        identity: string;
        state: Extract<UsageViewState, { kind: "ready" }> & {
          value: Extract<Extract<UsageViewState, { kind: "ready" }>["value"], { kind: "ready" }>;
        };
      }
    | undefined;
  const invalidateUsage = () => {
    usageRequest++;
    usageBasis = "";
    retainedUsage = undefined;
    stageAComposer?.usage.invalidate();
    usageState.set({ kind: "idle" });
  };
  const refreshUsage = async (force = true) => {
    const ctrl = stageAComposer;
    const snap = snapshot();
    const cfg = effectiveConfig();
    if (disposed || !ctrl || !shellHost?.workbenchRead || !shellHost.composerLive?.(ctrl.owner)) return;
    if (snap.freshness !== "fresh" || snap.threadId !== boundOwner?.threadId ||
        cfg?.revision === undefined) {
      if (usageBasis || retainedUsage) invalidateUsage();
      return;
    }
    const last = snap.turns.findLast(turn => turn.status !== "inProgress");
    const selectedCatalogModel = currentCatalog()?.models.find((m) =>
      cfg.model
        ? m.providerId === cfg.model.providerId && m.modelId === cfg.model.modelId
        : m.isDefault === true,
    );
    const windowTokens =
      cfg.contextWindow?.windowTokens ??
      cfg.parameters?.contextWindowTokens ??
      selectedCatalogModel?.effectiveContextWindowTokens ??
      selectedCatalogModel?.contextWindowTokens ??
      undefined;
    const retentionIdentity = JSON.stringify([
      snap.threadId,
      cfg.revision,
      cfg.model?.providerId ?? null,
      cfg.model?.modelId ?? null,
    ]);
    if (retainedUsage && retainedUsage.identity !== retentionIdentity) {
      retainedUsage = undefined;
    }
    const basis = JSON.stringify([
      cfg.revision, cfg.model?.providerId, cfg.model?.modelId, last?.id, last?.status,
      last?.items?.length, snap.contextCheckpoint?.compactions, windowTokens,
      last?.usage?.inputTokens, last?.usage?.outputTokens,
    ]);
    if (!force && basis === usageBasis) return;
    const request = ++usageRequest;
    const canRetain = retainedUsage?.identity === retentionIdentity;
    if (!canRetain) {
      usageState.set({ kind: "loading" });
    }
    const next = await ctrl.readUsage(cfg.revision, last, windowTokens);
    if (!disposed && stageAComposer === ctrl && request === usageRequest &&
        workflow.sessionIdentity() === boundOwner) {
      if (next.kind === "ready" && next.value.kind === "ready") {
        usageBasis = basis;
        retainedUsage = {
          identity: retentionIdentity,
          state: next as NonNullable<typeof retainedUsage>["state"],
        };
        usageState.set(next);
      } else if (
        next.kind === "ready" &&
        next.value.kind === "unavailable" &&
        next.value.reason === "awaitingRequest" &&
        retainedUsage?.identity === retentionIdentity
      ) {
        usageBasis = "";
        usageState.set(retainedUsage.state);
      } else {
        usageBasis = "";
        if (
          next.kind === "ready" &&
          next.value.kind === "unavailable" &&
          (next.value.reason === "modelUnavailable" ||
            next.value.reason === "instructionBasisChanged")
        ) {
          retainedUsage = undefined;
        }
        usageState.set(next);
      }
    }
  };
  let usagePollTimer: ReturnType<typeof setInterval> | undefined;
  const stopUsagePoll = () => {
    if (usagePollTimer !== undefined) {
      clearInterval(usagePollTimer);
      usagePollTimer = undefined;
    }
  };
  effect(() => {
    const active = Boolean(runningTurn() && composerReady());
    if (!active) {
      stopUsagePoll();
      return;
    }
    if (usagePollTimer !== undefined) return;
    usagePollTimer = setInterval(() => {
      if (!disposed) void refreshUsage(true);
    }, 1500);
  });
  cleanup(stopUsagePoll);

  const buildAdvancedTranscript = (): AdvancedTranscript => {
    const snap = snapshot();
    const cfg = effectiveConfig() ?? { revision: -1 };
    const inherited = advancedChat?.snapshot().history?.turns ?? [];
    const turns = inherited.length ? [...inherited, ...snap.turns] : snap.turns;
    return {
      turns,
      rows: rowAnchors(),
      configuration: {
        revision: cfg.revision,
        readOnly: cfg.readOnly,
        model: cfg.model ?? undefined,
        profile: cfg.profile ? { readOnly: cfg.profile.readOnly } : undefined,
        permissions: cfg.permissions
          ? { fullAccessAvailable: cfg.permissions.fullAccessAvailable }
          : undefined,
        parameters: cfg.parameters,
        options: cfg.options
          ? {
              permissionPreset:
                cfg.options.permissionPreset === "ask" ||
                cfg.options.permissionPreset === "autoReview" ||
                cfg.options.permissionPreset === "fullAccess"
                  ? cfg.options.permissionPreset
                  : undefined,
              readOnly: cfg.options.readOnly,
              appendInstructions: cfg.options.appendInstructions ?? undefined,
            }
          : undefined,
      },
      queue: snap.desktop?.queue,
      writable: snap.writable !== false && props.capabilities.canSend,
      archived: snap.desktop?.archived,
      parentThreadId: snap.parentThreadId,
      activeGoal: Boolean(snap.goals?.goal),
      source: snap.source,
      conversationKind: snap.conversation?.kind,
      busy: Boolean(sending() || configuring()),
      pending: Boolean(
        snap.pendingUnknownCount > 0 ||
          submissionPending() ||
          sidePending() ||
          compactPending(),
      ),
    };
  };

  const syncAdvancedSnapshot = () => {
    if (disposed || !advancedChat) return;
    const next = advancedChat.snapshot();
    const historyId = next.history?.snapshotId ?? "";
    if (historyId && historyId !== lastMergedHistoryId) {
      lastMergedHistoryId = historyId;
      advancedChat.update(buildAdvancedTranscript());
      return;
    }
    advancedSnapshot.set(next);
    if (next.handoff && props.onOpenForkThread) void advancedChat.openFork(props.onOpenForkThread);
  };

  let initialCatalog: Promise<void> | undefined;
  const bindStageAComposer = () => {
    const owner = workflow.sessionIdentity();
    const auth = shellHost?.authority?.();
    if (!owner || !shellHost || !auth) return;
    if (boundOwner === owner && stageAComposer) {
      recovery?.wake();
      syncSubmissionPending();
      return;
    }
    // 切换/重建订阅时使旧 Reader 失效，并保留原始 owner 对象引用。
    unsubscribeSubmissions?.();
    unsubscribeSubmissions = undefined;
    unsubscribeAdvanced?.();
    unsubscribeAdvanced = undefined;
    advancedChat?.dispose();
    advancedChat = null;
    lastSelection.set(null);
    quoteFeedback.set(undefined);
    lastMergedHistoryId = "";
    if (boundOwner && openOverlay() !== activatingPanel) openOverlay.set("none");
    boundOwner = owner;
    turns.opening = undefined;
    stageAComposer = new Composer(shellHost, owner, props.projectAlias, props.store);
    unsubscribeSubmissions = stageAComposer.submissions.subscribe(onSubmission);
    // 严禁浅拷贝 owner.identity；传入 host.authority()、alias 与原始 identity 引用。
    const chatOwner = {
      identity: owner,
      hostId: auth.hostId,
      principal: auth.principal,
      // CLI 项目无 GUI 别名。反馈和轨迹仍要求已登记的来源，项目保持原 ID。
      alias: props.projectAlias ?? { sourceId: props.workbenchSourceId, projectId: owner.projectId },
    };
    advancedChat = createAdvancedChat(shellHost, chatOwner, buildAdvancedTranscript());
    unsubscribeAdvanced = advancedChat.subscribe(syncAdvancedSnapshot);
    // 原子提交会话绑定态与工具栏就绪标记，避免历史与上下文计量器分帧出现。
    batch(() => {
      invalidateUsage();
      inspectedConfig.set(null);
      suggestionOwner.set(owner);
      syncAdvancedSnapshot();
      composerReady.set(true);
      syncSubmissionPending();
    });
    void advancedChat.readAvailability();
    void advancedChat.readTrajectory();
    initialCatalog = refreshCatalog();
    void refreshInspect();
  };

  effect(() => {
    const snap = snapshot();
    rowAnchors();
    sending();
    configuring();
    effectiveConfig();
    if (!advancedChat || disposed) return;
    const seedId =
      snap.conversation?.kind === "fork"
        ? snap.conversation.historySeed?.snapshotId
        : undefined;
    if (seedId) {
      // 同一订阅在工作台刷新后可能重新可读，正文快照未必变化。
      void props.projectThreads;
    }
    advancedChat.update(buildAdvancedTranscript(), seedId ?? "");
  });

  cleanup(prefs.watchSendShortcut(
    (value) => sendShortcut.set(value),
    (e) => error.set(e instanceof Error ? e.message : String(e)),
  ));
  // 仅在流式开关切换时触发按钮挂载/卸载，避免每 16ms 进度更新重建 composer.stop 导致按压事件落到已销毁节点。
  const streaming = computed(() => benchmark().streaming);
  let streamTimer: ReturnType<typeof setInterval> | undefined;
  let demoReplySeq = 0;

  const stopStream = () => {
    if (streamTimer !== undefined) {
      clearInterval(streamTimer);
      streamTimer = undefined;
    }
  };

  const publishBenchmark = (next: BenchmarkMetrics) => {
    benchmark.set(next);
    props.onBenchmarkMetrics?.(next);
  };

  const scheduledTasks = signal<NormalizedScheduleTask[]>([]);
  let scheduleGeneration: number | undefined;
  let checkedTurnCount = 0;
  let requestedSchedules = false;
  const syncSnapshot = (next: ReadingSnapshot) => {
    if (recovery && next.freshness === "fresh" && next.threadId === props.threadId && !onlyReplyText(snapshot(), next))
      recovery.wake();
    if (props.loadScheduledTasks && next.threadId === props.threadId && next.freshness === "fresh") {
      if (next.generation !== scheduleGeneration) {
        scheduleGeneration = next.generation;
        checkedTurnCount = 0;
        requestedSchedules = false;
        scheduledTasks.set([]);
      }
      if (!requestedSchedules && next.turns.length !== checkedTurnCount) {
        checkedTurnCount = next.turns.length;
        if (next.turns.some(turn => turn.goal?.origin === "initial")) {
          requestedSchedules = true;
          void props.loadScheduledTasks().then(tasks => {
            if (!disposed && scheduleGeneration === next.generation) scheduledTasks.set(tasks);
          }).catch(error => console.warn("Schedule association unavailable", error));
        }
      }
    }
    if (snapshot().turns.at(-1)?.status === "inProgress" && next.turns.at(-1)?.status === "completed") void advancedChat?.readTrajectory();
    if (first && preview() && next.turns.some(turn => turn.items.some(item =>
      item.type === "userMessage" && previewMatches(first.preview, promptText(item))))) {
      first.clear();
      preview.set(undefined);
    }
    batch(() => {
      reading.set(next);
      turns.project(next);
      if (outbox?.hasRows && next.freshness === "fresh" && next.threadId === props.threadId)
        outbox.reconcile(publishedMessages(next));
      const stopError = turns.takeStopError();
      if (stopError) error.set(stopError);
    });
    dispatchStop();
    if (next.freshness === "stale" && openOverlay() !== activatingPanel) openOverlay.set("none");
    void refreshUsage(false);
    const prev = benchmark();
    if (prev.turnCount !== next.turns.length) {
      publishBenchmark({ ...prev, turnCount: next.turns.length });
    }
  };

  const persistDraft = (text: string) => {
    void Promise.resolve(
      props.store?.saveDraft(props.projectId, props.threadId, {
        text,
        revision: workflow.currentDraftRevision(),
        attachments: attachments(),
        pastedBlocks: pastedBlocks(),
      }),
    ).catch(() => error.set(tr("Could not save draft")));
  };

  /**
   * 统一将草稿变更提交到按线程串行化的 `store.mutateDraft`（若存在）：
   * - 同步推进本地 `workflow.noteDraftEdited()`，确保在途发送回执绝不误清后续编辑；
   * - 异步合并落盘由 `AppShell` 持有的 `threadStore` 负责，组件卸载或切线程也不丢变更；
   * - 仅当最后一次变更结算返回时，将磁盘合并结果（原附件、折叠粘贴块等）同步回显。
   */
  const commitDraftMutation = (mutation: ThreadDraftMutation, fallbackText: string) => {
    localMutationSeq += 1;
    const seq = localMutationSeq;
    workflow.noteDraftEdited();
    if (props.store?.mutateDraft) {
      return props.store
        .mutateDraft(props.projectId, props.threadId, mutation)
        .then((merged) => {
          if (disposed) return;
          workflow.setDraftRevision(Math.max(workflow.currentDraftRevision(), merged.revision));
          if (seq !== localMutationSeq) return;
          attachments.set(merged.attachments ?? []);
          pendingUploads.set(merged.files ?? []);
          pastedBlocks.set(merged.pastedBlocks ?? []);
          if (composer.snapshot().draft !== merged.text) {
            composerState.set(composer.setDraft(merged.text));
          }
        })
        .catch(() => error.set(tr("Could not save draft")));
    }
    persistDraft(fallbackText);
  };

  const clearSubmittedDraft = (expectedRevision?: number) => {
    // 若用户在发送期间已继续键入新内容，按原 expectedRevision 跳过清理，绝不误清后续草稿。
    if (!ownsDraftRevision(workflow.currentDraftRevision(), expectedRevision)) {
      return;
    }
    batch(() => {
      composerState.set(composer.setDraft(""));
      attachments.set([]);
      pendingUploads.set([]);
      pastedBlocks.set([]);
      chips.set([]);
      cursorPos.set(0);
      goalMode.set(false);
    });
    commitDraftMutation(
      expectedRevision !== undefined ? { kind: "clear", expectedRevision } : { kind: "clear" },
      "",
    );
  };

  let disposed = false;
  const unsubscribeDeferred = outbox?.subscribe(draft => {
    if (disposed) return;
    batch(() => {
      changes.update(value => value + 1);
      if (!draft || workflow.currentDraftRevision() >= draft.revision) return;
      localMutationSeq++;
      workflow.setDraftRevision(draft.revision);
      composerState.set(composer.setDraft(draft.text));
      attachments.set(draft.attachments ?? []);
      pendingUploads.set(draft.files ?? []);
      pastedBlocks.set(draft.pastedBlocks ?? []);
      chips.set([]);
      cursorPos.set(draft.text.length);
    });
  });
  // 在读盘前订阅同一授权主体的线程。读盘期间只记回执，拿到原修订后再决定是否清除。
  let restoring: Set<number> | undefined = new Set();
  const onSubmission = (event: SubmissionEvent) => {
    if (disposed) return;
    changes.update(value => value + 1);
    syncSubmissionPending();
    if (event.kind !== "accepted" || event.draftRevision === undefined) return;
    if (restoring) restoring.add(event.draftRevision);
    else clearSubmittedDraft(event.draftRevision);
  };
  if (shellHost?.authority?.()) {
    unsubscribeSubmissions = Submissions.subscribeScope(
      scopeKey(shellHost, props, props.threadId),
      onSubmission,
    );
  }

  const retryUploads = async () => {
    if (disposed || picking() || !pendingUploads().length) return;
    const actions = workflow.actions();
    if (!actions || !props.store?.mutateDraft) {
      error.set(tr("Cannot upload files until the conversation reconnects."));
      return;
    }
    picking.set(true);
    error.set("");
    try {
      for (const file of pendingUploads()) {
        if (disposed) return;
        if (!pendingUploads().includes(file)) continue;
        const attachment = await actions.upload(file);
        rememberImage(file, attachment);
        if (disposed) return;
        await commitDraftMutation({ kind: "finish_upload", file, attachment }, composer.snapshot().draft);
      }
    } catch (e) {
      if (!disposed) error.set(tr("Upload failed: {0}. Press Send to retry upload.", e instanceof Error ? e.message : String(e)));
    } finally {
      if (!disposed) picking.set(false);
    }
  };

  // 服务启动期间目录可能只有 checking 摘要。用户下一次打开菜单时复读能力，不把暂态冻结为不可用。
  const refreshPendingCatalog = () => {
    if (catalogState().kind === "idle" || currentCatalog()?.models.some(row => row.availability === "checking")) {
      void refreshCatalog();
    }
  };

  const publishOpened = () => {
    const openedId = workflow.openedIdentity();
    if (openedId) bindStageAComposer();
    props.onSessionOpened?.({
      ok: Boolean(openedId),
      subscriptionId: workflow.sessionIdentity()?.subscriptionId,
      projectId: openedId?.projectId ?? props.projectId,
      threadId: openedId?.threadId ?? props.threadId,
      ...(openedId?.serviceGeneration ? { serviceGeneration: openedId.serviceGeneration } : {}),
      ...(openedId?.connectionId ? { connectionId: openedId.connectionId } : {}),
      ...(openedId?.gatewayGeneration ? { gatewayGeneration: openedId.gatewayGeneration } : {}),
    });
  };
  // 自动重订阅换发新 opened identity 时，同步重绑 Stage A Composer 并作废旧 ContextMeter。
  const unsubscribeIdentity = workflow.onIdentityChange(() => {
    if (!disposed) publishOpened();
  });
  effect(() => {
    if (disposed || !composerReady() || !stageAComposer) return;
    const cfg = effectiveConfig();
    if (!cfg) return;
    props.onComposerChromeChange?.({
      permission: displayedPermission(cfg),
      model: pickerModel(),
      effort: ((cfg.parameters?.reasoningEffort) ?? "default") as Effort | "default",
      tier: cfg.parameters?.serviceTier === "fast" ? "fast" : "default",
      catalog: currentCatalog(),
      usage: usageState(),
    });
  });
  // 冷历史激活后订阅和 Composer 会同时换代，不能在 await 前捕获旧 Composer。
  const liveComposer = async () => {
    if (!await workflow.ensureLive(syncSnapshot) || disposed || !stageAComposer ||
        workflow.sessionIdentity() !== stageAComposer.owner) throw Error("Session unavailable");
    return stageAComposer;
  };
  const retryPanel = async (panel: "model" | "context") => {
    const owner = boundOwner;
    if (disposed || activatingPanel) return;
    if (!owner) {
      if (panel === "model" && local()) return refreshCatalog();
      return;
    }
    if (shellHost?.composerLive?.(owner)) {
      return panel === "model" ? refreshCatalog() : refreshUsage();
    }
    // 持久历史没有实时租约。用户主动重试时激活，与发送共用原连接和代际校验。
    activatingPanel = panel;
    if (panel === "model") {
      ++catalogRequest;
      catalogState.set({ kind: "loading" });
    }
    try {
      if (!await workflow.ensureLive(syncSnapshot)) throw Error("CORE_UNAVAILABLE");
      if (disposed || workflow.sessionIdentity() !== boundOwner) return;
      // 新订阅已自动读取配置、目录和用量，用户收起的面板保持关闭。
      if (boundOwner !== owner) return;
      if (panel === "model") await refreshCatalog();
      else await refreshUsage();
    } catch {
      if (!disposed && boundOwner === owner) {
        const message = tr("The project service is unavailable.");
        if (panel === "model") catalogState.set({ kind: "error", message });
        else usageState.set({ kind: "error", error: Error(message) });
      }
    } finally {
      activatingPanel = undefined;
    }
  };
  const restore = async () => {
    const seqAtStart = localMutationSeq;
    const saved = await props.store?.loadDraft(props.projectId, props.threadId);
    if (!disposed && saved && localMutationSeq === seqAtStart) {
      workflow.setDraftRevision(Math.max(workflow.currentDraftRevision(), saved.revision));
      batch(() => {
        attachments.set(saved.attachments ?? []);
        pendingUploads.set(saved.files ?? []);
        pastedBlocks.set(saved.pastedBlocks ?? []);
        composerState.set(composer.setDraft(saved.text));
        cursorPos.set(saved.text.length);
      });
      if (restoring?.has(saved.revision)) clearSubmittedDraft(saved.revision);
    }
    if (!disposed) {
      if (workflow.bridge.pendingUnknownCount) reading.set(workflow.readSnapshot());
      outbox?.restore(props.adapter, saved);
    }
    restoring = undefined;
    if (disposed) return;
    let openingInitial = true;
    let initialOpenedSnapshot: ReadingSnapshot | undefined;
    const state = await workflow.open((snap) => {
      if (openingInitial) {
        initialOpenedSnapshot = snap;
      } else {
        syncSnapshot(snap);
      }
    });
    openingInitial = false;
    if (disposed) return;
    // 将首屏历史快照与 Composer 就绪态合入同一响应式批次，确保历史与工具栏同帧落地。
    batch(() => {
      syncSnapshot(initialOpenedSnapshot ?? state);
      publishOpened();
    });
    void retryUploads();
    if (state.pendingUnknownCount && props.capabilities.canCheckReceipt)
      await workflow.reconcileUnknown(() => clearSubmittedDraft(), syncSnapshot);
  };
  if (local()) void refreshCatalog();
  const restored = restore().catch((e) => {
    if (!disposed) {
      props.onSessionOpened?.({
        ok: false,
        projectId: props.projectId,
        threadId: props.threadId,
        error: e instanceof Error ? e.message : String(e),
      });
    }
    error.set(
      e?.rpcError && e.code === "LIMIT_EXCEEDED" ? e.message :
      e?.message === "PERSISTED_HISTORY_NOT_NEGOTIATED"
        ? tr("Restart the older Host when idle to load saved history.")
        : e?.code === "PERSISTED_HISTORY_UNAVAILABLE"
          ? tr("Saved history unavailable.")
          : tr("Could not open this conversation."),
    );
  });
  cleanup(() => {
    disposed = true;
    recovery?.stop();
    unsubscribeRows?.();
    unsubscribeDeferred?.();
    unsubscribeIdentity();
    unsubscribeSubmissions?.();
    unsubscribeSubmissions = undefined;
    unsubscribeAdvanced?.();
    unsubscribeAdvanced = undefined;
    advancedChat?.dispose();
    advancedChat = null;
    stageAComposer?.usage.invalidate();
    stageAComposer = null;
    boundOwner = undefined;
    suggestionOwner.set(undefined);
    composerReady.set(false);
    props.onDispose?.();
    props.onComposerObserver?.(null);
    stopStream();
    workflow.dispose();
  });

  const handleLoad1500 = () => {
    stopStream();
    error.set("");
    const turns = buildSyntheticTurns(1500);
    const result = workflow.installSyntheticBenchmark(turns, syncSnapshot);
    publishBenchmark({
      ...benchmark(),
      turnCount: result.turnCount,
      installMs: result.installMs,
      streaming: false,
    });
  };

  const runStream64KiB = (mode: "live" | "burst") => {
    stopStream();
    error.set("");
    const chunks = buildStreamingChunks64KiB(200);
    demoReplySeq += 1;
    const turnId = `bench-stream-turn-${demoReplySeq}`;
    const itemId = `bench-stream-item-${demoReplySeq}`;
    const started = Date.now();
    let wireBytes = 0;
    let chars = 0;

    const userItemId = `${itemId}-u`;
    const first = workflow.applySyntheticPatch(
      {
        turns: [
          {
            id: turnId,
            head: { id: turnId, status: "inProgress" },
            order: [userItemId, itemId],
            items: [
              {
                id: userItemId,
                value: {
                  id: userItemId,
                  type: "userMessage",
                  text:
                    mode === "live"
                      ? tr("Streaming 64 KiB in 200 steps. Scroll or switch input methods during output.")
                      : tr("Starting a 64 KiB burst in 200 steps."),
                },
              },
              {
                id: itemId,
                value: {
                  id: itemId,
                  type: "agentMessage",
                  text: chunks[0],
                },
              },
            ],
          },
        ],
      },
      syncSnapshot,
    );
    wireBytes += first.wireBytes;
    chars += chunks[0].length;

    if (mode === "burst") {
      for (let i = 1; i < chunks.length; i += 1) {
        const isLast = i === chunks.length - 1;
        const step = workflow.applySyntheticPatch(
          {
            turns: [{ id: turnId, items: [{ id: itemId, textAppend: chunks[i] }] }],
          },
          isLast ? syncSnapshot : undefined,
        );
        wireBytes += step.wireBytes;
        chars += chunks[i].length;
      }
      publishBenchmark({
        ...benchmark(),
        turnCount: snapshot().turns.length,
        streamSteps: chunks.length,
        streamTotalSteps: chunks.length,
        streamMs: Math.max(0, Date.now() - started),
        streamWireBytes: wireBytes,
        streamChars: chars,
        streaming: false,
      });
      return;
    }

    let stepIndex = 1;
    publishBenchmark({
      ...benchmark(),
      turnCount: snapshot().turns.length,
      streamSteps: 1,
      streamTotalSteps: chunks.length,
      streamMs: 0,
      streamWireBytes: wireBytes,
      streamChars: chars,
      streaming: true,
    });
    streamTimer = setInterval(() => {
      if (disposed || streamTimer === undefined) return;
      if (stepIndex >= chunks.length) {
        stopStream();
        syncSnapshot(workflow.readSnapshot());
        publishBenchmark({
          ...benchmark(),
          turnCount: snapshot().turns.length,
          streamSteps: chunks.length,
          streamTotalSteps: chunks.length,
          streamMs: Math.max(0, Date.now() - started),
          streamWireBytes: wireBytes,
          streamChars: chars,
          streaming: false,
        });
        return;
      }
      const chunk = chunks[stepIndex];
      const applied = workflow.applySyntheticPatch({
        turns: [{ id: turnId, items: [{ id: itemId, textAppend: chunk }] }],
      });
      wireBytes += applied.wireBytes;
      chars += chunk.length;
      stepIndex += 1;
      const done = stepIndex >= chunks.length;
      if (done) {
        stopStream();
        syncSnapshot(workflow.readSnapshot());
      } else {
        // 合成压测仅改写末尾项，避免每 16ms 跨 FFI 重序列化全部 1,500 轮；结束时与 Rust 权威快照全量对账。
        const current = snapshot();
        const updatedTurns = current.turns.slice();
        const lastTurn = updatedTurns[updatedTurns.length - 1];
        if (lastTurn && lastTurn.id === turnId) {
          updatedTurns[updatedTurns.length - 1] = {
            ...lastTurn,
            items: lastTurn.items.map((entry) =>
              entry.id === itemId ? { ...entry, text: entry.text + chunk } : entry,
            ),
          };
          reading.set({ ...current, turns: updatedTurns });
        }
      }
      publishBenchmark({
        ...benchmark(),
        turnCount: snapshot().turns.length,
        streamSteps: stepIndex,
        streamTotalSteps: chunks.length,
        streamMs: Math.max(0, Date.now() - started),
        streamWireBytes: wireBytes,
        streamChars: chars,
        streaming: !done,
      });
    }, 16);
  };

  const handleResetDemo = () => {
    stopStream();
    error.set("");
    void workflow.open((next) => {
      syncSnapshot(next);
      publishBenchmark({ turnCount: next.turns.length, streaming: false });
    });
  };

  const activeTrigger = () => {
    if (openOverlay() !== "none" || composerState().isComposing || props.demo) return;
    const text = composerState().draft;
    const trig = triggerAt(text, Math.min(cursorPos(), text.length));
    if (!trig) return undefined;
    const sig = `${trig.symbol}:${trig.start}:${trig.query}`;
    if (dismissedTrigger() === sig) return undefined;
    return trig;
  };

  const dismissSuggestions = () => {
    const trig = activeTrigger();
    if (trig) dismissedTrigger.set(`${trig.symbol}:${trig.start}:${trig.query}`);
  };
  const swarmAvailable = () => {
    const cfg = effectiveConfig();
    const kind = snapshot().conversation?.kind;
    return Boolean(props.swarmAvailable?.() && props.swarm?.available(props) && props.capabilities.canSend && !cold()?.readOnly &&
      !cfg?.readOnly && !cfg?.profile?.readOnly && !cfg?.options?.readOnly &&
      kind !== "side" && kind !== "subagent" && !goalMode());
  };
  const suggestions = composerSuggestions({
    swarmAvailable,
    trigger: activeTrigger,
    menuOpen: () => openOverlay() === "mode",
    target: () => {
      const owner = suggestionOwner();
      return owner && shellHost ? {
        host: shellHost, threadId: owner.threadId,
        project: { projectId: owner.projectId, serviceGeneration: owner.serviceGeneration, alias: props.projectAlias },
      } : undefined;
    },
    threads: () => props.projectThreads ?? [],
    accept: item => handleSelectCandidate(item),
    dismiss: dismissSuggestions,
  });
  const selectionChanged = ({ start, end }: { start: number; end: number }) => {
    if (start !== end) return dismissSuggestions();
    if (cursorPos() !== end) {
      cursorPos.set(end);
      suggestions.index.set(0);
      dismissedTrigger.set(null);
    }
  };

  const getPromptHistory = () => {
    const turns = snapshot().turns;
    if (turns.length !== historyTurnCount) {
      historyTurnCount = turns.length;
      promptHist = new History(
        promptHistory(
          turns.map((turn) => ({
            continuedFromTurnId: turn.continuedFromTurnId,
            goal: turn.goal,
            items: turn.items.map((item) => ({
              type: item.type,
              content: item.content
                ? item.content.map((part) =>
                    typeof part === "string" ? { type: "text", text: part } : part,
                  )
                : item.text
                  ? [{ type: "text", text: item.text }]
                  : undefined,
            })),
          })),
        ),
      );
    }
    return promptHist;
  };

  const handleCheckSubmission = () => {
    const ctrl = stageAComposer;
    const pendingBefore = ctrl?.submissions.sendPending ?? ctrl?.submissions.queuePending.find(p => !p.sending);
    if (!ctrl || !pendingBefore || checkingSubmission() || pendingBefore.sending) return;
    if (pendingBefore.outboxId) return recovery?.wake();
    const pendingRev = pendingBefore.draftRevision;
    checkingSubmission.set(true);
    error.set("");
    void ctrl
      .check()
      .then((receipt) => {
        if (pendingBefore.method === "desktop.command" && receipt?.turnId)
          turns.started(pendingBefore.commandId, receipt.turnId);
        if (disposed) return;
        if (receipt) {
          // 查回执确认已接受后，仅当草稿修订未变更时清掉已提交原文，防止留原稿二发。
          if (pendingRev !== undefined) clearSubmittedDraft(pendingRev);
          infoNotice.set(tr("Pending command confirmed."));
          void refreshInspect();
        }
      })
      .catch((e) => {
        if (!disposed) error.set(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!disposed) {
          checkingSubmission.set(false);
          syncSubmissionPending();
        }
      });
  };

  const handleRecoverSide = () => {
    const ctrl = stageAComposer;
    const pendingBefore = ctrl?.pendingSide;
    if (!ctrl || !pendingBefore || recoveringSide() || pendingBefore.sending) return;
    const pendingRev = pendingBefore.draftRevision;
    recoveringSide.set(true);
    error.set("");
    void ctrl
      .recoverSide()
      .then((res) => {
        if (disposed) return;
        if (res.confirmed && res.threadId) {
          if (pendingRev !== undefined) clearSubmittedDraft(pendingRev);
          props.onOpenSideThread?.({
            requestId: res.requestId ?? pendingBefore.requestId,
            threadId: res.threadId,
          });
        } else if (res.confirmed) {
          infoNotice.set(tr("Original side chat request was rejected; lock cleared."));
        } else {
          infoNotice.set(tr("Side chat request status is still unconfirmed."));
        }
      })
      .catch((e) => {
        if (!disposed) error.set(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!disposed) {
          recoveringSide.set(false);
          syncSubmissionPending();
        }
      });
  };

  const handleCheckCompact = () => {
    const ctrl = stageAComposer;
    const pendingBefore = ctrl?.pendingCompact;
    if (!ctrl || !pendingBefore || checkingCompact() || pendingBefore.sending) return;
    const pendingRev = pendingBefore.draftRevision;
    checkingCompact.set(true);
    error.set("");
    void ctrl
      .checkCompact()
      .then((status) => {
        if (disposed) return;
        if (status === "accepted") {
          if (pendingRev !== undefined) clearSubmittedDraft(pendingRev);
          infoNotice.set(tr("Context compaction confirmed."));
        } else if (status === "rejected") {
          error.set(tr("Context compaction was rejected."));
        } else {
          infoNotice.set(tr("Context compaction status is still unconfirmed."));
        }
      })
      .catch((e) => {
        if (!disposed) error.set(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!disposed) {
          checkingCompact.set(false);
          syncSubmissionPending();
        }
      });
  };

  const handleModelSelect = (
    row: ModelOption,
    effort?: Effort | "default",
    tier?: "default" | "fast",
  ) => {
    if (local()) {
      if (effort !== undefined) changeEffort(effort);
      else editLocal({ model: { providerId: row.providerId, modelId: row.modelId } }, row);
      return;
    }
    const ctrl = stageAComposer;
    const cfg = effectiveConfig();
    if (!ctrl || !cfg || configuring() || submissionPending()) return;
    configuring.set(true);
    error.set("");
    const select = async () => {
      let owner = ctrl;
      if (shellHost?.composerLive?.(ctrl.owner) === false) {
        // 浏览持久目录无需启动项目。仅在选择时唤醒，并按新订阅复核模型、参数和原配置版本。
        if (!await workflow.ensureLive(syncSnapshot) || disposed || !stageAComposer) return;
        owner = stageAComposer;
        await initialCatalog;
        if (disposed || owner !== stageAComposer || workflow.sessionIdentity() !== owner.owner) return;
        const catalog = currentCatalog();
        const fresh = catalog && modelGroups(catalog).get(row.providerId)?.find(m => m.modelId === row.modelId);
        if (!fresh?.available || catalog?.serviceGeneration !== owner.owner.serviceGeneration ||
            effectiveConfig()?.revision !== cfg.revision) throw Error("Catalog changed");
        row = fresh;
      }
      const result = await owner.model(cfg, row, effort, tier);
      if (disposed || stageAComposer !== owner) return;
      const revision = configurationRevision(result);
      if (revision !== undefined && revision > cfg.revision) {
        const same = cfg.model?.providerId === row.providerId && cfg.model.modelId === row.modelId;
        applyInspectedConfig(owner, {
          ...cfg, revision, model: { providerId: row.providerId, modelId: row.modelId },
          parameters: { ...(same && cfg.parameters), ...(effort && { reasoningEffort: effort }), ...(tier && { serviceTier: tier }) },
        });
      }
      await refreshInspect();
    };
    void select()
      .catch((e) => {
        if (!disposed) error.set(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!disposed) {
          configuring.set(false);
          syncSubmissionPending();
        }
      });
  };

  const liveConfiguration = async (revision: number) => {
    const current = await liveComposer();
    const config = effectiveConfig();
    if (disposed || current !== stageAComposer || config?.revision !== revision)
      throw Error("Configuration changed");
    return { current, config };
  };

  const handlePermissionSelect = (preset: Permission) => {
    const state = cold();
    if (state?.local) {
      if (!state.menu.choices.some(choice => choice.id === preset && !choice.disabled)) return;
      editLocal({ options: { permissionPreset: preset } });
      openOverlay.set("none");
      return;
    }
    const ctrl = stageAComposer;
    const cfg = effectiveConfig();
    if (!ctrl || !cfg || configuring() || submissionPending()) return;
    configuring.set(true);
    error.set("");
    void liveConfiguration(cfg.revision)
      .then(({ current, config }) => {
        const menu = permissionMenu(
          currentCatalog()?.features, config, config.readOnly === true && !isPlan(config),
        );
        return current.permission(config, preset, menu, prefs);
      })
      .then(() => {
        if (!disposed) {
          openOverlay.set("none");
          void refreshInspect();
        }
      })
      .catch((e) => {
        if (!disposed) error.set(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!disposed) {
          configuring.set(false);
          syncSubmissionPending();
        }
      });
  };

  const handleTogglePlan = (next: boolean) => {
    if (deferredBusy() || blockFallback()) return;
    const ctrl = stageAComposer;
    const cfg = effectiveConfig();
    if (!ctrl || !cfg || configuring() || submissionPending()) return;
    configuring.set(true);
    error.set("");
    if (next) goalMode.set(false);
    void liveConfiguration(cfg.revision)
      .then(({ current, config }) => current.plan(config, next))
      .then(() => {
        if (!disposed) void refreshInspect();
      })
      .catch((e) => {
        if (!disposed) error.set(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!disposed) {
          configuring.set(false);
          syncSubmissionPending();
        }
      });
  };

  const isPlanApprovalAllowed = (draftText = composerState().draft) => {
    const cfg = effectiveConfig();
    return !pendingUploads().length && canApprovePlan({
      config: cfg,
      snapshot: snapshot(),
      draftText,
      pastedBlocks: pastedBlocks(),
      attachments: attachments(),
      chips: chips(),
      pendingLock: Boolean(
        deferredBusy() ||
          sending() ||
          configuring() ||
          submissionPending() ||
          sidePending() ||
          compactPending() ||
          runningTurn(),
      ),
      canSendCapability: props.capabilities.canSend,
    });
  };

  const handleApprovePlan = () => {
    if (deferredBusy() || blockFallback()) return;
    const ctrl = stageAComposer;
    const cfg = effectiveConfig();
    if (!ctrl || !cfg || !isPlanApprovalAllowed()) return;
    const draftRev = workflow.currentDraftRevision();
    sending.set(true);
    error.set("");
    void liveConfiguration(cfg.revision)
      .then(({ current, config }) => current.approve(
        config,
        {
          text: tr("Approve and execute the plan above."),
          attachments: [],
          draftRevision: draftRev,
        },
        () => workflow.currentDraftRevision(),
      ))
      .then(() => {
        if (!disposed) {
          clearSubmittedDraft(draftRev);
          void refreshInspect();
        }
      })
      .catch((e) => {
        if (!disposed) error.set(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!disposed) {
          sending.set(false);
          syncSubmissionPending();
        }
      });
  };

  const handleQueueEdit = async (edit: Edit): Promise<boolean> => {
    const ctrl = stageAComposer;
    const queue = snapshot().desktop?.queue;
    if (!ctrl || !queue || configuring() || submissionPending()) return false;
    error.set("");
    try {
      await ctrl.edit(queue, edit, currentCatalog()?.features?.idleQueueSteer === true);
      return true;
    } catch (e) {
      // An uncertain mutation already has an action-specific notice. Keep unrelated errors visible.
      const pending = ctrl.submissions.queuePending.some(p => !p.sending && (
        "id" in edit ? p.targetQueueItemId === edit.id :
        edit.kind === "reorder" ? p.operation === "queueReorder" :
        p.operation === (edit.kind === "pause" ? "queuePause" : "queueResume")
      ));
      if (!disposed && !pending && !ctrl.submissions.sendPending) error.set(e instanceof Error ? e.message : String(e));
      return false;
    }
  };

  const handlePasteText = (raw: string) => {
    if (!raw) return;
    const parsed = paste(raw);
    if (parsed.kind === "pasted-text") {
      const nextBlocks: PastedBlock[] = [
        ...pastedBlocks(),
        { kind: "pasted-text", text: parsed.text, id: createPastedBlockId() },
      ];
      pastedBlocks.set(nextBlocks);
      commitDraftMutation(
        { kind: "set_pasted_blocks", pastedBlocks: nextBlocks },
        composer.snapshot().draft,
      );
      return;
    }
    const cur = composer.snapshot().draft;
    const pos = Math.min(cursorPos(), cur.length);
    const next = cur.slice(0, pos) + parsed.text + cur.slice(pos);
    handleDraftChange(next, pos + parsed.text.length, true);
  };

  const currentModeRestrictions = () => {
    const cfg = effectiveConfig();
    const snap = snapshot();
    const desktop = snap.desktop;
    const planActive = Boolean(cfg && isPlan(cfg));
    return computeModeRestrictions({
      running: Boolean(runningTurn()),
      readOnly: cfg?.readOnly === true || cfg?.options?.readOnly === true,
      profileReadOnly: cfg?.profile?.readOnly === true,
      isPlanActive: planActive,
      isSideConversation: snap.conversation?.kind === "side",
      isTaskSession: Boolean(desktop?.task || desktop?.taskRun),
      hasActiveGoal: Boolean(snap.goals?.goal),
      hasAttachments: fileCount() > 0,
      goalsSupported: catalogSupportsGoals(currentCatalog()),
      canSend: snap.canSend,
      pendingLock: Boolean(submissionPending() || sidePending() || compactPending()),
    });
  };

  const handleSelectCandidate = (item: Candidate, insert = false) => {
    const trig = insert ? { symbol: "/", start: cursorPos(), end: cursorPos(), query: "" } : activeTrigger();
    if (!trig) return;
    queueMicrotask(() => {
      if (disposed) return;
      input?.focus();
      input?.setSelection(cursorPos());
    });
    if (item.kind === "command") {
      if (item.id === "side" || item.id === "btw" || item.id === "swarm") {
        const replaced = replaceTriggerRange(composer.snapshot().draft, trig, `/${item.id} `);
        handleDraftChange(replaced.text, replaced.cursor, true);
        return;
      }
      if (item.id === "files") {
        const replaced = replaceTriggerRange(composer.snapshot().draft, trig, "@");
        handleDraftChange(replaced.text, replaced.cursor, true);
        return;
      }
      if (item.id === "compact") {
        if (fileCount() > 0) {
          error.set(tr("Context compaction does not accept attachments. Remove attachments first."));
          return;
        }
        if (compactPending()) {
          error.set(tr("Previous context compaction is awaiting confirmation."));
          return;
        }
        const replaced = replaceTriggerRange(composer.snapshot().draft, trig, "");
        handleDraftChange(replaced.text, replaced.cursor, true);
        if (stageAComposer) {
          void liveComposer().then(current => current.compact())
            .then(() => {
              if (!disposed) infoNotice.set(tr("Context compaction requested."));
            })
            .catch((e) => {
              if (!disposed) error.set(e instanceof Error ? e.message : String(e));
            })
            .finally(() => {
              if (!disposed) syncSubmissionPending();
            });
        }
        return;
      }
      const replaced = replaceTriggerRange(composer.snapshot().draft, trig, "");
      handleDraftChange(replaced.text, replaced.cursor, true);
      if (item.id === "plan") {
        const cfg = effectiveConfig();
        if (cfg) handleTogglePlan(!isPlan(cfg));
      } else if (item.id === "goal") {
        if (!goalMode()) {
          const rest = currentModeRestrictions();
          if (rest.goalDisabledReason) {
            error.set(rest.goalDisabledReason);
            return;
          }
        }
        goalMode.set(!goalMode());
      } else if (item.id === "upload") {
        void pick();
      }
      return;
    }
    const prefix = item.kind === "skill" ? "$" : "@";
    const replaced = replaceTriggerRange(
      composer.snapshot().draft,
      trig,
      `${prefix}${item.label} `,
    );
    handleDraftChange(replaced.text, replaced.cursor, true);
    const chipKey = `${item.kind}:${item.id}`;
    if (!chips().some((c) => c.key === chipKey)) {
      chips.set([
        ...chips(),
        {
          key: chipKey,
          kind: item.kind,
          id: item.id,
          label: item.label,
          revision: item.revision,
        },
      ]);
    }
  };

  const pipelineActive = () => Boolean(submissionPending()?.outboxId && submissionPending()?.sending);
  const openingCreation = () => !composerReady() && !!outgoing?.opening && !outbox?.delta && !!shellHost?.authority?.() &&
    threadScope === scopeKey(shellHost, props, props.threadId) && !props.demo &&
    !fileCount() && !goalMode() && !props.swarm?.direct(props) &&
    !/^\/(?:side|btw|compact)(?:\s|$)/.test(composerState().draft.trimStart());
  const worktreeBlocked = () => {
    const tree = props.worktreeModel?.()?.tree();
    return !!tree && setupGate(tree) !== "ready";
  };
  const threadCapture = () => Boolean(composerReady() && outgoing && effectiveConfig() && !props.demo &&
    stageAComposer?.submissions.key === threadScope &&
    (shellHost?.authority?.() ? scopeKey(shellHost, props, props.threadId) === threadScope : snapshot().freshness === "stale"));
  const deferredReady = () => !dispatchBlocked() && !localRows().some(row => row.status === "waiting");
  const steerRequested = (mode = busyMode(), text?: string) => mode === "steer" &&
    !/^\/[A-Za-z0-9_-]/.test((text ?? composeFinalMessageText(composerState().draft, pastedBlocks(), chips())).trimStart());
  const ordinaryDeferred = (steer: boolean, hasQuotes: boolean) => {
    const state = cold();
    return !!state && !props.demo && !outbox?.exclusive && deferredCapture({
      blocked: !!state.blocked || !!restoring || !deferredReady(),
      local: state.local,
      live: threadCapture() && outbox?.rejectedSelectionRevision !== workflow.currentDraftRevision(),
      configureLocked: !!threadScope && Submissions.configuring(threadScope),
      hasFiles: fileCount() > 0, hasQuotes, delta: !!outbox?.delta,
      steer: steer && !!(runningTurn() || turns.acceptedTurn || turns.pendingStart),
    });
  };
  const available = (localCapture = false) => {
    const snap = snapshot(), state = cold(), config = effectiveConfig();
    if (threadScope && shellHost?.authority?.() && scopeKey(shellHost, props, props.threadId) !== threadScope) return false;
    if (deferredBusy() && (!localCapture || outbox?.exclusive)) return false;
    if (worktreeBlocked() || snap.desktop?.archived || snap.writable === false ||
        (config && !isPlan(config) && (config.readOnly || config.profile?.readOnly || config.options?.readOnly))) return false;
    // An interrupted connection can keep a previously writable editor. Dispatch still needs a fresh lease.
    if (localCapture && snap.freshness === "stale" && snap.writable === true && dispatchBlocked())
      return !outbox?.delta && !props.coldProject?.summary?.desktop?.archived;
    if (state?.readOnly || (state && !localCapture && !threadCapture() && shellHost?.authority?.() &&
        Submissions.busy(scopeKey(shellHost, props, props.threadId)))) return false;
    if (!composerReady() && outgoing?.opening) return openingCreation();
    return snap.canSend || state?.local === true;
  };
  const inputBlocked = (localCapture = false) => disposed || stoppingTurn() || !props.capabilities.canSend ||
    !available(localCapture) || sending() || picking() || configuring() ||
    submissionPending()?.operation === "configure" || (threadScope && Submissions.configuring(threadScope)) ||
    sidePending() || compactPending();
  const dispatchBlocked = () => !canDispatch(localRows(), Boolean(submissionPending()), snapshot().pendingUnknownCount);
  const sendBlocked = () => inputBlocked() || dispatchBlocked();
  const captureAllowed = (mode = busyMode()) => {
    const state = composerState();
    const plain = ordinaryDeferred(steerRequested(mode), !!advancedChat?.captureReferences().conversationQuotes.length);
    const ordinary = (plain || (threadCapture() && !deferredBusy())) && !goalMode() && !props.swarm?.direct(props) &&
      !/^\/(?:side|btw|compact|swarm)(?:\s|$)/.test(state.draft.trimStart());
    return canCapture({
      hasContent: Boolean(state.draft.trim() || attachments().length || pastedBlocks().length || pendingUploads().length),
      composing: state.isComposing,
      invalidAttachment: !!missingAttachments(attachments()).length,
      archived: snapshot().desktop?.archived,
      writable: !inputBlocked(ordinary),
      permitted: props.capabilities.canSend,
      localOutbox: ordinary,
      dispatchReady: !dispatchBlocked(),
    });
  };

  const drain = async () => {
    if (!outgoing || !stageAComposer || sendBlocked() || !threadCapture() || !shellHost?.authority?.()) return;
    outgoing.project(snapshot());
    const settings = cold();
    const revisionAtOpen = settings?.expectedConfigRevision;
    if (outbox && !restoring && !settings?.blocked && revisionAtOpen !== undefined &&
        batch(() => outbox.adoptCreation(outgoing, props.adapter,
          props.coldProject?.logicalProjectId ?? props.projectId, revisionAtOpen))) return;
    const job = outgoing.take(runningTurn()?.id);
    if (!job) return;
    const { row, target } = job;
    // 线程草稿修订从 1 开始。创建阶段已清稿的行用 0，避免账本回退到当前输入框修订。
    const { revision, draftRevision = 0, conversationQuotes } = row.context;
    let current = stageAComposer;
    let ledgerId: string | undefined;
    try {
      current = (await liveConfiguration(revision)).current;
      if (turns.turnStoppingSnapshot()) throw Error(tr("Message not sent. Review settings and send again."));
      if (!target && !conversationQuotes?.length) {
        // 保留普通空闲发送的原生持久账本，清稿权已经在入队时消费。
        ledgerId = crypto.randomUUID();
        outgoing.pending(row.id, ledgerId);
        await workflow.submit(ledgerId, row.text, () => {}, syncSnapshot, row.files, draftRevision);
        if (outgoing.rows.some(item => item.id === row.id && item.status === "active"))
          outgoing.reject(row.id, tr("Session unavailable"), workflow.bridge.pendingUnknownCount || disposed ? ledgerId : undefined);
      } else {
        const result = await current.send(revision, {
          text: row.text, attachments: row.files, conversationQuotes, draftRevision,
        }, target, row.id);
        outgoing.accept(row.id, messageReceipt(result));
        if (disposed) dispatchAcceptedStop(current.owner.serviceGeneration);
      }
      if (!disposed) outgoing.project(snapshot());
    } catch (cause) {
      const pending = current.submissions.sendPending;
      const unknown = pending?.outboxId === row.id ? pending.commandId :
        workflow.bridge.pendingUnknownCount ? ledgerId : undefined;
      outgoing.reject(row.id, cause instanceof Error ? cause.message : String(cause), unknown);
    }
  };

  // 附件选择、配置变更及断线恢复都可能暂时阻塞队首。只在准入条件恢复后继续。
  effect(() => {
    if (composerReady() && localRows().some(row => row.status === "waiting") && !sendBlocked())
      queueMicrotask(() => void drain());
  });

  const submitMessage = (
    message: Parameters<Composer["send"]>[1],
    mode: "queue" | "steer",
    onAccepted?: () => void,
  ) => {
    const cfg = effectiveConfig();
    if (stoppingTurn() || blockFallback() || !stageAComposer || !cfg) return false;
    const activeTurn = runningTurn();
    sending.set(true);
    error.set("");
    void liveConfiguration(cfg.revision)
      .then(({ current, config }) => {
        if (turns.turnStoppingSnapshot()) throw Error(tr("Message not sent. Review settings and send again."));
        return current.send(config.revision, message, activeTurn ? { turnId: activeTurn.id, mode } : undefined);
      })
      .then(() => {
        if (!disposed) onAccepted?.();
      })
      .catch((e) => {
        if (!disposed) error.set(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!disposed) {
          sending.set(false);
          syncSubmissionPending();
        }
      });
    return true;
  };

  const handleSend = (overrideBusyMode?: "queue" | "steer") => {
    const state = composer.snapshot();
    if (state.isComposing) return;
    if (canContinue()) return continueExecution();
    if (!captureAllowed(overrideBusyMode)) {
      if (missingAttachments(attachments()).length > 0) error.set(tr("Re-attach missing files before sending."));
      return;
    }
    if (openingCreation()) {
      const revision = workflow.currentDraftRevision();
      const text = composeFinalMessageText(state.draft, pastedBlocks(), chips());
      batch(() => {
        if (outgoing?.enqueueOpening(text)) clearSubmittedDraft(revision);
      });
      return;
    }
    if (pendingUploads().length) {
      void retryUploads();
      return;
    }
    const brief = swarmBrief(state.draft);
    const text = composeFinalMessageText(brief ?? state.draft, pastedBlocks(), chips());
    if (brief === undefined && !(cold() ? text.trim() : text) && attachments().length === 0) return;

    const draftRev = workflow.currentDraftRevision();
    gate.set("");
    outbox?.dismissRejection();

    // 引用随附件增删。仅在派发时展开，三条发送路径共用相同的非指令标记。
    const citations: string[] = [];
    const filesToSend = attachments().map(original => {
      const size = localImage(original)?.size;
      if (size) imageSizes.set(original.url, size);
      if (!original.browserCitation) return original;
      const { browserCitation, ...file } = original;
      if (browserCitation) {
        const block = browserCitationPrefix +
          JSON.stringify({ image: file.url, source: browserCitation.source, rect: browserCitation.rect, snippet:browserCitation.snippet, rules:browserCitation.rules });
        if (!text.includes(block)) citations.push(block);
      }
      return file;
    });
    const messageText = citations.length ? [text, ...citations].filter(Boolean).join("\n\n") : text;

    if (brief !== undefined) {
      const swarm = props.swarm;
      const cfg = effectiveConfig();
      if (!swarm || !swarmAvailable() || !cfg || outbox?.delta || localRows().some(row => row.status === "active" || row.status === "waiting")) {
        error.set(tr("Swarm is unavailable for this conversation."));
        return;
      }
      const references = advancedChat?.captureReferences();
      if (!text && (fileCount() || references?.conversationQuotes.length)) {
        error.set(tr("Add a task to send attachments or references."));
        return;
      }
      sending.set(true);
      error.set("");
      void (async () => {
        const { current } = await liveConfiguration(cfg.revision);
        await swarm.ensureCoordinator(props);
        if (disposed || current !== stageAComposer || !swarmAvailable() || effectiveConfig()?.revision !== cfg.revision)
          throw Error(tr("Session unavailable"));
        if (!text) {
          props.expandSwarm?.();
        } else {
          props.onSwarmLaunched?.();
          const turn = runningTurn();
          await current.send(cfg.revision, {
            text: swarmMessage(messageText), attachments: filesToSend, draftRevision: draftRev,
            conversationQuotes: references?.conversationQuotes,
          }, turn ? { turnId: turn.id, mode: "queue" } : undefined);
          if (!disposed && references) advancedChat?.consumeReferences(references.ids);
        }
        if (!disposed) clearSubmittedDraft(draftRev);
      })().catch(cause => {
        if (!disposed) error.set(cause instanceof Error ? cause.message : String(cause));
      }).finally(() => {
        if (!disposed) {
          sending.set(false);
          syncSubmissionPending();
        }
      });
      return;
    }
    const direct = props.swarm?.direct(props);
    if (localRows().some(row => row.status === "active" || row.status === "waiting") &&
        (direct || goalMode() || /^\/(?:side|btw|compact)(?:\s|$)/.test(text))) return;
    if (direct) {
      const identity = workflow.sessionIdentity();
      if (!identity || !shellHost?.composerLive?.(identity)) {
        error.set(tr("Session unavailable"));
        return;
      }
      if (fileCount() || advancedChat?.captureReferences().conversationQuotes.length || outbox?.delta) {
        error.set(tr("Send text only to a member. Remove attachments, quotes and pending changes."));
        return;
      }
      sending.set(true);
      error.set("");
      void direct(text, identity.serviceGeneration).then(() => {
        if (!disposed) clearSubmittedDraft(draftRev);
      }).catch(cause => {
        if (!disposed) error.set(cause instanceof Error ? cause.message : String(cause));
      }).finally(() => { if (!disposed) sending.set(false); });
      return;
    }

    // `/side` 与 `/btw` 走 Stage A `Composer.side(text, draftRev)`，显式拦截附件，失败绝不清草稿。
    const sideMatch = /^\/(?:side|btw)\s+([\s\S]+)$/.exec(text);
    if (cold() && (sideMatch || text.trim() === "/compact" || goalMode()) && (!stageAComposer || blockFallback())) return;
    if (sideMatch && stageAComposer) {
      const sideText = sideMatch[1].trim();
      if (!sideText) return;
      if (fileCount() > 0) {
        error.set(tr("Side chat does not accept attachments. Remove attachments first."));
        return;
      }
      sending.set(true);
      error.set("");
      void liveComposer().then(current => current.side(sideText, draftRev))
        .then((res) => {
          if (disposed) return;
          clearSubmittedDraft(draftRev);
          props.onOpenSideThread?.(res);
        })
        .catch((e) => {
          if (!disposed) error.set(e instanceof Error ? e.message : String(e));
        })
        .finally(() => {
          if (!disposed) {
            sending.set(false);
            syncSubmissionPending();
          }
        });
      return;
    }

    // `/compact` 走 Stage A `Composer.compact(draftRev)`，显式拦截附件，受共享待决锁保护。
    if (/^\/compact\s*$/.test(text) && stageAComposer) {
      if (fileCount() > 0) {
        error.set(tr("Context compaction does not accept attachments. Remove attachments first."));
        return;
      }
      sending.set(true);
      error.set("");
      void liveComposer().then(current => current.compact(draftRev))
        .then(() => {
          if (disposed) return;
          clearSubmittedDraft(draftRev);
          infoNotice.set(tr("Context compaction requested."));
        })
        .catch((e) => {
          if (!disposed) error.set(e instanceof Error ? e.message : String(e));
        })
        .finally(() => {
          if (!disposed) {
            sending.set(false);
            syncSubmissionPending();
          }
        });
      return;
    }

    // Goal 模式走 Stage A `Composer.goal(revision, objective, draftRev)`（遵循顶层 goals.revision 与真实门控）。
    if (goalMode() && stageAComposer) {
      const rest = currentModeRestrictions();
      if (rest.goalDisabledReason) {
        error.set(rest.goalDisabledReason);
        return;
      }
      if (fileCount() > 0) {
        error.set(tr("Goal mode accepts text only. Remove attachments first."));
        return;
      }
      const goalRev = snapshot().goals?.revision ?? 0;
      sending.set(true);
      error.set("");
      void liveComposer().then(current => current.goal(goalRev, text, draftRev))
        .then(() => {
          if (!disposed) clearSubmittedDraft(draftRev);
        })
        .catch((e) => {
          if (!disposed) error.set(e instanceof Error ? e.message : String(e));
        })
        .finally(() => {
          if (!disposed) {
            sending.set(false);
            syncSubmissionPending();
          }
        });
      return;
    }

    // 运行中 Busy-Enter（Queue vs Steer）或携带划词引用时走 Stage A `Composer.send`。
    const capturedQuotes = advancedChat?.captureReferences();
    const hasQuotes = Boolean(capturedQuotes && capturedQuotes.conversationQuotes.length > 0);
    const settings = cold();
    const commands = props.adapter.deferred?.();
    const steer = steerRequested(overrideBusyMode, messageText);
    const plain = ordinaryDeferred(steer, hasQuotes);
    if (settings && commands && outbox && (plain || (settings.local && !hasQuotes && deferredReady()))) {
      if (restoring || (outbox.delta && settings.expectedConfigRevision === undefined)) {
        gate.set(
          tr("Waiting for conversation settings. Your draft is saved. Send again when ready."),
        );
        return;
      }
      const files = filesToSend.map(({ type, url, name, mimeType }) => ({
        type,
        url,
        ...(name !== undefined && { name }),
        ...(mimeType && { mimeType }),
      }));
      error.set("");
      void outbox
        .submit(
          props.adapter,
          commands,
          props.coldProject?.logicalProjectId ?? props.projectId,
          {
            ...outbox.delta,
            ...(settings.expectedConfigRevision !== undefined && {
              expectedConfigRevision: settings.expectedConfigRevision,
            }),
            executionProjectId: props.projectId,
            threadId: props.threadId,
            draftRevision: draftRev,
            text: messageText,
            ...(files.length && { attachments: files }),
          },
          attachments(),
          plain ? (!runningTurn() && !turns.acceptedTurn && !turns.pendingStart && !frame().optimistic
            ? "inline" : "queue") : undefined,
        )
        .catch(() => {
          if (!disposed) error.set(tr("Could not save draft"));
        });
      return;
    }
    if (blockFallback()) return;
    const config = effectiveConfig();
    if (outgoing && config && stageAComposer && !props.demo) {
      // 单一同步响应式批次：清空输入框、消费引用并插入本地乐观轮次（含 Frame-0 Working…），消除中间空输入闪烁帧。
      commitOptimisticSendTransaction({
        outgoing,
        message: {
          text: messageText,
          attachments: filesToSend,
          draftRevision: draftRev,
          ...(hasQuotes && { conversationQuotes: capturedQuotes!.conversationQuotes }),
        },
        configRevision: config.revision,
        steer,
        runningTurnId: runningTurn()?.id,
        consumeReferences: hasQuotes
          ? () => advancedChat?.consumeReferences(capturedQuotes!.ids)
          : undefined,
        clearDraft: () => clearSubmittedDraft(draftRev),
        clearError: () => error.set(""),
      });
      void drain();
      return;
    }
    if (runningTurn() || hasQuotes) {
      const started = submitMessage(
        {
          text: messageText,
          attachments: filesToSend,
          ...(hasQuotes ? { conversationQuotes: capturedQuotes!.conversationQuotes } : {}),
          draftRevision: draftRev,
        },
        overrideBusyMode ?? busyMode(),
        () => {
          if (hasQuotes) advancedChat?.consumeReferences(capturedQuotes!.ids);
          clearSubmittedDraft(draftRev);
        },
      );
      if (started || (settings && hasQuotes)) return;
    }

    // 普通空闲发送沿用既有 Rust 跨进程账本路径，一个动作仅调用一条发送路径。
    sending.set(true);
    const requestId = crypto.randomUUID();
    if (!props.demo) turns.beginDirect(requestId);
    void workflow
      .submit(
        requestId,
        messageText,
        () => {
          batch(() => {
            clearSubmittedDraft(draftRev);
            if (props.demo) {
              demoReplySeq += 1;
              const turnId = `demo-sent-${demoReplySeq}`;
              workflow.applySyntheticPatch(
                {
                  turns: [
                    {
                      id: turnId,
                      head: { id: turnId, status: "completed" },
                      order: [`${turnId}-u`, `${turnId}-a`],
                      items: [
                        {
                          id: `${turnId}-u`,
                          value: {
                            id: `${turnId}-u`,
                            type: "userMessage",
                            text: messageText,
                          },
                        },
                        {
                          id: `${turnId}-a`,
                          value: {
                            id: `${turnId}-a`,
                            type: "agentMessage",
                            text: tr("Offline demo received {0} characters: {1}. Connect to Host with {2}.", text.length, text, "node clients/nsh/scripts/dev-with-isolated-host.mjs"),
                          },
                        },
                      ],
                    },
                  ],
                },
                syncSnapshot,
              );
            }
          });
        },
        syncSnapshot,
        filesToSend,
      )
      .catch((e) => error.set(e instanceof Error ? e.message : String(e)))
      .finally(() => {
        if (!workflow.bridge.pendingUnknownCount) turns.endDirect(requestId);
        if (!disposed) sending.set(false);
      });
  };

  const handleDraftChange = (
    nextValue: string,
    nextCursor?: number,
    skipPasteFold?: boolean,
  ) => {
    const prev = composer.snapshot().draft;
    if (nextValue === prev) return;
    // 长文本粘贴（>200 字或 >=5 行）自动折叠仅被粘贴的那一段，保留前后文并持久化块列表。
    if (!skipPasteFold && !props.demo) {
      const detected = detectMiddlePaste(prev, nextValue);
      if (detected) {
        const parsed = paste(detected.inserted);
        if (parsed.kind === "pasted-text") {
          const nextBlocks: PastedBlock[] = [
            ...pastedBlocks(),
            { kind: "pasted-text", text: parsed.text, id: createPastedBlockId() },
          ];
          pastedBlocks.set(nextBlocks);
          composerState.set(composer.setDraft(detected.kept));
          cursorPos.set(detected.cursor);
          commitDraftMutation(
            { kind: "set_content", text: detected.kept, pastedBlocks: nextBlocks },
            detected.kept,
          );
          return;
        }
      }
    }
    composerState.set(composer.setDraft(nextValue));
    const pos = nextCursor ?? nextValue.length;
    cursorPos.set(pos);
    dismissedTrigger.set(null);
    suggestions.index.set(0);
    commitDraftMutation({ kind: "set_text", text: nextValue }, nextValue);
  };

  function saveFiles(next: Attachment[]) {
    attachments.set(next);
    commitDraftMutation({ kind: "set_attachments", attachments: next }, composer.snapshot().draft);
  }
  async function pick(event?: ComposerFiles) {
    if (picking() || sending() || composer.snapshot().isComposing) return;
    const actions = workflow.actions();
    picking.set(true);
    error.set("");
    try {
      const existingCount = fileCount();
      const { files, warning } = event
        ? await prepareFiles(event, existingCount)
        : { files: JSON.parse(await SessionBridge.pickUploads() ?? "[]") as Upload[], warning: "" };
      if (disposed) return;
      if (warning) error.set(warning);
      if (!files.length) return;
      if (files.length + fileCount() > MAX_ATTACHMENTS) throw Error(tr("Select up to 16 files"));
      if (!actions) {
        error.set(tr("Offline selection: ") + files.map((f) => f.name).join(", ") + tr(" · not uploaded"));
        return;
      }
      uploading.set(files);
      for (const file of files) {
        if (disposed) return;
        if (!uploading().includes(file)) continue;
        const attachment = await actions.upload(file);
        if (disposed || !uploading().includes(file)) continue;
        rememberImage(file, attachment);
        uploading.set(uploading().filter(item => item !== file));
        saveFiles([...attachments(), attachment]);
      }
    } catch (e) {
      if (!disposed) error.set(e instanceof Error ? e.message : String(e));
    } finally {
      if (!disposed) {
        uploading.set([]);
        picking.set(false);
      }
    }
  }
  const handleEditDraft = () => {
    handleDraftChange(`${composer.snapshot().draft} (edited)`);
  };

  const handleInsertNewline = () => {
    const { snapshot: next } = composer.handleKeyDown({ key: "Enter", shiftKey: true });
    composerState.set(next);
    commitDraftMutation({ kind: "set_text", text: next.draft }, next.draft);
  };

  const preparationNotice = () => {
    changes();
    const pending = outbox?.preparation;
    const message = pending
      ? pending.slow
        ? tr("Checking whether your previous message was delivered.")
        : pending.cancelling
          ? tr("Cancelling message…")
          : tr("Preparing message…")
      : gate() ||
        (outbox?.rejection === "STORAGE"
          ? tr("Could not save draft")
          : outbox?.rejection
            ? tr("Message not sent. Review settings and send again.")
            : "");
    if (!message && !outbox?.recalled) return null;
    return (
      <View
        testID={pending ? "composer.preparation" : "composer.deferredGate"}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: tokens.spacing.sm,
          paddingLeft: tokens.spacing.sm,
        }}
      >
        <Text
          style={{
            flex: 1,
            color: pending?.slow ? surfacePalette(colorScheme()).warningText : surfacePalette(colorScheme()).muted,
            fontSize: tokens.typography.meta,
          }}
        >
          {message}
        </Text>
        {pending?.unknown ? (
          <Button
            variant="ghost"
            size="xs"
            testID="composer.deferredCheck"
            onPress={() => outbox?.check()}
          >
            {tr("Check status")}
          </Button>
        ) : null}
        {outbox?.canCancel ? (
          <Button
            variant="ghost"
            size="xs"
            testID="composer.deferredCancel"
            onPress={() => outbox?.cancel()}
          >
            {tr("Cancel")}
          </Button>
        ) : null}
        {outbox?.recalled ? (
          <Button
            variant="ghost"
            size="xs"
            testID="composer.recall"
            onPress={() => void outbox.recall().catch(() => error.set(tr("Could not save draft")))}
          >
            {tr("Recall message")}
          </Button>
        ) : null}
        {!pending && outbox?.delta && gate() ? (
          <Button
            variant="ghost"
            size="xs"
            testID="composer.resetChanges"
            onPress={() => {
              outbox.reset();
              gate.set("");
            }}
          >
            {tr("Reset changes")}
          </Button>
        ) : null}
      </View>
    );
  };

  const handleReconcile = () => {
    if (outbox?.busy) return outbox.check();
    if (!props.capabilities.canCheckReceipt) return;
    void workflow
      .reconcileUnknown(clearSubmittedDraft, syncSnapshot)
      .catch(() => error.set(tr("Could not check receipt")));
  };

  const runningTurn = computed(() => snapshot().turns.find((t) => t.status === "inProgress"));
  const canStop = () => {
    localRows();
    changes();
    return props.capabilities.canInterrupt && Boolean(runningTurn() || turns.pendingStart || turns.acceptedTurn ||
      outbox?.canStop || stoppingTurn());
  };
  const actionHysteresis = createActionHysteresis(Boolean(runningTurn()));
  effect(() => {
    actionHysteresis.sync(Boolean(runningTurn()));
  });
  const handleInterrupt = () => {
    if (!canStop() || stoppingTurn()) return;
    if (outbox?.canStop && !runningTurn()) {
      outbox.requestStop((commandId, turn) => {
        turns.started(commandId, turn, true);
        dispatchAcceptedStop(workflow.sessionIdentity()?.serviceGeneration);
      });
      return;
    }
    const opening = turns.opening;
    if (!workflow.actions() && !opening) return;
    if (opening && (!shellHost?.authority?.() || scopeKey(shellHost, props, props.threadId) !== threadScope)) return;
    actionHysteresis.commitImmediate(true);
    turns.requestStop(runningTurn()?.id ?? turns.acceptedTurn);
    if (opening) dispatchAcceptedStop();
  };
  const canContinue = () => {
    const snap = snapshot(), config = effectiveConfig(), last = snap.turns.at(-1);
    return last?.status === "interrupted" && !runningTurn() && !turns.acceptedTurn && !stoppingTurn() &&
      snap.freshness === "fresh" && snap.writable !== false && !snap.desktop?.archived && !snap.desktop?.task &&
      !snap.desktop?.taskRun && !snap.parentThreadId && !snap.goals?.goal && !goalMode() &&
      snap.source !== "nativeTaskAgent" && !config?.options?.appendInstructions?.startsWith("AREAL_TASK_DRAFT_V1") &&
      (!snap.conversation?.kind || ["ordinary", "main", "fork"].includes(snap.conversation.kind)) &&
      currentCatalog()?.features?.ordinaryTurnSubmit === true && config && !config.readOnly &&
      !config.profile?.readOnly && !config.options?.readOnly && !local() && !fileCount() && !pastedBlocks().length &&
      !chips().length && !composerState().draft.trim() && !advancedChat?.captureReferences().conversationQuotes.length &&
      !localRows().some(row => row.status === "active" || row.status === "waiting") && props.capabilities.canSend;
  };
  const continueExecution = () => {
    const ctrl = stageAComposer, config = effectiveConfig(), turn = snapshot().turns.at(-1);
    if (!ctrl || !config || !turn || !canContinue() || sendBlocked() || blockFallback()) return;
    sending.set(true);
    error.set("");
    void ctrl.continueExecution(turn.id, config.revision).then(receipt => {
      if (receipt.turnId) turns.started(receipt.commandId, receipt.turnId);
      if (!disposed) turns.project(snapshot());
    }).catch(cause => {
      if (!disposed) error.set(cause instanceof Error ? cause.message : String(cause));
    }).finally(() => {
      if (!disposed) sending.set(false);
    });
  };

  const paneWidth = signal(0);
  const tightPane = () => !props.demo && paneWidth() > 0 && paneWidth() < 580;
  const horizontalPadding = () => props.demo
    ? transcriptHorizontalPadding(windowState()?.contentBounds.size.width ?? 1120)
    : tightPane() ? BREAKPOINTS.compactHorizontalPadding : BREAKPOINTS.turnGutter;

  const onFocusChange = (focused: boolean) => {
    composerFocused.set(focused);
    props.onFocusAreaChange?.(focused ? "composer" : "other");
    props.onComposerFocusState?.({ focused, projectId: props.projectId, threadId: props.threadId });
  };
  const composing = (active: boolean) => {
    props.onComposingChange?.(active, "composer");
    composerState.set(active ? composer.compositionStart() : composer.compositionEnd(""));
  };

  const clearQuote = (rowKey?: string) => {
    if (rowKey && lastSelection()?.sourceRowId !== rowKey) return;
    lastSelection.set(null);
    quoteFeedback.set(undefined);
    advancedChat?.clearQuote();
  };
  const selectText = (selection: Selection) => {
    lastSelection.set(selection);
    quoteFeedback.set(undefined);
    advancedChat?.select(selection, "composer");
  };

  props.onComposerObserver?.({
    async attachBrowserPick(png, browserCitation, current) {
      const actions = workflow.actions();
      const live = () => !disposed && current() && !inputBlocked(threadCapture()) && !composer.snapshot().isComposing && fileCount() < MAX_ATTACHMENTS;
      if (!actions || !live() || !png.startsWith("iVBOR") || png.length > 4*1024*1024) return false;
      const chunks: string[] = [];
      for (let i=0; i<png.length; i+=131072) chunks.push(png.slice(i,i+131072));
      const sizeBytes = png.length / 4 * 3 - (png.endsWith("==") ? 2 : png.endsWith("=") ? 1 : 0);
      const uploaded = await actions.upload({ type:"image", name:"element.png", mimeType:"image/png", chunks, sizeBytes });
      if (!live()) return false;
      const next = [...attachments(), { ...uploaded, name: formatBrowserElementChipLabel(browserCitation), browserCitation }];
      if (!props.store?.mutateDraft) { saveFiles(next); return true; }
      await commitDraftMutation({kind:"set_attachments",attachments:next,current},composer.snapshot().draft);
      return !disposed && current();
    },
    attachBrowserElement: (url, browserCitation) => {
      if (inputBlocked(threadCapture()) || composer.snapshot().isComposing || !/^areal:\/\/blob\/[0-9a-f]{64}$/.test(url))
        return false;
      if (fileCount() >= MAX_ATTACHMENTS) throw Error(tr("Select up to 16 files"));
      saveFiles([...attachments(), {
        type: "image", name: formatBrowserElementChipLabel(browserCitation),
        mimeType: "image/png", url, browserCitation,
      }]);
      return true;
    },
    setDraft: handleDraftChange,
    pasteText: handlePasteText,
    selectText,
    send: handleSend,
    sendReview: (review) => !props.swarm?.direct(props) && !sendBlocked() &&
      !localRows().some(row => row.status === "active" || row.status === "waiting") && submitMessage({ review }, busyMode()),
    checkReceipt: handleReconcile,
    draftRevision: () => workflow.currentDraftRevision(),
    sending: () => sending(),
    draft: () => composerState().draft,
    transcript: () => transcript(),
  });

  if (props.demo) {
    return (
      <View
        style={{
          flex: 1,
          backgroundColor: surfacePalette(colorScheme()).bg,
        }}
      >
        {/* Demo 顶部会话状态与压测控制栏（严格隔离至 demo={true}） */}
        <View
          style={{
            paddingLeft: tokens.spacing.lg,
            paddingRight: tokens.spacing.lg,
            paddingTop: tokens.spacing.sm,
            paddingBottom: tokens.spacing.sm,
            borderBottomWidth: 1,
            borderColor: surfacePalette(colorScheme()).border,
            backgroundColor: surfacePalette(colorScheme()).surface,
            gap: 4,
          }}
        >
          {() =>
            error() ? (
              <View
                testID="chat.error"
                role="alert"
                style={{
                  paddingLeft: tokens.spacing.sm,
                  paddingRight: tokens.spacing.sm,
                  paddingTop: 6,
                  paddingBottom: 6,
                  borderRadius: tokens.radius.sm,
                  borderWidth: 1,
                  borderColor: calmNoticeColors(colorScheme()).border,
                  backgroundColor: calmNoticeColors(colorScheme()).bg,
                }}
              >
                <Text
                  style={{
                    fontSize: tokens.typography.meta,
                    color: calmNoticeColors(colorScheme()).text,
                  }}
                >
                  {statusText(error())}
                </Text>
              </View>
            ) : null
          }
          <Text
            style={{
              fontSize: tokens.typography.title,
              fontWeight: "700",
              color: surfacePalette(colorScheme()).text,
            }}
          >
            {tr("Thread: {0}", statusText(snapshot().threadId))}
          </Text>
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              gap: tokens.spacing.xs,
            }}
          >
            <StatusPill
              label={tr("State: {0}", snapshot().freshness)}
              tone={snapshot().freshness === "fresh" ? "success" : "warning"}
            />
            <StatusPill
              label={tr("Unknown: {0}", snapshot().pendingUnknownCount)}
              tone={snapshot().pendingUnknownCount > 0 ? "warning" : "neutral"}
            />
            <StatusPill
              label={tr("IME: {0}", composerState().isComposing ? tr("composing") : tr("idle"))}
              tone={composerState().isComposing ? "warning" : "neutral"}
            />
            <StatusPill label={tr("Turns: {0}", snapshot().turns.length)} tone="accent" />
          </View>
          <View
            style={{
              flexDirection: "row",
              flexWrap: "wrap",
              alignItems: "center",
              gap: tokens.spacing.xs,
            }}
          >
            <SurfaceButton label={tr("Load 1,500 Turns")} onPress={handleLoad1500} />
            <SurfaceButton
              label={streaming() ? tr("Streaming 64 KiB…") : tr("Stream 64 KiB (Live)")}
              disabled={streaming()}
              onPress={() => runStream64KiB("live")}
            />
            <SurfaceButton
              label={tr("Burst 64 KiB")}
              disabled={streaming()}
              onPress={() => runStream64KiB("burst")}
            />
            <SurfaceButton label={tr("Reset Demo")} variant="ghost" onPress={handleResetDemo} />
            {() => {
              const m = benchmark();
              if (m.installMs === undefined && m.streamMs === undefined) return null;
              const parts: string[] = [];
              if (m.installMs !== undefined) parts.push(`Install ${m.installMs}ms`);
              if (m.streamSteps !== undefined) {
                const kb = ((m.streamWireBytes ?? 0) / 1024).toFixed(1);
                parts.push(
                  `Stream ${m.streamSteps}/${m.streamTotalSteps ?? 200} · ${kb} KB · ${m.streamMs ?? 0}ms`,
                );
              }
              return <StatusPill label={parts.join(" | ")} tone="accent" />;
            }}
          </View>
        </View>

        <Transcript
          chat={props}
          scheduledTasks={scheduledTasks}
          workflow={workflow}
          snapshot={snapshot}
          publish={syncSnapshot}
          fail={(message) => error.set(message)}
        />
        <SessionControls
          demo
          snapshot={snapshot}
          workflow={workflow}
          caps={props.capabilities}
          fail={(message) => error.set(message)}
          pending={(value) => configuring.set(value)}
        />

        {/* Demo 底部输入卡片 */}
        <View
          style={{
            width: "100%",
            maxWidth: BREAKPOINTS.readingMaxWidth + tokens.spacing.md * 2,
            alignSelf: "center",
            padding: tokens.spacing.md,
            borderTopWidth: 1,
            borderColor: surfacePalette(colorScheme()).border,
            backgroundColor: surfacePalette(colorScheme()).surface,
            gap: tokens.spacing.sm,
          }}
        >
          <Text
            style={{
              fontSize: tokens.typography.meta,
              color: surfacePalette(colorScheme()).muted,
            }}
          >
            {tr("Draft ({0}L): {1}", composerState().lineCount, composerState().draft)}
          </Text>
          <View
            style={{
              borderRadius: tokens.radius.md,
              borderWidth: 1,
              borderColor: composerState().isComposing
                ? surfacePalette(colorScheme()).warningText
                : surfacePalette(colorScheme()).borderStrong,
              backgroundColor: surfacePalette(colorScheme()).surfaceElevated,
              padding: tokens.spacing.xs,
            }}
          >
            <RichComposer
              ref={node => { input = node; }}
              value={() => composerState().draft}
              change={handleDraftChange}
              composing={composing}
              onFocusChange={onFocusChange}
              onFiles={event => void pick(event)}
              placeholder={tr("Ask anything...")}
              submit={handleSend}
            />
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
            {() => composerState().tokens.map(token => (
              <SurfaceButton label={token.label} disabled={composerState().isComposing} onPress={() => {
                input?.focus();
                input?.setSelection(token.start, token.end);
              }} />
            ))}
            {() =>
              attachments().map((file, i) => (
                <SurfaceButton
                  label={"@" + file.name + " ×"}
                  onPress={() => saveFiles(attachments().filter((_, index) => index !== i))}
                />
              ))
            }
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: tokens.spacing.sm }}>
            <SurfaceButton
              testID="composer.send"
              icon={Send}
              label={tr("Send")}
              variant="primary"
              disabled={
                !props.capabilities.canSend ||
                composerState().isComposing ||
                !available() ||
                sending() ||
                picking() ||
                configuring() ||
                snapshot().pendingUnknownCount > 0
              }
              onPress={handleSend}
            />
            {() =>
              streaming() ? (
                <SurfaceButton
                  testID="composer.stop"
                  label={tr("Stop Demo")}
                  onPress={() => {
                    stopStream();
                    syncSnapshot(workflow.readSnapshot());
                    publishBenchmark({ ...benchmark(), streaming: false });
                  }}
                />
              ) : null
            }
            <SurfaceButton
              label={tr("Attach")}
              testID="composer.attach"
              disabled={picking() || sending() || composerState().isComposing}
              onPress={() => void pick()}
            />
            <SurfaceButton label={tr("Newline")} onPress={handleInsertNewline} />
            <SurfaceButton label={tr("Edit Draft")} onPress={handleEditDraft} />
            <SurfaceButton
              label={tr("Check Receipt")}
              disabled={!props.capabilities.canCheckReceipt}
              onPress={handleReconcile}
            />
          </View>
        </View>
      </View>
    );
  }

  const handleJumpToTurn = (turnId: string) => {
    const target = advancedChat?.jump(turnId);
    if (target && target.row !== undefined) {
      jumpSeq += 1;
      jumpRequest.set({ seq: jumpSeq, row: target.row });
    }
  };

  const handleAddQuoteReference = () => {
    if (!advancedChat) return;
    const sel = lastSelection();
    if (sel && advancedChat.snapshot().quote?.destination !== "composer") {
      advancedChat.select(sel, "composer");
    }
    const res = advancedChat.addReference();
    quoteFeedback.set(res === "added" ? undefined : res);
  };

  const handleAskQuoteInSide = () => {
    if (!advancedChat) return;
    const sel = lastSelection();
    if (sel) advancedChat.select(sel, "side");
    const quote = advancedChat.takeQuote();
    quoteFeedback.set(undefined);
    if (!quote) return;
    if (props.onAskInSideChat) {
      props.onAskInSideChat(quote);
      return;
    }
    const text = quote.firstInput?.text;
    if (text && stageAComposer) {
      void liveComposer().then(current => current.side(text))
        .then((res) => {
          if (!disposed) props.onOpenSideThread?.(res);
        })
        .catch((e) => {
          if (!disposed) error.set(e instanceof Error ? e.message : String(e));
        })
        .finally(() => {
          if (!disposed) syncSubmissionPending();
        });
    }
  };

  const transcriptAdvanced: TranscriptAdvancedCallbacks = {
    snapshot: advancedSnapshot,
    onBeginEdit: () => {
      advancedChat?.beginEdit();
    },
    onChangeEdit: (text) => {
      advancedChat?.changeEdit(text);
    },
    onCancelEdit: () => {
      advancedChat?.cancelEdit();
    },
    onSubmitEdit: () => {
      void advancedChat?.submitEdit();
    },
    onCheckEditStatus: () => {
      void advancedChat?.check("editMessage");
    },
    onFork: (turnId) => {
      void advancedChat?.fork(turnId, "after");
    },
    onReadUsage: () => {
      void advancedChat?.readUsage();
    },
    onRate: (target, rating) => {
      void advancedChat?.rate(target, rating);
    },
    onReasonChange: (target, reason) => {
      advancedChat?.reason(target, reason);
    },
    onSubmitFeedback: (target) => {
      void advancedChat?.submitFeedback(target);
    },
    onCheckFeedbackStatus: () => {
      void advancedChat?.check("feedback");
    },
    onRetryAvailability: () => {
      void advancedChat?.readAvailability();
    },
    providerName,
    onInspectTrajectory: (turnId) => {
      inspectedTurnId.set(turnId);
      void advancedChat?.readTrajectory(turnId);
    },
    onSelectText: selectText,
    clearQuote,
    onRowsChange: (anchors) => {
      rowAnchors.set(anchors);
    },
    onVisibleRowChange: (firstVisibleRow, atEnd) => {
      advancedChat?.visible(firstVisibleRow, atEnd);
    },
    onRetryInherited: () => {
      const seedId = snapshot().conversation?.historySeed?.snapshotId;
      if (seedId) void advancedChat?.readInherited(seedId);
    },
    jumpSignal: jumpRequest,
  };

  return (
    <View
      style={{
        flex: 1,
        backgroundColor: surfacePalette(colorScheme()).bg,
      }}
    >
      {props.worktreeModel && props.continueWorktree
        ? <WorktreeBanner model={props.worktreeModel} onContinue={props.continueWorktree} /> : null}
      {() =>
        error() ? (
          <View
            testID="chat.error"
            role="alert"
            style={{
              width: "100%",
              maxWidth: BREAKPOINTS.readingMaxWidth,
              alignSelf: "center",
              marginTop: tokens.spacing.sm,
              paddingLeft: tokens.spacing.md,
              paddingRight: tokens.spacing.sm,
              paddingTop: 8,
              paddingBottom: 8,
              borderRadius: tokens.radius.sm,
              borderWidth: 1,
              borderColor: calmNoticeColors(colorScheme()).border,
              backgroundColor: calmNoticeColors(colorScheme()).bg,
              flexDirection: "row",
              alignItems: "center",
              gap: tokens.spacing.sm,
            }}
          >
            <Text
              style={{
                flex: 1,
                fontSize: tokens.typography.meta,
                color: calmNoticeColors(colorScheme()).text,
              }}
            >
              {statusText(error())}
            </Text>
            <Button
              variant="ghost"
              size="xs"
              iconOnly
              accessibilityLabel={tr("Dismiss notice")}
              onPress={() => error.set("")}
            >
              <Icon icon={X} size={13} class={iconClassFor(colorScheme(), "muted")} />
            </Button>
          </View>
        ) : null
      }

      {() => {
        const advSnap = advancedSnapshot();
        if (!advSnap) return null;
        return (
          <View
            style={{
              width: "100%",
              maxWidth: BREAKPOINTS.readingMaxWidth,
              alignSelf: "center",
              paddingLeft: horizontalPadding(),
              paddingRight: horizontalPadding(),
              paddingTop: tokens.spacing.xs,
              gap: tokens.spacing.xs,
            }}
          >
            {advSnap.reopen && props.onOpenForkThread ? (
              <View class="flex-row items-center gap-2">
                <Text class="text-sm text-foreground">{tr("Could not open this conversation.")}</Text>
                <Button testID="chat.fork.reopen" size="xs" variant="outline"
                  onPress={() => { if (props.onOpenForkThread) void advancedChat?.openFork(props.onOpenForkThread, true); }}>
                  {tr("Open created thread")}
                </Button>
              </View>
            ) : null}
            <ForkUnknownNotice
              snapshot={() => advancedSnapshot()!}
              onCheckStatus={() => void advancedChat?.check("fork")}
            />
            <ForkErrorNotice
              snapshot={() => advancedSnapshot()!}
              onDismiss={() => advancedChat?.dismissForkError()}
            />
          </View>
        );
      }}

      <View onLayout={e => paneWidth.set(e.bounds.size.width)} style={{ flex: 1, flexDirection: "row" }}>
        <View class="flex-1 min-w-0">
          {() => preview() ? (
            <View
              style={{
                width: "100%",
                maxWidth: (props.demo ? BREAKPOINTS.readingMaxWidth : BREAKPOINTS.chatTrackWidth) + horizontalPadding() * 2,
                alignSelf: "center",
                paddingLeft: horizontalPadding(),
                paddingRight: horizontalPadding(),
              }}
            >
              <FirstMessageBubble preview={preview()!} />
            </View>
          ) : null}
          {() => !preview() && !props.demo && !composerReady() && !error() && !snapshot().turns.length ? (
            <Text testID="chat.opening" style={{ alignSelf: "center", padding: tokens.spacing.md,
              color: surfacePalette(colorScheme()).muted, fontSize: tokens.typography.meta }}>
              {tr("Opening conversation…")}
            </Text>
          ) : null}
          <Transcript
            chat={props}
            scheduledTasks={scheduledTasks}
            workflow={workflow}
            snapshot={transcript}
            imageSizes={imageSizes}
            optimisticId={() => frame().optimistic && "local-" + frame().optimistic!.id}
            pendingImage={uri => {
              const file = frame().optimistic?.files.find(file => file.url === uri);
              return file && localImage(file);
            }}
            publish={syncSnapshot}
            fail={(message) => error.set(message)}
            composerPopup={() => openOverlay() !== "none" || Boolean(activeTrigger())}
            horizontalPadding={horizontalPadding}
            advanced={shellHost ? transcriptAdvanced : undefined}
          />
        </View>

        {() => {
          const advSnap = advancedSnapshot();
          if (tightPane() || !advSnap || advSnap.rail.length <= 2) return null;
          return (
            <TurnNavigationRail
              gutter={() => Math.max(BREAKPOINTS.turnGutter, (paneWidth() - BREAKPOINTS.chatTrackWidth) / 2)}
              rail={() => advancedSnapshot()?.rail ?? []}
              activeTurnId={() => advancedSnapshot()?.active}
              onJump={handleJumpToTurn}
            />
          );
        }}

        {() => {
          const turnId = inspectedTurnId();
          if (!turnId || !advancedChat) return null;
          return (
            <View style={{ padding: tokens.spacing.sm }}>
              <ModelTrajectoryInspector
                providerName={providerName}
                trajectory={() => {
                  advancedSnapshot();
                  return advancedChat?.inspect(turnId);
                }}
                records={() => advancedSnapshot()?.trajectory}
                readState={() => advancedSnapshot()?.reads.trajectory}
                onRefresh={() => void advancedChat?.readTrajectory(turnId)}
                onClose={() => inspectedTurnId.set(null)}
              />
            </View>
          );
        }}
      </View>

      {/* 居中 768pt 底部输入区域（与上方阅读列保持 1:1 内容宽度对齐） */}
      <View
        style={{
          width: "100%",
          maxWidth: (props.demo ? BREAKPOINTS.readingMaxWidth : BREAKPOINTS.chatTrackWidth) + horizontalPadding() * 2,
          alignSelf: "center",
          paddingLeft: horizontalPadding(),
          paddingRight: horizontalPadding(),
          paddingTop: 6,
          paddingBottom: 20,
          gap: tokens.spacing.sm,
        }}
      >
        {() =>
          infoNotice() ? (
            <View
              testID="composer.infoNotice"
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: tokens.spacing.sm,
                paddingLeft: tokens.spacing.sm,
                paddingRight: tokens.spacing.xs,
                paddingTop: 6,
                paddingBottom: 6,
                borderRadius: tokens.radius.sm,
                borderWidth: 1,
                borderColor: calmNoticeColors(colorScheme()).border,
                backgroundColor: calmNoticeColors(colorScheme()).bg,
              }}
            >
              <Text
                style={{
                  flex: 1,
                  fontSize: tokens.typography.meta,
                  color: calmNoticeColors(colorScheme()).text,
                }}
              >
                {infoNotice()}
              </Text>
              <Button
                variant="ghost"
                size="xs"
                iconOnly
                accessibilityLabel={tr("Dismiss status")}
                onPress={() => infoNotice.set("")}
              >
                <Icon icon={X} size={12} class={iconClassFor(colorScheme(), "muted")} />
              </Button>
            </View>
          ) : null
        }

        {preparationNotice}
        {() => stoppingTurn() && turns.unknownStop && shellHost?.readFrozenReceipt ? (
          <Button variant="ghost" size="xs" testID="composer.checkStop" onPress={() => {
            void turns.checkStop(props.threadId, id => shellHost.readFrozenReceipt!(props.projectId, id),
              () => shellHost.connectionIdentity?.()?.connectionId)
              .catch(cause => error.set(cause instanceof Error ? cause.message : String(cause)));
          }}>{tr("Check status")}</Button>
        ) : null}

        {/* 跨重挂载 Stage A UNKNOWN 提交锁（仅查原 commandId，严禁重发） */}
        {() => {
          const pending = submissionPending() ?? queuePending().find(p => !p.sending);
          if (!pending || pipelineActive() || (pending.outboxId && slowSend() !== pending.commandId) ||
              (pending.method === "desktop.command" && pending.sending)) return null;
          return (
            <Alert variant="warning" icon="triangle-alert" testID="composer.submissionLock">
              <AlertTitle>{tr("Previous action status unconfirmed")}</AlertTitle>
              <AlertDescription>
                {tr(pendingMessage(pending))}
              </AlertDescription>
              <AlertAction>
                <Button
                  variant="outline"
                  size="xs"
                  testID="composer.submissionCheck"
                  disabled={pending.sending || checkingSubmission()}
                  onPress={handleCheckSubmission}
                >
                  {checkingSubmission() ? tr("Checking…") : tr("Check status")}
                </Button>
              </AlertAction>
            </Alert>
          );
        }}

        {() =>
          snapshot().pendingUnknownCount > 0 ? (
            <Alert variant="warning" icon="triangle-alert" testID="composer.unknownAlert">
              <AlertTitle>{tr("Previous message status unconfirmed")}</AlertTitle>
              <AlertDescription>
                {tr("Your draft is safely kept and was not sent again automatically.")}
              </AlertDescription>
              <AlertAction>
                <Button
                  variant="outline"
                  size="xs"
                  testID="composer.checkReceipt"
                  disabled={!props.capabilities.canCheckReceipt}
                  onPress={handleReconcile}
                >
                  {tr("Check receipt")}
                </Button>
              </AlertAction>
            </Alert>
          ) : null
        }

        {() => {
          const pending = sidePending();
          if (!pending) return null;
          return (
            <Alert variant="warning" icon="triangle-alert" testID="composer.sideLock">
              <AlertTitle>{tr("Side chat request unconfirmed")}</AlertTitle>
              <AlertDescription>
                {tr("Original side chat request is awaiting confirmation. Recover it before sending again.")}
              </AlertDescription>
              <AlertAction>
                <Button
                  variant="outline"
                  size="xs"
                  testID="composer.sideRecover"
                  disabled={pending.sending || recoveringSide()}
                  onPress={handleRecoverSide}
                >
                  {recoveringSide() ? tr("Recovering…") : tr("Recover side chat")}
                </Button>
              </AlertAction>
            </Alert>
          );
        }}

        {() => {
          const pending = compactPending();
          if (!pending) return null;
          return (
            <Alert variant="warning" icon="triangle-alert" testID="composer.compactLock">
              <AlertTitle>{tr("Context compaction unconfirmed")}</AlertTitle>
              <AlertDescription>
                {tr("Previous context compaction is awaiting confirmation. Check its receipt before retrying.")}
              </AlertDescription>
              <AlertAction>
                <Button
                  variant="outline"
                  size="xs"
                  testID="composer.compactCheck"
                  disabled={pending.sending || checkingCompact()}
                  onPress={handleCheckCompact}
                >
                  {checkingCompact() ? tr("Checking…") : tr("Check compact")}
                </Button>
              </AlertAction>
            </Alert>
          );
        }}

        {/* 草稿只禁用批准按钮，提交时仍按真实草稿复核全部条件。 */}
        <PlanApprovalBar
          visible={() => isPlanApprovalAllowed("")}
          pending={() => sending() || configuring()}
          disabledReason={() =>
            composerState().draft.trim() ? tr("Clear the draft to approve this plan.") :
            submissionPending() || sidePending() || compactPending()
              ? tr("Confirm pending action first.")
              : missingAttachments(attachments()).length > 0
                ? tr("Re-attach missing files before approving.")
                : undefined
          }
          onApprove={handleApprovePlan}
          onExitPlan={() => handleTogglePlan(false)}
        />

        {/* `/` · `$` · `@` 触发候选面板 */}
        <ComposerCandidateMenu
          anchor={cardAnchor}
          width={cardWidth}
          trigger={activeTrigger}
          items={suggestions.items}
          activeIndex={suggestions.index}
          onHighlight={index => suggestions.index.set(index)}
          loading={suggestions.loading}
          truncated={suggestions.truncated}
          noFiles={suggestions.noFiles}
          errors={suggestions.errors}
          onRetry={suggestions.retry}
          onSelect={handleSelectCandidate}
          onClose={dismissSuggestions}
        />

        {/* 模型 / 推理强度 / 权限 / 上下文用量锚定浮层（不占文档流，绝不挤压上方对话流） */}
        <View class="absolute h-0 w-0">
        <ComposerModelPopoverPanel
          open={() => openOverlay() === "model"}
          cold={local}
          catalogState={catalogState}
          anchor={cardAnchor}
          selection={() => ({
            model: pickerModel(),
            effort: pickerEffort(),
            tier: effectiveConfig()?.parameters?.serviceTier === "fast" ? "fast" : "default",
            pending: Boolean(configuring() || submissionPending()),
          })}
          onRetry={() => void retryPanel("model")}
          onSelect={handleModelSelect}
          onOpenModelsSettings={props.onOpenModelsSettings}
          onClose={() => openOverlay.set("none")}
        />

        <ComposerEffortPopoverPanel
          open={() => openOverlay() === "effort"}
          onColdEffort={() => local() ? changeEffort : undefined}
          catalog={currentCatalog}
          anchor={cardAnchor}
          selection={() => ({
            model: pickerModel(),
            effort: pickerEffort(),
            tier: effectiveConfig()?.parameters?.serviceTier === "fast" ? "fast" : "default",
            pending: Boolean(runningTurn() || configuring() || submissionPending()),
          })}
          onSelect={(row, effort, tier) => {
            if (!runningTurn()) handleModelSelect(row, effort, tier);
          }}
          onClose={() => openOverlay.set("none")}
        />

        <ComposerPermissionPanel
          open={() => openOverlay() === "permission"}
          anchor={cardAnchor}
          value={pickerPermission}
          menu={() => {
            const cfg = effectiveConfig();
            if (local()) return cold()!.menu;
            return permissionMenu(
              currentCatalog()?.features,
              cfg,
              Boolean(cfg?.readOnly && !isPlan(cfg)),
            );
          }}
          capabilitiesPending={() => local() ? cold()!.capabilitiesPending : catalogState().kind === "loading" || catalogState().kind === "idle"}
          pending={() => Boolean(configuring() || submissionPending())}
          onSelect={handlePermissionSelect}
          onClose={() => openOverlay.set("none")}
        />

        <ContextMeterPopoverPanel
          open={() => openOverlay() === "context"}
          anchor={contextAnchor}
          // 环与发送键等高。扣掉按钮高度，浮层与卡片顶部的间距恰好等于底部内边距。
          offset={Math.max(8, cardHeight() - COMPOSER_CLUSTER_GAPS.actionButtonSize)}
          usage={usageState}
          canCompact={() =>
            Boolean(
              composerReady() &&
                stageAComposer &&
                snapshot().freshness === "fresh" &&
                snapshot().writable !== false &&
                !snapshot().desktop?.archived &&
                snapshot().turns.length > 0 &&
                !runningTurn() &&
                !compactPending() &&
                !submissionPending() &&
                !sidePending() &&
                !configuring(),
            )
          }
          onCompact={() => {
            openOverlay.set("none");
            if (fileCount() > 0) {
              error.set(tr("Context compaction does not accept attachments. Remove attachments first."));
              return;
            }
            if (compactPending()) {
              error.set(tr("Previous context compaction is awaiting confirmation."));
              return;
            }
            if (!stageAComposer) return;
            void liveComposer().then((current) => current.compact())
              .then(() => {
                if (!disposed) infoNotice.set(tr("Context compaction requested."));
              })
              .catch((e) => {
                if (!disposed) error.set(e instanceof Error ? e.message : String(e));
              })
              .finally(() => {
                if (!disposed) syncSubmissionPending();
              });
          }}
          onRefresh={() => void retryPanel("context")}
          onClose={() => openOverlay.set("none")}
        />

        <ComposerModeMenuPanel
          width={cardWidth}
          entries={suggestions.items}
          choose={item => handleSelectCandidate(item, true)}
          open={() => openOverlay() === "mode"}
          anchor={cardAnchor}
          planActive={() => {
            const c = effectiveConfig();
            return Boolean(c && isPlan(c));
          }}
          goalActive={goalMode}
          restrictions={currentModeRestrictions}
          pending={() => Boolean(configuring() || sending())}
          onTogglePlan={handleTogglePlan}
          onToggleGoal={(next) => goalMode.set(next)}
          onClose={() => openOverlay.set("none")}
        />

        </View>

        <SessionControls
          sendShortcut={sendShortcut}
          restoreFocus={() => { if (!disposed) input?.focus(); }}
          snapshot={snapshot}
          workflow={workflow}
          caps={props.capabilities}
          fail={(message) => error.set(message)}
          pending={(value) => configuring.set(value)}
        />

        <SelectionQuoteBar
          quote={() => advancedSnapshot()?.quote}
          feedbackCode={quoteFeedback}
          onAddReference={handleAddQuoteReference}
          onAskInSide={handleAskQuoteInSide}
          onDismiss={() => clearQuote()}
        />

        {/* 圆角 20pt 融合输入卡（#424 队列栏直接内嵌顶部 + Stage 2 0.5pt 细线与阴影） */}
        <View
          testID="composer.card"
          onFileDragEnter={fileDrop.enter}
          onFileDragLeave={fileDrop.leave}
          onFileDrop={fileDrop.drop}
          role="group"
          accessibilityLabel={tr("Message")}
          ref={bindCard}
          onLayout={e => {
            cardWidth.set(e.bounds.size.width);
            cardHeight.set(e.bounds.size.height);
          }}
          style={worktreeBlocked() ? { display: "none" } : composerCardStyle(colorScheme(), {
            composing: composerState().isComposing,
            focused: composerFocused(),
          })}
        >
          {() => fileDrop.highlighted() ? (
            <View testID="composer.dropHighlight" class="pointer-events-none absolute inset-0 rounded-[20px] border-2 border-primary" />
          ) : null}
          {/* #424 融合非阻塞 FIFO 排队管理栏 */}
          <ComposerQueueBar
            fused
            localRows={() => frame().queuedMessages}
            onRetry={id => {
              const revision = effectiveConfig()?.revision;
              if (revision === undefined) return error.set(tr("Session unavailable"));
              outgoing?.retry(id, revision, Boolean(runningTurn()?.id));
            }}
            onRemove={id => outgoing?.remove(id)}
            queue={() => snapshot().desktop?.queue}
            runningTurnId={() => runningTurn()?.id}
            disabled={() => Boolean(configuring() || submissionPending() || !composerReady())}
            rowLocked={id => queuePending().some(p => p.targetQueueItemId === id)}
            orderLocked={() => queuePending().some(p => p.operation === "queueReorder")}
            onEdit={handleQueueEdit}
          />

          <View
            style={{
              paddingLeft: 12,
              paddingRight: 8,
              paddingTop: 12,
              paddingBottom: 8,
              gap: 0,
            }}
          >
          <ComposerQuoteReferences
            references={() => advancedSnapshot()?.references ?? []}
            disabled={() => Boolean(sending() || configuring() || submissionPending())}
            onRemove={(ids) => advancedChat?.consumeReferences(ids)}
          />

          <ComposerChipStrip
            chips={chips}
            pastedBlocks={pastedBlocks}
            attachments={attachments}
            pendingUploads={() => [...pendingUploads(), ...uploading()]}
            actions={{
              onRemoveUpload: (index) => {
                const file = pendingUploads()[index];
                if (!file) {
                  uploading.set(uploading().filter((_, i) => i !== index - pendingUploads().length));
                  return;
                }
                pendingUploads.set(pendingUploads().filter((_, i) => i !== index));
                commitDraftMutation({ kind: "finish_upload", file }, composer.snapshot().draft);
              },
              onRemoveChip: (key) => chips.set(chips().filter((c) => c.key !== key)),
              onExpandPasted: (id) => {
                const target = pastedBlocks().find((b) => b.id === id);
                if (!target) return;
                const current = composer.snapshot().draft;
                const expanded = expand(current, Math.min(cursorPos(), current.length), target);
                const remaining = pastedBlocks().filter((b) => b.id !== id);
                pastedBlocks.set(remaining);
                composerState.set(composer.setDraft(expanded.text));
                cursorPos.set(expanded.cursor);
                commitDraftMutation(
                  {
                    kind: "set_content",
                    text: expanded.text,
                    pastedBlocks: remaining,
                  },
                  expanded.text,
                );
              },
              onRemovePasted: (id) => {
                const remaining = pastedBlocks().filter((b) => b.id !== id);
                pastedBlocks.set(remaining);
                commitDraftMutation(
                  { kind: "set_pasted_blocks", pastedBlocks: remaining },
                  composer.snapshot().draft,
                );
              },
              onRemoveAttachment: (index) =>
                saveFiles(attachments().filter((_, idx) => idx !== index)),
              onReattach: () => void pick(),
              onLoadImagePreview: workflow.actions()
                ? (att) => workflow.actions()!.preview({ uri: att.url })
                : undefined,
            }}
          />

          <RichComposer
            ref={node => { input = node; }}
            testID="composer.input"
            accessibilityLabel={tr("Message")}
            value={() => composerState().draft}
            change={(text, cursor) => handleDraftChange(text, cursor, true)}
            onSelection={selectionChanged}
            suggestions={{ open: () => Boolean(activeTrigger()), press: suggestions.press, cursor: cursorPos,
              submitOnEnter: () => composerState().draft.trim() === "/swarm" }}
            composing={composing}
            placeholder={goalMode() ? tr("Describe the autonomous goal (text only)…")
              : tr("Describe the task, @ to reference files, / for commands")}
            onFocusChange={onFocusChange}
            writeClipboard={props.clipboardWriter}
            onFoldPaste={text => { handlePasteText(text); return true; }}
            onFiles={event => void pick(event)}
            onEscape={() => {
              if (openOverlay() !== "none") openOverlay.set("none");
              else handleInterrupt();
            }}
            onHistory={direction => {
              const draft = composer.snapshot().draft;
              const moved = getPromptHistory().move(direction, draft);
              if (moved !== draft) handleDraftChange(moved, moved.length, true);
            }}
            sendShortcut={sendShortcut()}
            busy={runningTurn() || localRows().some(row => row.status === "active") || outgoing?.acceptedTurn ? busyMode() : undefined}
            submit={handleSend}
          />

          <View style={{ height: 4 }} />
          {/* 底部工具栏：左侧功能与权限，右侧 Context 圆环 + 模型 + 独立推理强度 + Busy/Send（对齐 Electron） */}
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
            }}
          >
            <View
              style={{
                flex: 1,
                flexDirection: "row",
                alignItems: "center",
                flexWrap: "wrap",
                gap: 4,
              }}
            >
              {() => {
                const cfg = effectiveConfig();
                if (!props.capabilities.canSend) return null;
                const opening = isOpening();
                const planActive = Boolean(cfg && isPlan(cfg));
                const restrictions = currentModeRestrictions();

                return (
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      flexWrap: "wrap",
                      gap: 4,
                    }}
                  >
                    <ComposerModeMenuTrigger
                      open={() => openOverlay() === "mode"}
                      planActive={() => {
                        const c = effectiveConfig();
                        return Boolean(c && isPlan(c));
                      }}
                      goalActive={goalMode}
                      disabled={() => Boolean(opening || deferredBusy() || configuring() || sending() || submissionPending())}
                      onToggle={() =>
                        openOverlay.set(openOverlay() === "mode" ? "none" : "mode")
                      }
                    />

                    <ComposerPermissionTrigger
                      value={() =>
                        isOpening() && !local() ? previewChrome()?.permission : pickerPermission()
                      }
                      menu={() => local() ? cold()!.menu :
                        permissionMenu(
                          displayCatalog()?.features,
                          effectiveConfig(),
                          Boolean(cfg?.readOnly && !planActive),
                        )
                      }
                      open={() => openOverlay() === "permission"}
                      disabled={() => Boolean((opening && !local()) || deferredBusy() || submissionPending())}
                      pending={configuring}
                      onToggle={() => {
                        const next = openOverlay() === "permission" ? "none" : "permission";
                        openOverlay.set(next);
                        if (next === "permission") refreshPendingCatalog();
                      }}
                    />

                    <ComposerModeChips
                      planActive={() => {
                        const c = effectiveConfig();
                        return Boolean(c && isPlan(c));
                      }}
                      goalActive={goalMode}
                      restrictions={() => restrictions}
                      pending={() => Boolean(deferredBusy() || configuring() || sending())}
                      onTogglePlan={handleTogglePlan}
                      onToggleGoal={(next) => goalMode.set(next)}
                    />
                  </View>
                );
              }}
            </View>

            {/* #433 Option 1 底部右侧紧凑簇：[Model][Effort] (2px) -> (8px) -> [ContextRing] -> (6px) -> Send/Stop */}
            <View
              testID="composer.trailingCluster"
              style={{
                flexDirection: "row",
                alignItems: "center",
                flexShrink: 0,
                gap: COMPOSER_CLUSTER_GAPS.pairToRingGap,
              }}
            >
              {() => {
                const cfg = effectiveConfig();
                if (!props.capabilities.canSend) return null;
                const opening = isOpening();
                return (
                  <View
                    testID="composer.modelEffortPair"
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: COMPOSER_CLUSTER_GAPS.modelEffortGap,
                    }}
                  >
                    <ComposerModelTrigger
                      catalog={displayCatalog}
                      selectedModel={() =>
                        pickerModel() ?? (isOpening() && !local() ? previewChrome()?.model : undefined)
                      }
                      open={() => openOverlay() === "model"}
                      disabled={() => Boolean((opening && !local()) || cfg?.profile?.readOnly || deferredBusy() || submissionPending())}
                      pending={configuring}
                      onToggle={() => {
                        const next = openOverlay() === "model" ? "none" : "model";
                        openOverlay.set(next);
                        if (next === "model") refreshPendingCatalog();
                      }}
                    />

                    <ComposerEffortTrigger
                      running={() => Boolean(runningTurn())}
                      cold={local}
                      catalog={displayCatalog}
                      selectedModel={() =>
                        pickerModel() ?? (isOpening() && !local() ? previewChrome()?.model : undefined)
                      }
                      selectedEffort={() =>
                        (isOpening() && !local() && !effectiveConfig()
                          ? previewChrome()?.effort
                          : undefined) ?? pickerEffort()
                      }
                      selectedTier={() =>
                        (isOpening() && !local() && !effectiveConfig()
                          ? previewChrome()?.tier
                          : undefined) ??
                        (effectiveConfig()?.parameters?.serviceTier === "fast" ? "fast" : "default")
                      }
                      open={() => openOverlay() === "effort"}
                      disabled={() => Boolean((opening && !local()) || cfg?.profile?.readOnly || deferredBusy() || submissionPending())}
                      pending={configuring}
                      onToggle={() => {
                        const next = openOverlay() === "effort" ? "none" : "effort";
                        openOverlay.set(next);
                        if (next === "effort") refreshPendingCatalog();
                      }}
                    />
                  </View>
                );
              }}

              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: COMPOSER_CLUSTER_GAPS.ringToActionGap,
                }}
              >
                {() => {
                  if (!composerReady() || !stageAComposer) {
                    const cached = previewChrome();
                    if (!props.capabilities.canSend || !cached) return null;
                    return (
                      <ContextMeterTrigger
                        usage={() => cached.usage ?? { kind: "idle" }}
                        open={() => false}
                        disabled={() => true}
                        onToggle={() => {}}
                      />
                    );
                  }
                  return (
                    <ContextMeterTrigger
                      usage={usageState}
                      open={() => openOverlay() === "context"}
                      anchorRef={bindContextAnchor}
                      onToggle={() => {
                        const next = openOverlay() === "context" ? "none" : "context";
                        openOverlay.set(next);
                        if (next === "context") void refreshUsage();
                      }}
                    />
                  );
                }}

                {() => {
                  const turn = runningTurn();
                  const scheme = colorScheme();
                  const palette = surfacePalette(scheme);
                  const resume = canContinue();
                  const hasDraft = Boolean(
                    composerState().draft.trim() ||
                      attachments().length > 0 ||
                      pastedBlocks().length > 0,
                  );
                  // An empty editor shows readiness with a muted button. handleSend still requires content.
                  const sendDisabled = hasDraft ? !captureAllowed() :
                    Boolean((resume ? sendBlocked() : inputBlocked()) || composerState().isComposing);
                  const { showStop, showSend } = composerActions(Boolean(canStop()), hasDraft, Boolean(resume));
                  const sendVisuallyMuted = sendDisabled || (!hasDraft && !resume);
                  return (
                    <View class="flex-row items-center justify-end gap-1.5">
                      {/* 停止按钮仅在运行态挂载，空闲态不预留空位以免圆环与发送键之间出现 40pt 断层。 */}
                      {showStop ? (
                        <BaseButton
                          testID="composer.interrupt"
                          accessibilityLabel={tr("Stop response")}
                          disabled={(!workflow.actions() && !outbox?.canStop && !turns.opening) || stoppingTurn()}
                          onPress={handleInterrupt}
                          style={{
                            width: COMPOSER_CLUSTER_GAPS.actionButtonSize,
                            height: COMPOSER_CLUSTER_GAPS.actionButtonSize,
                            borderRadius: tokens.radius.pill,
                            alignItems: "center",
                            justifyContent: "center",
                            borderWidth: 1,
                            borderColor: actionHysteresis.visualRunning() ? palette.borderStrong : palette.border,
                            backgroundColor: palette.surfaceElevated,
                            opacity: (!workflow.actions() && !outbox?.canStop && !turns.opening) || stoppingTurn() ? 0.45 : 1,
                          }}
                        >
                          <Icon icon={Square} size={12} class={iconClassFor(scheme, "default")} />
                        </BaseButton>
                      ) : null}

                      {showSend ? <BaseButton
                        testID={resume ? "composer.continue" : "composer.send"}
                        accessibilityLabel={
                          resume ? tr("Continue") : turn
                            ? busyMode() === "steer"
                              ? tr("Steer turn")
                              : tr("Queue message")
                            : tr("Send")
                        }
                        disabled={sendDisabled}
                        onPress={() => resume ? continueExecution() : handleSend()}
                        style={{
                          width: COMPOSER_CLUSTER_GAPS.actionButtonSize,
                          height: COMPOSER_CLUSTER_GAPS.actionButtonSize,
                          borderRadius: tokens.radius.pill,
                          alignItems: "center",
                          justifyContent: "center",
                          backgroundColor: sendVisuallyMuted ? palette.pillBg : palette.accent,
                          opacity: sendDisabled ? 0.55 : sendVisuallyMuted ? 0.72 : 1,
                        }}
                      >
                        <Icon
                          icon={resume ? Play : ArrowUp}
                          size={16}
                          class={iconClassFor(scheme, sendVisuallyMuted ? "muted" : "inverted")}
                        />
                      </BaseButton> : null}
                    </View>
                  );
                }}
              </View>
            </View>
          </View>
          </View>
        </View>
      </View>
    </View>
  );
}

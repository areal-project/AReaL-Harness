import { DelayedVisible, Button, Popover, PopoverContent } from "@areal/ui-web";
import { useTurnStopping } from "./conversationStop.js";
import { ConversationDiagramDialog } from "./ConversationDiagramDialog.js";
import { scheduledRunTask } from "./scheduleText.js";
import {
  useTranscriptSelection,
  useTranscriptSelectionSnapshot,
  type TranscriptSelectionSnapshot,
  type TranscriptSelectionStore,
} from "./useTranscriptSelection.js";
import { ModelChanges } from "./ConversationTimeline.js";
import { attachHoldingAnchor, detachToHolding, navigateToTurn } from "./conversationReading.js";
import * as readingDom from "./conversationReadingDom.js";
import { PendingMessageView } from "./UserMessageBody.js";
import { cancelTurnStart, hydrateReadingViews, readingViews } from "./readingViews.js";
import { pendingMessageProjected, setPendingMessage, usePendingMessage } from "./pendingMessage.js";
import type { ConversationSelectionReference } from "./conversationSelectionReference.js";
import { useI18n } from "./i18n/IntlProvider.js";
import { WorktreeStatus } from "./WorktreeStatus.js";
import { useForkHistory } from "./ForkHistory.js";
import { FeedbackNotice } from "./FeedbackNotice.js";
import { resolveFindMatchRange } from "./messages/threadFindHighlights.js";
import { deferredFindItems } from "./messages/threadFindIndex.js";
import { useConversationHistory } from "./ConversationHistory.js";
import { dataItems, recordItems } from "./data-shapes.js";
import { TurnNavigation } from "./TurnNavigation.js";
import {
  approvalProgress,
  hasForkPreTurnCompaction,
  goalContinuationLabel,
  isManualPause,
} from "./conversationPresentation.js";
import { isOrdinaryConversation } from "./ordinaryConversation.js";
import {
  MemoTurn,
  precedingTurnIssues,
  turnContextStamp,
  turnIdentity,
  useLiveFunctions,
  withHistoryTopology,
} from "./conversationTurns.js";
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { latestScheduleItems } from "./ScheduledTasks.js";
import type { Data, Action, PlatformServices } from "./services.js";
import { useReadingPosition } from "./messages/useReadingPosition.js";
import { revealCollapsedInChat } from "./CollapsibleText.js";
import {
  PauseReadingSnapshot,
  useReadingLayout,
  type ReadingHeightBridge,
} from "./messages/useReadingLayout.js";
import { useOlderHistory } from "./messages/useOlderHistory.js";
import { renderTranscriptTurn } from "./messages/renderTranscriptTurn.js";
import {
  absorbableTurnTailNotices,
  turnStartsWithContinuationNotice,
} from "./messages/turnNoticeCoalescing.js";
import {
  ANCHOR_EAGER_RADIUS,
  computeIncomingEagerTurnIds,
  TAIL_EAGER_TURNS,
} from "./turnVisibility.js";
import {
  measureProseWidthBucket,
  sharedTurnHeightCache,
  turnGeometrySignature,
} from "./messages/turnHeightCache.js";
import { PinTurnProvider, type TurnContext } from "./messages/turnContext.js";
import { useReplyContent } from "./messages/useReplyContent.js";
import { TimelineChrome } from "./messages/TimelineChrome.js";
import {
  createTurnPinRegistry,
  type LocateTurnResult,
  type ResidentPageSnapshot,
  type ThreadFindMatch,
  type TranscriptScrollOptions,
  type VirtualTranscriptHandle,
} from "./messages/transcriptHandle.js";
import { turnUiStateStore } from "./messages/turnUiStateStore.js";
import {
  resolveConnectionId,
  TurnTranscriptProvider,
  type TurnTranscriptScope,
} from "./messages/turnTranscriptContext.js";
import { sentMediaCache } from "./messages/sentMediaCache.js";
import { disposeWorkspaceMediaForReader } from "./WorkspaceMedia.js";
import { useConversationVirtualizer } from "./messages/useConversationVirtualizer.js";
import {
  createWidthReflowController,
  type WidthReflowController,
} from "./messages/preserveReadingPosition.js";
import { useSelectionPinnedRange } from "./messages/useSelectionPinnedRange.js";

/** 等待未挂载目标轮次提交与测量的安全超时（毫秒），基于 rAF + performance.now。 */
const LOCATE_TURN_TIMEOUT_MS = 2500;

const turnUnresolvedCache = new WeakMap<object, boolean>();

function isTurnUnresolved(turn: Data): boolean {
  if (turn && typeof turn === "object") {
    const cached = turnUnresolvedCache.get(turn);
    if (cached !== undefined) return cached;
  }
  const result = dataItems(turn.items).some(
    (item: Data) =>
      item.type === "dynamicToolCall" &&
      (item.status === "inProgress" ||
        item.execution?.outcome === "running" ||
        recordItems(item.execution?.hooks).some((hook: Data) => hook.outcome === "running") ||
        recordItems(item.execution?.plugin?.operations).some(
          (op: Data) => op.outcome === "running",
        ) ||
        (!item.execution?.inspection &&
          (item.execution?.outcome === "unknown" ||
            recordItems(item.execution?.hooks).some((hook: Data) => hook.outcome === "unknown") ||
            recordItems(item.execution?.plugin?.operations).some(
              (op: Data) => op.outcome === "unknown",
            )))),
  );
  if (turn && typeof turn === "object") turnUnresolvedCache.set(turn, result);
  return result;
}

const TranscriptSelectionPopover = memo(function TranscriptSelectionPopover({
  store,
  selectionOwner,
  selectionSnapshot,
  selectionIsCurrent,
  referenceFor,
  askAboutSelection,
  onAddSelection,
  onSideSelection,
  setSelectedSideText,
  labels,
}: {
  store: TranscriptSelectionStore;
  selectionOwner: string;
  selectionSnapshot: RefObject<TranscriptSelectionSnapshot | null>;
  selectionIsCurrent: (chosen: TranscriptSelectionSnapshot) => boolean;
  referenceFor: (chosen: TranscriptSelectionSnapshot) => ConversationSelectionReference;
  askAboutSelection: () => Promise<void>;
  onAddSelection?: (reference: ConversationSelectionReference) => void;
  onSideSelection?: (
    selection: Data,
    text: string,
    anchor?: Data,
    reference?: ConversationSelectionReference,
  ) => void;
  setSelectedSideText: (next: TranscriptSelectionSnapshot | null) => void;
  labels: {
    actions: string;
    addToChat: string;
    askInSideChat: string;
    ask: string;
  };
}) {
  const selectedSideText = useTranscriptSelectionSnapshot(store);
  if (selectedSideText?.owner !== selectionOwner || (!onAddSelection && !onSideSelection)) {
    return null;
  }
  return (
    <Popover
      open
      onOpenChange={(open) => {
        if (!open) setSelectedSideText(null);
      }}
    >
      <PopoverContent
        anchor={{ getBoundingClientRect: () => selectedSideText.rect }}
        side="top"
        variant="compact"
        initialFocus={false}
        finalFocus={false}
        data-testid="transcript-selection-actions"
        aria-label={labels.actions}
        onMouseDown={(event) => event.preventDefault()}
      >
        {onAddSelection && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              const chosen = selectionSnapshot.current;
              if (!chosen || !selectionIsCurrent(chosen)) return;
              onAddSelection(referenceFor(chosen));
              setSelectedSideText(null);
            }}
          >
            {labels.addToChat}
          </Button>
        )}
        {onSideSelection && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label={labels.askInSideChat}
            onClick={() => void askAboutSelection()}
          >
            {labels.ask}
          </Button>
        )}
      </PopoverContent>
    </Popover>
  );
});

export type MessagesProps = {
  embedded?: boolean;
  /** 视图标识（主面板 / 侧聊等），用于按 (viewId, owner) 隔离瞬态 UI 状态与披露展开。 */
  viewId?: string;
  showTurnNavigation?: boolean;
  readOnly?: boolean;
  /** The host renders this thread's pending decision cards (Composer); the transcript tail then does not repeat the wait. */
  decisionShown?: boolean;
  searching?: boolean;
  afterTurns?: ReactNode;
  reserveResponseSpace?: boolean;
  beforeTurns?: ReactNode;
  onAgent?: (id: string) => void;
  onFork?: (turnId: string, anchor?: HTMLElement) => Promise<void>;
  responseActions?: (message: Data) => ReactNode;
  onSideSelection?: (
    selection: Data,
    text: string,
    anchor?: Data,
    reference?: ConversationSelectionReference,
  ) => void;
  onAddSelection?: (reference: ConversationSelectionReference) => void;
  /** 暴露虚拟化消息流句柄，供 TurnNavigation / ThreadFindBar / SideChat / 工具跳转直接按 turnId 寻址。 */
  transcriptHandleRef?:
    | RefObject<VirtualTranscriptHandle | null>
    | ((handle: VirtualTranscriptHandle | null) => void);
  /** 可选常驻页/挂载窗口观测回调（供 Option A 边界测试与诊断读取）。 */
  onExposeResidentPages?: (snapshot: ResidentPageSnapshot) => void;
  project: Data;
  thread: Data;
  action: Action;
  dark: boolean;
  onLink: (url: string) => void;
  onFile: (path: string, line?: number) => void;
  /** Desktop file host for workspace images and file cards; absent for cloud and previews. */
  fileOpen?: PlatformServices["fileOpen"];
  onReview: (turnId: string) => void;
  readTurnReview: (turnId: string, itemId?: string) => Promise<Data>;
};

export function Messages({
  project,
  thread: localThread,
  action,
  dark,
  onLink,
  onFile,
  fileOpen,
  onReview,
  readTurnReview,
  beforeTurns,
  onAgent,
  onFork,
  onSideSelection,
  onAddSelection,
  responseActions,
  transcriptHandleRef,
  onExposeResidentPages,
  embedded = false,
  viewId: explicitViewId,
  showTurnNavigation = true,
  readOnly = false,
  decisionShown = false,
  searching = false,
  afterTurns,
  reserveResponseSpace = !embedded,
}: MessagesProps) {
  const viewId = explicitViewId ?? (embedded ? "embedded" : "main");
  const mediaGeneration = localThread.displayHistory?.viewGeneration;
  const { t } = useI18n();
  const draftKey = `areal-gui:draft:${project.id}:${localThread.id}`;
  const outgoing = usePendingMessage(draftKey);
  const outgoingVisible =
    !readOnly && outgoing && !pendingMessageProjected(localThread.turns, outgoing);
  useEffect(() => {
    // 回执先于历史投影到达时保留预览，真实用户消息出现后才释放本地文件。
    if (!readOnly && outgoing?.accepted && !outgoingVisible) setPendingMessage(draftKey);
  }, [draftKey, readOnly, outgoing, outgoingVisible]);
  hydrateReadingViews();
  const inherited = useForkHistory(project.id, localThread, action);
  const history = useConversationHistory(project.id, localThread, action);
  const localThreadRef = useRef(localThread);
  localThreadRef.current = localThread;
  useEffect(() => {
    if (!searching) return;
    let cancelled = false;
    const ids = deferredFindItems(localThreadRef.current.turns ?? []);
    const read = async () => {
      for (const id of ids) {
        if (cancelled) break;
        if (localThreadRef.current.displayHistory?.loadingItems?.[id]) continue;
        if (!(await history.load(id))) break;
      }
    };
    void read();
    return () => {
      cancelled = true;
    };
  }, [searching, history.generation]);

  // 将重型拓扑融合与派生集合严格按数据输入 revision 记忆化，确保虚拟滚动跨轮次提交时 O(N) 投影不重算。
  const projectedLocalTurns = useMemo(() => withHistoryTopology(localThread), [localThread]);
  const thread: Data = useMemo(
    () => ({
      ...localThread,
      turns: [...inherited.turns, ...projectedLocalTurns],
    }),
    [localThread, inherited.turns, projectedLocalTurns],
  );
  const turns = useMemo(() => dataItems(thread.turns), [thread.turns]);
  const inheritedIds = useMemo(
    () => new Set(inherited.turns.map((turn) => turn.id)),
    [inherited.turns],
  );
  const creationAnchor =
    localThread.displayHistory?.complete === false ? undefined : localThread.turns?.[0]?.id;
  const ordinary = isOrdinaryConversation(localThread, project.configurations?.[localThread.id]);
  const editable = useMemo(
    () =>
      ordinary && !readOnly
        ? (localThread.turns ?? [])
            .flatMap((turn: Data) =>
              turn.continuedFromTurnId ||
              goalContinuationLabel(turn) ||
              scheduledRunTask(project.state?.tasks, turn.goal?.goalId)
                ? []
                : (turn.items ?? []).filter((item: Data) => item.type === "userMessage"),
            )
            .at(-1)?.id
        : undefined,
    [ordinary, readOnly, localThread.turns, project.state?.tasks],
  );

  const owner = JSON.stringify([project.id, thread.id, embedded]);
  const latestTurnId = turns.at(-1)?.id;
  const stopping = useTurnStopping(project, thread.id, turns.at(-1));
  const position = useReadingPosition(owner, history, latestTurnId);
  const {
    container,
    responseSpace,
    readHere,
    reading,
    releaseResponseSpace,
    rememberReading,
    revealElement,
    chromeStore,
  } = position;

  const pinRegistryRef = useRef(createTurnPinRegistry());
  const pinRegistry = pinRegistryRef.current;
  const widthReflowRef = useRef<WidthReflowController | null>(null);
  if (!widthReflowRef.current) {
    widthReflowRef.current = createWidthReflowController();
  }
  const widthReflow = widthReflowRef.current;
  useEffect(() => () => widthReflow.dispose(), [widthReflow]);
  const changedRowIndicesRef = useRef<Set<number>>(new Set());
  const reconcileTriggerRef = useRef<(() => void) | null>(null);
  const disclosureRevealStore = useMemo(
    () => turnUiStateStore.getDisclosureRevealStore(viewId, owner),
    [viewId, owner],
  );
  const connectionId = useMemo(
    () =>
      resolveConnectionId(undefined, {
        projectId: project.id,
        connectionGeneration: project.core?.connectionGeneration,
        fallbackObject: action,
      }),
    [project.id, project.core?.connectionGeneration, action],
  );
  const transcriptGeneration = String(history.generation ?? mediaGeneration ?? "");
  const transcriptScope = useMemo<Partial<TurnTranscriptScope>>(
    () => ({
      viewId,
      ownerKey: owner,
      connectionId,
      generation: transcriptGeneration,
      virtualized: !embedded,
      pinRegistry: !embedded ? pinRegistry : undefined,
      revealStore: disclosureRevealStore,
      uiStateStore: turnUiStateStore,
    }),
    [
      viewId,
      owner,
      connectionId,
      transcriptGeneration,
      embedded,
      pinRegistry,
      disclosureRevealStore,
    ],
  );

  // 会话卸载或切换 owner/连接时显式清理本会话名下的媒体缓存与 Blob URL，保证 revoked === created 零泄漏。
  useEffect(() => {
    const connId = connectionId;
    const ownerAtMount = owner;
    const threadIdAtMount = localThread.id;
    const parentThreadIdAtMount =
      typeof localThread.parentThreadId === "string" ? localThread.parentThreadId : undefined;
    const currentFileOpen = fileOpen;
    return () => {
      sentMediaCache.disposeThread(connId, ownerAtMount);
      if (threadIdAtMount) sentMediaCache.disposeThread(connId, threadIdAtMount);
      if (parentThreadIdAtMount) sentMediaCache.disposeThread(connId, parentThreadIdAtMount);
      if (currentFileOpen) disposeWorkspaceMediaForReader(currentFileOpen);
    };
  }, [connectionId, owner, localThread.id, localThread.parentThreadId, fileOpen]);

  const heightBridgeRef = useRef<ReadingHeightBridge | undefined>(undefined);
  const onRevealCollapsed = (target: HTMLElement) => {
    if (embedded) {
      revealCollapsedInChat(target);
      return;
    }
    const turnId = target.closest<HTMLElement>("section[data-turn-id]")?.dataset.turnId;
    if (turnId && container.current)
      heightBridgeRef.current?.remeasureTurn(container.current, turnId);
    revealElement(target);
  };
  const { diagram, setDiagram, renderAgentMessage } = useReplyContent({
    project,
    thread,
    action,
    dark,
    fileOpen,
    onFile,
    onLink,
    owner,
    t,
    mediaGeneration,
    readHere,
    onRevealCollapsed,
  });
  const latestSchedules = useMemo(() => latestScheduleItems(turns), [turns]);
  const [forking, setForking] = useState(false);
  const [forkError, setForkError] = useState<{ turnId: string; message: string } | null>(null);

  const {
    selectionStore,
    setSelectedSideText,
    selectionIsCurrent,
    captureSideSelection,
    referenceFor,
    askAboutSelection,
    selectionOwner,
    selectionSnapshot,
  } = useTranscriptSelection({
    project,
    thread,
    container,
    onAddSelection,
    onSideSelection,
    readOnly,
    onSelectionIntent: embedded ? undefined : () => readHere(),
  });
  const selectionLabels = useMemo(
    () => ({
      actions: t("chat.selection.actions"),
      addToChat: t("chat.selection.addToChat"),
      askInSideChat: t("chat.selection.askInSideChat"),
      ask: t("chat.selection.ask"),
    }),
    [t],
  );

  const canFork =
    !!onFork &&
    project.core?.features?.forkPreview === true &&
    !thread.parentThreadId &&
    !thread.desktop?.archived &&
    (!thread.conversation || thread.conversation.kind === "fork");
  const { prefixIssue, earlierIssues, turnIds } = useMemo(() => {
    const issues = turns.map((turn: Data) =>
      turn.status === "inProgress" || isTurnUnresolved(turn) ? turn.id : "",
    );
    return {
      prefixIssue: issues,
      earlierIssues: precedingTurnIssues(issues),
      turnIds: turns.map((turn: Data) => String(turn.id ?? "")),
    };
  }, [turns]);
  const restoreAnchorTurnId = useMemo(() => {
    const rememberedView = readingViews.get(owner);
    return rememberedView?.following === false ? rememberedView.anchor?.turnId : undefined;
  }, [owner]);

  const committedSnapshotRef = useRef<{ owner: string; ids: Set<string> }>({
    owner: "",
    ids: new Set(),
  });
  const pendingInvalidationRef = useRef(false);
  const latestTurnsRef = useRef<Data[]>(turns);
  latestTurnsRef.current = turns;
  const latestTurnIdsRef = useRef<string[]>(turnIds);
  latestTurnIdsRef.current = turnIds;
  const latestSignaturesRef = useRef<Map<string, string>>(new Map());
  const metricsVersion = sharedTurnHeightCache.getMetricsVersion(owner);
  const activeWidthBucket = sharedTurnHeightCache.getActiveWidthBucket(owner);
  const committedIds =
    committedSnapshotRef.current.owner === owner ? committedSnapshotRef.current.ids : undefined;
  const incomingEagerIds = useMemo(
    () => computeIncomingEagerTurnIds(turnIds, committedIds),
    [turnIds, committedIds],
  );
  const currentSignatures = useMemo(() => {
    const map = new Map<string, string>();
    for (let i = 0; i < turns.length; i += 1) {
      const turn = turns[i];
      const id = turnIds[i];
      if (!id) continue;
      map.set(
        id,
        turnGeometrySignature(
          turn,
          sharedTurnHeightCache.getInvalidationVersion(owner, id),
          metricsVersion,
          canFork,
        ),
      );
    }
    return map;
  }, [turns, turnIds, owner, metricsVersion, canFork]);
  latestSignaturesRef.current = currentSignatures;

  const mandatoryPinnedTurnIds = useMemo(() => {
    const pinned = new Set<string>();
    if (latestTurnId) pinned.add(latestTurnId);
    if (restoreAnchorTurnId) pinned.add(restoreAnchorTurnId);
    for (let i = 0; i < turns.length; i += 1) {
      const turn = turns[i]!;
      const id = turnIds[i];
      if (!id) continue;
      if (turn.status === "inProgress") pinned.add(id);
    }
    return pinned;
  }, [turns, turnIds, latestTurnId, restoreAnchorTurnId]);

  const virtualEnabled = !embedded;
  const initialVirtualOffset = useMemo(() => {
    const remembered = readingViews.get(owner);
    return remembered && remembered.following === false ? remembered.top : 0;
  }, [owner]);

  const onVirtualRowsMeasured = useCallback((changedIndices: readonly number[]) => {
    for (const idx of changedIndices) {
      changedRowIndicesRef.current.add(idx);
    }
    if (changedIndices.length > 0) {
      reconcileTriggerRef.current?.();
    }
  }, []);

  const { controller: virtualizer, mounted: virtualMounted } = useConversationVirtualizer({
    enabled: virtualEnabled,
    owner,
    turns,
    turnIds,
    signatures: currentSignatures,
    pinRegistry,
    mandatoryPinnedTurnIds,
    container,
    initialOffset: initialVirtualOffset,
    onRowsMeasured: onVirtualRowsMeasured,
  });

  useSelectionPinnedRange({
    container,
    turns,
    pinRegistry,
    enabled: virtualEnabled,
  });

  // 每次挂载轮次集合变化后，将当前在场 <section data-turn-id> 绑定到虚拟化器的批量 ResizeObserver，
  // 不增加外层包装节点，保持 :scope > .message-column > section[data-turn-id] 与 CSS 相邻间距契约。
  useLayoutEffect(() => {
    if (!virtualEnabled) return;
    const element = container.current;
    if (!element) return;
    const present = new Set<string>();
    for (const section of readingDom.turnSections(element)) {
      const id = section.dataset.turnId;
      if (!id) continue;
      present.add(id);
      virtualizer.registerRowElement(id, section);
    }
    for (const id of latestTurnIdsRef.current) {
      if (!present.has(id)) {
        virtualizer.registerRowElement(id, null);
      }
    }
  }, [virtualEnabled, virtualMounted.key, virtualizer, container, owner]);

  // 焦点落入已挂载轮次时自动加固定租约，避免 Tab/交互期间滚出被卸载丢失焦点。
  useEffect(() => {
    if (!virtualEnabled) return;
    const element = container.current;
    if (!element) return;
    const syncFocusPin = () => {
      const active = typeof document !== "undefined" ? document.activeElement : null;
      const focusedTurnId =
        active instanceof Element && element.contains(active)
          ? active.closest<HTMLElement>("section[data-turn-id]")?.dataset.turnId
          : undefined;
      pinRegistry.setPinnedTurnIds("focus", focusedTurnId ? [focusedTurnId] : []);
    };
    element.addEventListener("focusin", syncFocusPin);
    element.addEventListener("focusout", syncFocusPin);
    return () => {
      element.removeEventListener("focusin", syncFocusPin);
      element.removeEventListener("focusout", syncFocusPin);
      pinRegistry.clearSource("focus");
    };
  }, [virtualEnabled, container, pinRegistry]);

  const measureVisibleLaidOutTurns = (element: HTMLElement) => {
    if (embedded) return;
    const widthBucket =
      measureProseWidthBucket(element) || sharedTurnHeightCache.getActiveWidthBucket(owner) || 0;
    if (widthBucket <= 0) return;
    const sections = readingDom.turnSections(element);
    if (!sections.length) return;
    const viewport = element.getBoundingClientRect();
    if (viewport.height <= 0) return;
    const first = readingDom.firstTurnBelow(sections, viewport.top);
    const last = readingDom.lastTurnAbove(sections, viewport.bottom);
    for (let i = first; i <= last && i < sections.length; i += 1) {
      const section = sections[i];
      const turnId = section.dataset.turnId;
      if (!turnId) continue;
      const rect = section.getBoundingClientRect();
      if (rect.height <= 0 || rect.bottom <= viewport.top || rect.top >= viewport.bottom) continue;
      if (section.querySelector("[data-reading-pending]")) continue;
      const sig = latestSignaturesRef.current.get(turnId);
      if (sig) sharedTurnHeightCache.setHeight(owner, widthBucket, turnId, rect.height, sig);
    }
  };

  const heightBridge: ReadingHeightBridge = {
    hasPendingInvalidation(element: HTMLElement) {
      if (embedded) return false;
      if (pendingInvalidationRef.current) return true;
      const nextBucket = measureProseWidthBucket(element);
      const prevBucket = sharedTurnHeightCache.getActiveWidthBucket(owner);
      return nextBucket > 0 && prevBucket !== undefined && nextBucket !== prevBucket;
    },
    beforeLayout(element: HTMLElement) {
      if (embedded) return false;
      const nextBucket = measureProseWidthBucket(element);
      const widthChanged =
        nextBucket > 0 && sharedTurnHeightCache.setActiveWidthBucket(owner, nextBucket);
      const hadInvalidation = pendingInvalidationRef.current;
      pendingInvalidationRef.current = false;
      if (!widthChanged && !hadInvalidation) return false;
      if (nextBucket > 0) {
        virtualizer.invalidateMeasurements({ reseedMounted: true, widthBucket: nextBucket });
      }
      return true;
    },
    afterLayout(element: HTMLElement) {
      if (embedded) return;
      const widthBucket = measureProseWidthBucket(element);
      if (widthBucket > 0) {
        sharedTurnHeightCache.setActiveWidthBucket(owner, widthBucket);
        for (const section of readingDom.turnSections(element)) {
          const turnId = section.dataset.turnId;
          if (!turnId) continue;
          const rect = section.getBoundingClientRect();
          if (rect.height <= 0) continue;
          const sig = latestSignaturesRef.current.get(turnId);
          if (!sig) continue;
          if (section.querySelector("[data-reading-pending]")) {
            if (sharedTurnHeightCache.getHeight(owner, widthBucket, turnId, sig)?.exact) continue;
          }
          sharedTurnHeightCache.setHeight(owner, widthBucket, turnId, rect.height, sig);
        }
      }
      committedSnapshotRef.current = {
        owner,
        ids: new Set(latestTurnsRef.current.map((turn: Data) => String(turn.id ?? ""))),
      };
    },
    remeasureTurn(element: HTMLElement, turnId: string) {
      if (!turnId || embedded) return;
      pendingInvalidationRef.current = true;
      virtualizer.measureTurnNow(turnId);
      const widthBucket = measureProseWidthBucket(element);
      if (widthBucket <= 0) return;
      const section = readingDom
        .turnSections(element)
        .find((node) => node.dataset.turnId === turnId);
      if (!section) return;
      const rect = section.getBoundingClientRect();
      const sig = latestSignaturesRef.current.get(turnId);
      if (rect.height > 0 && sig) {
        sharedTurnHeightCache.setHeight(owner, widthBucket, turnId, rect.height, sig);
      }
    },
    invalidateMetrics() {
      sharedTurnHeightCache.invalidateMetrics(owner);
      pendingInvalidationRef.current = true;
      virtualizer.invalidateMeasurements({ reseedMounted: true });
    },
  };
  heightBridgeRef.current = heightBridge;

  const { olderSentinel, inputHandlers, loadOlder, reloadGap, returnToBottom } = useOlderHistory(
    owner,
    embedded,
    localThread,
    history,
    position,
    () => {
      if (container.current) {
        measureVisibleLaidOutTurns(container.current);
        if (virtualEnabled && reading.current.kind === "holding" && !widthReflow.isActive()) {
          widthReflow.captureProactive(container.current);
        }
      }
    },
    virtualEnabled
      ? {
          virtualizer,
          pinRegistry,
          turns,
          mountedKey: virtualMounted.key,
        }
      : undefined,
  );
  useReadingLayout(
    owner,
    embedded,
    reserveResponseSpace,
    thread,
    localThread,
    history,
    position,
    heightBridge,
    virtualEnabled
      ? {
          virtualizer,
          widthReflow,
          changedRowIndicesRef,
          turnIds,
          reconcileTriggerRef,
        }
      : undefined,
    decisionShown && approvalProgress(project, localThread.id).elapsed.awaiting,
  );

  // --- 事件驱动的 VirtualTranscriptHandle 实现（ID 寻址，支持已就绪即时返回与未挂载两阶段定位） ---
  const locateCommandEpochRef = useRef(0);
  const maxExternalIntentEpochRef = useRef(0);
  useEffect(() => {
    maxExternalIntentEpochRef.current = 0;
  }, [owner]);

  const buildResidentSnapshot = useCallback((): ResidentPageSnapshot => {
    const display = localThreadRef.current.displayHistory;
    const residentPageIds = Array.isArray(display?.pages)
      ? (display.pages as Data[]).map((p) => String(p?.id ?? "")).filter(Boolean)
      : undefined;
    const stalePageIds = Array.isArray(display?.stalePages)
      ? (display.stalePages as string[]).filter(Boolean)
      : undefined;
    return {
      owner,
      viewId,
      residentTurnIds: [...latestTurnIdsRef.current],
      mountedTurnIds: virtualEnabled
        ? [...virtualizer.getMountedTurnIds()]
        : [...latestTurnIdsRef.current],
      pinnedTurnIds: Array.from(pinRegistry.getPinnedTurnIds()),
      residentPageIds,
      stalePageIds,
      totalHeightPx: virtualEnabled
        ? virtualizer.getTotalHeight()
        : (container.current?.scrollHeight ?? 0),
    };
  }, [owner, viewId, virtualEnabled, virtualizer, pinRegistry, container]);

  useEffect(() => {
    if (!onExposeResidentPages) return;
    onExposeResidentPages(buildResidentSnapshot());
  }, [onExposeResidentPages, buildResidentSnapshot, virtualMounted.key, turns]);

  const activeLocateCancelRef = useRef<(() => void) | null>(null);
  const scrollToTurn = useCallback(
    async (
      turnId: string,
      options?: TranscriptScrollOptions,
      match?: ThreadFindMatch,
    ): Promise<LocateTurnResult> => {
      if (!turnId) return "missing";
      if (options?.signal?.aborted) return "cancelled";
      if (options?.intentEpoch !== undefined) {
        if (options.intentEpoch < maxExternalIntentEpochRef.current) {
          return "cancelled";
        }
        maxExternalIntentEpochRef.current = options.intentEpoch;
      }
      const element = container.current;
      if (!element) return "missing";

      const residentIds = latestTurnIdsRef.current;
      if (!residentIds.includes(turnId)) {
        const display = localThreadRef.current.displayHistory;
        const hasEvictedHistory =
          display?.complete === false ||
          (Array.isArray(display?.gaps) && display.gaps.length > 0) ||
          (Array.isArray(display?.stalePages) && display.stalePages.length > 0);
        return hasEvictedHistory ? "evicted" : "missing";
      }

      locateCommandEpochRef.current += 1;
      const commandEpoch = locateCommandEpochRef.current;
      // 新命令生效时立即取消在途旧定位并同步释放其固定租约，避免旧目标轮次与内部 gap 残留到下一帧。
      activeLocateCancelRef.current?.();
      activeLocateCancelRef.current = null;
      const startOwner = owner;
      const startGeneration = history.generation;
      const align = options?.align ?? "start";
      const insetPx = options?.insetPx ?? (align === "start" ? 24 : 0);
      const behavior = options?.behavior ?? "auto";

      const isCancelled = () =>
        options?.signal?.aborted === true ||
        locateCommandEpochRef.current !== commandEpoch ||
        (options?.intentEpoch !== undefined &&
          options.intentEpoch < maxExternalIntentEpochRef.current) ||
        reading.current.owner !== startOwner ||
        reading.current.generation !== startGeneration ||
        !element.isConnected;

      const findTargetNode = (): HTMLElement | undefined => {
        const section = readingDom
          .turnSections(element)
          .find((node) => node.dataset.turnId === turnId);
        if (!section) return undefined;
        if (options?.itemId) {
          const item =
            section.querySelector<HTMLElement>(
              `[data-side-item-id="${CSS.escape(options.itemId)}"]`,
            ) ??
            section.querySelector<HTMLElement>(
              `[data-question-answer="${CSS.escape(options.itemId)}"]`,
            );
          if (item) return item;
        }
        return section;
      };

      // 折叠项的标题先于正文挂载，定位到标题会让真正的命中停在视口外。
      const alignMatch = () => {
        if (!match) return false;
        const range = resolveFindMatchRange(element, match);
        if (!range || !range.getBoundingClientRect().height) return false;
        const pre = range.startContainer.parentElement?.closest("pre");
        if (pre && pre.scrollHeight > pre.clientHeight) {
          pre.scrollTop +=
            range.getBoundingClientRect().top -
            pre.getBoundingClientRect().top -
            pre.clientHeight / 2;
        }
        const rect = range.getBoundingClientRect();
        position.clearWheelMomentum();
        widthReflow.cancel({ clearAnchor: true });
        position.beginSmoothNavigation({
          top:
            element.scrollTop +
            rect.top -
            element.getBoundingClientRect().top -
            (element.clientHeight - rect.height) / 2,
          behavior: behavior === "smooth" ? "smooth" : "instant",
        });
        return true;
      };
      const alignTarget = (target: HTMLElement) => {
        position.beforeProgrammaticScrollRef.current?.();
        position.clearWheelMomentum();
        widthReflow.cancel({ clearAnchor: true });
        cancelTurnStart(readingViews.get(owner)?.pendingTurnStart);
        releaseResponseSpace();
        if (behavior === "smooth") {
          position.beginSmoothNavigation({
            target,
            block: align === "center" ? "center" : align === "end" ? "end" : "start",
            behavior: "smooth",
          });
          return;
        }
        // 在写入 scrollTop 之前先退出 following 态，防止同步提交触发 scrollToTail 拉回尾轮。
        reading.current = navigateToTurn(reading.current, undefined);
        const targetRect = target.getBoundingClientRect();
        const scrollerRect = element.getBoundingClientRect();
        let nextTop = element.scrollTop;
        if (align === "center") {
          nextTop =
            element.scrollTop +
            (targetRect.top - scrollerRect.top) -
            (element.clientHeight - targetRect.height) / 2;
        } else if (align === "end") {
          nextTop = element.scrollTop + (targetRect.bottom - scrollerRect.bottom) + insetPx;
        } else {
          nextTop = element.scrollTop + (targetRect.top - scrollerRect.top) - insetPx;
        }
        const clamped = Math.max(
          0,
          Math.min(Math.max(0, element.scrollHeight - element.clientHeight), nextTop),
        );
        position.writeScrollTop(element, clamped);
        // 锚定到目标轮次自身的可见条目，避免同帧尚未卸载的尾部固定轮次误占锚点把视口拉回底部。
        const targetItem = target.matches("[data-side-item-id]")
          ? target
          : target.querySelector<HTMLElement>("[data-side-item-id]");
        const targetAnchor = targetItem?.dataset.sideItemId
          ? {
              turnId,
              itemId: targetItem.dataset.sideItemId,
              blockIndex: null,
              offset: targetItem.getBoundingClientRect().top - element.getBoundingClientRect().top,
            }
          : readingDom.readingAnchor(element);
        if (targetAnchor) {
          reading.current = attachHoldingAnchor(reading.current, targetAnchor);
        }
        position.readingViewport.current = {
          width: element.clientWidth,
          height: element.clientHeight,
          scrollHeight: element.scrollHeight,
        };
        rememberReading({ preserveAnchor: true });
      };

      // 优先检查当前是否已挂载且正文已就绪：已就绪时零等待同步对齐并返回。
      const immediateTarget = findTargetNode();
      if (immediateTarget && alignMatch()) return "located";
      if (!match && immediateTarget && !immediateTarget.querySelector("[data-reading-pending]")) {
        alignTarget(immediateTarget);
        return "located";
      }

      // 目标尚未挂载：先切离 following 态并租约固定 turnId，跳粗偏移触发挂载后等待真实提交/就绪信号。
      const lease = pinRegistry.acquirePinLease("navigation", turnId);
      let leaseReleased = false;
      const releaseLeaseOnce = () => {
        if (leaseReleased) return;
        leaseReleased = true;
        lease.release();
      };
      try {
        position.beforeProgrammaticScrollRef.current?.();
        position.clearWheelMomentum();
        widthReflow.cancel({ clearAnchor: true });
        cancelTurnStart(readingViews.get(owner)?.pendingTurnStart);
        releaseResponseSpace();
        reading.current = navigateToTurn(reading.current, undefined);

        if (virtualEnabled) {
          const coarseOffset = virtualizer.getOffsetForTurnId(turnId, align);
          if (coarseOffset !== undefined) {
            position.writeScrollTop(element, Math.max(0, coarseOffset - insetPx));
          }
        }

        const settled = await new Promise<LocateTurnResult>((resolve) => {
          const startedAt = performance.now();
          let rafId: number | undefined;
          let finished = false;

          const finish = (result: LocateTurnResult) => {
            if (finished) return;
            finished = true;
            if (activeLocateCancelRef.current === cancelImmediately) {
              activeLocateCancelRef.current = null;
            }
            if (rafId !== undefined) cancelAnimationFrame(rafId);
            element.removeEventListener(readingDom.messageResponseSettled, checkReady);
            element.removeEventListener("wheel", cancelOnUserInput, { capture: true });
            element.removeEventListener("pointerdown", cancelOnUserInput, { capture: true });
            options?.signal?.removeEventListener("abort", cancelOnAbort);
            releaseLeaseOnce();
            resolve(result);
          };

          const cancelImmediately = () => finish("cancelled");
          activeLocateCancelRef.current = cancelImmediately;
          const cancelOnUserInput = () => finish("cancelled");
          const cancelOnAbort = () => finish("cancelled");

          const checkReady = () => {
            if (isCancelled()) {
              finish("cancelled");
              return;
            }
            if (!latestTurnIdsRef.current.includes(turnId)) {
              finish("evicted");
              return;
            }
            const target = findTargetNode();
            if (target && alignMatch()) {
              finish("located");
              return;
            }
            if (!match && target && !target.querySelector("[data-reading-pending]")) {
              if (virtualEnabled) virtualizer.measureTurnNow(turnId);
              alignTarget(target);
              const scrollerRect = element.getBoundingClientRect();
              const targetRect = target.getBoundingClientRect();
              const desiredTop =
                align === "center"
                  ? (element.clientHeight - targetRect.height) / 2
                  : align === "end"
                    ? element.clientHeight - targetRect.height - insetPx
                    : insetPx;
              const atBottomLimit =
                element.scrollHeight - element.scrollTop - element.clientHeight <= 1 &&
                targetRect.top - scrollerRect.top > desiredTop;
              const atTopLimit =
                element.scrollTop <= 1 && targetRect.top - scrollerRect.top < desiredTop;
              if (
                Math.abs(targetRect.top - scrollerRect.top - desiredTop) <= 4 ||
                atBottomLimit ||
                atTopLimit ||
                performance.now() - startedAt >= LOCATE_TURN_TIMEOUT_MS
              ) {
                finish("located");
                return;
              }
            }
            if (performance.now() - startedAt >= LOCATE_TURN_TIMEOUT_MS) {
              if (target) {
                alignTarget(target);
                finish("located");
              } else {
                finish("missing");
              }
              return;
            }
            rafId = requestAnimationFrame(checkReady);
          };

          element.addEventListener(readingDom.messageResponseSettled, checkReady);
          element.addEventListener("wheel", cancelOnUserInput, { capture: true, passive: true });
          element.addEventListener("pointerdown", cancelOnUserInput, {
            capture: true,
            passive: true,
          });
          options?.signal?.addEventListener("abort", cancelOnAbort, { once: true });
          rafId = requestAnimationFrame(checkReady);
        });
        return settled;
      } finally {
        releaseLeaseOnce();
      }
    },
    [
      container,
      owner,
      history.generation,
      reading,
      position,
      widthReflow,
      virtualEnabled,
      virtualizer,
      rememberReading,
      pinRegistry,
    ],
  );

  const revealItemInTurn = useCallback(
    (turnId: string, itemId?: string) => disclosureRevealStore.requestReveal(turnId, itemId),
    [disclosureRevealStore],
  );

  const scrollToFindMatch = useCallback(
    async (
      match: ThreadFindMatch,
      options?: TranscriptScrollOptions,
    ): Promise<LocateTurnResult> => {
      revealItemInTurn(match.turnId, match.itemId);
      return scrollToTurn(
        match.turnId,
        {
          align: "center",
          behavior: "auto",
          ...options,
          itemId: match.itemId ?? options?.itemId,
        },
        match.collapsedAncestorIds?.length ? match : undefined,
      );
    },
    [revealItemInTurn, scrollToTurn],
  );

  const transcriptHandle = useMemo<VirtualTranscriptHandle>(
    () => ({
      viewId,
      owner,
      getActiveTurnId(insetPx = 72) {
        if (virtualEnabled) return virtualizer.getActiveTurnId(insetPx);
        const element = container.current;
        if (!element) return latestTurnIdsRef.current.at(-1);
        const sections = readingDom.turnSections(element);
        if (!sections.length) return undefined;
        const remaining = element.scrollHeight - element.scrollTop - element.clientHeight;
        if (remaining <= 2) return sections.at(-1)?.dataset.turnId;
        const threshold = element.getBoundingClientRect().top + insetPx;
        const idx = readingDom.lastTurnAbove(sections, threshold);
        return sections[Math.max(0, idx)]?.dataset.turnId;
      },
      getTotalHeight() {
        return virtualEnabled
          ? virtualizer.getTotalHeight()
          : (container.current?.scrollHeight ?? 0);
      },
      scrollToTurn,
      scrollToFindMatch,
      setPinnedTurnIds(source, ids) {
        pinRegistry.setPinnedTurnIds(source, ids);
      },
      revealItemInTurn,
      getResidentPageSnapshot: buildResidentSnapshot,
    }),
    [
      viewId,
      owner,
      virtualEnabled,
      virtualizer,
      container,
      scrollToTurn,
      scrollToFindMatch,
      pinRegistry,
      revealItemInTurn,
      buildResidentSnapshot,
    ],
  );

  const internalTranscriptHandleRef = useRef<VirtualTranscriptHandle | null>(null);
  internalTranscriptHandleRef.current = transcriptHandle;

  useLayoutEffect(() => {
    internalTranscriptHandleRef.current = transcriptHandle;
    if (!transcriptHandleRef) return;
    if (typeof transcriptHandleRef === "function") {
      transcriptHandleRef(transcriptHandle);
      return () => transcriptHandleRef(null);
    }
    transcriptHandleRef.current = transcriptHandle;
    return () => {
      if (transcriptHandleRef.current === transcriptHandle) {
        transcriptHandleRef.current = null;
      }
    };
  }, [transcriptHandleRef, transcriptHandle]);

  const live = useLiveFunctions({
    loadOlder,
    reloadGap,
    readHere,
    releaseResponseSpace,
    rememberReading,
    renderAgentMessage,
    onRevealCollapsed,
    loadHistory: history.load,
    onFork,
    onFile,
    onAgent,
    readTurnReview,
    onReview,
    responseActions,
    onLink,
  });
  const turnStamp = turnContextStamp(
    project,
    localThread,
    [owner, dark, readOnly, decisionShown, embedded, canFork, forking, ordinary, editable],
    live,
  ).concat(
    JSON.stringify([
      creationAnchor,
      latestSchedules,
      history.failure,
      history.generation,
      turnIdentity(t),
    ]),
  );
  const failedPageId = !history.failure?.itemId && history.failure?.pageId;
  const matchesFailedGap = (item: Data) =>
    !!failedPageId &&
    item.type === "historyPageGap" &&
    (item.id === failedPageId || item.newestPageId === failedPageId);
  const matchedGap =
    failedPageId && turns.some((turn) => dataItems(turn.items).some(matchesFailedGap));
  const retryHistory = history.failure && !history.failure.itemId && (
    <>
      <p role="alert">{history.failure.message /* raw-error-ok: 已是词条 */}</p>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={
          localThread.displayHistory?.loadingLatest || localThread.displayHistory?.loadingOlder
        }
        onClick={() => void live.loadOlder?.(history.failure?.pageId)}
      >
        {t("recovery.retryView")}
      </Button>
    </>
  );
  const turnContext: TurnContext = {
    t,
    live,
    project,
    thread,
    localThread,
    action,
    dark,
    readOnly,
    decisionShown,
    owner,
    viewId,
    pinRegistry: virtualEnabled ? pinRegistry : undefined,
    disclosureRevealStore,
    canFork,
    forking,
    setForking,
    forkError,
    setForkError,
    latestTurnId,
    latestSchedules,
    editable,
    creationAnchor,
    history,
    matchesFailedGap,
    retryHistory,
    onExpandUserMessage: () => {
      if (reading.current.kind === "following") {
        const anchor = container.current ? readingDom.readingAnchor(container.current) : undefined;
        reading.current = detachToHolding(reading.current, anchor);
      }
      live.releaseResponseSpace?.();
      live.rememberReading?.();
    },
  };

  const anchorTurnIndex = useMemo(
    () =>
      restoreAnchorTurnId ? turns.findIndex((item: Data) => item.id === restoreAnchorTurnId) : -1,
    [restoreAnchorTurnId, turns],
  );
  const firstLocalTurnId = Array.isArray(localThread.turns) ? localThread.turns[0]?.id : undefined;
  const modelChanges = useMemo(
    () => dataItems(thread.desktop?.modelChanges),
    [thread.desktop?.modelChanges],
  );
  const hasModelChangeAfter = useCallback(
    (turnId: string) => modelChanges.some((change) => (change.afterTurnId ?? undefined) === turnId),
    [modelChanges],
  );

  const renderTurnAtIndex = (turnIndex: number) => {
    const turn = turns[turnIndex];
    if (!turn) return null;
    const isInherited = inheritedIds.has(turn.id);
    const forkPreTurnCompaction =
      isInherited &&
      turnIndex === inherited.turns.length - 1 &&
      hasForkPreTurnCompaction(localThread);
    const nextTurn = turns[turnIndex + 1];
    const tailNoticesAbsorbed =
      !!nextTurn &&
      !(nextTurn.continuedFromTurnId === turn.id && isManualPause(turn)) &&
      !hasModelChangeAfter(turn.id) &&
      turnStartsWithContinuationNotice(nextTurn) &&
      absorbableTurnTailNotices(turn, t, forkPreTurnCompaction).length > 0;
    const prevTurn = turnIndex > 0 ? turns[turnIndex - 1] : undefined;
    const hideContinuation =
      !!prevTurn && turn.continuedFromTurnId === prevTurn.id && isManualPause(prevTurn);
    const prevInherited = prevTurn ? inheritedIds.has(prevTurn.id) : false;
    const prevForkPreTurnCompaction =
      prevInherited &&
      turnIndex - 1 === inherited.turns.length - 1 &&
      hasForkPreTurnCompaction(localThread);
    const leadingExternalNotices =
      prevTurn &&
      !hideContinuation &&
      !hasModelChangeAfter(prevTurn.id) &&
      turnStartsWithContinuationNotice(turn)
        ? absorbableTurnTailNotices(prevTurn, t, prevForkPreTurnCompaction)
        : undefined;
    const leadingNoticesKey = leadingExternalNotices?.length
      ? leadingExternalNotices.map((entry) => `${entry.id}:${entry.label}`).join("|")
      : "";
    const turnStartIncomplete =
      !isInherited &&
      localThread.displayHistory?.complete === false &&
      turn.id === firstLocalTurnId;
    const earlierIssue = earlierIssues[turnIndex];
    const currentIssue = prefixIssue[turnIndex];
    const inspectTurn = earlierIssue || (turn.status === "inProgress" ? "" : currentIssue);
    // 虚拟化路径下禁用 content-visibility:auto，避免与卸载窗口叠加；embedded 保持原未虚拟化路径。
    const forceEager = virtualEnabled || incomingEagerIds.has(turn.id);
    const eagerVisibility =
      forceEager ||
      turnIndex >= turns.length - TAIL_EAGER_TURNS ||
      (anchorTurnIndex >= 0 && Math.abs(turnIndex - anchorTurnIndex) <= ANCHOR_EAGER_RADIUS);
    const turnSignature = currentSignatures.get(turn.id) ?? "";
    const measuredHeight = eagerVisibility
      ? undefined
      : sharedTurnHeightCache.getHeight(owner, activeWidthBucket, turn.id, turnSignature)?.height;
    return (
      <TurnTranscriptProvider key={JSON.stringify([owner, turn.id])} value={{ turnId: turn.id }}>
        <MemoTurn
          turn={turn}
          stamp={`${turnStamp}${JSON.stringify([inspectTurn, isInherited, forkPreTurnCompaction, turnStartIncomplete, turn.id === latestTurnId, eagerVisibility, measuredHeight ?? 0, forkError?.turnId === turn.id && forkError?.message, tailNoticesAbsorbed, hideContinuation, leadingNoticesKey])}`} // raw-error-ok: 渲染缓存键
          render={() =>
            renderTranscriptTurn(turnContext, {
              turn,
              inspectTurn,
              isInherited,
              forkPreTurnCompaction,
              turnStartIncomplete,
              turnIndex,
              totalTurns: turns.length,
              anchorTurnIndex,
              forceEager,
              measuredHeight,
              leadingExternalNotices: leadingExternalNotices?.length
                ? leadingExternalNotices
                : undefined,
              tailNoticesAbsorbed,
              hideContinuation,
            })
          }
        />
      </TurnTranscriptProvider>
    );
  };

  const gapHeightByAfterIndex = useMemo(() => {
    const map = new Map<number, number>();
    for (const gap of virtualMounted.spacers.internalGaps) {
      map.set(gap.afterIndex, gap.heightPx);
    }
    return map;
  }, [virtualMounted.spacers.internalGaps]);

  const setOriginRef = useCallback(
    (node: HTMLDivElement | null) => {
      virtualizer.setSpacerElements({ origin: node });
    },
    [virtualizer],
  );
  const setTopSpacerRef = useCallback(
    (node: HTMLDivElement | null) => {
      virtualizer.setSpacerElements({ top: node });
    },
    [virtualizer],
  );
  const setBottomSpacerRef = useCallback(
    (node: HTMLDivElement | null) => {
      virtualizer.setSpacerElements({ bottom: node });
    },
    [virtualizer],
  );

  return (
    <TurnTranscriptProvider value={transcriptScope}>
      <PinTurnProvider registry={virtualEnabled ? pinRegistry : null}>
        <div className={embedded ? "messages-embedded" : "messages-shell"}>
          {!embedded && reserveResponseSpace && (
            <PauseReadingSnapshot
              owner={owner}
              generation={history.generation}
              turn={turns.at(-1)}
              stopping={stopping}
              position={position}
            />
          )}
          <ConversationDiagramDialog
            diagram={diagram?.owner === owner ? diagram : null}
            dark={dark}
            container={container}
            onClose={() => setDiagram(null)}
          />
          {!embedded && showTurnNavigation && (
            <TurnNavigation
              key={owner}
              turns={turns}
              container={container}
              transcriptHandleRef={internalTranscriptHandleRef}
              onNavigate={(request) => {
                if (request) {
                  position.beginSmoothNavigation(request);
                } else {
                  readHere();
                  releaseResponseSpace();
                }
              }}
            />
          )}
          <div
            role="presentation"
            className={
              embedded
                ? "messages-embedded-content"
                : "messages focus-visible:-outline-offset-(--focus-width)"
            }
            ref={container}
            tabIndex={embedded ? undefined : 0}
            {...inputHandlers}
            onMouseUp={captureSideSelection}
            onKeyUp={(event) => {
              if (event.key !== "Escape" && event.key !== "Tab" && event.key !== "Enter")
                captureSideSelection();
            }}
            onClickCapture={(event) => {
              const control =
                event.target instanceof Element
                  ? event.target.closest<HTMLElement>("button[aria-expanded], summary")
                  : null;
              if (
                control &&
                event.currentTarget.contains(control) &&
                control.closest(".turn-progress, .turn-execution")
              ) {
                const turnId =
                  control.closest<HTMLElement>("section[data-turn-id]")?.dataset.turnId;
                if (turnId && container.current)
                  heightBridge.remeasureTurn(container.current, turnId);
                readHere(control);
              }
            }}
          >
            <div className={embedded ? "message-column message-embedded-column" : "message-column"}>
              {localThread.displayHistory?.complete !== false &&
                !(localThread.turns ?? []).some((turn: Data) =>
                  (turn.items ?? []).some((item: Data) => item.type === "userMessage"),
                ) && (
                  <WorktreeStatus
                    events={localThread.worktreeEvents}
                    current={localThread.worktree}
                  />
                )}
              {beforeTurns}
              <ModelChanges changes={thread.desktop?.modelChanges} />
              <DelayedVisible key={`inherited:${owner}`} active={inherited.loading}>
                <p role="status">{t("chat.history.loadingInherited")}</p>
              </DelayedVisible>
              {inherited.error && (
                <FeedbackNotice
                  tone="error"
                  message={t("chat.history.inheritedFailed")}
                  detail={inherited.error}
                  actions={
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={inherited.loading}
                      onClick={() => inherited.retry()}
                    >
                      {t("recovery.retryView")}
                    </Button>
                  }
                />
              )}
              {localThread.displayHistory?.supported && (
                <div ref={olderSentinel} className="message-history-controls" aria-live="polite">
                  <DelayedVisible
                    key={`latest:${owner}`}
                    active={!!localThread.displayHistory.loadingLatest}
                  >
                    <span role="status">{t("chat.history.loadingLatest")}</span>
                  </DelayedVisible>
                </div>
              )}
              {!matchedGap && retryHistory && <div>{retryHistory}</div>}
              {thread.desktop?.archived && (
                <p role="status" className="notice">
                  {t("chat.archived.readonlyNotice")}
                </p>
              )}
              {virtualEnabled ? (
                <>
                  <div ref={setOriginRef} data-virtual-origin="" aria-hidden="true" />
                  <div
                    ref={setTopSpacerRef}
                    data-virtual-spacer="top"
                    aria-hidden="true"
                    style={{ height: `${virtualMounted.spacers.renderedTopSpacerPx}px` }}
                  />
                  {virtualMounted.items.map((virtualItem, mountedPos) => {
                    const turnAtItem = turns[virtualItem.index];
                    if (!turnAtItem) return null;
                    const nextItem = virtualMounted.items[mountedPos + 1];
                    const gapHeight =
                      nextItem && nextItem.index > virtualItem.index + 1
                        ? (gapHeightByAfterIndex.get(virtualItem.index) ?? 0)
                        : undefined;
                    return (
                      <Fragment key={JSON.stringify([owner, turnAtItem.id])}>
                        {renderTurnAtIndex(virtualItem.index)}
                        {gapHeight !== undefined && (
                          <div
                            ref={(node) => virtualizer.setGapElement(virtualItem.index, node)}
                            data-virtual-spacer="gap"
                            data-gap-after-index={virtualItem.index}
                            aria-hidden="true"
                            style={{ height: `${gapHeight}px` }}
                          />
                        )}
                      </Fragment>
                    );
                  })}
                  <div
                    ref={setBottomSpacerRef}
                    data-virtual-spacer="bottom"
                    aria-hidden="true"
                    // 虚拟占位隔开了相邻 section，待发消息也需与受理后的轮次保持同一间距。
                    className={outgoingVisible && turns.length ? "mb-section" : undefined}
                    style={{ height: `${virtualMounted.spacers.layoutBottomSpacerPx}px` }}
                  />
                </>
              ) : (
                turns.map((_turn: Data, turnIndex: number) => renderTurnAtIndex(turnIndex))
              )}
              {outgoingVisible && (
                <PendingMessageView
                  message={outgoing}
                  fileReferenceRoot={localThread.worktree?.directory ?? project.root}
                  theme={dark ? "dark" : "light"}
                />
              )}
              {afterTurns}
            </div>
            {!embedded && (
              <div ref={responseSpace} className="message-response-space" aria-hidden="true" />
            )}
          </div>
          <TranscriptSelectionPopover
            store={selectionStore}
            selectionOwner={selectionOwner}
            selectionSnapshot={selectionSnapshot}
            selectionIsCurrent={selectionIsCurrent}
            referenceFor={referenceFor}
            askAboutSelection={askAboutSelection}
            onAddSelection={onAddSelection}
            onSideSelection={onSideSelection}
            setSelectedSideText={setSelectedSideText}
            labels={selectionLabels}
          />
          {!embedded && <TimelineChrome store={chromeStore} onReturnToBottom={returnToBottom} />}
        </div>
      </PinTurnProvider>
    </TurnTranscriptProvider>
  );
}

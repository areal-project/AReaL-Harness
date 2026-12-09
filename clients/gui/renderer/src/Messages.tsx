import { ConversationDiagramDialog } from "./ConversationDiagramDialog.js";
import { scheduledRunTask } from "./scheduleText.js";
import { useTranscriptSelection } from "./useTranscriptSelection.js";
import { ModelChanges } from "./ConversationTimeline.js";
import { detachToHolding } from "./conversationReading.js";
import * as readingDom from "./conversationReadingDom.js";
import { DelayedVisible } from "@areal/ui";
import { PendingMessageView } from "./UserMessageBody.js";
import { hydrateReadingViews, readingViews } from "./readingViews.js";
import { pendingMessageProjected, setPendingMessage, usePendingMessage } from "./pendingMessage.js";
import type { ConversationSelectionReference } from "./conversationSelectionReference.js";
import { useI18n } from "./i18n/IntlProvider.js";
import { WorktreeStatus } from "./WorktreeStatus.js";
import { useForkHistory } from "./ForkHistory.js";
import { FeedbackNotice } from "./FeedbackNotice.js";
import { useConversationHistory } from "./ConversationHistory.js";
import { dataItems, recordItems } from "./data-shapes.js";
import { TurnNavigation } from "./TurnNavigation.js";
import { hasForkPreTurnCompaction, goalContinuationLabel } from "./conversationPresentation.js";
import { interruptedConversationTurn, isOrdinaryConversation } from "./ordinaryConversation.js";
import {
  MemoTurn,
  precedingTurnIssues,
  turnContextStamp,
  turnIdentity,
  useLiveFunctions,
  withHistoryTopology,
} from "./conversationTurns.js";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { TimelineBottomButton } from "./TimelineBottomButton.js";
import { Button } from "./components/ui/button.js";
import { Popover, PopoverContent } from "./components/ui/popover.js";
import { latestScheduleItems } from "./ScheduledTasks.js";
import type { Data, Action, PlatformServices } from "./services.js";
import { useReadingPosition } from "./messages/useReadingPosition.js";
import { revealCollapsedInChat } from "./CollapsibleText.js";
import { useReadingLayout, type ReadingHeightBridge } from "./messages/useReadingLayout.js";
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
import type { TurnContext } from "./messages/turnContext.js";
import { useReplyContent } from "./messages/useReplyContent.js";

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
  onContinue,
  onSideSelection,
  onAddSelection,
  responseActions,
  embedded = false,
  showTurnNavigation = true,
  readOnly = false,
  decisionShown = false,
  afterTurns,
  reserveResponseSpace = !embedded,
}: {
  embedded?: boolean;
  showTurnNavigation?: boolean;
  readOnly?: boolean;
  /** The host renders this thread's pending decision cards (Composer); the transcript tail then does not repeat the wait. */
  decisionShown?: boolean;
  afterTurns?: ReactNode;
  reserveResponseSpace?: boolean;
  beforeTurns?: ReactNode;
  onAgent?: (id: string) => void;
  onFork?: (turnId: string, anchor?: HTMLElement) => Promise<void>;
  /** 复用当前会话 Composer 的唯一继续执行所有者，在最新停止分隔线处就地续跑。 */
  onContinue?: () => void;
  responseActions?: (message: Data) => ReactNode;
  onSideSelection?: (
    selection: Data,
    text: string,
    anchor?: Data,
    reference?: ConversationSelectionReference,
  ) => void;
  onAddSelection?: (reference: ConversationSelectionReference) => void;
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
}) {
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
  const thread: Data = {
    ...localThread,
    turns: [...inherited.turns, ...withHistoryTopology(localThread)],
  };
  const inheritedIds = new Set(inherited.turns.map((turn) => turn.id));
  const creationAnchor =
    localThread.displayHistory?.complete === false ? undefined : localThread.turns?.[0]?.id;
  const ordinary = isOrdinaryConversation(localThread, project.configurations?.[localThread.id]);
  const continuableTurnId =
    !readOnly && !!onContinue && ordinary && project.core?.features?.ordinaryTurnSubmit === true
      ? interruptedConversationTurn(localThread)?.id
      : undefined;
  const editable =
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
      : undefined;
  const owner = JSON.stringify([project.id, thread.id, embedded]);
  const latestTurnId = thread.turns?.at(-1)?.id;
  const position = useReadingPosition(owner, history, latestTurnId);
  const {
    container,
    responseSpace,
    readHere,
    reading,
    releaseResponseSpace,
    rememberReading,
    revealElement,
    readingHistory,
    overflowBelow,
  } = position;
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
  const latestSchedules = useMemo(() => latestScheduleItems(thread.turns ?? []), [thread.turns]);
  const [forking, setForking] = useState(false);
  const [forkError, setForkError] = useState<{ turnId: string; message: string } | null>(null);
  const {
    selectedSideText,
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
  const canFork =
    !!onFork &&
    project.core?.features?.forkPreview === true &&
    !thread.parentThreadId &&
    !thread.desktop?.archived &&
    (!thread.conversation || thread.conversation.kind === "fork");
  const prefixIssue = (thread.turns ?? []).map((turn: Data) =>
    turn.status === "inProgress" || isTurnUnresolved(turn) ? turn.id : "",
  );
  const earlierIssues = precedingTurnIssues(prefixIssue);
  const turns = dataItems(thread.turns);
  const restoreAnchorTurnId = useMemo(() => {
    // 锚点邻域仅固定于本次进入/恢复会话时的初始锚点，不随滚动实时追逐，避免反复剥离/重挂
    // content-visibility:auto 擦除 Chromium 记忆高度导致离屏轮次批量坍缩回 240px。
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
  const latestSignaturesRef = useRef<Map<string, string>>(new Map());
  const metricsVersion = sharedTurnHeightCache.getMetricsVersion(owner);
  const activeWidthBucket = sharedTurnHeightCache.getActiveWidthBucket(owner);
  const committedIds =
    committedSnapshotRef.current.owner === owner ? committedSnapshotRef.current.ids : undefined;
  const turnIds = turns.map((turn: Data) => String(turn.id ?? ""));
  const incomingEagerIds = computeIncomingEagerTurnIds(turnIds, committedIds);
  const currentSignatures = new Map<string, string>();
  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    const id = turnIds[i];
    if (!id) continue;
    currentSignatures.set(
      id,
      turnGeometrySignature(
        turn,
        sharedTurnHeightCache.getInvalidationVersion(owner, id),
        metricsVersion,
      ),
    );
  }
  latestSignaturesRef.current = currentSignatures;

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
    for (let i = first; i <= last && i < sections.length; i++) {
      const section = sections[i];
      const turnId = section.dataset.turnId;
      if (!turnId) continue;
      const rect = section.getBoundingClientRect();
      // 仅采样确实与视口相交（已被 Chromium 真实排版而非离屏跳过）的轮次高度。
      if (rect.height <= 0 || rect.bottom <= viewport.top || rect.top >= viewport.bottom) continue;
      if (section.querySelector("[data-reading-pending]")) continue;
      const sig = latestSignaturesRef.current.get(turnId);
      if (sig) sharedTurnHeightCache.setHeight(owner, widthBucket, turnId, rect.height, sig);
    }
  };

  const heightBridge = {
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
      if (nextBucket <= 0) return widthChanged || hadInvalidation;
      // 正文列宽度变化或几何失效时，在锚点恢复与绘制前立刻把精确/临时固有高度同步到离屏虚拟化轮次，
      // 避免宽度往返（如 1280->440->1280）或未见宽度等待无关尾增量才更新而产生断崖跳动。
      for (const section of readingDom.turnSections(element)) {
        const turnId = section.dataset.turnId;
        if (!turnId || !section.classList.contains("[content-visibility:auto]")) continue;
        const sig = latestSignaturesRef.current.get(turnId);
        if (!sig) continue;
        const cached = sharedTurnHeightCache.getHeight(owner, nextBucket, turnId, sig);
        if (cached && cached.height > 0) {
          const nextIntrinsic = `auto ${Math.round(cached.height)}px`;
          if (section.style.containIntrinsicBlockSize !== nextIntrinsic) {
            section.style.containIntrinsicBlockSize = nextIntrinsic;
          }
        }
      }
      return true;
    },
    afterLayout(element: HTMLElement) {
      if (embedded) return;
      const widthBucket = measureProseWidthBucket(element);
      if (widthBucket > 0) {
        sharedTurnHeightCache.setActiveWidthBucket(owner, widthBucket);
        const sections = readingDom.turnSections(element);
        const viewport = element.getBoundingClientRect();
        const firstVisible =
          viewport.height > 0 ? readingDom.firstTurnBelow(sections, viewport.top) : 0;
        const lastVisible =
          viewport.height > 0 ? readingDom.lastTurnAbove(sections, viewport.bottom) : -1;
        for (let i = 0; i < sections.length; i++) {
          const section = sections[i];
          const turnId = section.dataset.turnId;
          if (!turnId) continue;
          const isVirtualized = section.classList.contains("[content-visibility:auto]");
          if (isVirtualized && (i < firstVisible || i > lastVisible)) continue;
          const rect = section.getBoundingClientRect();
          if (rect.height <= 0) continue;
          if (isVirtualized && (rect.bottom <= viewport.top || rect.top >= viewport.bottom))
            continue;
          const sig = latestSignaturesRef.current.get(turnId);
          if (!sig) continue;
          if (section.querySelector("[data-reading-pending]")) {
            // 惰性 Markdown 尚未就绪时不覆盖已有的同宽精确测量值。
            if (sharedTurnHeightCache.getHeight(owner, widthBucket, turnId, sig)?.exact) continue;
          }
          sharedTurnHeightCache.setHeight(owner, widthBucket, turnId, rect.height, sig);
        }
      }
      // 在 layout effect 中更新已提交轮次快照，杜绝渲染期修改 ref。
      committedSnapshotRef.current = {
        owner,
        ids: new Set(latestTurnsRef.current.map((turn: Data) => String(turn.id ?? ""))),
      };
    },
    remeasureTurn(element: HTMLElement, turnId: string) {
      if (!turnId || embedded) return;
      pendingInvalidationRef.current = true;
      const widthBucket = measureProseWidthBucket(element);
      if (widthBucket <= 0) return;
      const section = readingDom
        .turnSections(element)
        .find((node) => node.dataset.turnId === turnId);
      if (!section || section.classList.contains("[content-visibility:auto]")) return;
      const rect = section.getBoundingClientRect();
      const sig = latestSignaturesRef.current.get(turnId);
      if (rect.height > 0 && sig) {
        sharedTurnHeightCache.setHeight(owner, widthBucket, turnId, rect.height, sig);
      }
    },
    invalidateMetrics() {
      sharedTurnHeightCache.invalidateMetrics(owner);
      pendingInvalidationRef.current = true;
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
      if (container.current) measureVisibleLaidOutTurns(container.current);
    },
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
  );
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
    onContinue,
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
    [
      owner,
      dark,
      readOnly,
      decisionShown,
      embedded,
      canFork,
      forking,
      ordinary,
      editable,
      continuableTurnId,
    ],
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
    failedPageId &&
    dataItems(thread.turns).some((turn) => dataItems(turn.items).some(matchesFailedGap));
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
    ordinary,
    owner,
    canFork,
    forking,
    setForking,
    forkError,
    setForkError,
    latestTurnId,
    latestSchedules,
    editable,
    creationAnchor,
    continuableTurnId,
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
  return (
    <div className={embedded ? "messages-embedded" : "messages-shell"}>
      <ConversationDiagramDialog
        diagram={diagram?.owner === owner ? diagram : null}
        dark={dark}
        container={container}
        onClose={() => setDiagram(null)}
      />
      {!embedded && showTurnNavigation && (
        <TurnNavigation
          key={owner}
          turns={thread.turns ?? []}
          container={container}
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
        className={embedded ? "messages-embedded-content" : "messages"}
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
            const turnId = control.closest<HTMLElement>("section[data-turn-id]")?.dataset.turnId;
            if (turnId && container.current) heightBridge.remeasureTurn(container.current, turnId);
            readHere(control);
          }
        }}
      >
        <div className={embedded ? "message-column message-embedded-column" : "message-column"}>
          {localThread.displayHistory?.complete !== false &&
            !(localThread.turns ?? []).some((turn: Data) =>
              (turn.items ?? []).some((item: Data) => item.type === "userMessage"),
            ) && (
              <WorktreeStatus events={localThread.worktreeEvents} current={localThread.worktree} />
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
          {(() => {
            const anchorTurnId = restoreAnchorTurnId;
            const anchorTurnIndex = anchorTurnId
              ? turns.findIndex((item: Data) => item.id === anchorTurnId)
              : -1;
            const modelChanges = dataItems(thread.desktop?.modelChanges);
            const hasModelChangeAfter = (turnId: string) =>
              modelChanges.some((change) => (change.afterTurnId ?? undefined) === turnId);
            return turns.map((turn: Data, turnIndex: number) => {
              const isInherited = inheritedIds.has(turn.id);
              const forkPreTurnCompaction =
                isInherited &&
                turnIndex === inherited.turns.length - 1 &&
                hasForkPreTurnCompaction(localThread);
              const nextTurn = turns[turnIndex + 1];
              const tailNoticesAbsorbed =
                !!nextTurn &&
                turn.id !== continuableTurnId &&
                !hasModelChangeAfter(turn.id) &&
                turnStartsWithContinuationNotice(nextTurn) &&
                absorbableTurnTailNotices(turn, t, forkPreTurnCompaction).length > 0;
              const prevTurn = turnIndex > 0 ? turns[turnIndex - 1] : undefined;
              const prevInherited = prevTurn ? inheritedIds.has(prevTurn.id) : false;
              const prevForkPreTurnCompaction =
                prevInherited &&
                turnIndex - 1 === inherited.turns.length - 1 &&
                hasForkPreTurnCompaction(localThread);
              const leadingExternalNotices =
                prevTurn &&
                prevTurn.id !== continuableTurnId &&
                !hasModelChangeAfter(prevTurn.id) &&
                turnStartsWithContinuationNotice(turn)
                  ? absorbableTurnTailNotices(prevTurn, t, prevForkPreTurnCompaction)
                  : undefined;
              const leadingNoticesKey = leadingExternalNotices?.length
                ? leadingExternalNotices.map((entry) => `${entry.id}:${entry.label}`).join("|")
                : "";
              const firstLocalTurnId = Array.isArray(localThread.turns)
                ? localThread.turns[0]?.id
                : undefined;
              const turnStartIncomplete =
                !isInherited &&
                localThread.displayHistory?.complete === false &&
                turn.id === firstLocalTurnId;
              const earlierIssue = earlierIssues[turnIndex];
              const currentIssue = prefixIssue[turnIndex];
              const inspectTurn =
                earlierIssue || (turn.status === "inProgress" ? "" : currentIssue);
              const forceEager = incomingEagerIds.has(turn.id);
              const eagerVisibility =
                forceEager ||
                turnIndex >= turns.length - TAIL_EAGER_TURNS ||
                (anchorTurnIndex >= 0 &&
                  Math.abs(turnIndex - anchorTurnIndex) <= ANCHOR_EAGER_RADIUS);
              const turnSignature = currentSignatures.get(turn.id) ?? "";
              const measuredHeight = eagerVisibility
                ? undefined
                : sharedTurnHeightCache.getHeight(owner, activeWidthBucket, turn.id, turnSignature)
                    ?.height;
              return (
                <MemoTurn
                  key={JSON.stringify([owner, turn.id])}
                  turn={turn}
                  stamp={`${turnStamp}${JSON.stringify([inspectTurn, isInherited, forkPreTurnCompaction, turnStartIncomplete, turn.id === latestTurnId, eagerVisibility, measuredHeight ?? 0, forkError?.turnId === turn.id && forkError?.message, tailNoticesAbsorbed, leadingNoticesKey])}`} // raw-error-ok: 渲染缓存键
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
                    })
                  }
                />
              );
            });
          })()}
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
      {selectedSideText?.owner === selectionOwner && (onAddSelection || onSideSelection) && (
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
            aria-label={t("chat.selection.actions")}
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
                {t("chat.selection.addToChat")}
              </Button>
            )}
            {onSideSelection && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-label={t("chat.selection.askInSideChat")}
                onClick={() => void askAboutSelection()}
              >
                {t("chat.selection.ask")}
              </Button>
            )}
          </PopoverContent>
        </Popover>
      )}
      {!embedded && (
        <>
          {/* 时间线在下方仍有内容时于 Composer 上沿渐隐，滚到底后消失以避免遮挡末尾实时状态行（CONV-PROCESS-01）。 */}
          <div
            aria-hidden="true"
            className={
              overflowBelow
                ? "pointer-events-none absolute inset-x-0 bottom-0 z-1 h-(--conversation-fade) bg-linear-to-b from-transparent to-background transition-opacity duration-(--motion-fast)"
                : "pointer-events-none absolute inset-x-0 bottom-0 z-1 h-(--conversation-fade) bg-linear-to-b from-transparent to-background opacity-0 transition-opacity duration-(--motion-fast)"
            }
          />
          {/* 回看历史时显示“滚动到底部”入口。 */}
          <div className="timeline-float pointer-events-none absolute bottom-3 left-1/2 z-3 flex -translate-x-1/2 items-center gap-(--spacing-inline) *:pointer-events-auto">
            {readingHistory && <TimelineBottomButton onClick={returnToBottom} />}
          </div>
        </>
      )}
    </div>
  );
}

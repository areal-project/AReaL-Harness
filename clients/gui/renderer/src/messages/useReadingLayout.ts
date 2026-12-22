import { observeResize } from "@areal/ui-web/observe-resize";
import { dataItems } from "../data-shapes.js";
import { scheduleDelayedTask } from "../lib/scheduleIdle.js";
import { sessionLoadTiming } from "@areal/client";
import * as readingDom from "../conversationReadingDom.js";
import {
  attachHoldingAnchor,
  beginReadingRestore,
  changeReadingIntent,
  detachToHolding,
  finishReadingRestore,
  resetReadingGeneration,
  settleReadingRestore,
} from "../conversationReading.js";
import { readingViews, cancelTurnStart, saveReadingViews } from "../readingViews.js";
import type { useConversationHistory } from "../ConversationHistory.js";
import { goalContinuationLabel, isManualPause } from "../conversationPresentation.js";
import { progressAutoCollapse } from "../TurnProgress.js";
import { Component, useLayoutEffect, useRef, type RefObject } from "react";
import type { Data } from "../services.js";
import type { ReadingPosition } from "./useReadingPosition.js";
import type { ConversationVirtualizerController } from "./useConversationVirtualizer.js";
import { measureExactProseWidthPx, type WidthReflowController } from "./preserveReadingPosition.js";
import { evaluateResidualHold } from "./virtualSpacerMath.js";

type PauseSnapshotProps = {
  owner: string;
  generation: string;
  turn?: Data;
  stopping: boolean;
  position: ReadingPosition;
};

// 停下时队列提示可能先于终态改变视口。首次请求或直接收到手动终态时，在提交前读取一次旧 DOM。
export class PauseReadingSnapshot extends Component<PauseSnapshotProps> {
  getSnapshotBeforeUpdate(previous: PauseSnapshotProps) {
    const { owner, generation, turn, stopping, position } = this.props;
    const element = position.container.current;
    const state = position.reading.current;
    if (
      !element ||
      !turn ||
      previous.owner !== owner ||
      previous.generation !== generation ||
      previous.turn?.id !== turn.id ||
      previous.turn?.status !== "inProgress" ||
      previous.stopping ||
      (!stopping && !isManualPause(turn)) ||
      state.owner !== owner ||
      state.generation !== generation ||
      position.isSmoothNavigating() ||
      (state.kind !== "following" && state.kind !== "holding")
    )
      return null;
    return {
      turnId: turn.id,
      height: 0,
      contentHeight: 0,
      pause: {
        generation,
        anchor: readingDom.readingAnchor(element),
        top: element.scrollTop,
        width: element.clientWidth,
        firstTurn: position.reservation.current?.turnId === turn.id,
      },
    };
  }

  componentDidUpdate(
    _prev: PauseSnapshotProps,
    _state: unknown,
    snapshot: ReturnType<PauseReadingSnapshot["getSnapshotBeforeUpdate"]>,
  ) {
    const { position, turn, stopping } = this.props;
    if (snapshot) {
      position.reservation.current = snapshot;
      // 最近一次人工折叠的标题可能卸载。保留其展开选择，阅读位置改用折叠后实测的正文。
      if (position.reading.current.kind === "holding" && snapshot.pause.anchor) {
        position.reading.current = detachToHolding(position.reading.current, snapshot.pause.anchor);
      }
    }
    const reserved = position.reservation.current;
    // 明确拒绝、正常完成或异常终态仍走原阅读策略。
    if (reserved?.pause && !stopping && turn && !isManualPause(turn)) {
      if (reserved.pause.firstTurn) delete reserved.pause;
      else position.releaseResponseSpace();
    }
  }

  render() {
    return null;
  }
}

export type ReadingHeightBridge = {
  beforeLayout: (element: HTMLElement) => boolean;
  afterLayout: (element: HTMLElement) => void;
  remeasureTurn: (element: HTMLElement, turnId: string) => void;
  invalidateMetrics: () => void;
  hasPendingInvalidation: (element: HTMLElement) => boolean;
};

export type VirtualReadingOptions = {
  virtualizer?: ConversationVirtualizerController;
  widthReflow?: WidthReflowController;
  changedRowIndicesRef?: RefObject<Set<number>>;
  turnIds?: readonly string[];
  reconcileTriggerRef?: RefObject<(() => void) | null>;
};

const GEOMETRY_ATTRIBUTES = [
  "style",
  "class",
  "open",
  "hidden",
  "width",
  "height",
  "src",
  "data-panel-open",
  "data-open",
  "data-closed",
  "data-state",
  "aria-hidden",
];

function hasGeometryMutation(records: MutationRecord[]): boolean {
  for (const record of records) {
    if (record.type === "childList" || record.type === "attributes") return true;
    if (record.type === "characterData") {
      const parent = record.target.parentElement;
      if (parent?.closest('[data-testid="turn-elapsed"]')) continue;
      return true;
    }
  }
  return false;
}

const EDITABLE_SELECTOR =
  "input, textarea, select, [contenteditable=''], [contenteditable='true'], [contenteditable='plaintext-only']";
const SPACE_ACTIVATED_CONTROL_SELECTOR =
  "button, summary, a[href], input, textarea, select, [role='button'], [role='checkbox'], [role='switch'], [role='radio'], [role='menuitem'], [role='option'], [role='tab'], [role='combobox']";
const ARROW_CONTROL_SELECTOR =
  "[role='slider'], [role='spinbutton'], [role='listbox'], [role='menu'], [role='menubar'], [role='tablist'], [role='tree'], [role='combobox']";

function hasScrollableNestedAncestor(
  target: Element,
  boundary: HTMLElement,
  direction: "up" | "down",
): boolean {
  let node: HTMLElement | null = target instanceof HTMLElement ? target : target.parentElement;
  while (node && node !== boundary) {
    const style = getComputedStyle(node);
    const overflowY = style.overflowY;
    if (
      (overflowY === "auto" || overflowY === "scroll") &&
      node.scrollHeight > node.clientHeight + 1
    ) {
      if (direction === "up" && node.scrollTop > 0.5) return true;
      if (direction === "down" && node.scrollHeight - node.scrollTop - node.clientHeight > 0.5)
        return true;
    }
    node = node.parentElement;
  }
  return false;
}

export function useReadingLayout(
  owner: string,
  embedded: boolean,
  reserveResponseSpace: boolean,
  thread: Data,
  localThread: Data,
  history: ReturnType<typeof useConversationHistory>,
  position: ReadingPosition,
  heightBridge?: ReadingHeightBridge,
  virtualOptions?: VirtualReadingOptions,
  awaitingApproval = false,
) {
  const {
    container,
    responseSpace,
    activeOwner,
    reading,
    readingViewport,
    reservation,
    refreshReading,
    setReadingHistory,
    setOverflowBelow,
    clearDisclosure,
    resumeFollowing,
    readHere,
    releaseResponseSpace,
    rememberReading,
    returnToBottom,
    writeScrollTop,
    scrollToTail,
    invalidateProgrammaticScroll,
    beginSmoothNavigation,
    endSmoothNavigation,
    isSmoothNavigating,
    paginationHandlers,
    scrollbarReading,
  } = position;
  const layoutReading = useRef<() => void>(() => {});
  const layoutAfterCommit = useRef<() => void>(() => {});
  const heightBridgeRef = useRef(heightBridge);
  heightBridgeRef.current = heightBridge;
  const virtualOptionsRef = useRef(virtualOptions);
  virtualOptionsRef.current = virtualOptions;
  const holdActivationRef = useRef<{
    owner: string;
    generation: string;
    firstRunKey: string;
  } | null>(null);
  const latestTurnId = thread.turns?.at(-1)?.id;
  const startingTool = dataItems(thread.turns?.at(-1)?.items).findLast(
    (item) => item.type === "dynamicToolCall" && item.status === "inProgress",
  )?.id;
  const holdTail = useRef(false);
  const seenTool = useRef<{ owner: string; tool?: string } | undefined>(undefined);
  const latestUserId = thread.turns
    ?.at(-1)
    ?.items?.find((item: Data) => item.type === "userMessage")?.id;
  const turnStartRequest = readingViews.get(owner)?.pendingTurnStart;
  const seenTurn = useRef({ owner, id: latestTurnId });
  useLayoutEffect(() => {
    if (embedded) return;
    if (
      reading.current.owner === owner &&
      reading.current.generation === history.generation &&
      activeOwner.current === owner
    )
      return;
    endSmoothNavigation({ recapture: false });
    position.clearWheelMomentum();
    virtualOptionsRef.current?.widthReflow?.cancel({ clearAnchor: true });
    // owner 或代际切换时直接清零 holdOffset，绝不回写 scrollTop。
    const activeVirtualizer = virtualOptionsRef.current?.virtualizer;
    if (activeVirtualizer && activeVirtualizer.getHoldOffset() !== 0) {
      activeVirtualizer.setHoldOffset(0, container.current?.scrollTop ?? 0, false);
    }
    holdActivationRef.current = null;
    const remembered = readingViews.get(owner);
    reading.current = resetReadingGeneration(reading.current, owner, history.generation);
    if (remembered?.following === false && remembered.anchor) {
      const request = beginReadingRestore(reading.current, remembered.anchor);
      reading.current = request;
      const local = (localThread.turns ?? []).some(
        (turn: Data) =>
          turn.id === request.anchor.turnId &&
          (turn.items ?? []).some(
            (item: Data) => item.id === request.anchor.itemId && item.type !== "historyDeferred",
          ),
      );
      const stale = localThread.displayHistory?.restoringItems?.includes(request.anchor.itemId);
      if (local && !stale) {
        reading.current = settleReadingRestore(reading.current, request, "ready");
        void history
          .retain(request.revision, request.anchor, request.viewIntentEpoch)
          .catch(() => {});
      } else
        void history
          .ensure(request.revision, request.anchor, request.viewIntentEpoch)
          .then((result) => {
            const next = settleReadingRestore(reading.current, request, result);
            if (next === reading.current) return;
            reading.current = next;
            refreshReading((value) => value + 1);
          });
    } else
      void history
        .retain(reading.current.revision, null, reading.current.viewIntentEpoch)
        .catch(() => {});
  }, [owner, history.generation, embedded]);
  useLayoutEffect(() => {
    const element = container.current,
      spacer = responseSpace.current;
    if (embedded || !element || !spacer) return;
    const previous = seenTurn.current;
    const switched = activeOwner.current !== owner;
    const remembered = readingViews.get(owner);
    const latest = thread.turns?.at(-1);
    const section = [...element.querySelectorAll<HTMLElement>("[data-turn-id]")].find(
      (el) => el.dataset.turnId === latestTurnId,
    );
    const user = section?.querySelector<HTMLElement>(".user-message");
    if (switched) {
      reservation.current =
        reserveResponseSpace && remembered?.responseSpace
          ? { ...remembered.responseSpace }
          : undefined;
    }
    const requested = readingViews.get(owner)?.pendingTurnStart;
    const firstMountedTurn =
      !switched && !previous.id && latestTurnId && reading.current.kind === "following";
    const accepted =
      user &&
      !goalContinuationLabel(latest) &&
      ((requested && requested.afterTurnId !== latestTurnId) || firstMountedTurn);
    // 续发沿自然尾部衔接，避免先补一屏空白置顶，再随受理和回复重排。
    const continuation = (thread.turns?.length ?? 0) > 1 || !!requested?.afterTurnId;
    if (accepted) {
      cancelTurnStart(requested);
      reading.current = changeReadingIntent(reading.current, {
        kind: "following",
        target: continuation ? undefined : { kind: "turnStart", turnId: latestTurnId },
      });
      reservation.current =
        !continuation && reserveResponseSpace && section
          ? { turnId: latestTurnId, height: 0, contentHeight: 0 }
          : undefined;
    } else if (
      requested?.afterTurnId === latestTurnId &&
      readingDom.responseSection(element, readingDom.pendingTurnTarget)
    ) {
      // 点发送即显示待发消息；首轮预留回应区，续发直接沿尾部跟随。
      reading.current = changeReadingIntent(reading.current, {
        kind: "following",
        target: continuation
          ? undefined
          : { kind: "turnStart", turnId: readingDom.pendingTurnTarget },
      });
      reservation.current = continuation
        ? undefined
        : { turnId: readingDom.pendingTurnTarget, height: 0, contentHeight: 0 };
    } else if (!switched && previous.id !== latestTurnId) reservation.current = undefined;
    // 自然流布局由父容器滚动；自身高度包含占位，
    // 用它计算预留空间会在下一次尺寸变化时形成反馈增长。
    if (
      !reserveResponseSpace ||
      (reservation.current?.pause &&
        reservation.current.pause.generation !== reading.current.generation)
    )
      reservation.current = undefined;
    activeOwner.current = owner;
    seenTurn.current = { owner, id: latestTurnId };
    let reconciledState: typeof reading.current | undefined;
    let effectActive = true;
    let mutationLayoutQueued = false;
    // 仅观察影响几何布局的变更，排除悬浮/aria-pressed/耗时秒表等非几何噪声；
    // 零净高变动（ΔscrollHeight === 0，如前置插页同时驱逐）不触发 ResizeObserver，
    // 在此通过微任务检查点在绘制前主动调度对账，不依赖后续 React 提交。
    const contentChanges = new MutationObserver((records) => {
      if (!hasGeometryMutation(records)) return;
      reconciledState = undefined;
      if (mutationLayoutQueued) return;
      mutationLayoutQueued = true;
      queueMicrotask(() => {
        mutationLayoutQueued = false;
        if (effectActive && activeOwner.current === owner) layoutReading.current();
      });
    });
    const column = element.firstElementChild;
    if (column)
      contentChanges.observe(column, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
        attributeFilter: GEOMETRY_ATTRIBUTES,
      });
    const flushActiveHold = (
      targetElement: HTMLElement,
      { forceFlush = false }: { forceFlush?: boolean } = {},
    ): boolean => {
      const virt = virtualOptionsRef.current?.virtualizer;
      if (!virt || virt.getHoldOffset() === 0) return false;
      const preFlushNativeTop = targetElement.scrollTop;
      const activation = holdActivationRef.current;
      const ownerOrGenerationChanged =
        !!activation &&
        (activation.owner !== reading.current.owner ||
          activation.generation !== reading.current.generation);
      const firstRunKey = virt.getFirstMountedRunKey();
      const firstRunChanged = !!activation && activation.firstRunKey !== firstRunKey;
      const mountedSnap = virt.getMountedSnapshot();
      const decision = evaluateResidualHold({
        holding: reading.current.kind === "holding",
        wheelMomentumActive: position.isWheelMomentumActive(),
        forceFlush,
        ownerOrGenerationChanged,
        firstRunChanged,
        provenanceProven: true,
        displacementAboveReadingPoint: false,
        currentAnchorTop: 0,
        intendedAnchorTop: 0,
        firstMountedIndex: mountedSnap.spacers.firstMountedIndex,
        layoutTopSpacerPx: virt.getLayoutTopSpacerPx(),
        holdOffset: virt.getHoldOffset(),
        preFlushNativeTop,
        clientHeight: targetElement.clientHeight,
      });
      if (decision.action === "cancel") {
        holdActivationRef.current = null;
        virt.setHoldOffset(0, preFlushNativeTop, false);
        return true;
      }
      if (decision.action === "flush") {
        holdActivationRef.current = null;
        // 先静默清零 holdOffset 并恢复 topSpacer，再同步写入 targetNativeScrollTop 并广播一致的逻辑坐标，
        // 避免先广播陈旧 preFlushNativeTop 引起虚拟窗口错切与多余的测量写入。
        virt.clearHoldOffsetSilently();
        writeScrollTop(targetElement, decision.targetNativeScrollTop);
        return true;
      }
      return false;
    };
    position.beforeProgrammaticScrollRef.current = () => {
      flushActiveHold(element, { forceFlush: true });
    };
    position.afterProgrammaticScrollRef.current = (nextTop) => {
      virtualOptionsRef.current?.virtualizer?.emitLogicalOffset(nextTop, false);
    };
    // 只在当前轮次、阅读代际内保留重排所需的滚动范围，独立于首轮回应和暂停占位。
    let reflowTop: number | undefined;
    let reflowIntent = reading.current.viewIntentEpoch;
    const fitReflowSpace = () => {
      const naturalHeight = element.scrollHeight - spacer.offsetHeight;
      const deficit = Math.max(0, (reflowTop ?? 0) + element.clientHeight - naturalHeight);
      const nextHeight = `${deficit}px`;
      if (spacer.style.height !== nextHeight) spacer.style.height = nextHeight;
      if (!deficit) reflowTop = undefined;
    };
    position.onGenuineScrollRef.current = () => {
      if (reservation.current?.pause || reflowTop !== undefined) releaseResponseSpace();
      reflowTop = undefined;
      virtualOptionsRef.current?.widthReflow?.cancel({ clearAnchor: true });
    };
    let firstOwnerLayout = switched;
    const reconcileGeometryTransaction = (fromCommit = false) => {
      const virt = virtualOptionsRef.current?.virtualizer;
      const widthReflow = virtualOptionsRef.current?.widthReflow;
      const changedRows = virtualOptionsRef.current?.changedRowIndicesRef?.current;
      // 先于行级 ResizeObserver（flush: none）与段落锚点对账检测实际像素宽度变动，
      // 避免子行先触发对账吞掉宽度变化并跳过宽度重排 Range/媒体回退锚点。
      if (widthReflow) {
        widthReflow.observeWidth(element, measureExactProseWidthPx(element));
      }
      // 宽度变化或几何失效时，先在锚点恢复之前同步更新/临时桥接离屏轮次固有高度，避免先恢复后偏移。
      heightBridgeRef.current?.beforeLayout(element);
      const pause = reservation.current?.pause;
      if (
        pause &&
        (pause.width !== element.clientWidth || pause.generation !== reading.current.generation)
      )
        releaseResponseSpace();
      const space = reservation.current;
      if (
        space ||
        reading.current.kind !== "holding" ||
        reading.current.viewIntentEpoch !== reflowIntent
      )
        reflowTop = undefined;
      let pauseTop: number | undefined;
      const reserved = space && readingDom.responseSection(element, space.turnId, latestTurnId);
      if (space && reserved && (space.pause || reserved.querySelector(".user-message"))) {
        const contentHeight = reserved.getBoundingClientRect().height;
        const firstTurnHeight =
          !space.pause || space.pause.firstTurn
            ? readingDom.responseTrackHeight(element, reserved) - contentHeight
            : 0;
        let deficit = 0;
        if (space.pause) {
          const { anchor, top } = space.pause;
          const measured = anchor && readingDom.measureReadingAnchorTop(element, anchor);
          // 读取时浏览器可能已夹紧 scrollTop，按存活段落反推其文档坐标。
          pauseTop = anchor && measured ? element.scrollTop + measured.top - anchor.offset : top;
          const naturalHeight = element.scrollHeight - spacer.offsetHeight;
          deficit = pauseTop + element.clientHeight - naturalHeight;
        }
        space.height = Math.max(0, firstTurnHeight, deficit);
        space.contentHeight = contentHeight;
        const nextHeight = `${space.height}px`;
        if (spacer.style.height !== nextHeight) spacer.style.height = nextHeight;
      } else if (reflowTop !== undefined) {
        fitReflowSpace();
      } else if (spacer.style.height !== "0px") {
        spacer.style.height = "0px";
      }
      const state = reading.current;
      // 单一几何事务：每帧仅执行唯一最高优先级分支，杜绝两个滚动修正同帧竞争。
      if (pauseTop !== undefined && state.kind === "following") {
        // 暂停时原文优先；后续重测也走同一分支，避免下一帧重新强制贴尾。
        if (Math.abs(element.scrollTop - pauseTop) > 0.5) writeScrollTop(element, pauseTop);
      } else if (state.kind === "following" && state.target?.kind === "turnStart") {
        // 优先级 1：首轮 turnStart / responseSpace 落位。
        flushActiveHold(element, { forceFlush: true });
        const placed = readingDom.positionTurnStart(
          element,
          state.target.turnId,
          latestTurnId,
          (nextTop) => writeScrollTop(element, nextTop),
        );
        if (placed === "tail") {
          reading.current = changeReadingIntent(state, { kind: "following" });
          const remaining = element.scrollHeight - element.scrollTop - element.clientHeight;
          if (remaining > 0.5) scrollToTail(element, { force: true });
        }
      } else if (isSmoothNavigating()) {
        // 优先级 2a：显式平滑导航命令进行中，不与平滑滚动控制器竞争。
        flushActiveHold(element, { forceFlush: true });
      } else if (state.kind === "restoring" && state.phase === "ready") {
        // 优先级 2b：两阶段虚拟恢复（未挂载先粗定位触发挂载，再精确锚点对齐）。
        flushActiveHold(element, { forceFlush: true });
        const targetMounted = readingDom
          .turnSections(element)
          .some((sec) => sec.dataset.turnId === state.anchor.turnId);
        if (!targetMounted && virt) {
          const coarseOffset = virt.getOffsetForTurnId(state.anchor.turnId, "start");
          if (coarseOffset !== undefined) {
            writeScrollTop(element, Math.max(0, coarseOffset - Math.max(0, state.anchor.offset)));
            virt.emitLogicalOffset(element.scrollTop, false);
          }
        }
        const result = readingDom.restoreReadingAnchor(element, state.anchor, (nextTop) =>
          writeScrollTop(element, nextTop),
        );
        if (result === true) {
          reading.current = finishReadingRestore(state);
          widthReflow?.captureProactive(element);
        } else if (result === "pending") {
          // Markdown 的惰性模块尚未准入正文，尺寸变化后沿原锚点继续恢复。
        } else if (state.attempts >= 4) {
          reading.current = settleReadingRestore(state, state, "layout");
          refreshReading((value) => value + 1);
        } else {
          reading.current = { ...state, attempts: state.attempts + 1 };
          requestAnimationFrame(() => layoutReading.current());
        }
      } else if (state.kind === "following") {
        // 优先级 3：following 贴底跟随。
        flushActiveHold(element, { forceFlush: true });
        const remaining = element.scrollHeight - element.scrollTop - element.clientHeight;
        const prevViewport = readingViewport.current;
        const heightGrew = !prevViewport || element.scrollHeight > prevViewport.scrollHeight + 0.5;
        // 已有工具的审批区可能先挤占视口。仅视口缩小时保持原文，内容实测增长仍立即跟尾。
        const toolViewportShrank =
          seenTool.current?.tool &&
          prevViewport &&
          element.clientHeight < prevViewport.height &&
          !heightGrew;
        // 首次进入要先按新会话的占位高度落到尾部，审批只冻结此后的尺寸变化。
        if (firstOwnerLayout) {
          scrollToTail(element, { force: true });
        } else if (
          !toolViewportShrank &&
          !holdTail.current &&
          (remaining > 2 || (remaining > 0.5 && heightGrew))
        ) {
          scrollToTail(element, { force: heightGrew });
        }
      } else if (
        state.kind === "holding" &&
        state.disclosure &&
        element.contains(state.disclosure.control)
      ) {
        // 优先级 4：折叠组自动收起 / 手动切换控件锚定。
        flushActiveHold(element, { forceFlush: true });
        const delta =
          state.disclosure.control.getBoundingClientRect().top -
          element.getBoundingClientRect().top -
          state.disclosure.offset;
        if (Math.abs(delta) > 0.5) writeScrollTop(element, element.scrollTop + delta);
      } else if (
        state.kind === "holding" &&
        (widthReflow?.isActive() || readingViewport.current?.width !== element.clientWidth) &&
        position.hasUnconsumedWheelInput()
      ) {
        // 尺寸回调可能早于原生滚轮位移，不能先恢复旧段落。等位移落账后，
        // 即使惯性窗口仍在，也要让后续拖宽继续使用文字锚点。
        const previous = readingViews.get(activeOwner.current ?? owner);
        if (previous && Math.abs(element.scrollTop - previous.top) > 0.5) {
          position.consumeUserGesture();
        }
        widthReflow?.cancel({ clearAnchor: true });
        const anchor = readingDom.readingAnchor(element);
        if (anchor) reading.current = attachHoldingAnchor(state, anchor);
      } else if (state.kind === "holding" && widthReflow?.isActive()) {
        // 优先级 5：宽度重排 Range 锚定（严格与段落恢复互斥，同帧只运行其一）。
        flushActiveHold(element, { forceFlush: true });
        const reflowAnchor = widthReflow.getAnchor();
        const holdText =
          reflowAnchor?.kind === "text-range" ||
          (reflowAnchor?.kind === "block-fallback" && reflowAnchor.paragraph);
        const reconciled = widthReflow.reconcile(
          element,
          (nextTop) => {
            // 宽度重排后原阅读行可能落在新的最大滚动位置之后。只补足差额，
            // 复用回应区，下一次真实滚动或恢复跟随后释放。
            if (holdText && !space && reserveResponseSpace) {
              reflowIntent = reading.current.viewIntentEpoch;
              reflowTop = nextTop;
              fitReflowSpace();
            }
            writeScrollTop(element, nextTop);
          },
          {
            isCancelled: () =>
              position.hasUnconsumedUserUpwardInput() ||
              isSmoothNavigating() ||
              reading.current.kind !== "holding",
          },
        );
        if (reconciled && holdText) {
          // 折行后原首段的偏移已过期，后续非宽度变更不得把它写回。
          const anchor = readingDom.readingAnchor(element);
          if (anchor) reading.current = attachHoldingAnchor(state, anchor);
        } else if (!reconciled && state.anchor) {
          readingDom.restoreReadingAnchor(element, state.anchor, (nextTop) =>
            writeScrollTop(element, nextTop),
          );
        }
      } else if (state.kind === "holding" && state.anchor) {
        // 优先级 6：常规 holding 校正或滚轮惯性期 Flow-Spacer 残差吸收。
        let effectiveAnchor = state.anchor;
        const prevView = readingViews.get(activeOwner.current ?? owner);
        const prevViewport = readingViewport.current;
        const sameViewportSize =
          !prevViewport ||
          (element.clientWidth === prevViewport.width &&
            element.clientHeight === prevViewport.height);
        const curMax = Math.max(0, element.scrollHeight - element.clientHeight);
        const prevMax = prevViewport
          ? Math.max(0, prevViewport.scrollHeight - prevViewport.height)
          : undefined;
        const isShrinkClamped =
          prevMax !== undefined &&
          curMax < prevMax - 0.5 &&
          Math.abs(element.scrollTop - curMax) <= 1.5;
        const hasFreshUpwardInput = position.hasUnconsumedUserUpwardInput();
        // Round 3 决策：区分 250ms 内已消费向上手势与独立新位移；
        // 仅当原生 shrinkClamp 与未消费向上输入同帧碰撞时判为归因模糊（fallback），绝不盲目把原生夹紧当成用户滚动。
        const ambiguousClampProvenance = isShrinkClamped && hasFreshUpwardInput;
        const isTransientCommitShrinkClamp =
          fromCommit &&
          !!prevView &&
          element.scrollTop < prevView.top - 0.5 &&
          !hasFreshUpwardInput &&
          !(position.isWheelMomentumActive() && position.hasActiveUserUpwardGesture()) &&
          scrollbarReading.current === undefined;
        const userScrollDelta =
          sameViewportSize &&
          prevView &&
          !position.hasPendingProgrammaticScroll(element.scrollTop) &&
          !isTransientCommitShrinkClamp &&
          !isShrinkClamped
            ? element.scrollTop - prevView.top
            : 0;
        if (Math.abs(userScrollDelta) > 0.5) {
          effectiveAnchor = {
            ...state.anchor,
            offset: state.anchor.offset - userScrollDelta,
          };
        }

        const shouldEvaluateResidualHold =
          !!virt && (position.isWheelMomentumActive() || virt.getHoldOffset() !== 0);
        if (shouldEvaluateResidualHold && virt) {
          const preFlushNativeTop = element.scrollTop;
          const measuredAnchor = readingDom.measureReadingAnchorTop(element, effectiveAnchor);
          const activation = holdActivationRef.current;
          const ownerOrGenerationChanged =
            !!activation &&
            (activation.owner !== state.owner || activation.generation !== state.generation);
          const firstRunKey = virt.getFirstMountedRunKey();
          const firstRunChanged = !!activation && activation.firstRunKey !== firstRunKey;
          const mountedSnap = virt.getMountedSnapshot();
          const turnIds = virtualOptionsRef.current?.turnIds ?? [];
          const anchorTurnIdx = turnIds.indexOf(effectiveAnchor.turnId);
          let displacementAboveReadingPoint = false;
          if (changedRows && changedRows.size > 0 && anchorTurnIdx >= 0) {
            for (const rowIdx of changedRows) {
              if (rowIdx < anchorTurnIdx) {
                displacementAboveReadingPoint = true;
                break;
              }
            }
          } else if (measuredAnchor) {
            // 非行内 ResizeObserver 触发（如前置标题或流式上方 DOM 变动）且锚点实测产生位移时视为上方变化。
            displacementAboveReadingPoint =
              Math.abs(measuredAnchor.top - effectiveAnchor.offset) > 0.5;
          }
          const provenanceProven =
            !!measuredAnchor &&
            sameViewportSize &&
            !position.hasPendingProgrammaticScroll(element.scrollTop) &&
            !ambiguousClampProvenance;
          const decision = evaluateResidualHold({
            holding: true,
            wheelMomentumActive: position.isWheelMomentumActive(),
            ownerOrGenerationChanged,
            firstRunChanged,
            provenanceProven,
            displacementAboveReadingPoint,
            currentAnchorTop: measuredAnchor?.top ?? effectiveAnchor.offset,
            intendedAnchorTop: effectiveAnchor.offset,
            firstMountedIndex: mountedSnap.spacers.firstMountedIndex,
            layoutTopSpacerPx: virt.getLayoutTopSpacerPx(),
            holdOffset: virt.getHoldOffset(),
            preFlushNativeTop,
            clientHeight: element.clientHeight,
          });

          if (decision.action === "cancel") {
            holdActivationRef.current = null;
            virt.setHoldOffset(0, preFlushNativeTop, false);
          } else if (decision.action === "absorb") {
            if (!holdActivationRef.current) {
              holdActivationRef.current = {
                owner: state.owner,
                generation: state.generation,
                firstRunKey,
              };
            }
            virt.setHoldOffset(decision.nextHoldOffset, preFlushNativeTop, true);
          } else if (decision.action === "flush") {
            holdActivationRef.current = null;
            virt.clearHoldOffsetSilently();
            writeScrollTop(element, decision.targetNativeScrollTop);
          } else if (decision.action === "fallback-reconcile") {
            if (
              decision.mustFlushExistingHold &&
              decision.flushTargetNativeScrollTop !== undefined
            ) {
              holdActivationRef.current = null;
              virt.clearHoldOffsetSilently();
              writeScrollTop(element, decision.flushTargetNativeScrollTop);
            }
            readingDom.restoreReadingAnchor(
              element,
              effectiveAnchor,
              (nextTop) => writeScrollTop(element, nextTop),
              { clampOffset: Math.abs(userScrollDelta) <= 0.5 },
            );
          }
        } else {
          readingDom.restoreReadingAnchor(
            element,
            effectiveAnchor,
            (nextTop) => writeScrollTop(element, nextTop),
            { clampOffset: Math.abs(userScrollDelta) <= 0.5 },
          );
        }

        if (Math.abs(userScrollDelta) > 0.5) {
          const recaptured = readingDom.readingAnchor(element);
          if (recaptured) {
            reading.current = attachHoldingAnchor(state, recaptured);
          }
          invalidateProgrammaticScroll();
          position.consumeUserGesture();
        }
        if (!position.isWheelMomentumActive() && !widthReflow?.isActive()) {
          widthReflow?.captureProactive(element);
        }
      }
      firstOwnerLayout = false;
      changedRows?.clear();
      readingViewport.current = {
        width: element.clientWidth,
        height: element.clientHeight,
        scrollHeight: element.scrollHeight,
      };
      const remainingBelow = element.scrollHeight - element.scrollTop - element.clientHeight;
      setOverflowBelow(remainingBelow > 2);
      setReadingHistory(
        (reading.current.kind !== "following" || reading.current.target?.kind === "turnStart") &&
          remainingBelow >= 120,
      );
      // 布局对账只负责维持既有阅读锚点，避免未展开前的占位高度反过来覆盖已恢复的锚点。
      rememberReading({ preserveAnchor: true });
      heightBridgeRef.current?.afterLayout(element);
      contentChanges.takeRecords();
      reconciledState = reading.current;
    };
    const layout = reconcileGeometryTransaction;
    if (switched && reading.current.kind !== "following")
      writeScrollTop(element, remembered?.top ?? 0);
    layoutReading.current = layout;
    if (virtualOptionsRef.current?.reconcileTriggerRef) {
      virtualOptionsRef.current.reconcileTriggerRef.current = () => {
        if (effectActive && activeOwner.current === owner) layoutReading.current();
      };
    }
    layoutAfterCommit.current = () => {
      // 当前提交的 DOM 变动尚未送达观察器，绘制前同步取出并按几何过滤。
      const hasDomChanges = hasGeometryMutation(contentChanges.takeRecords());
      const hasHeightInvalidation =
        heightBridgeRef.current?.hasPendingInvalidation(element) ?? false;
      const state = reading.current;
      const prevViewport = readingViewport.current;
      const viewportStable =
        !!prevViewport &&
        !reservation.current &&
        element.clientWidth === prevViewport.width &&
        element.clientHeight === prevViewport.height &&
        element.scrollHeight === prevViewport.scrollHeight;
      // 稳定提交（无几何 DOM 变动、无视口/宽度/高度失效）跳过 layout() 与高度扫描，保持 0 次扫描与 0 次写 scrollTop。
      if (
        !hasDomChanges &&
        !hasHeightInvalidation &&
        viewportStable &&
        state.kind === "holding" &&
        !state.disclosure &&
        reconciledState?.kind === "holding" &&
        !reconciledState.disclosure &&
        reconciledState.owner === state.owner &&
        reconciledState.generation === state.generation
      ) {
        reconciledState = state;
        return;
      }
      if (reconciledState !== state || hasDomChanges || hasHeightInvalidation) layout(true);
    };
    const hasPendingReading = () =>
      reading.current.kind === "restoring" ||
      reading.current.kind === "blocked" ||
      (reading.current.kind === "following" && !!reading.current.target) ||
      !!readingViews.get(owner)?.pendingTurnStart;
    const atBottom = () => element.scrollHeight - element.scrollTop - element.clientHeight <= 2;
    const ensureHoldingWithAnchor = () => {
      cancelTurnStart(readingViews.get(owner)?.pendingTurnStart);
      if (
        reading.current.kind !== "holding" ||
        (!reading.current.anchor && !reading.current.disclosure)
      ) {
        const anchor = readingDom.readingAnchor(element);
        reading.current = detachToHolding(reading.current, anchor);
        void history
          .retain(reading.current.revision, anchor ?? null, reading.current.viewIntentEpoch)
          .catch(() => {});
        rememberReading({ preserveAnchor: true });
      }
    };
    let touchReading: { y: number; requested: boolean } | undefined;
    const onPointerDownCapture = (event: PointerEvent) => {
      // 浏览器/自动化在 pointerdown 前可能同步执行 scrollIntoViewIfNeeded（scroll 事件要到下一帧才派发）；
      // 若此时 scrollTop 已相对上次记录发生真实位移，先同步落账，避免随后的 focusin 固定租约提交把它误判为暂态收缩夹紧并拉回旧位置。
      const prevView = readingViews.get(activeOwner.current ?? owner);
      if (
        prevView &&
        !position.hasPendingProgrammaticScroll(element.scrollTop) &&
        Math.abs(element.scrollTop - prevView.top) > 0.5
      ) {
        position.updateReading();
      }
      const onScrollbar =
        event.pointerType !== "touch" &&
        event.clientX >= element.getBoundingClientRect().right - 16;
      if (onScrollbar) {
        virtualOptionsRef.current?.widthReflow?.cancel({ clearAnchor: true });
        endSmoothNavigation({ recapture: true });
        invalidateProgrammaticScroll();
        clearDisclosure();
        scrollbarReading.current = element.scrollTop;
      }
      if (onScrollbar || hasPendingReading() || !atBottom()) readHere();
    };
    const onKeyDownCapture = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const isScrollKey = [
        "ArrowUp",
        "ArrowDown",
        "PageUp",
        "PageDown",
        "Home",
        "End",
        " ",
      ].includes(event.key);
      if (!isScrollKey) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target) {
        if (target.closest(EDITABLE_SELECTOR)) return;
        // 保留焦点落在原生交互控件（按钮、摘要、链接、复选框等）时的 Space/Shift+Space 原生激活语义。
        if (event.key === " " && target.closest(SPACE_ACTIVATED_CONTROL_SELECTOR)) return;
        if (event.key !== " " && target.closest(ARROW_CONTROL_SELECTOR)) return;
      }
      const upward =
        ["ArrowUp", "PageUp", "Home"].includes(event.key) || (event.key === " " && event.shiftKey);
      if (target && hasScrollableNestedAncestor(target, element, upward ? "up" : "down")) return;

      // End 键：直接阻止默认滚动画、同步贴底、取消待发定位与分页意图、推进 viewIntentEpoch（即便 readingHistory === false）。
      if (event.key === "End") {
        event.preventDefault();
        virtualOptionsRef.current?.widthReflow?.cancel({ clearAnchor: true });
        clearDisclosure();
        invalidateProgrammaticScroll("down");
        returnToBottom();
        return;
      }

      virtualOptionsRef.current?.widthReflow?.cancel({ clearAnchor: true });
      endSmoothNavigation({ recapture: true });
      clearDisclosure();
      if (upward) {
        invalidateProgrammaticScroll("up");
        if (element.scrollTop <= 0 && hasPendingReading()) {
          readHere();
        } else {
          ensureHoldingWithAnchor();
        }
        paginationHandlers.current.requestOlderFromInput();
        return;
      }
      invalidateProgrammaticScroll("down");
      if (atBottom()) {
        if (hasPendingReading() || reading.current.kind !== "following") resumeFollowing();
        return;
      }
      if (hasPendingReading()) readHere();
      paginationHandlers.current.requestGapFromDownwardInput();
    };
    const onWheelCapture = (event: WheelEvent) => {
      if (event.deltaY === 0) return;
      virtualOptionsRef.current?.widthReflow?.cancel({ clearAnchor: true });
      position.markWheelMomentumActive(() => {
        if (effectActive && activeOwner.current === owner) {
          flushActiveHold(element);
          if (reading.current.kind === "holding") {
            virtualOptionsRef.current?.widthReflow?.captureProactive(element);
          }
        }
      });
      endSmoothNavigation({ recapture: true });
      clearDisclosure();
      // 向下滚动不打断贴底跟随；已到底部继续下滑时恢复贴底跟随，避免落入 holding 后被后续布局拉回上方。
      if (event.deltaY > 0) {
        invalidateProgrammaticScroll("down");
        if (atBottom()) {
          if (hasPendingReading() || reading.current.kind !== "following") resumeFollowing();
        } else {
          if (hasPendingReading()) readHere();
          paginationHandlers.current.requestGapFromDownwardInput();
        }
        return;
      }
      invalidateProgrammaticScroll("up");
      if (element.scrollHeight <= element.clientHeight) {
        if (hasPendingReading()) readHere();
        else ensureHoldingWithAnchor();
        paginationHandlers.current.requestOlderFromInput();
        return;
      }
      // 单一捕获阶段所有者：向上滚动时先同步捕获可见锚点进入 holding，确保先于任何分页提交落锁。
      ensureHoldingWithAnchor();
      if (reservation.current) {
        const top = element.scrollTop;
        releaseResponseSpace();
        // Removing space clamps a tail scroll. Apply this one wheel movement
        // against its original anchor so releasing space adds no extra jump.
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1;
        writeScrollTop(element, top + event.deltaY * unit);
        event.preventDefault();
        const afterAnchor = readingDom.readingAnchor(element);
        if (reading.current.kind === "holding" && afterAnchor) {
          reading.current = attachHoldingAnchor(reading.current, afterAnchor);
        }
        rememberReading({ preserveAnchor: true });
        readingViewport.current = {
          width: element.clientWidth,
          height: element.clientHeight,
          scrollHeight: element.scrollHeight,
        };
      }
      paginationHandlers.current.requestOlderFromInput();
    };
    const onTouchStartCapture = (event: TouchEvent) => {
      endSmoothNavigation({ recapture: true });
      const touch = event.touches[0];
      touchReading = touch ? { y: touch.clientY, requested: false } : undefined;
    };
    const onTouchMoveCapture = (event: TouchEvent) => {
      const gesture = touchReading;
      const touch = event.touches[0];
      if (!gesture || !touch) return;
      const delta = touch.clientY - gesture.y;
      if (delta !== 0) clearDisclosure();
      if (delta < 0) {
        invalidateProgrammaticScroll("down");
        if (atBottom()) {
          if (hasPendingReading() || reading.current.kind !== "following") resumeFollowing();
        } else {
          if (hasPendingReading()) readHere();
          paginationHandlers.current.requestGapFromDownwardInput();
        }
      }
      if (delta > 0) {
        invalidateProgrammaticScroll("up");
        ensureHoldingWithAnchor();
        if (!gesture.requested) {
          gesture.requested = true;
          paginationHandlers.current.requestOlderFromInput();
        }
      }
      gesture.y = touch.clientY;
    };
    const onTouchEndCapture = () => {
      touchReading = undefined;
    };
    const onTouchCancelCapture = () => {
      touchReading = undefined;
      paginationHandlers.current.cancelOlderIntent();
    };
    // 回合完成时过程组自动收起：跟随底部的读者继续跟随；
    // 离开底部的读者仅当锚点位于该折叠过程组内部时重定锚到过程标题，
    // 锚点位于折叠组下方时保留原段落锚点并交由常规 restoreReadingAnchor 补偿。
    const autoCollapse = (event: Event) => {
      if (!(event.target instanceof HTMLElement)) return;
      const collapsingTurnId = event.target.closest<HTMLElement>("[data-turn-id]")?.dataset.turnId;
      const body = event.target.querySelector<HTMLElement>(".turn-progress-body") ?? event.target;
      const control = event.target.querySelector<HTMLElement>(
        '[data-testid="turn-elapsed"] button, .turn-progress-label button[aria-expanded], .turn-progress-summary',
      );
      // 历史已完成轮次首次挂载时 TurnProgress 已是收起态，其 useEffect 仍会派发该事件；
      // 仅当过程组确实从展开转为收起时才失效高度缓存，避免误删刚实测的轮次高度。
      const wasExpanded =
        control?.getAttribute("aria-expanded") === "true" ||
        body.getBoundingClientRect().height > 1;
      if (collapsingTurnId && wasExpanded) {
        heightBridgeRef.current?.remeasureTurn(element, collapsingTurnId);
      }
      const state = reading.current;
      if (state.kind !== "holding" || !state.anchor) return;
      if (collapsingTurnId && collapsingTurnId !== state.anchor.turnId) return;
      const item = body.querySelector<HTMLElement>(
        `[data-side-item-id="${CSS.escape(state.anchor.itemId)}"]`,
      );
      if (!item || !control) return;
      reading.current = detachToHolding(reading.current, state.anchor, {
        control,
        offset: Math.max(
          0,
          control.getBoundingClientRect().top - element.getBoundingClientRect().top,
        ),
      });
    };
    const onSmoothNavigate = (event: Event) => {
      if (!(event instanceof CustomEvent) || !event.detail) return;
      event.preventDefault();
      beginSmoothNavigation(event.detail as readingDom.SmoothNavigateDetail);
    };
    let settledLayoutQueued = false;
    const scheduleMicrotaskLayout = () => {
      if (settledLayoutQueued) return;
      settledLayoutQueued = true;
      queueMicrotask(() => {
        settledLayoutQueued = false;
        if (effectActive && activeOwner.current === owner) layoutReading.current();
      });
    };
    const onMessageResponseSettled = (event: Event) => {
      if (event.target instanceof Element) {
        const turnId = event.target.closest<HTMLElement>("section[data-turn-id]")?.dataset.turnId;
        if (turnId) heightBridgeRef.current?.remeasureTurn(element, turnId);
      }
      // 多个懒加载 MessageResponse 在同一次 Suspense 提交中落地时，合并到当前微任务检查点（绘制前）执行一次对账。
      scheduleMicrotaskLayout();
    };
    const onMediaLoadCapture = (event: Event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (target.tagName !== "IMG" && target.tagName !== "VIDEO" && target.tagName !== "IFRAME")
        return;
      const turnId = target.closest<HTMLElement>("section[data-turn-id]")?.dataset.turnId;
      if (turnId) {
        heightBridgeRef.current?.remeasureTurn(element, turnId);
        reconciledState = undefined;
        scheduleMicrotaskLayout();
      }
    };
    if (typeof document !== "undefined" && document.fonts && document.fonts.status !== "loaded") {
      void document.fonts.ready.then(() => {
        if (!effectActive || activeOwner.current !== owner) return;
        heightBridgeRef.current?.invalidateMetrics();
        reconciledState = undefined;
        layoutReading.current();
      });
    }
    element.addEventListener(progressAutoCollapse, autoCollapse);
    element.addEventListener(readingDom.messageResponseSettled, onMessageResponseSettled);
    element.addEventListener(readingDom.readingSmoothNavigate, onSmoothNavigate);
    element.addEventListener("load", onMediaLoadCapture, true);
    element.addEventListener("wheel", onWheelCapture, { capture: true, passive: false });
    element.addEventListener("pointerdown", onPointerDownCapture, { capture: true });
    element.addEventListener("keydown", onKeyDownCapture, { capture: true });
    element.addEventListener("touchstart", onTouchStartCapture, { capture: true, passive: true });
    element.addEventListener("touchmove", onTouchMoveCapture, { capture: true, passive: true });
    element.addEventListener("touchend", onTouchEndCapture, { capture: true, passive: true });
    element.addEventListener("touchcancel", onTouchCancelCapture, { capture: true, passive: true });
    // File summaries, disclosures and Markdown/media resize independently of
    // Core snapshots. Reuse this reading owner; no new store or execution loop.
    // Resize notifications run before paint; a new frame exposes the old tail.
    // 若提交后对账已同步对齐当前尺寸与滚动高度且无新内容变动，跳过同帧重复 layout，避免 ResizeObserver 抖动。
    const onResize = () => {
      const proseWidthPx = measureExactProseWidthPx(element);
      const reflowActive =
        virtualOptionsRef.current?.widthReflow?.observeWidth(element, proseWidthPx) ?? false;
      const prev = readingViewport.current;
      const hasHeightInvalidation =
        heightBridgeRef.current?.hasPendingInvalidation(element) ?? false;
      const hasChangedRows =
        (virtualOptionsRef.current?.changedRowIndicesRef?.current?.size ?? 0) > 0;
      if (
        prev &&
        !reflowActive &&
        !hasChangedRows &&
        reconciledState === reading.current &&
        !reservation.current &&
        !hasHeightInvalidation &&
        element.clientWidth === prev.width &&
        element.clientHeight === prev.height &&
        element.scrollHeight === prev.scrollHeight &&
        !hasGeometryMutation(contentChanges.takeRecords())
      ) {
        return;
      }
      layout();
    };
    // 窗口 resize 早于 rAF，ResizeObserver 晚于 rAF。先对账，避免上一轮收尾在新宽度上重采已经偏移的锚点。
    const view = element.ownerDocument?.defaultView;
    view?.addEventListener("resize", onResize);
    const stopObserving = observeResize(column ? [element, column] : element, onResize);
    return () => {
      effectActive = false;
      position.beforeProgrammaticScrollRef.current = undefined;
      position.afterProgrammaticScrollRef.current = undefined;
      position.onGenuineScrollRef.current = undefined;
      if (virtualOptionsRef.current?.reconcileTriggerRef) {
        virtualOptionsRef.current.reconcileTriggerRef.current = null;
      }
      position.clearWheelMomentum();
      layoutReading.current = () => {};
      layoutAfterCommit.current = () => {};
      contentChanges.disconnect();
      view?.removeEventListener("resize", onResize);
      stopObserving();
      element.removeEventListener(progressAutoCollapse, autoCollapse);
      element.removeEventListener(readingDom.messageResponseSettled, onMessageResponseSettled);
      element.removeEventListener(readingDom.readingSmoothNavigate, onSmoothNavigate);
      element.removeEventListener("load", onMediaLoadCapture, true);
      element.removeEventListener("wheel", onWheelCapture, { capture: true });
      element.removeEventListener("pointerdown", onPointerDownCapture, { capture: true });
      element.removeEventListener("keydown", onKeyDownCapture, { capture: true });
      element.removeEventListener("touchstart", onTouchStartCapture, { capture: true });
      element.removeEventListener("touchmove", onTouchMoveCapture, { capture: true });
      element.removeEventListener("touchend", onTouchEndCapture, { capture: true });
      element.removeEventListener("touchcancel", onTouchCancelCapture, { capture: true });
    };
  }, [
    owner,
    history.generation,
    latestTurnId,
    latestUserId,
    turnStartRequest,
    reserveResponseSpace,
  ]);
  // 工具行与审批请求分两次到达。合并短暂的执行提示和随后的卡片占位，
  // 保留 following 意图。未进入审批的工具在短暂等待后仍跟随尾部。
  useLayoutEffect(() => {
    // 切入已有工具的会话时，首屏仍需跟随虚拟行实测高度。只有本次阅读中新出现的工具才等待审批。
    const previous = seenTool.current;
    seenTool.current = latestTurnId ? { owner, tool: startingTool } : undefined;
    holdTail.current = false;
    if (embedded || activeOwner.current !== owner || reading.current.kind !== "following") return;
    if (awaitingApproval) {
      holdTail.current = true;
      return;
    }
    if (!startingTool || previous?.owner !== owner || previous.tool === startingTool) return;
    holdTail.current = true;
    return scheduleDelayedTask(() => {
      holdTail.current = false;
      layoutReading.current();
    }, 200);
  }, [owner, history.generation, latestTurnId, embedded, startingTool, awaitingApproval]);
  useLayoutEffect(() => {
    layoutAfterCommit.current();
  });
  useMessagesPaintTiming(embedded, localThread.id, container);
  useLayoutEffect(() => {
    return () => {
      endSmoothNavigation({ recapture: false });
      // React 已替换子节点，清理时只保存最近一次已确认的阅读记录。
      saveReadingViews();
      reading.current = detachToHolding(reading.current, undefined);
    };
  }, [owner]);
}

function useMessagesPaintTiming(
  embedded: boolean,
  threadId: string,
  container: RefObject<HTMLDivElement | null>,
) {
  useLayoutEffect(() => {
    if (embedded) return;
    const timing = sessionLoadTiming(threadId);
    const element = container.current;
    if (!timing || timing.has("messagesPainted") || !element) return;
    const hasVisibleMessage = () => {
      if (document.visibilityState !== "visible") return false;
      const viewport = element.getBoundingClientRect();
      return [
        ...element.querySelectorAll(
          "[data-side-item-id] .user-bubble, [data-side-item-id] .conversation-markdown",
        ),
      ].some((message) => {
        if (!message.textContent?.trim()) return false;
        const rect = message.getBoundingClientRect();
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          rect.right > Math.max(0, viewport.left) &&
          rect.left < Math.min(window.innerWidth, viewport.right) &&
          rect.bottom > Math.max(0, viewport.top) &&
          rect.top < Math.min(window.innerHeight, viewport.bottom)
        );
      });
    };
    if (!hasVisibleMessage()) return;
    timing.mark("messagesCommitted");
    // 下一帧再跨过一次绘制机会；标题、骨架和屏外消息不算首屏完成。
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        if (element.isConnected && hasVisibleMessage()) timing.mark("messagesPainted");
      });
    });
    return () => cancelAnimationFrame(frame);
  });
}

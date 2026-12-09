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
import { observeResize } from "@areal/ui/observe-resize";
import { readingViews, cancelTurnStart, saveReadingViews } from "../readingViews.js";
import type { useConversationHistory } from "../ConversationHistory.js";
import { goalContinuationLabel } from "../conversationPresentation.js";
import { progressAutoCollapse } from "../TurnProgress.js";
import { useLayoutEffect, useRef, type RefObject } from "react";
import type { Data } from "../services.js";
import type { ReadingPosition } from "./useReadingPosition.js";

export type ReadingHeightBridge = {
  beforeLayout: (element: HTMLElement) => boolean;
  afterLayout: (element: HTMLElement) => void;
  remeasureTurn: (element: HTMLElement, turnId: string) => void;
  invalidateMetrics: () => void;
  hasPendingInvalidation: (element: HTMLElement) => boolean;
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
  const latestTurnId = thread.turns?.at(-1)?.id;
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
    if (!reserveResponseSpace) reservation.current = undefined;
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
    const layout = (fromCommit = false) => {
      // 宽度变化或几何失效时，先在锚点恢复之前同步更新/临时桥接离屏轮次固有高度，避免先恢复后偏移。
      heightBridgeRef.current?.beforeLayout(element);
      const space = reservation.current;
      const reserved = space && readingDom.responseSection(element, space.turnId, latestTurnId);
      if (space && reserved?.querySelector(".user-message")) {
        const contentHeight = reserved.getBoundingClientRect().height;
        // Recompute from the live track: both response growth and input-area
        // collapse change layout. Neither first-paint size becomes history.
        space.height = Math.max(
          0,
          readingDom.responseTrackHeight(element, reserved) - contentHeight,
        );
        space.contentHeight = contentHeight;
        const nextHeight = `${space.height}px`;
        if (spacer.style.height !== nextHeight) spacer.style.height = nextHeight;
      } else if (spacer.style.height !== "0px") {
        spacer.style.height = "0px";
      }
      const state = reading.current;
      if (!isSmoothNavigating()) {
        const disclosure = state.kind === "holding" ? state.disclosure : undefined;
        if (disclosure && element.contains(disclosure.control)) {
          const delta =
            disclosure.control.getBoundingClientRect().top -
            element.getBoundingClientRect().top -
            disclosure.offset;
          if (Math.abs(delta) > 0.5) writeScrollTop(element, element.scrollTop + delta);
        } else if (state.kind === "following") {
          const placed = readingDom.positionTurnStart(
            element,
            state.target?.turnId,
            latestTurnId,
            (nextTop) => writeScrollTop(element, nextTop),
          );
          if (placed === "tail")
            reading.current = changeReadingIntent(state, { kind: "following" });
          if (placed !== "placed") {
            const remaining = element.scrollHeight - element.scrollTop - element.clientHeight;
            const prevViewport = readingViewport.current;
            const heightGrew =
              !prevViewport || element.scrollHeight > prevViewport.scrollHeight + 0.5;
            if (remaining > 2 || (remaining > 0.5 && heightGrew)) {
              scrollToTail(element, { force: heightGrew });
            }
          }
        } else if (state.kind === "holding" && state.anchor) {
          // 同帧组合保护：若用户在 onScroll 派发前已于本帧产生真实滚动位移 Δuser（非尺寸变化、非原生收缩夹紧、非程序化写入），
          // 将锚点目标偏移平移 -Δuser 后再做文档位移 Δdoc 补偿，避免微任务/布局对账把刚发生的同帧用户滚动抹平。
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
          // React 提交期先卸载旧子树再挂载新子树（如 Streamdown streaming->static）可能瞬时压低 scrollHeight
          // 触发原生 scrollTop 钳制，即便挂载后 scrollHeight 恢复导致 |scrollTop - curMax| > 1.5；
          // 在同步提交对账中，若无向上用户手势或滚动条拖拽，绝不能把该瞬时钳制误判为用户向上滚动。
          const isTransientCommitShrinkClamp =
            fromCommit &&
            !!prevView &&
            element.scrollTop < prevView.top - 0.5 &&
            !position.hasActiveUserUpwardGesture() &&
            scrollbarReading.current === undefined;
          const userScrollDelta =
            sameViewportSize &&
            prevView &&
            !position.hasPendingProgrammaticScroll() &&
            !isTransientCommitShrinkClamp &&
            (!isShrinkClamped || position.hasActiveUserUpwardGesture())
              ? element.scrollTop - prevView.top
              : 0;
          if (Math.abs(userScrollDelta) > 0.5) {
            effectiveAnchor = {
              ...state.anchor,
              offset: state.anchor.offset - userScrollDelta,
            };
          }
          readingDom.restoreReadingAnchor(
            element,
            effectiveAnchor,
            (nextTop) => writeScrollTop(element, nextTop),
            { clampOffset: Math.abs(userScrollDelta) <= 0.5 },
          );
          if (Math.abs(userScrollDelta) > 0.5) {
            const recaptured = readingDom.readingAnchor(element);
            if (recaptured) {
              reading.current = attachHoldingAnchor(state, recaptured);
            }
          }
        } else if (state.kind === "restoring" && state.phase === "ready") {
          const result = readingDom.restoreReadingAnchor(element, state.anchor, (nextTop) =>
            writeScrollTop(element, nextTop),
          );
          if (result === true) {
            reading.current = finishReadingRestore(state);
          } else if (result === "pending") {
            // Markdown 的惰性模块尚未准入正文，尺寸变化后沿原锚点继续恢复。
          } else if (state.attempts >= 2) {
            reading.current = settleReadingRestore(state, state, "layout");
            refreshReading((value) => value + 1);
          } else {
            reading.current = { ...state, attempts: state.attempts + 1 };
            requestAnimationFrame(() => layoutReading.current());
          }
        }
      }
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
      // 布局对账只负责维持既有阅读锚点，避免 content-visibility:auto 未展开前的占位高度反过来覆盖已恢复的锚点。
      rememberReading({ preserveAnchor: true });
      heightBridgeRef.current?.afterLayout(element);
      contentChanges.takeRecords();
      reconciledState = reading.current;
    };
    if (switched && reading.current.kind !== "following")
      writeScrollTop(element, remembered?.top ?? 0);
    layoutReading.current = layout;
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
      const onScrollbar =
        event.pointerType !== "touch" &&
        event.clientX >= element.getBoundingClientRect().right - 16;
      if (onScrollbar) {
        endSmoothNavigation({ recapture: true });
        invalidateProgrammaticScroll();
        clearDisclosure();
        scrollbarReading.current = element.scrollTop;
      }
      if (hasPendingReading() || !atBottom()) readHere();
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
      if (
        target &&
        event.key !== "End" &&
        hasScrollableNestedAncestor(target, element, upward ? "up" : "down")
      )
        return;

      // End 键：直接阻止默认滚动画、同步贴底、取消待发定位与分页意图、推进 viewIntentEpoch（即便 readingHistory === false）。
      if (event.key === "End") {
        event.preventDefault();
        clearDisclosure();
        invalidateProgrammaticScroll("down");
        returnToBottom();
        return;
      }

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
      const prev = readingViewport.current;
      const hasHeightInvalidation =
        heightBridgeRef.current?.hasPendingInvalidation(element) ?? false;
      if (
        prev &&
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
    const stopObserving = observeResize(column ? [element, column] : element, onResize);
    return () => {
      effectActive = false;
      layoutReading.current = () => {};
      layoutAfterCommit.current = () => {};
      contentChanges.disconnect();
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
  }, [owner, latestTurnId, latestUserId, turnStartRequest, reserveResponseSpace]);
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

import { sessionLoadTiming } from "@areal/client";
import * as readingDom from "../conversationReadingDom.js";
import {
  beginReadingRestore,
  changeReadingIntent,
  createReadingState,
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

export function useReadingLayout(
  owner: string,
  embedded: boolean,
  reserveResponseSpace: boolean,
  thread: Data,
  localThread: Data,
  history: ReturnType<typeof useConversationHistory>,
  position: ReadingPosition,
  onLayout?: () => void,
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
    updateReading,
  } = position;
  const layoutReading = useRef<() => void>(() => {});
  const layoutAfterCommit = useRef<() => void>(() => {});
  const onLayoutRef = useRef(onLayout);
  onLayoutRef.current = onLayout;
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
    const remembered = readingViews.get(owner);
    const previous = reading.current;
    reading.current = {
      ...createReadingState(owner, history.generation),
      revision: previous.revision + 1,
    };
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
        void history.retain(request.revision, request.anchor).catch(() => {});
      } else
        void history.ensure(request.revision, request.anchor).then((result) => {
          const next = settleReadingRestore(reading.current, request, result);
          if (next === reading.current) return;
          reading.current = next;
          refreshReading((value) => value + 1);
        });
    } else void history.retain(reading.current.revision, null).catch(() => {});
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
    // 历史补页或折叠可移动锚点而不改变列高。只监听正文，排除布局自己写入的预留区。
    const contentChanges = new MutationObserver(() => {
      reconciledState = undefined;
    });
    const column = element.firstElementChild;
    if (column)
      contentChanges.observe(column, {
        subtree: true,
        childList: true,
        characterData: true,
        attributes: true,
      });
    const layout = () => {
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
      const disclosure = state.kind === "holding" ? state.disclosure : undefined;
      if (disclosure && element.contains(disclosure.control)) {
        element.scrollTop +=
          disclosure.control.getBoundingClientRect().top -
          element.getBoundingClientRect().top -
          disclosure.offset;
      } else if (state.kind === "following") {
        const placed = readingDom.positionTurnStart(element, state.target?.turnId, latestTurnId);
        if (placed === "tail") reading.current = changeReadingIntent(state, { kind: "following" });
        if (
          placed !== "placed" &&
          element.scrollHeight - element.scrollTop - element.clientHeight > 0.5
        ) {
          element.scrollTop = element.scrollHeight;
        }
      } else if (state.kind === "holding" && state.anchor)
        readingDom.restoreReadingAnchor(element, state.anchor);
      else if (state.kind === "restoring" && state.phase === "ready") {
        const result = readingDom.restoreReadingAnchor(element, state.anchor);
        if (result === true) {
          reading.current = {
            owner: state.owner,
            generation: state.generation,
            revision: state.revision,
            kind: "holding",
            anchor: state.anchor,
          };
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
      onLayoutRef.current?.();
      contentChanges.takeRecords();
      reconciledState = reading.current;
    };
    if (switched && reading.current.kind !== "following") element.scrollTop = remembered?.top ?? 0;
    layoutReading.current = layout;
    layoutAfterCommit.current = () => {
      // 当前提交的 DOM 变动尚未送达观察器，绘制前同步取出。
      const hasDomChanges = contentChanges.takeRecords().length > 0;
      const state = reading.current;
      const prevViewport = readingViewport.current;
      const viewportStable =
        !!prevViewport &&
        !reservation.current &&
        element.clientWidth === prevViewport.width &&
        element.clientHeight === prevViewport.height &&
        element.scrollHeight === prevViewport.scrollHeight;
      // 仅由用户滚动更新了 holding 锚点、且 DOM 与视口尺寸均未变化时，跳过重复 restoreReadingAnchor，
      // 避免无关重渲染（如“回到底部”按钮显隐）在触控板惯性滚动中抢写 scrollTop。
      if (
        !hasDomChanges &&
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
      if (reconciledState !== state || hasDomChanges) layout();
    };
    const hasPendingReading = () =>
      reading.current.kind === "restoring" ||
      reading.current.kind === "blocked" ||
      (reading.current.kind === "following" && !!reading.current.target) ||
      !!readingViews.get(owner)?.pendingTurnStart;
    const atBottom = () => element.scrollHeight - element.scrollTop - element.clientHeight <= 1;
    const onPointerDown = (event: PointerEvent) => {
      const onScrollbar =
        event.pointerType !== "touch" &&
        event.clientX >= element.getBoundingClientRect().right - 16;
      if (onScrollbar) clearDisclosure();
      if (hasPendingReading() || !atBottom()) readHere();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        !["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key) ||
        (event.target instanceof Element &&
          event.target.closest("input, textarea, [contenteditable=true]"))
      )
        return;
      clearDisclosure();
      const upward =
        ["ArrowUp", "PageUp", "Home"].includes(event.key) || (event.key === " " && event.shiftKey);
      if (upward) {
        cancelTurnStart(readingViews.get(owner)?.pendingTurnStart);
        if (element.scrollTop <= 0 && hasPendingReading()) {
          readHere();
        } else if (reading.current.kind !== "holding") {
          reading.current = changeReadingIntent(reading.current, {
            kind: "holding",
            anchor: readingDom.readingAnchor(element),
          });
        }
        return;
      }
      if (event.key === "End" || atBottom()) {
        if (hasPendingReading() || reading.current.kind !== "following") resumeFollowing();
        return;
      }
      if (hasPendingReading()) readHere();
    };
    const wheel = (event: WheelEvent) => {
      if (event.deltaY === 0) return;
      clearDisclosure();
      // 向下滚动不打断贴底跟随；已到底部继续下滑时恢复贴底跟随，避免落入 holding 后被后续布局拉回上方。
      if (event.deltaY > 0) {
        if (atBottom()) {
          if (hasPendingReading() || reading.current.kind !== "following") resumeFollowing();
        } else if (hasPendingReading()) {
          readHere();
        }
        return;
      }
      if (element.scrollHeight <= element.clientHeight) {
        if (hasPendingReading()) readHere();
        return;
      }
      cancelTurnStart(readingViews.get(owner)?.pendingTurnStart);
      if (reading.current.kind !== "holding") {
        // 首次向上滚动离开 following 时立刻锁定当前可见锚点，避免首笔分页或懒加载落地早于首帧 onScroll 时漏补偿。
        reading.current = changeReadingIntent(reading.current, {
          kind: "holding",
          anchor: readingDom.readingAnchor(element),
        });
      }
      if (reservation.current) {
        const top = element.scrollTop;
        releaseResponseSpace();
        // Removing space clamps a tail scroll. Apply this one wheel movement
        // against its original anchor so releasing space adds no extra jump.
        const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1;
        element.scrollTop = top + event.deltaY * unit;
        event.preventDefault();
        updateReading();
      }
    };
    // 回合完成时过程组自动收起：跟随底部的读者继续跟随；离开底部的读者以该过程标题为锚，
    // 标题已滚出视口时把它放到视口顶部，最终回答紧随其后，而不是被截断落在中间。
    const autoCollapse = (event: Event) => {
      const state = reading.current;
      if (state.kind !== "holding" || !state.anchor || !(event.target instanceof HTMLElement))
        return;
      const item = event.target.querySelector<HTMLElement>(
        `[data-side-item-id="${CSS.escape(state.anchor.itemId)}"]`,
      );
      if (!item) return;
      const control = event.target.querySelector<HTMLElement>(
        '[data-testid="turn-elapsed"] button, .turn-progress-label button[aria-expanded], .turn-progress-summary',
      );
      if (!control) return;
      reading.current = changeReadingIntent(reading.current, {
        kind: "holding",
        disclosure: {
          control,
          offset: Math.max(
            0,
            control.getBoundingClientRect().top - element.getBoundingClientRect().top,
          ),
        },
      });
    };
    let settledLayoutQueued = false;
    let effectActive = true;
    const onMessageResponseSettled = () => {
      // 多个懒加载 MessageResponse 在同一次 Suspense 提交中落地时，合并到当前微任务检查点（绘制前）执行一次对账。
      if (settledLayoutQueued) return;
      settledLayoutQueued = true;
      queueMicrotask(() => {
        settledLayoutQueued = false;
        if (effectActive && activeOwner.current === owner) layoutReading.current();
      });
    };
    element.addEventListener(progressAutoCollapse, autoCollapse);
    element.addEventListener(readingDom.messageResponseSettled, onMessageResponseSettled);
    element.addEventListener("wheel", wheel, { passive: false });
    element.addEventListener("pointerdown", onPointerDown);
    element.addEventListener("keydown", onKeyDown);
    // File summaries, disclosures and Markdown/media resize independently of
    // Core snapshots. Reuse this reading owner; no new store or execution loop.
    // Resize notifications run before paint; a new frame exposes the old tail.
    // 若提交后对账已同步对齐当前尺寸与滚动高度且无新内容变动，跳过同帧重复 layout，避免 ResizeObserver 抖动。
    const onResize = () => {
      const prev = readingViewport.current;
      if (
        prev &&
        reconciledState === reading.current &&
        !reservation.current &&
        element.clientWidth === prev.width &&
        element.clientHeight === prev.height &&
        element.scrollHeight === prev.scrollHeight &&
        contentChanges.takeRecords().length === 0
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
      element.removeEventListener("wheel", wheel);
      element.removeEventListener("pointerdown", onPointerDown);
      element.removeEventListener("keydown", onKeyDown);
    };
  }, [owner, latestTurnId, latestUserId, turnStartRequest, reserveResponseSpace]);
  useLayoutEffect(() => {
    layoutAfterCommit.current();
  });
  useMessagesPaintTiming(embedded, localThread.id, container);
  useLayoutEffect(() => {
    return () => {
      // React 已替换子节点，清理时只保存最近一次已确认的阅读记录。
      saveReadingViews();
      reading.current = changeReadingIntent(reading.current, { kind: "holding" });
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

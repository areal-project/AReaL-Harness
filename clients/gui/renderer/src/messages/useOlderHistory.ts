import * as readingDom from "../conversationReadingDom.js";
import { dataItems } from "../data-shapes.js";
import { changeReadingIntent } from "../conversationReading.js";
import type { useConversationHistory } from "../ConversationHistory.js";
import { useEffect, useLayoutEffect, useRef, type HTMLAttributes } from "react";
import type { Data } from "../services.js";
import type { ReadingPosition } from "./useReadingPosition.js";

export function useOlderHistory(
  owner: string,
  embedded: boolean,
  localThread: Data,
  history: ReturnType<typeof useConversationHistory>,
  position: ReadingPosition,
) {
  const { activeOwner, container, reading, clearDisclosure, readHere, updateReading } = position;
  const olderSentinel = useRef<HTMLDivElement>(null);
  const autoOlderIntent = useRef(false);
  const autoGapIntent = useRef(false);
  const autoFilledDisjointGaps = useRef(new Set<string>());
  const olderInFlight = useRef<object | undefined>(undefined);
  const scrollbarReading = useRef<number | undefined>(undefined);
  const touchReading = useRef<{ y: number; requested: boolean } | undefined>(undefined);
  const readingFrame = useRef<number | undefined>(undefined);
  const internalGapIds = dataItems(localThread.displayHistory?.gaps)
    .filter((gap: Data) => !gap.atTop)
    .map((gap: Data) => `${gap.id}:${gap.disjoint === true ? "d" : "e"}`)
    .join(",");
  const loadOlder = async (pageId?: string, { preserveFollowing = false } = {}) => {
    if (olderInFlight.current || localThread.displayHistory?.loadingOlder) return;
    autoOlderIntent.current = false;
    if (!preserveFollowing || reading.current.kind !== "following") readHere();
    const request = {};
    olderInFlight.current = request;
    try {
      const state = reading.current;
      await history
        .retain(state.revision, state.kind === "holding" ? (state.anchor ?? null) : null)
        .catch(() => {});
      if (reading.current.owner !== owner) return;
      await history.load(undefined, pageId);
    } finally {
      if (olderInFlight.current === request) {
        olderInFlight.current = undefined;
        // 读取期间继续上滑或接近缺口的意图留到投影提交后检查，不要求用户再滑一次。
        requestAnimationFrame(() => {
          if (reading.current.owner === owner) autoLoadCurrent.current();
        });
      }
    }
  };
  const reloadGap = (
    gap: Data,
    trigger: HTMLElement | null,
    { preserveFollowing = false } = {},
  ) => {
    const element = container.current;
    if (trigger && element && typeof gap.newestPageId === "string" && gap.newestPageId) {
      const anchor = readingDom.readingAnchor(element);
      const anchorNode =
        anchor &&
        element.querySelector(
          `[data-turn-id="${CSS.escape(anchor.turnId)}"] [data-side-item-id="${CSS.escape(anchor.itemId)}"]`,
        );
      if (
        anchorNode &&
        trigger.compareDocumentPosition(anchorNode) & Node.DOCUMENT_POSITION_FOLLOWING
      ) {
        void loadOlder(gap.newestPageId, { preserveFollowing });
        return;
      }
    }
    void loadOlder(gap.id, { preserveFollowing });
  };
  const findApproachingGap = (disjointOnly: boolean) => {
    const element = container.current;
    const gaps = dataItems(localThread.displayHistory?.gaps).filter((gap: Data) => !gap.atTop);
    if (!element || !gaps.length) return undefined;
    const gapById = new Map<string, Data>(gaps.map((gap: Data) => [gap.id, gap]));
    const viewport = element.getBoundingClientRect();
    const margin = Math.max(element.clientHeight, 320);
    const sentinels = element.querySelectorAll<HTMLElement>("[data-history-page-id]");
    for (const sentinel of sentinels) {
      const pageId = sentinel.dataset.historyPageId;
      if (!pageId) continue;
      const gap = gapById.get(pageId);
      if (!gap) continue;
      if (disjointOnly && (gap.disjoint !== true || autoFilledDisjointGaps.current.has(gap.id)))
        continue;
      const rect = sentinel.getBoundingClientRect();
      // 位于已折叠 TurnProgress 内部时跳过自动补读，避免后台无谓拉取。
      if (rect.width === 0 && rect.height === 0) continue;
      if (rect.bottom >= viewport.top - margin && rect.top <= viewport.bottom + margin) {
        return { gap, sentinel };
      }
    }
    return undefined;
  };
  const autoLoadOlder = () => {
    const element = container.current;
    const display = localThread.displayHistory;
    if (
      !element ||
      history.failure ||
      !display?.supported ||
      display.loadingLatest ||
      display.latestTurnComplete === false ||
      display.loadingOlder ||
      olderInFlight.current
    )
      return;
    // 运行中实时无重叠跳跃（disjoint）落入视口附近时自动静默补齐一次，且保持当前跟随态。
    const disjointHit = findApproachingGap(true);
    if (disjointHit) {
      autoFilledDisjointGaps.current.add(disjointHit.gap.id);
      reloadGap(disjointHit.gap, disjointHit.sentinel, { preserveFollowing: true });
      return;
    }
    // 用户主动上下滚动接近内部缺口哨兵时静默补读紧邻一页（每次输入最多一页，杜绝驱逐振荡）。
    if (autoGapIntent.current) {
      const gapHit = findApproachingGap(false);
      if (gapHit) {
        autoGapIntent.current = false;
        reloadGap(gapHit.gap, gapHit.sentinel);
        return;
      }
    }
    if (
      !autoOlderIntent.current ||
      reading.current.kind === "following" ||
      display.complete ||
      element.scrollTop > element.clientHeight
    )
      return;
    void loadOlder();
  };
  const autoLoadCurrent = useRef(autoLoadOlder);
  autoLoadCurrent.current = autoLoadOlder;
  useEffect(() => {
    autoOlderIntent.current = false;
    autoGapIntent.current = false;
    autoFilledDisjointGaps.current.clear();
    olderInFlight.current = undefined;
    touchReading.current = undefined;
    const element = container.current;
    const sentinel = olderSentinel.current;
    if (embedded || !element || !sentinel) return;
    const observer = new IntersectionObserver(() => autoLoadCurrent.current(), {
      root: element,
      rootMargin: "100% 0px 0px 0px",
    });
    observer.observe(sentinel);
    const releaseScrollbar = () => {
      scrollbarReading.current = undefined;
    };
    window.addEventListener("pointerup", releaseScrollbar);
    window.addEventListener("pointercancel", releaseScrollbar);
    return () => {
      observer.disconnect();
      window.removeEventListener("pointerup", releaseScrollbar);
      window.removeEventListener("pointercancel", releaseScrollbar);
    };
  }, [
    owner,
    embedded,
    localThread.displayHistory?.supported,
    localThread.displayHistory?.viewGeneration,
  ]);
  useEffect(() => {
    const element = container.current;
    if (embedded || !element || !internalGapIds) return;
    const sentinels = [...element.querySelectorAll<HTMLElement>("[data-history-page-id]")];
    if (!sentinels.length) return;
    const observer = new IntersectionObserver(() => autoLoadCurrent.current(), {
      root: element,
      rootMargin: "100% 0px 100% 0px",
    });
    for (const sentinel of sentinels) observer.observe(sentinel);
    autoLoadCurrent.current();
    return () => observer.disconnect();
  }, [
    owner,
    embedded,
    localThread.displayHistory?.supported,
    localThread.displayHistory?.viewGeneration,
    internalGapIds,
  ]);
  const scheduleReading = () => {
    // 在分页或流式更新改变 DOM 前记录用户位置；下一帧只调度历史读取。
    updateReading();
    if (readingFrame.current !== undefined) return;
    readingFrame.current = requestAnimationFrame(() => {
      readingFrame.current = undefined;
      if (activeOwner.current !== owner) return;
      autoLoadCurrent.current();
    });
  };
  const requestOlderFromInput = () => {
    if (history.failure) return;
    autoOlderIntent.current = true;
    autoGapIntent.current = true;
    if (reading.current.kind === "following")
      reading.current = changeReadingIntent(reading.current, { kind: "holding" });
    scheduleReading();
  };
  const requestGapFromDownwardInput = () => {
    autoOlderIntent.current = false;
    if (history.failure || reading.current.kind === "following") return;
    autoGapIntent.current = true;
    scheduleReading();
  };
  const returnToBottom = () => {
    autoOlderIntent.current = false;
    autoGapIntent.current = false;
    position.returnToBottom();
  };
  const inputHandlers: HTMLAttributes<HTMLDivElement> = {
    onScroll: embedded
      ? undefined
      : () => {
          const element = container.current;
          if (element && scrollbarReading.current !== undefined) {
            if (element.scrollTop !== scrollbarReading.current) clearDisclosure();
            if (element.scrollTop < scrollbarReading.current) requestOlderFromInput();
            else if (element.scrollTop > scrollbarReading.current) requestGapFromDownwardInput();
            scrollbarReading.current = element.scrollTop;
          }
          scheduleReading();
        },
    onWheelCapture: embedded
      ? undefined
      : (event) => {
          if (event.deltaY < 0) requestOlderFromInput();
          if (event.deltaY > 0) requestGapFromDownwardInput();
        },
    onKeyDownCapture: embedded
      ? undefined
      : (event) => {
          if (
            ["ArrowUp", "PageUp", "Home"].includes(event.key) ||
            (event.key === " " && event.shiftKey)
          ) {
            if (
              event.target instanceof Element &&
              event.target.closest("input, textarea, [contenteditable=true]")
            )
              return;
            requestOlderFromInput();
          } else if (["ArrowDown", "PageDown", "End", " "].includes(event.key)) {
            if (
              event.target instanceof Element &&
              event.target.closest("input, textarea, [contenteditable=true]")
            )
              return;
            requestGapFromDownwardInput();
          }
        },
    onPointerDownCapture: embedded
      ? undefined
      : (event) => {
          if (
            event.pointerType !== "touch" &&
            event.clientX >= event.currentTarget.getBoundingClientRect().right - 16
          )
            scrollbarReading.current = event.currentTarget.scrollTop;
        },
    onTouchStartCapture: embedded
      ? undefined
      : (event) => {
          const touch = event.touches[0];
          touchReading.current = touch ? { y: touch.clientY, requested: false } : undefined;
        },
    onTouchMoveCapture: embedded
      ? undefined
      : (event) => {
          const gesture = touchReading.current;
          const touch = event.touches[0];
          if (!gesture || !touch) return;
          const delta = touch.clientY - gesture.y;
          if (delta !== 0) clearDisclosure();
          if (delta < 0) requestGapFromDownwardInput();
          if (delta > 0 && !gesture.requested) {
            gesture.requested = true;
            requestOlderFromInput();
          }
          gesture.y = touch.clientY;
        },
    onTouchEndCapture: () => {
      touchReading.current = undefined;
    },
    onTouchCancelCapture: () => {
      touchReading.current = undefined;
      autoOlderIntent.current = false;
      autoGapIntent.current = false;
    },
  };
  useLayoutEffect(
    () => () => {
      if (readingFrame.current !== undefined) cancelAnimationFrame(readingFrame.current);
      readingFrame.current = undefined;
    },
    [owner],
  );
  return { olderSentinel, inputHandlers, loadOlder, reloadGap, returnToBottom };
}

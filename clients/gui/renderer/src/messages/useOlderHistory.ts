import * as readingDom from "../conversationReadingDom.js";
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
  const { activeOwner, container, reading, readHere, updateReading } = position;
  const olderSentinel = useRef<HTMLDivElement>(null);
  const autoOlderIntent = useRef(false);
  const olderInFlight = useRef<object | undefined>(undefined);
  const scrollbarReading = useRef<number | undefined>(undefined);
  const touchReading = useRef<{ y: number; requested: boolean } | undefined>(undefined);
  const readingFrame = useRef<number | undefined>(undefined);
  const loadOlder = async (pageId?: string) => {
    if (olderInFlight.current || localThread.displayHistory?.loadingOlder) return;
    autoOlderIntent.current = false;
    readHere();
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
        // 读取期间继续上滑的意图留到投影提交后检查，不要求用户再滑一次。
        requestAnimationFrame(() => {
          if (reading.current.owner === owner) autoLoadCurrent.current();
        });
      }
    }
  };
  const reloadGap = (gap: Data, trigger: HTMLElement | null) => {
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
        void loadOlder(gap.newestPageId);
        return;
      }
    }
    void loadOlder(gap.id);
  };
  const autoLoadOlder = () => {
    const element = container.current;
    const display = localThread.displayHistory;
    if (
      !element ||
      !autoOlderIntent.current ||
      reading.current.kind === "following" ||
      history.failure ||
      !display?.supported ||
      display.complete ||
      display.loadingLatest ||
      display.latestTurnComplete === false ||
      display.loadingOlder ||
      olderInFlight.current ||
      element.scrollTop > element.clientHeight
    )
      return;
    void loadOlder();
  };
  const autoLoadCurrent = useRef(autoLoadOlder);
  autoLoadCurrent.current = autoLoadOlder;
  useEffect(() => {
    autoOlderIntent.current = false;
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
    if (reading.current.kind === "following")
      reading.current = changeReadingIntent(reading.current, { kind: "holding" });
    scheduleReading();
  };
  const returnToBottom = () => {
    autoOlderIntent.current = false;
    position.returnToBottom();
  };
  const inputHandlers: HTMLAttributes<HTMLDivElement> = {
    onScroll: embedded
      ? undefined
      : () => {
          const element = container.current;
          if (element && scrollbarReading.current !== undefined) {
            if (element.scrollTop < scrollbarReading.current) requestOlderFromInput();
            else if (element.scrollTop > scrollbarReading.current) autoOlderIntent.current = false;
            scrollbarReading.current = element.scrollTop;
          }
          scheduleReading();
        },
    onWheelCapture: embedded
      ? undefined
      : (event) => {
          if (event.deltaY < 0) requestOlderFromInput();
          if (event.deltaY > 0) autoOlderIntent.current = false;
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
          } else if (["ArrowDown", "PageDown", "End", " "].includes(event.key))
            autoOlderIntent.current = false;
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
          if (delta < 0) autoOlderIntent.current = false;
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

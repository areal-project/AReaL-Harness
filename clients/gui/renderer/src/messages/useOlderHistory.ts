import * as readingDom from "../conversationReadingDom.js";
import { dataItems } from "../data-shapes.js";
import { canAcceptOlderReadResult } from "../conversationReading.js";
import type { useConversationHistory } from "../ConversationHistory.js";
import { useEffect, useLayoutEffect, useRef, type HTMLAttributes } from "react";
import type { Data } from "../services.js";
import type { ReadingPosition } from "./useReadingPosition.js";
import type { ConversationVirtualizerController } from "./useConversationVirtualizer.js";
import type { TurnPinRegistry } from "./transcriptHandle.js";

/** 虚拟邻近距离阈值：仅用于把含内部缺口的轮次提前固定进 DOM，真正触发补读仍走哨兵可见性与用户意图门控。 */
export const VIRTUAL_GAP_PROXIMITY_TURNS = 2;

export type OlderHistoryVirtualOptions = {
  virtualizer?: ConversationVirtualizerController;
  pinRegistry?: TurnPinRegistry;
  turns?: readonly Data[];
  mountedKey?: string;
};

export function useOlderHistory(
  owner: string,
  embedded: boolean,
  localThread: Data,
  history: ReturnType<typeof useConversationHistory>,
  position: ReadingPosition,
  onScrollFrame?: () => void,
  virtualOptions?: OlderHistoryVirtualOptions,
) {
  const {
    activeOwner,
    container,
    reading,
    clearDisclosure,
    readHere,
    updateReading,
    paginationHandlers,
    scrollbarReading,
  } = position;
  const olderSentinel = useRef<HTMLDivElement>(null);
  const autoOlderIntent = useRef(false);
  const autoGapIntent = useRef(false);
  const autoFilledDisjointGaps = useRef(new Set<string>());
  const olderInFlight = useRef<object | undefined>(undefined);
  const readingFrame = useRef<number | undefined>(undefined);
  const onScrollFrameRef = useRef(onScrollFrame);
  onScrollFrameRef.current = onScrollFrame;
  const virtualOptionsRef = useRef(virtualOptions);
  virtualOptionsRef.current = virtualOptions;

  const syncVirtualGapPins = () => {
    const virt = virtualOptionsRef.current?.virtualizer;
    const pinRegistry = virtualOptionsRef.current?.pinRegistry;
    const turns = virtualOptionsRef.current?.turns;
    if (!virt || !pinRegistry || !turns || turns.length === 0) return;
    const range = virt.getVisibleIndexRange();
    if (!range) return;
    const minIdx = Math.max(0, range.startIndex - VIRTUAL_GAP_PROXIMITY_TURNS);
    const maxIdx = Math.min(turns.length - 1, range.endIndex + VIRTUAL_GAP_PROXIMITY_TURNS);
    const nearbyGapTurnIds: string[] = [];
    for (let i = minIdx; i <= maxIdx; i += 1) {
      const turn = turns[i];
      const items = dataItems(turn?.items);
      if (items.some((item: Data) => item.type === "historyPageGap" && item.atTop !== true)) {
        const id = String(turn?.id ?? "");
        if (id) nearbyGapTurnIds.push(id);
      }
    }
    pinRegistry.setPinnedTurnIds("gap", nearbyGapTurnIds);
  };
  const internalGapIds = dataItems(localThread.displayHistory?.gaps)
    .filter((gap: Data) => !gap.atTop)
    .map((gap: Data) => `${gap.id}:${gap.disjoint === true ? "d" : "e"}`)
    .join(",");
  const loadOlder = async (pageId?: string, { preserveFollowing = false } = {}) => {
    if (olderInFlight.current || localThread.displayHistory?.loadingOlder) return;
    autoOlderIntent.current = false;
    if (!preserveFollowing || reading.current.kind !== "following") readHere();
    const captured = {
      owner: reading.current.owner,
      generation: reading.current.generation,
      viewIntentEpoch: reading.current.viewIntentEpoch,
      preserveFollowing,
    };
    const request = {};
    olderInFlight.current = request;
    try {
      const state = reading.current;
      await history
        .retain(
          state.revision,
          state.kind === "holding" ? (state.anchor ?? null) : null,
          captured.viewIntentEpoch,
        )
        .catch(() => {});
      // retain / 注册等待后再次核对视图归属与 viewIntentEpoch；若用户已按 End 或切会话则静默放弃。
      if (!canAcceptOlderReadResult(reading.current, captured)) return;
      await history.load(undefined, pageId, {
        viewIntentEpoch: captured.viewIntentEpoch,
        reason: preserveFollowing ? "disjoint" : "user",
      });
    } finally {
      if (olderInFlight.current === request) {
        olderInFlight.current = undefined;
        // 仅当本次读取仍对应当前视图 epoch 时，才在投影提交后继续检查残留分页意图。
        requestAnimationFrame(() => {
          if (canAcceptOlderReadResult(reading.current, captured)) autoLoadCurrent.current();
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
  const scheduleReading = (options?: { fromUserGesture?: "up" | "down" }) => {
    // 在分页或流式更新改变 DOM 前记录用户位置；下一帧只调度历史读取与可见行高度采样。
    updateReading(options);
    if (readingFrame.current !== undefined) return;
    readingFrame.current = requestAnimationFrame(() => {
      readingFrame.current = undefined;
      if (activeOwner.current !== owner) return;
      syncVirtualGapPins();
      onScrollFrameRef.current?.();
      autoLoadCurrent.current();
    });
  };
  const requestOlderFromInput = () => {
    if (history.failure) return;
    autoOlderIntent.current = true;
    autoGapIntent.current = true;
    scheduleReading({ fromUserGesture: "up" });
  };
  const requestGapFromDownwardInput = () => {
    autoOlderIntent.current = false;
    if (history.failure || reading.current.kind === "following") return;
    autoGapIntent.current = true;
    scheduleReading({ fromUserGesture: "down" });
  };
  const cancelOlderIntent = () => {
    autoOlderIntent.current = false;
    autoGapIntent.current = false;
  };
  // 把分页意图调度回调交给单一捕获阶段输入意图所有者，不再在 useOlderHistory 重复绑定捕获监听。
  if (paginationHandlers) {
    paginationHandlers.current = {
      requestOlderFromInput,
      requestGapFromDownwardInput,
      cancelOlderIntent,
      onScrollFrame: () => onScrollFrameRef.current?.(),
    };
  }
  useEffect(() => {
    autoOlderIntent.current = false;
    autoGapIntent.current = false;
    autoFilledDisjointGaps.current.clear();
    olderInFlight.current = undefined;
    const element = container.current;
    const sentinel = olderSentinel.current;
    if (embedded || !element || !sentinel) return;
    const observer = new IntersectionObserver(() => autoLoadCurrent.current(), {
      root: element,
      rootMargin: "100% 0px 0px 0px",
    });
    observer.observe(sentinel);
    const releaseScrollbar = () => {
      if (scrollbarReading) scrollbarReading.current = undefined;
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
  const mountedKey = virtualOptions?.mountedKey ?? "";
  useEffect(() => {
    const element = container.current;
    if (embedded || !element || !internalGapIds) return;
    syncVirtualGapPins();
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
    mountedKey,
  ]);
  const returnToBottom = () => {
    cancelOlderIntent();
    position.returnToBottom();
  };
  const inputHandlers: HTMLAttributes<HTMLDivElement> = {
    onScroll: embedded
      ? undefined
      : () => {
          const element = container.current;
          if (element && scrollbarReading?.current !== undefined) {
            if (element.scrollTop !== scrollbarReading.current) clearDisclosure();
            if (element.scrollTop < scrollbarReading.current) requestOlderFromInput();
            else if (element.scrollTop > scrollbarReading.current) requestGapFromDownwardInput();
            scrollbarReading.current = element.scrollTop;
          }
          scheduleReading();
        },
  };
  useLayoutEffect(
    () => () => {
      if (readingFrame.current !== undefined) cancelAnimationFrame(readingFrame.current);
      readingFrame.current = undefined;
    },
    [owner],
  );
  return {
    olderSentinel,
    inputHandlers,
    loadOlder,
    reloadGap,
    returnToBottom,
    requestOlderFromInput,
    requestGapFromDownwardInput,
    cancelOlderIntent,
  };
}

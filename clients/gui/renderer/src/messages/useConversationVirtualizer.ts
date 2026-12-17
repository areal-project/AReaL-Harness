import { observeResize } from "@areal/ui-web/observe-resize";
import { Virtualizer, type Range, type Rect, type VirtualItem } from "@tanstack/react-virtual";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useSyncExternalStore,
  type RefObject,
} from "react";
import type { Data } from "../services.js";
import * as readingDom from "../conversationReadingDom.js";
import type { TurnPinRegistry } from "./transcriptHandle.js";
import {
  measureProseWidthBucket,
  sharedTurnHeightCache,
  type TurnHeightCache,
} from "./turnHeightCache.js";
import {
  computeFlowSpacers,
  toLogicalScrollOffset,
  type FlowSpacersResult,
} from "./virtualSpacerMath.js";

/** 默认估算轮次高度（冷挂载尚未测量时使用）。 */
export const DEFAULT_ESTIMATED_TURN_HEIGHT_PX = 240;
/** 视口上下预渲染轮次数，兼顾快速滚动流畅度与 DOM 节点数上限（<= 40）。 */
export const DEFAULT_VIRTUAL_OVERSCAN = 4;
/** 默认回退视口尺寸（冷挂载尚未测量时保证首帧立即可用）。 */
export const FALLBACK_VIRTUAL_RECT: Rect = { width: 768, height: 640 };

export type MountedVirtualSnapshot = {
  readonly key: string;
  readonly items: readonly VirtualItem[];
  readonly spacers: FlowSpacersResult;
  readonly range: { readonly startIndex: number; readonly endIndex: number } | null;
};

export type ConversationVirtualizerConfig = {
  readonly enabled: boolean;
  readonly owner: string;
  readonly turns: readonly Data[];
  readonly turnIds: readonly string[];
  readonly signatures: ReadonlyMap<string, string>;
  readonly pinRegistry: TurnPinRegistry;
  readonly mandatoryPinnedTurnIds: ReadonlySet<string>;
  readonly getScrollElement: () => HTMLDivElement | null;
  readonly initialOffset?: number;
  readonly overscan?: number;
  readonly heightCache?: TurnHeightCache;
  readonly onRowsMeasured?: (changedIndices: readonly number[]) => void;
};

export type ConversationVirtualizerController = {
  readonly virtualizer: Virtualizer<HTMLDivElement, HTMLElement>;
  syncConfig: (next: ConversationVirtualizerConfig, options?: { notify?: boolean }) => void;
  mount: () => () => void;
  subscribeMounted: (listener: () => void) => () => void;
  getMountedSnapshot: () => MountedVirtualSnapshot;
  getActiveTurnId: (insetPx?: number) => string | undefined;
  getTotalHeight: () => number;
  getOffsetForTurnId: (
    turnId: string,
    align?: "start" | "center" | "end" | "auto",
  ) => number | undefined;
  getVisibleIndexRange: () => { readonly startIndex: number; readonly endIndex: number } | null;
  getFirstMountedRunKey: () => string;
  getLayoutTopSpacerPx: () => number;
  getHoldOffset: () => number;
  setHoldOffset: (nextHoldOffset: number, nativeScrollTop?: number, isScrolling?: boolean) => void;
  clearHoldOffsetSilently: () => void;
  emitLogicalOffset: (nativeScrollTop?: number, isScrolling?: boolean) => void;
  setSpacerElements: (elements: {
    origin?: HTMLDivElement | null;
    top?: HTMLDivElement | null;
    bottom?: HTMLDivElement | null;
  }) => void;
  setGapElement: (afterIndex: number, node: HTMLDivElement | null) => void;
  registerRowElement: (turnId: string, node: HTMLElement | null) => void;
  measureTurnNow: (turnId: string) => number | undefined;
  measureScrollMargin: () => number;
  invalidateMeasurements: (options?: { reseedMounted?: boolean; widthBucket?: number }) => void;
  markCommitted: (key: string) => FlowSpacersResult;
  applySpacersImperatively: (overrideRenderedTopPx?: number) => FlowSpacersResult;
  getMountedTurnIds: () => readonly string[];
};

function readInitialRect(el: HTMLDivElement | null): Rect {
  if (!el) return FALLBACK_VIRTUAL_RECT;
  return {
    width: el.clientWidth > 0 ? el.clientWidth : FALLBACK_VIRTUAL_RECT.width,
    height: el.clientHeight > 0 ? el.clientHeight : FALLBACK_VIRTUAL_RECT.height,
  };
}

function readSectionGapPx(scrollEl: HTMLDivElement | null): number {
  if (!scrollEl || typeof getComputedStyle !== "function") return 24;
  const column = scrollEl.querySelector<HTMLElement>(":scope > .message-column") ?? scrollEl;
  const raw = getComputedStyle(column).getPropertyValue("--spacing-section").trim();
  const parsed = parseFloat(raw);
  if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  return 24;
}

function buildSnapshotKey(items: readonly VirtualItem[], turnIds: readonly string[]): string {
  if (items.length === 0) return "";
  const parts: string[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!;
    const id = turnIds[item.index] ?? String(item.index);
    const prev = i > 0 ? items[i - 1]! : undefined;
    if (prev && item.index > prev.index + 1) {
      parts.push(`|gap:${prev.index}:${item.index}|`);
    }
    parts.push(id);
  }
  return parts.join("\u0000");
}

function setElementHeightIdempotent(node: HTMLElement | null | undefined, heightPx: number): void {
  if (!node) return;
  const rounded = Math.max(0, Math.round(heightPx * 100) / 100);
  const next = `${rounded}px`;
  if (node.style.height !== next) {
    node.style.height = next;
  }
}

/**
 * 构建基于 @tanstack/virtual-core@3.19.17 的无头流式占位虚拟化控制器。
 * - 严格只调用公开 API，从不触碰私有 getMeasurements()；
 * - scrollToFn 为 no-op，shouldAdjustScrollPositionOnItemSizeChange 固定返回 false，绝不私自写 scrollTop；
 * - 通过 observeElementOffset 同步广播逻辑坐标 nativeScrollTop + holdOffset；
 * - pin 集合变动时传入新 rangeExtractor 引用触发 virtual-core 立即重算，静止视口亦即时生效。
 */
export function createConversationVirtualizerController(
  initialConfig: ConversationVirtualizerConfig,
): ConversationVirtualizerController {
  let config = initialConfig;
  const heightCache = config.heightCache ?? sharedTurnHeightCache;
  let turnIdToIndex = new Map<string, number>();
  let holdOffset = 0;
  let scrollMargin = 0;
  let sectionGapPx = 24;
  let widthBucket = heightCache.getActiveWidthBucket(config.owner);

  let originEl: HTMLDivElement | null = null;
  let topSpacerEl: HTMLDivElement | null = null;
  let bottomSpacerEl: HTMLDivElement | null = null;
  const gapElements = new Map<number, HTMLDivElement>();

  // 已挂载 DOM 节点与观察器清理映射：按当前 (node, turnId) 身份去重并拦截过时回调。
  const rowElements = new Map<string, HTMLElement>();
  const rowObservers = new Map<string, { node: HTMLElement; stop: () => void }>();
  const pendingRowMeasurements = new Map<string, number>();
  let measurementBatchQueued = false;

  let emitOffsetCb: ((offset: number, isScrolling: boolean) => void) | undefined;
  let suppressOnChangeNotify = false;
  const listeners = new Set<() => void>();

  const rebuildIndexMap = (ids: readonly string[]) => {
    const next = new Map<string, number>();
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i];
      if (id) next.set(id, i);
    }
    turnIdToIndex = next;
  };
  rebuildIndexMap(config.turnIds);

  const estimateTurnHeight = (index: number): number => {
    const id = config.turnIds[index];
    if (id) {
      const sig = config.signatures.get(id) ?? "";
      const cached = heightCache.getHeight(config.owner, widthBucket, id, sig);
      if (cached && cached.height > 0) return cached.height;
    }
    return DEFAULT_ESTIMATED_TURN_HEIGHT_PX;
  };

  // 迟滞挂载窗口：只要可视区距离当前窗口边缘仍保留足够 overscan 缓冲，就维持原挂载集合，
  // 避免贴近轮次边界的小幅滚动或原生 shrink-clamp 触发多余挂载与父级 commit。
  let activeWindow: { start: number; end: number; count: number } | null = null;

  const makeRangeExtractor = () => {
    // 每次 pin 集合或必挂集合更新时生成全新函数引用，以失效 virtual-core 的 memoized rangeExtractor。
    return (range: Range): number[] => {
      if (range.count <= 0) {
        activeWindow = null;
        return [];
      }
      const pad = Math.max(0, range.overscan);
      const cushion = pad >= 2 ? Math.max(1, Math.floor(pad / 2)) : 0;
      let start: number;
      let end: number;
      if (
        cushion > 0 &&
        activeWindow !== null &&
        activeWindow.count === range.count &&
        range.startIndex >= activeWindow.start + (activeWindow.start === 0 ? 0 : cushion) &&
        range.endIndex <= activeWindow.end - (activeWindow.end === range.count - 1 ? 0 : cushion) &&
        activeWindow.end - activeWindow.start <= range.endIndex - range.startIndex + pad * 2 + 2
      ) {
        start = activeWindow.start;
        end = activeWindow.end;
      } else {
        start = Math.max(0, range.startIndex - pad);
        end = Math.min(range.count - 1, range.endIndex + pad);
        activeWindow = { start, end, count: range.count };
      }

      const merged = new Set<number>();
      for (let i = start; i <= end; i += 1) {
        merged.add(i);
      }

      const addTurnId = (id: string) => {
        const idx = turnIdToIndex.get(id);
        if (idx !== undefined && idx >= 0 && idx < range.count) {
          merged.add(idx);
        }
      };

      for (const id of config.mandatoryPinnedTurnIds) addTurnId(id);
      for (const id of config.pinRegistry.getPinnedTurnIds()) addTurnId(id);

      // 始终确保尾部最近 2 轮在冷挂载时立即可用，满足首轮受理与贴底跟随契约。
      if (range.count >= 1) merged.add(range.count - 1);
      if (range.count >= 2) merged.add(range.count - 2);

      return Array.from(merged).sort((a, b) => a - b);
    };
  };

  let currentRangeExtractor = makeRangeExtractor();

  const readCurrentLogicalOffset = (): number => {
    const el = config.getScrollElement();
    const nativeTop = el ? el.scrollTop : (config.initialOffset ?? 0);
    return toLogicalScrollOffset(nativeTop, holdOffset);
  };

  const buildVirtualizerOptions = () => ({
    count: config.enabled ? config.turnIds.length : 0,
    getScrollElement: config.getScrollElement,
    estimateSize: estimateTurnHeight,
    getItemKey: (index: number) => config.turnIds[index] ?? index,
    overscan: config.overscan ?? DEFAULT_VIRTUAL_OVERSCAN,
    gap: sectionGapPx,
    scrollMargin,
    initialRect: readInitialRect(config.getScrollElement()),
    initialOffset: config.initialOffset ?? config.getScrollElement()?.scrollTop ?? 0,
    rangeExtractor: currentRangeExtractor,
    anchorTo: "start" as const,
    followOnAppend: false as const,
    // 严格只读：绝不允许 virtual-core 私自写 scrollTop，单一写者归属 useReadingPosition.writeScrollTop。
    scrollToFn: () => {},
    observeElementRect: (
      instance: Virtualizer<HTMLDivElement, HTMLElement>,
      cb: (rect: Rect) => void,
    ) => {
      const el = instance.scrollElement;
      cb(readInitialRect(el));
      if (!el || typeof ResizeObserver === "undefined") return undefined;
      return observeResize(
        el,
        () => {
          cb(readInitialRect(el));
        },
        { flush: "none" },
      );
    },
    observeElementOffset: (
      instance: Virtualizer<HTMLDivElement, HTMLElement>,
      cb: (offset: number, isScrolling: boolean) => void,
    ) => {
      emitOffsetCb = cb;
      const el = instance.scrollElement;
      cb(readCurrentLogicalOffset(), false);
      if (!el) {
        return () => {
          if (emitOffsetCb === cb) emitOffsetCb = undefined;
        };
      }
      const onScroll = () => {
        cb(toLogicalScrollOffset(el.scrollTop, holdOffset), true);
      };
      const onScrollEnd = () => {
        cb(toLogicalScrollOffset(el.scrollTop, holdOffset), false);
      };
      el.addEventListener("scroll", onScroll, { passive: true });
      el.addEventListener("scrollend", onScrollEnd, { passive: true });
      return () => {
        el.removeEventListener("scroll", onScroll);
        el.removeEventListener("scrollend", onScrollEnd);
        if (emitOffsetCb === cb) emitOffsetCb = undefined;
      };
    },
    onChange: () => {
      syncMountedAndSpacers(!suppressOnChangeNotify);
    },
  });

  const virtualizer = new Virtualizer<HTMLDivElement, HTMLElement>(buildVirtualizerOptions());
  // Round 2 实测要求：必须在实例上显式置为 () => false，阻止 virtual-core 在尺寸变化时内部触发 scrollAdjustment。
  virtualizer.shouldAdjustScrollPositionOnItemSizeChange = () => false;

  const computeCurrentSnapshot = (): MountedVirtualSnapshot => {
    if (!config.enabled || config.turnIds.length === 0) {
      return {
        key: "",
        items: [],
        spacers: computeFlowSpacers({
          mountedItems: [],
          scrollMargin,
          totalSize: 0,
          holdOffset: 0,
        }),
        range: null,
      };
    }
    const items = virtualizer.getVirtualItems();
    const totalSize = virtualizer.getTotalSize();
    const spacers = computeFlowSpacers({
      mountedItems: items,
      scrollMargin,
      totalSize,
      holdOffset,
    });
    const key = buildSnapshotKey(items, config.turnIds);
    return {
      key,
      items,
      spacers,
      range: virtualizer.range ? { ...virtualizer.range } : null,
    };
  };

  let snapshot: MountedVirtualSnapshot = computeCurrentSnapshot();
  // 记录 React 最近一次真正提交到 DOM 的挂载快照 key；未提交前禁止用新挂载集合的占位高度覆盖旧 DOM。
  let committedSnapshotKey: string | null = null;

  const applySpacersImperatively = (overrideRenderedTopPx?: number): FlowSpacersResult => {
    const items = config.enabled ? virtualizer.getVirtualItems() : [];
    const totalSize = config.enabled ? virtualizer.getTotalSize() : 0;
    const spacers = computeFlowSpacers({
      mountedItems: items,
      scrollMargin,
      totalSize,
      holdOffset,
    });
    const currentKey = buildSnapshotKey(items, config.turnIds);
    if (committedSnapshotKey !== null && currentKey !== committedSnapshotKey) {
      return spacers;
    }
    const topPx =
      overrideRenderedTopPx !== undefined ? overrideRenderedTopPx : spacers.renderedTopSpacerPx;
    setElementHeightIdempotent(topSpacerEl, topPx);
    setElementHeightIdempotent(bottomSpacerEl, spacers.layoutBottomSpacerPx);
    for (const gap of spacers.internalGaps) {
      setElementHeightIdempotent(gapElements.get(gap.afterIndex), gap.heightPx);
    }
    return spacers;
  };

  const publishSnapshotIfChanged = (next: MountedVirtualSnapshot) => {
    // 严格保持 useSyncExternalStore 快照引用稳定：仅当挂载轮次集合 key 实际变化时替换引用并通知订阅者。
    if (next.key === snapshot.key) return;
    snapshot = next;
    for (const listener of listeners) {
      listener();
    }
  };

  const syncMountedAndSpacers = (notify = true) => {
    const next = computeCurrentSnapshot();
    const sameMountedSet = next.key === snapshot.key;
    const domMatchesNext = committedSnapshotKey === null || next.key === committedSnapshotKey;
    // RFC v2 §2.1：仅对已提交的挂载轮次集合命令式写入占位高度；
    // 当挂载集合变化或尚未提交到 DOM 时交由 React 同一次提交原子切换 DOM 行与占位，防止新占位叠加在旧行上造成瞬时高度错乱。
    if (sameMountedSet) {
      if (domMatchesNext) {
        setElementHeightIdempotent(topSpacerEl, next.spacers.renderedTopSpacerPx);
        setElementHeightIdempotent(bottomSpacerEl, next.spacers.layoutBottomSpacerPx);
        for (const gap of next.spacers.internalGaps) {
          setElementHeightIdempotent(gapElements.get(gap.afterIndex), gap.heightPx);
        }
      }
      return;
    }
    if (notify) {
      publishSnapshotIfChanged(next);
    } else {
      snapshot = next;
    }
  };

  const flushMeasurementBatch = () => {
    measurementBatchQueued = false;
    if (pendingRowMeasurements.size === 0) return;
    const batch = Array.from(pendingRowMeasurements.entries());
    pendingRowMeasurements.clear();

    const scrollEl = config.getScrollElement();
    const liveBucket = scrollEl ? measureProseWidthBucket(scrollEl) : 0;
    if (liveBucket > 0) {
      widthBucket = liveBucket;
      heightCache.setActiveWidthBucket(config.owner, liveBucket);
    }

    const changedIndices: number[] = [];
    for (const [turnId, height] of batch) {
      const node = rowElements.get(turnId);
      if (!node || !node.isConnected) continue;
      const index = turnIdToIndex.get(turnId);
      if (index === undefined) continue;
      if (!Number.isFinite(height) || height <= 0) continue;

      const sig = config.signatures.get(turnId);
      if (sig && widthBucket && widthBucket > 0) {
        const hasPending = Boolean(node.querySelector("[data-reading-pending]"));
        if (!hasPending || !heightCache.getHeight(config.owner, widthBucket, turnId, sig)?.exact) {
          heightCache.setHeight(config.owner, widthBucket, turnId, height, sig);
        }
      }

      const prevItems = virtualizer.getVirtualItems();
      const prevItem = prevItems.find((item) => item.index === index);
      if (!prevItem || Math.abs(prevItem.size - height) > 0.5) {
        virtualizer.resizeItem(index, height);
        changedIndices.push(index);
      }
    }

    if (changedIndices.length > 0) {
      syncMountedAndSpacers();
      config.onRowsMeasured?.(changedIndices);
    }
  };

  const queueRowMeasurement = (turnId: string, height: number) => {
    pendingRowMeasurements.set(turnId, height);
    if (measurementBatchQueued) return;
    measurementBatchQueued = true;
    queueMicrotask(flushMeasurementBatch);
  };

  const measureScrollMargin = (): number => {
    const scrollEl = config.getScrollElement();
    if (!scrollEl) return scrollMargin;
    const nextGap = readSectionGapPx(scrollEl);
    let nextMargin = scrollMargin;
    if (originEl && originEl.isConnected && scrollEl.contains(originEl)) {
      const originTop = originEl.getBoundingClientRect().top;
      const scrollerTop = scrollEl.getBoundingClientRect().top;
      nextMargin = Math.max(0, Math.round(originTop - scrollerTop + scrollEl.scrollTop));
    } else if (topSpacerEl && topSpacerEl.isConnected && scrollEl.contains(topSpacerEl)) {
      const spacerTop = topSpacerEl.getBoundingClientRect().top;
      const scrollerTop = scrollEl.getBoundingClientRect().top;
      nextMargin = Math.max(0, Math.round(spacerTop - scrollerTop + scrollEl.scrollTop));
    }
    if (Math.abs(nextMargin - scrollMargin) > 0.5 || Math.abs(nextGap - sectionGapPx) > 0.5) {
      scrollMargin = nextMargin;
      sectionGapPx = nextGap;
      virtualizer.setOptions(buildVirtualizerOptions());
      virtualizer._willUpdate();
      syncMountedAndSpacers();
    }
    return scrollMargin;
  };

  const republishPins = () => {
    currentRangeExtractor = makeRangeExtractor();
    virtualizer.setOptions(buildVirtualizerOptions());
    virtualizer._willUpdate();
    syncMountedAndSpacers();
  };

  const reseedMountedRowHeights = () => {
    const scrollEl = config.getScrollElement();
    const liveBucket = scrollEl ? measureProseWidthBucket(scrollEl) : 0;
    if (liveBucket > 0) {
      widthBucket = liveBucket;
      heightCache.setActiveWidthBucket(config.owner, liveBucket);
    }
    for (const [turnId, node] of rowElements.entries()) {
      if (!node.isConnected) continue;
      const index = turnIdToIndex.get(turnId);
      if (index === undefined) continue;
      const height = node.getBoundingClientRect().height;
      if (!Number.isFinite(height) || height <= 0) continue;
      const sig = config.signatures.get(turnId);
      if (sig && widthBucket && widthBucket > 0) {
        heightCache.setHeight(config.owner, widthBucket, turnId, height, sig);
      }
      virtualizer.resizeItem(index, height);
    }
  };

  const invalidateMeasurements = (options?: { reseedMounted?: boolean; widthBucket?: number }) => {
    if (options?.widthBucket && options.widthBucket > 0) {
      widthBucket = options.widthBucket;
      heightCache.setActiveWidthBucket(config.owner, options.widthBucket);
    }
    heightCache.pruneStaleSignatures(config.owner, config.signatures);
    activeWindow = null;
    virtualizer.measure();
    if (options?.reseedMounted !== false) {
      reseedMountedRowHeights();
    }
    virtualizer._willUpdate();
    syncMountedAndSpacers();
  };

  return {
    virtualizer,

    syncConfig(next, options) {
      const notify = options?.notify !== false;
      const ownerChanged = next.owner !== config.owner;
      const enabledChanged = next.enabled !== config.enabled;
      const prevMandatory = config.mandatoryPinnedTurnIds;
      let mandatoryChanged = prevMandatory.size !== next.mandatoryPinnedTurnIds.size;
      if (!mandatoryChanged) {
        for (const id of next.mandatoryPinnedTurnIds) {
          if (!prevMandatory.has(id)) {
            mandatoryChanged = true;
            break;
          }
        }
      }

      const prevTurnIds = config.turnIds;
      const prevCount = prevTurnIds.length;
      let orderShifted = false;
      if (prevTurnIds !== next.turnIds) {
        const sharedLen = Math.min(prevCount, next.turnIds.length);
        for (let i = 0; i < sharedLen; i += 1) {
          if (prevTurnIds[i] !== next.turnIds[i]) {
            orderShifted = true;
            break;
          }
        }
        if (!orderShifted && next.turnIds.length < prevCount) {
          orderShifted = true;
        }
      }

      const signaturesChanged = next.signatures !== config.signatures;
      const countChanged = prevCount !== next.turnIds.length;
      const configChanged =
        ownerChanged ||
        enabledChanged ||
        mandatoryChanged ||
        orderShifted ||
        countChanged ||
        signaturesChanged;

      config = next;
      if (!configChanged) return;

      rebuildIndexMap(config.turnIds);

      if (ownerChanged) {
        holdOffset = 0;
        widthBucket = heightCache.getActiveWidthBucket(config.owner);
      }

      const staleIds = signaturesChanged
        ? heightCache.pruneStaleSignatures(config.owner, config.signatures)
        : new Set<string>();
      if (mandatoryChanged || ownerChanged || orderShifted || countChanged) {
        if (ownerChanged || orderShifted || countChanged) {
          activeWindow = null;
        }
        currentRangeExtractor = makeRangeExtractor();
      }
      const prevSuppress = suppressOnChangeNotify;
      suppressOnChangeNotify = !notify;
      try {
        virtualizer.setOptions(buildVirtualizerOptions());

        // 前置插页或淘汰会导致已有轮次下标整体平移；必须显式 measure() 并同步回填在场节点高度，
        // 防止 virtual-core 的 index 级 measurementsCache 残留旧 key 与旧高度。
        if (ownerChanged || orderShifted || staleIds.size > 0) {
          virtualizer.measure();
          if (notify) {
            reseedMountedRowHeights();
          }
        }
        virtualizer._willUpdate();
        syncMountedAndSpacers(notify);
      } finally {
        suppressOnChangeNotify = prevSuppress;
      }
    },

    mount() {
      const unmountVirtualizer = virtualizer._didMount();
      // _didMount 之后立即执行 _willUpdate，确保 scrollElement、observeElementRect 与 observeElementOffset 同步挂接。
      virtualizer._willUpdate();
      const unsubPins = config.pinRegistry.subscribe(republishPins);
      measureScrollMargin();
      reseedMountedRowHeights();
      syncMountedAndSpacers();

      const scrollEl = config.getScrollElement();
      const column = scrollEl?.querySelector<HTMLElement>(":scope > .message-column") ?? null;
      const stopHeaderObserve =
        column && typeof ResizeObserver !== "undefined"
          ? observeResize(column, () => measureScrollMargin(), { flush: "none" })
          : undefined;

      return () => {
        stopHeaderObserve?.();
        unsubPins();
        unmountVirtualizer();
        for (const entry of rowObservers.values()) {
          entry.stop();
        }
        rowObservers.clear();
        rowElements.clear();
        pendingRowMeasurements.clear();
      };
    },

    subscribeMounted(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    getMountedSnapshot() {
      return snapshot;
    },

    getActiveTurnId(insetPx = 72) {
      const count = config.turnIds.length;
      if (count === 0) return undefined;
      const el = config.getScrollElement();
      if (!el) return config.turnIds[count - 1];
      const remaining = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (remaining <= 2) return config.turnIds[count - 1];
      // 非 hold 偏移态下优先对照在场真实 DOM 轮次二分查找（O(log K)），避免异步测量微任务前的估算偏移滞后。
      if (holdOffset === 0 && typeof el.querySelectorAll === "function") {
        const sections = readingDom.turnSections(el);
        if (sections.length > 0) {
          const threshold = el.getBoundingClientRect().top + insetPx;
          const idx = readingDom.lastTurnAbove(sections, threshold);
          if (idx >= 0) {
            const matched = sections[idx]!;
            const rect = matched.getBoundingClientRect();
            if (rect.bottom > el.getBoundingClientRect().top && matched.dataset.turnId) {
              return matched.dataset.turnId;
            }
          }
        }
      }
      const logicalOffset = toLogicalScrollOffset(el.scrollTop, holdOffset) + insetPx;
      const hit = virtualizer.getVirtualItemForOffset(logicalOffset);
      if (hit && hit.index >= 0 && hit.index < count) {
        return config.turnIds[hit.index];
      }
      return config.turnIds[0];
    },

    getTotalHeight() {
      return virtualizer.getTotalSize();
    },

    getOffsetForTurnId(turnId, align = "start") {
      const index = turnIdToIndex.get(turnId);
      if (index === undefined) return undefined;
      const resolved = virtualizer.getOffsetForIndex(index, align);
      if (!resolved) return undefined;
      const [offset] = resolved;
      return offset;
    },

    getVisibleIndexRange() {
      return virtualizer.range ? { ...virtualizer.range } : null;
    },

    getFirstMountedRunKey() {
      const items = config.enabled ? virtualizer.getVirtualItems() : [];
      const first = items[0];
      if (!first) return "";
      return `${first.index}:${config.turnIds[first.index] ?? ""}`;
    },

    getLayoutTopSpacerPx() {
      const items = config.enabled ? virtualizer.getVirtualItems() : [];
      const totalSize = config.enabled ? virtualizer.getTotalSize() : 0;
      return computeFlowSpacers({
        mountedItems: items,
        scrollMargin,
        totalSize,
        holdOffset,
      }).layoutTopSpacerPx;
    },

    getHoldOffset() {
      return holdOffset;
    },

    setHoldOffset(nextHoldOffset, nativeScrollTop, isScrolling = false) {
      holdOffset = nextHoldOffset;
      applySpacersImperatively();
      const scrollEl = config.getScrollElement();
      const top = nativeScrollTop !== undefined ? nativeScrollTop : (scrollEl?.scrollTop ?? 0);
      emitOffsetCb?.(toLogicalScrollOffset(top, holdOffset), isScrolling);
      syncMountedAndSpacers();
    },

    clearHoldOffsetSilently() {
      if (holdOffset === 0) return;
      holdOffset = 0;
      applySpacersImperatively();
    },

    emitLogicalOffset(nativeScrollTop, isScrolling = false) {
      const scrollEl = config.getScrollElement();
      const top = nativeScrollTop !== undefined ? nativeScrollTop : (scrollEl?.scrollTop ?? 0);
      emitOffsetCb?.(toLogicalScrollOffset(top, holdOffset), isScrolling);
    },

    setSpacerElements(elements) {
      if ("origin" in elements) originEl = elements.origin ?? null;
      if ("top" in elements) topSpacerEl = elements.top ?? null;
      if ("bottom" in elements) bottomSpacerEl = elements.bottom ?? null;
      applySpacersImperatively();
    },

    setGapElement(afterIndex, node) {
      if (!node) {
        gapElements.delete(afterIndex);
      } else {
        gapElements.set(afterIndex, node);
        const gap = snapshot.spacers.internalGaps.find((g) => g.afterIndex === afterIndex);
        if (gap) setElementHeightIdempotent(node, gap.heightPx);
      }
    },

    registerRowElement(turnId, node) {
      const existing = rowObservers.get(turnId);
      if (existing && existing.node === node) return;
      if (existing) {
        existing.stop();
        rowObservers.delete(turnId);
      }
      if (!node) {
        rowElements.delete(turnId);
        return;
      }
      rowElements.set(turnId, node);
      const initialHeight = node.getBoundingClientRect().height;
      if (initialHeight > 0) {
        queueRowMeasurement(turnId, initialHeight);
      }
      if (typeof ResizeObserver === "undefined") return;
      const stop = observeResize(
        node,
        (entries) => {
          if (rowElements.get(turnId) !== node || !node.isConnected) return;
          const latest = entries[entries.length - 1];
          const borderHeight =
            latest?.borderBoxSize?.[0]?.blockSize ?? node.getBoundingClientRect().height;
          if (borderHeight > 0) {
            queueRowMeasurement(turnId, borderHeight);
          }
        },
        { flush: "none" },
      );
      rowObservers.set(turnId, { node, stop });
    },

    measureTurnNow(turnId) {
      const node = rowElements.get(turnId);
      const index = turnIdToIndex.get(turnId);
      if (!node || !node.isConnected || index === undefined) return undefined;
      const height = node.getBoundingClientRect().height;
      if (!Number.isFinite(height) || height <= 0) return undefined;
      const scrollEl = config.getScrollElement();
      const liveBucket = scrollEl ? measureProseWidthBucket(scrollEl) : 0;
      if (liveBucket > 0) {
        widthBucket = liveBucket;
        heightCache.setActiveWidthBucket(config.owner, liveBucket);
      }
      const sig = config.signatures.get(turnId);
      if (sig && widthBucket && widthBucket > 0) {
        heightCache.setHeight(config.owner, widthBucket, turnId, height, sig);
      }
      virtualizer.resizeItem(index, height);
      syncMountedAndSpacers();
      return height;
    },

    measureScrollMargin,
    invalidateMeasurements,
    markCommitted(key) {
      committedSnapshotKey = key;
      return applySpacersImperatively();
    },
    applySpacersImperatively,

    getMountedTurnIds() {
      return snapshot.items
        .map((item) => config.turnIds[item.index] ?? "")
        .filter((id): id is string => id.length > 0);
    },
  };
}

/**
 * React 封装：将无头虚拟化控制器生命周期绑定到 useLayoutEffect，
 * 并通过 useSyncExternalStore 仅在挂载轮次集合变化时触发父级重渲染（稳定窗口滚动 0 commit）。
 */
export function useConversationVirtualizer(params: {
  enabled: boolean;
  owner: string;
  turns: readonly Data[];
  turnIds: readonly string[];
  signatures: ReadonlyMap<string, string>;
  pinRegistry: TurnPinRegistry;
  mandatoryPinnedTurnIds: ReadonlySet<string>;
  container: RefObject<HTMLDivElement | null>;
  initialOffset?: number;
  overscan?: number;
  onRowsMeasured?: (changedIndices: readonly number[]) => void;
}) {
  const getScrollElement = useCallback(() => params.container.current, [params.container]);
  const controllerRef = useRef<ConversationVirtualizerController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createConversationVirtualizerController({
      enabled: params.enabled,
      owner: params.owner,
      turns: params.turns,
      turnIds: params.turnIds,
      signatures: params.signatures,
      pinRegistry: params.pinRegistry,
      mandatoryPinnedTurnIds: params.mandatoryPinnedTurnIds,
      getScrollElement,
      initialOffset: params.initialOffset,
      overscan: params.overscan,
      onRowsMeasured: params.onRowsMeasured,
    });
  }
  const controller = controllerRef.current;

  // 在读取 useSyncExternalStore 之前同步对齐已变化的 turns/turnIds/pins（不触发订阅回调），
  // 防止前置插页到达的当次渲染仍按旧下标切片把尾部轮次闪断一帧再重挂。
  controller.syncConfig(
    {
      enabled: params.enabled,
      owner: params.owner,
      turns: params.turns,
      turnIds: params.turnIds,
      signatures: params.signatures,
      pinRegistry: params.pinRegistry,
      mandatoryPinnedTurnIds: params.mandatoryPinnedTurnIds,
      getScrollElement,
      initialOffset: params.initialOffset,
      overscan: params.overscan,
      onRowsMeasured: params.onRowsMeasured,
    },
    { notify: false },
  );

  const mounted = useSyncExternalStore(
    controller.subscribeMounted,
    controller.getMountedSnapshot,
    controller.getMountedSnapshot,
  );

  // 每次挂载集合或输入提交后标记 DOM 已提交并同步对齐 top/bottom/gap 占位高度，防止此前命令式写入与 React Fiber 缓存的 style.height 脱节。
  useLayoutEffect(() => {
    controller.markCommitted(mounted.key);
  }, [controller, mounted.key, params.turnIds, params.owner, params.enabled]);

  useLayoutEffect(() => {
    if (!params.enabled) return;
    return controller.mount();
  }, [controller, params.enabled, params.owner]);

  // 确保卸载时清理任何残余观察器。
  useEffect(() => () => {}, []);

  return { controller, mounted };
}

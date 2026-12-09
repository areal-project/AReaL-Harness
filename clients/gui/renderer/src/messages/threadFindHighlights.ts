import { lastTurnAbove, navigateToReadingTarget, turnSections } from "../conversationReadingDom.js";
import type { Data } from "../services.js";
import type {
  DisclosureRevealStoreContract,
  LocateTurnResult,
  ResidentPageSnapshot,
  ThreadFindMatch,
  TranscriptScrollOptions,
  TurnPinSource,
  VirtualTranscriptHandle,
} from "./transcriptHandle.js";

/** 全局 CSS Custom Highlight 注册名（由 styles.css 的 ::highlight(...) 规则着色）。 */
export const FIND_HIGHLIGHT_NAME = "areal-find";
export const FIND_ACTIVE_HIGHLIGHT_NAME = "areal-find-active";

type ViewHighlightEntry = {
  all: Range[];
  active: Range | null;
};

const viewHighlights = new Map<string, ViewHighlightEntry>();

type HighlightRegistryLike = {
  set: (name: string, value: unknown) => void;
  delete: (name: string) => void;
};

type HighlightCtorLike = new (...ranges: Range[]) => unknown;

function getCssHighlights(): HighlightRegistryLike | null {
  const cssObj = (globalThis as { CSS?: { highlights?: HighlightRegistryLike } }).CSS;
  if (!cssObj?.highlights) return null;
  if (typeof (globalThis as { Highlight?: unknown }).Highlight !== "function") return null;
  return cssObj.highlights;
}

function createHighlight(ranges: readonly Range[]): unknown {
  const Ctor = (globalThis as unknown as { Highlight: HighlightCtorLike }).Highlight;
  return new Ctor(...ranges);
}

function isRangeLive(range: Range): boolean {
  try {
    return range.startContainer.isConnected && range.endContainer.isConnected;
  } catch {
    return false;
  }
}

function syncCssHighlights(): void {
  const registry = getCssHighlights();
  if (!registry) return;

  const allRanges: Range[] = [];
  const activeRanges: Range[] = [];

  for (const entry of viewHighlights.values()) {
    for (const range of entry.all) {
      if (isRangeLive(range)) allRanges.push(range);
    }
    if (entry.active && isRangeLive(entry.active)) {
      activeRanges.push(entry.active);
    }
  }

  if (allRanges.length > 0) {
    registry.set(FIND_HIGHLIGHT_NAME, createHighlight(allRanges));
  } else {
    registry.delete(FIND_HIGHLIGHT_NAME);
  }

  if (activeRanges.length > 0) {
    registry.set(FIND_ACTIVE_HIGHLIGHT_NAME, createHighlight(activeRanges));
  } else {
    registry.delete(FIND_ACTIVE_HIGHLIGHT_NAME);
  }
}

function escapeSelector(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/["\\]/g, "\\$&");
}

function isSkippedTextAncestor(node: Text): boolean {
  let parent = node.parentElement;
  while (parent) {
    const tag = parent.tagName;
    if (tag === "SCRIPT" || tag === "STYLE" || tag === "TEMPLATE" || tag === "NOSCRIPT") {
      return true;
    }
    if (parent.hidden || parent.getAttribute("aria-hidden") === "true") {
      return true;
    }
    parent = parent.parentElement;
  }
  return false;
}

/** 根据查找命中项定位当前已挂载 DOM 中的目标容器（同时支持 [data-side-item-id] 与 [data-question-answer]）。 */
export function resolveFindMatchElement(
  container: ParentNode | null | undefined,
  match: Pick<ThreadFindMatch, "turnId" | "itemId" | "targetKind">,
): HTMLElement | null {
  if (!container) return null;
  const turnSelector = `section[data-turn-id="${escapeSelector(match.turnId)}"], [data-turn-id="${escapeSelector(match.turnId)}"]`;
  const section = container.querySelector<HTMLElement>(turnSelector);
  if (!section) return null;

  if (!match.itemId) return section;
  const escapedItemId = escapeSelector(match.itemId);

  if (match.targetKind === "question-answer") {
    return (
      section.querySelector<HTMLElement>(`[data-question-answer="${escapedItemId}"]`) ?? section
    );
  }

  return (
    section.querySelector<HTMLElement>(`[data-side-item-id="${escapedItemId}"]`) ??
    section.querySelector<HTMLElement>(`[data-question-answer="${escapedItemId}"]`) ??
    section.querySelector<HTMLElement>(`[data-tool-id="${escapedItemId}"]`) ??
    section
  );
}

type TextSegment = {
  readonly node: Text;
  readonly start: number;
  readonly end: number;
};

function collectTextSegments(root: HTMLElement): { text: string; segments: TextSegment[] } {
  const doc = root.ownerDocument ?? document;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const segments: TextSegment[] = [];
  const chunks: string[] = [];
  let cursor = 0;

  let current = walker.nextNode();
  while (current) {
    const textNode = current as Text;
    const value = textNode.nodeValue ?? "";
    if (value.length > 0 && !isSkippedTextAncestor(textNode)) {
      const start = cursor;
      const end = start + value.length;
      segments.push({ node: textNode, start, end });
      chunks.push(value);
      cursor = end;
    }
    current = walker.nextNode();
  }

  return { text: chunks.join(""), segments };
}

function buildRangeFromOffsets(
  doc: Document,
  segments: readonly TextSegment[],
  startOffset: number,
  endOffset: number,
): Range | null {
  if (segments.length === 0 || endOffset <= startOffset) return null;
  let startNode: Text | undefined;
  let startLocal = 0;
  let endNode: Text | undefined;
  let endLocal = 0;

  for (const segment of segments) {
    if (!startNode && startOffset >= segment.start && startOffset < segment.end) {
      startNode = segment.node;
      startLocal = startOffset - segment.start;
    }
    if (endOffset > segment.start && endOffset <= segment.end) {
      endNode = segment.node;
      endLocal = endOffset - segment.start;
      break;
    }
  }

  if (!startNode || !endNode) return null;
  const range = doc.createRange();
  range.setStart(startNode, startLocal);
  range.setEnd(endNode, endLocal);
  return range;
}

/**
 * 零 DOM 变更地为单条查找命中构建浏览器原生 Range（支持跨内联元素与同块重复出现）。
 * 若目标轮次因虚拟化未挂载或目标折叠区尚未展开，则返回 null。
 */
export function resolveFindMatchRange(
  container: ParentNode | null | undefined,
  match: ThreadFindMatch,
): Range | null {
  const target = resolveFindMatchElement(container, match);
  if (!target) return null;
  const doc = target.ownerDocument ?? document;
  const { text, segments } = collectTextSegments(target);
  if (!text || segments.length === 0) return null;

  const needle = match.matchedText.toLowerCase();
  if (!needle) return null;
  const haystack = text.toLowerCase();

  let searchFrom = 0;
  let seen = 0;
  let fallbackPos = -1;
  while (searchFrom <= haystack.length - needle.length) {
    const pos = haystack.indexOf(needle, searchFrom);
    if (pos < 0) break;
    if (fallbackPos < 0) fallbackPos = pos;
    if (seen === match.occurrenceIndex) {
      return buildRangeFromOffsets(doc, segments, pos, pos + needle.length);
    }
    seen += 1;
    searchFrom = pos + needle.length;
  }

  // 当换行或折叠空格与原始投影存在轻微空白差异时，回退到首个可用命中位置。
  if (fallbackPos >= 0) {
    return buildRangeFromOffsets(doc, segments, fallbackPos, fallbackPos + needle.length);
  }
  return null;
}

export type HighlightApplySummary = {
  readonly paintedCount: number;
  readonly activePainted: boolean;
  readonly activeRange: Range | null;
};

/**
 * 按 viewId 隔离更新并绘制 CSS Custom Highlights（`areal-find` / `areal-find-active`），
 * 并发多视图（主会话 + 侧边会话等）互不覆盖彼此的高亮范围。
 */
export function applyThreadFindHighlights(
  viewId: string,
  container: ParentNode | null | undefined,
  matches: readonly ThreadFindMatch[],
  activeMatch?: ThreadFindMatch | null,
): HighlightApplySummary {
  if (!container || matches.length === 0) {
    viewHighlights.delete(viewId);
    syncCssHighlights();
    return { paintedCount: 0, activePainted: false, activeRange: null };
  }

  const all: Range[] = [];
  let activeRange: Range | null = null;
  const activeId = activeMatch?.id;

  for (const match of matches) {
    const range = resolveFindMatchRange(container, match);
    if (!range) continue;
    all.push(range);
    if (activeId && match.id === activeId) {
      activeRange = range;
    }
  }

  if (all.length === 0) {
    viewHighlights.delete(viewId);
  } else {
    viewHighlights.set(viewId, { all, active: activeRange });
  }
  syncCssHighlights();

  return {
    paintedCount: all.length,
    activePainted: activeRange !== null,
    activeRange,
  };
}

/** 仅清理指定 viewId 的查找高亮，保留其他并发视图的高亮状态。 */
export function clearThreadFindHighlights(viewId: string): void {
  if (!viewHighlights.delete(viewId)) return;
  syncCssHighlights();
}

/** 仅供诊断与测试读取指定 viewId 当前持有的高亮计数。 */
export function getViewHighlightStats(viewId: string): {
  readonly allCount: number;
  readonly hasActive: boolean;
} {
  const entry = viewHighlights.get(viewId);
  return {
    allCount: entry?.all.length ?? 0,
    hasActive: entry?.active != null,
  };
}

/** 仅供测试重置全部视图的高亮表。 */
export function resetAllThreadFindHighlights(): void {
  viewHighlights.clear();
  syncCssHighlights();
}

// --- 跨面板会话句柄注册表与 DOM 回退适配器 ---

export type TranscriptHandleScope = "main" | "side";

export type TranscriptHandleKey = {
  readonly projectId: string;
  readonly threadId: string;
  readonly scope?: TranscriptHandleScope;
};

function makeHandleRegistryKey(key: TranscriptHandleKey): string {
  return `${key.scope ?? "main"}\u0000${key.projectId}\u0000${key.threadId}`;
}

const transcriptHandles = new Map<string, VirtualTranscriptHandle>();

/** 注册指定 (scope, projectId, threadId) 的会话句柄，返回自动校验身份的注销函数。 */
export function registerTranscriptHandle(
  key: TranscriptHandleKey,
  handle: VirtualTranscriptHandle,
): () => void {
  const registryKey = makeHandleRegistryKey(key);
  transcriptHandles.set(registryKey, handle);
  return () => {
    if (transcriptHandles.get(registryKey) === handle) {
      transcriptHandles.delete(registryKey);
    }
  };
}

/** 读取指定来源或子会话的虚拟转录句柄。 */
export function getTranscriptHandle(key: TranscriptHandleKey): VirtualTranscriptHandle | undefined {
  return transcriptHandles.get(makeHandleRegistryKey(key));
}

function expandCollapsedDomAncestors(
  container: HTMLElement,
  turnId: string,
  itemId?: string,
): boolean {
  const section = container.querySelector<HTMLElement>(
    `section[data-turn-id="${escapeSelector(turnId)}"]`,
  );
  if (!section) return false;

  let expandedAny = false;
  // 若目标条目尚未挂出或处于折叠进度组内，先尝试展开对应轮次中折叠的进度区按钮。
  const targetExists = itemId
    ? Boolean(
        section.querySelector(
          `[data-side-item-id="${escapeSelector(itemId)}"], [data-question-answer="${escapeSelector(itemId)}"], [data-tool-id="${escapeSelector(itemId)}"]`,
        ),
      )
    : true;

  if (!targetExists) {
    for (const button of section.querySelectorAll<HTMLButtonElement>(
      '.turn-progress button[aria-expanded="false"], .turn-execution button[aria-expanded="false"]',
    )) {
      button.click();
      expandedAny = true;
    }
  }

  if (itemId) {
    const target = section.querySelector<HTMLElement>(
      `[data-side-item-id="${escapeSelector(itemId)}"], [data-question-answer="${escapeSelector(itemId)}"], [data-tool-id="${escapeSelector(itemId)}"]`,
    );
    if (target) {
      let current: HTMLElement | null = target;
      while (current && current !== section) {
        if (current.tagName === "DETAILS" && !(current as HTMLDetailsElement).open) {
          (current as HTMLDetailsElement).open = true;
          expandedAny = true;
        }
        const toggle = current.querySelector<HTMLButtonElement>(
          ':scope > button[aria-expanded="false"], :scope > .turn-progress-heading button[aria-expanded="false"]',
        );
        if (toggle) {
          toggle.click();
          expandedAny = true;
        }
        current = current.parentElement;
      }
      const innerToggle = target.querySelector<HTMLButtonElement>(
        'button[aria-expanded="false"]:not([data-keep-collapsed="true"])',
      );
      if (innerToggle && target.querySelector("[data-tool-id]")) {
        innerToggle.click();
        expandedAny = true;
      }
    }
  }

  return expandedAny;
}

function nextAnimationFrame(): Promise<void> {
  if (typeof requestAnimationFrame === "function") {
    return new Promise((resolve) => requestAnimationFrame(() => resolve()));
  }
  return Promise.resolve();
}

export type DomFallbackTranscriptHandleOptions = {
  readonly viewId: string;
  readonly owner: string;
  readonly getContainer: () => HTMLElement | null;
  readonly getTurns: () => readonly Data[];
  readonly getRevealStore?: () => DisclosureRevealStoreContract | undefined;
  readonly isTurnEvicted?: (turnId: string) => boolean;
};

/**
 * 为尚未接入 Workstream B 虚拟化句柄或独立 DOM 视图提供兼容 VirtualTranscriptHandle 契约的适配器。
 * 保留 +72px 活跃判定、末轮贴底规则、intentEpoch 取消栅栏、反应式披露展开与缺失/驱逐返回态。
 */
export function createDomFallbackTranscriptHandle(
  options: DomFallbackTranscriptHandleOptions,
): VirtualTranscriptHandle {
  const pinnedBySource = new Map<TurnPinSource, Set<string>>();
  let latestIntentEpoch = 0;

  const isCancelled = (epoch: number, signal?: AbortSignal): boolean =>
    Boolean(signal?.aborted) || epoch < latestIntentEpoch;

  const resolveTurnPresence = (turnId: string): "resident" | "evicted" | "missing" => {
    const turns = options.getTurns();
    if (turns.some((turn) => turn?.id === turnId)) return "resident";
    if (options.isTurnEvicted?.(turnId)) return "evicted";
    return "missing";
  };

  const scrollElementIntoPosition = (
    container: HTMLElement,
    target: HTMLElement,
    scrollOptions?: TranscriptScrollOptions,
  ) => {
    const align = scrollOptions?.align ?? "center";
    const behavior: ScrollBehavior = scrollOptions?.behavior === "auto" ? "instant" : "smooth";
    if (align === "start" && typeof scrollOptions?.insetPx === "number") {
      const top =
        target.getBoundingClientRect().top -
        container.getBoundingClientRect().top +
        container.scrollTop -
        scrollOptions.insetPx;
      container.scrollTo({ top: Math.max(0, top), behavior });
      return;
    }
    const block: ScrollLogicalPosition =
      align === "start"
        ? "start"
        : align === "end"
          ? "end"
          : align === "auto"
            ? "nearest"
            : "center";
    navigateToReadingTarget(target, { block, behavior });
  };

  return {
    viewId: options.viewId,
    owner: options.owner,
    getActiveTurnId(insetPx = 72) {
      const container = options.getContainer();
      if (!container) return undefined;
      const sections = turnSections(container);
      if (sections.length === 0) return undefined;
      const atBottom =
        container.scrollHeight > container.clientHeight &&
        container.scrollHeight - container.clientHeight - container.scrollTop <= 2;
      if (atBottom) return sections.at(-1)?.dataset.turnId;
      const top = container.getBoundingClientRect().top + insetPx;
      const current = sections[lastTurnAbove(sections, top)] ?? sections[0];
      return current?.dataset.turnId;
    },
    getTotalHeight() {
      return options.getContainer()?.scrollHeight ?? 0;
    },
    setPinnedTurnIds(source, turnIds) {
      const next = new Set<string>();
      for (const id of turnIds) {
        if (id) next.add(id);
      }
      if (next.size === 0) pinnedBySource.delete(source);
      else pinnedBySource.set(source, next);
    },
    revealItemInTurn(turnId, itemId) {
      const version = options.getRevealStore?.()?.requestReveal(turnId, itemId) ?? 0;
      const container = options.getContainer();
      if (container) {
        expandCollapsedDomAncestors(container, turnId, itemId);
      }
      return version;
    },
    async scrollToTurn(turnId, scrollOptions): Promise<LocateTurnResult> {
      const epoch = scrollOptions?.intentEpoch ?? latestIntentEpoch + 1;
      if (epoch < latestIntentEpoch || scrollOptions?.signal?.aborted) {
        return "cancelled";
      }
      latestIntentEpoch = epoch;

      const presence = resolveTurnPresence(turnId);
      if (presence !== "resident") return presence;

      const container = options.getContainer();
      if (!container) return "missing";

      if (scrollOptions?.itemId) {
        options.getRevealStore?.()?.requestReveal(turnId, scrollOptions.itemId);
        const expanded = expandCollapsedDomAncestors(container, turnId, scrollOptions.itemId);
        if (expanded) {
          await nextAnimationFrame();
          if (isCancelled(epoch, scrollOptions.signal)) return "cancelled";
        }
      }

      const section = container.querySelector<HTMLElement>(
        `section[data-turn-id="${escapeSelector(turnId)}"], [data-turn-id="${escapeSelector(turnId)}"]`,
      );
      if (!section) return resolveTurnPresence(turnId) === "evicted" ? "evicted" : "missing";

      let target: HTMLElement = section;
      if (scrollOptions?.itemId) {
        const escapedItem = escapeSelector(scrollOptions.itemId);
        target =
          section.querySelector<HTMLElement>(`[data-side-item-id="${escapedItem}"]`) ??
          section.querySelector<HTMLElement>(`[data-question-answer="${escapedItem}"]`) ??
          section.querySelector<HTMLElement>(`[data-tool-id="${escapedItem}"]`) ??
          section;
      } else if (scrollOptions?.align === "start") {
        target = section.querySelector<HTMLElement>(".user-message") ?? section;
      }

      scrollElementIntoPosition(container, target, scrollOptions);
      return "located";
    },
    async scrollToFindMatch(match, scrollOptions): Promise<LocateTurnResult> {
      const epoch = scrollOptions?.intentEpoch ?? latestIntentEpoch + 1;
      if (epoch < latestIntentEpoch || scrollOptions?.signal?.aborted) {
        return "cancelled";
      }
      latestIntentEpoch = epoch;

      const presence = resolveTurnPresence(match.turnId);
      if (presence !== "resident") return presence;

      const container = options.getContainer();
      if (!container) return "missing";

      if (match.collapsedAncestorIds?.length || match.itemId) {
        options.getRevealStore?.()?.requestReveal(match.turnId, match.itemId);
        const expanded = expandCollapsedDomAncestors(container, match.turnId, match.itemId);
        if (expanded) {
          await nextAnimationFrame();
          if (isCancelled(epoch, scrollOptions?.signal)) return "cancelled";
        }
      }

      const target = resolveFindMatchElement(container, match);
      if (!target) return resolveTurnPresence(match.turnId) === "evicted" ? "evicted" : "missing";
      scrollElementIntoPosition(container, target, {
        align: "center",
        ...scrollOptions,
        itemId: match.itemId,
      });
      return "located";
    },
    getResidentPageSnapshot(): ResidentPageSnapshot {
      const container = options.getContainer();
      const mountedTurnIds = container
        ? turnSections(container)
            .map((section) => section.dataset.turnId ?? "")
            .filter(Boolean)
        : [];
      const pinned = new Set<string>();
      for (const set of pinnedBySource.values()) {
        for (const id of set) pinned.add(id);
      }
      return {
        owner: options.owner,
        viewId: options.viewId,
        residentTurnIds: options
          .getTurns()
          .map((turn) => String(turn?.id ?? ""))
          .filter(Boolean),
        mountedTurnIds,
        pinnedTurnIds: Array.from(pinned),
        totalHeightPx: container?.scrollHeight ?? 0,
      };
    },
  };
}

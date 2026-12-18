import * as readingDom from "../conversationReadingDom.js";

/** 连续拖拽宽度时的稳定窗口（毫秒）：期间始终锁定拖拽前首次捕获的原始锚点，杜绝逐帧重采累计漂移。 */
export const WIDTH_REFLOW_SETTLE_MS = 200;

/** 文本 Range 锚点：在普通文本节点内按字符偏移精确锁定单词。 */
export type TextRangeReadingAnchor = {
  readonly kind: "text-range";
  readonly turnId: string;
  readonly itemId?: string;
  readonly textNode: Text;
  readonly textOffset: number;
  readonly textNodeIndex?: number;
  readonly snippet: string;
  readonly viewportTop: number;
};

/** 块级回退锚点：覆盖 Shadow DOM 代码块、独立媒体（无 data-side-item-id）与图片等非普通文本命中。 */
export type BlockFallbackReadingAnchor = {
  readonly kind: "block-fallback";
  readonly turnId: string;
  readonly itemId?: string;
  readonly childElementIndex: number;
  readonly paragraph?: true;
  readonly element: HTMLElement;
  readonly viewportTop: number;
};

export type ReflowReadingAnchor = TextRangeReadingAnchor | BlockFallbackReadingAnchor;

export type ReflowAnchorDelta =
  | { readonly resolved: false; readonly deltaPx: 0 }
  | { readonly resolved: true; readonly deltaPx: number; readonly currentTop: number };

const INTERACTIVE_OR_MEDIA_SELECTOR =
  "button, input, textarea, select, summary, [contenteditable=''], [contenteditable='true'], [contenteditable='plaintext-only'], img, video, audio, svg, canvas, iframe";

function isRejectedTextTarget(node: Node, container: HTMLElement): node is Text {
  if (node.nodeType !== Node.TEXT_NODE) return false;
  if (!node.isConnected) return false;
  if (node.getRootNode() !== container.getRootNode()) return false;
  const text = node.textContent ?? "";
  if (!text.trim()) return false;
  const parent = node.parentElement;
  if (!parent || !container.contains(parent)) return false;
  if (parent.closest(INTERACTIVE_OR_MEDIA_SELECTOR)) return false;
  // 拒绝 Shadow DOM 宿主（如 @pierre/diffs 代码高亮容器）内部或重定向到宿主上的 caret 命中。
  let cursor: HTMLElement | null = parent;
  while (cursor && cursor !== container) {
    if (cursor.shadowRoot) return false;
    cursor = cursor.parentElement;
  }
  return true;
}

function caretNodeAtPoint(x: number, y: number): { node: Node; offset: number } | null {
  if (typeof document === "undefined") return null;
  const doc = document as Document & {
    caretPositionFromPoint?: (
      px: number,
      py: number,
    ) => { offsetNode: Node | null; offset: number } | null;
    caretRangeFromPoint?: (px: number, py: number) => Range | null;
  };
  if (typeof doc.caretPositionFromPoint === "function") {
    const pos = doc.caretPositionFromPoint(x, y);
    if (pos?.offsetNode) return { node: pos.offsetNode, offset: pos.offset };
  }
  if (typeof doc.caretRangeFromPoint === "function") {
    const range = doc.caretRangeFromPoint(x, y);
    if (range) return { node: range.startContainer, offset: range.startOffset };
  }
  return null;
}

function measureTextOffsetTop(
  textNode: Text,
  offset: number,
): { top: number; height: number } | null {
  if (typeof document === "undefined" || typeof document.createRange !== "function") return null;
  const text = textNode.data;
  if (!text.length) return null;
  const clampedStart = Math.max(0, Math.min(offset, text.length - 1));
  const range = document.createRange();
  range.setStart(textNode, clampedStart);
  range.setEnd(textNode, Math.min(text.length, clampedStart + 1));
  const rect = range.getBoundingClientRect();
  if (rect.height <= 0 && rect.width <= 0) return null;
  return { top: rect.top, height: rect.height };
}

function extractSnippet(text: string, offset: number): string {
  const clamped = Math.max(0, Math.min(offset, text.length));
  const start = Math.max(0, clamped - 8);
  const end = Math.min(text.length, clamped + 16);
  return text.slice(start, end);
}

function isHtmlElement(value: unknown): value is HTMLElement {
  if (!value || typeof value !== "object") return false;
  if (typeof HTMLElement !== "undefined") return value instanceof HTMLElement;
  return (value as { nodeType?: number }).nodeType === 1;
}

function captureBlockFallbackAnchor(
  container: HTMLElement,
  viewport: DOMRect,
): BlockFallbackReadingAnchor | undefined {
  const sections = readingDom.turnSections(container);
  if (!sections.length) return undefined;
  const firstVisibleIdx = readingDom.firstTurnBelow(sections, viewport.top);
  for (let i = firstVisibleIdx; i < sections.length; i += 1) {
    const section = sections[i]!;
    const sectionRect = section.getBoundingClientRect();
    if (sectionRect.top >= viewport.bottom) break;
    const turnId = section.dataset.turnId;
    if (!turnId) continue;

    // 优先选取可见子块（兼容带 data-side-item-id 的常规消息块与无 data-side-item-id 的独立代理媒体块）。
    const children = Array.from(section.children).filter(isHtmlElement);
    for (let childIdx = 0; childIdx < children.length; childIdx += 1) {
      const child = children[childIdx]!;
      const rect = child.getBoundingClientRect();
      if (rect.height <= 0 || rect.bottom <= viewport.top || rect.top >= viewport.bottom) continue;
      const sideItem = child.matches("[data-side-item-id]")
        ? child
        : child.querySelector<HTMLElement>("[data-side-item-id]");
      const target =
        sideItem &&
        sideItem.getBoundingClientRect().height > 0 &&
        sideItem.getBoundingClientRect().bottom > viewport.top &&
        sideItem.getBoundingClientRect().top < viewport.bottom
          ? sideItem
          : child;
      const targetRect = target.getBoundingClientRect();
      return {
        kind: "block-fallback",
        turnId,
        itemId: target.dataset.sideItemId || undefined,
        childElementIndex: childIdx,
        element: target,
        viewportTop: targetRect.top - viewport.top,
      };
    }

    if (sectionRect.height > 0) {
      return {
        kind: "block-fallback",
        turnId,
        childElementIndex: -1,
        element: section,
        viewportTop: sectionRect.top - viewport.top,
      };
    }
  }
  return undefined;
}

function captureCenteredStandaloneMediaAnchor(
  container: HTMLElement,
  viewport: DOMRect,
): BlockFallbackReadingAnchor | undefined {
  const centerY = viewport.top + viewport.height * 0.5;
  const mediaNodes = container.querySelectorAll<HTMLElement>(
    "section[data-turn-id] .assistant-media",
  );
  for (const media of mediaNodes) {
    if (media.closest("[data-side-item-id]")) continue;
    const rect = media.getBoundingClientRect();
    if (rect.height <= 0 || rect.top < viewport.top || rect.bottom > viewport.bottom) continue;
    const midY = (rect.top + rect.bottom) * 0.5;
    if (Math.abs(midY - centerY) > viewport.height * 0.25) continue;
    const section = media.closest<HTMLElement>("section[data-turn-id]");
    const turnId = section?.dataset.turnId;
    if (!section || !turnId) continue;
    const children = Array.from(section.children).filter(isHtmlElement);
    const childIdx = children.findIndex((child) => child === media || child.contains(media));
    return {
      kind: "block-fallback",
      turnId,
      childElementIndex: childIdx,
      element: media,
      viewportTop: rect.top - viewport.top,
    };
  }
  return undefined;
}

/**
 * 主动捕获阅读区内的单词级 Range 锚点；若视口居中聚焦于独立代理媒体块，或命中交互控件/媒体/Shadow DOM 宿主，
 * 自动回退到稳定的块级/轮次相对锚点（兼容无 data-side-item-id 的独立代理媒体）。
 */
export function captureReflowReadingAnchor(
  container: HTMLElement,
  options?: { probeY?: number },
): ReflowReadingAnchor | undefined {
  const viewport = container.getBoundingClientRect();
  if (viewport.height <= 0 || viewport.width <= 0) return undefined;

  if (options?.probeY === undefined) {
    const mediaAnchor = captureCenteredStandaloneMediaAnchor(container, viewport);
    if (mediaAnchor) return mediaAnchor;
  }

  const column = container.querySelector<HTMLElement>(":scope > .message-column") ?? container;
  const columnRect = column.getBoundingClientRect();
  const baseY =
    options?.probeY !== undefined
      ? viewport.top + options.probeY
      : viewport.top + Math.min(100, Math.max(24, viewport.height * 0.14));

  const yProbes = [
    baseY,
    viewport.top + viewport.height * 0.35,
    viewport.top + viewport.height * 0.5,
  ];
  // 优先探测阅读行中段（0.55 / 0.45），避免锁在最左端导致中后段词折行时出现整行偏移。
  const xProbes = [
    columnRect.left + columnRect.width * 0.55,
    columnRect.left + columnRect.width * 0.45,
    columnRect.left + columnRect.width * 0.25,
    columnRect.left + columnRect.width * 0.72,
  ];

  for (const py of yProbes) {
    if (py <= viewport.top || py >= viewport.bottom) continue;
    for (const px of xProbes) {
      if (px <= viewport.left || px >= viewport.right) continue;
      const caret = caretNodeAtPoint(px, py);
      if (!caret || !isRejectedTextTarget(caret.node, container)) continue;
      const parent = caret.node.parentElement;
      const section = parent?.closest<HTMLElement>("section[data-turn-id]");
      const turnId = section?.dataset.turnId;
      if (!section || !turnId || !container.contains(section)) continue;
      if (section.querySelector("[data-reading-pending]")) continue;
      const measured = measureTextOffsetTop(caret.node, caret.offset);
      if (!measured) continue;
      // 字形边界随字体变化。探测点距下一段不足一行时，用段首行的中心重测，
      // 避免锁到上一段尾行，或让浏览器把段间空白吸附到下一段的首字符。
      if (options?.probeY === undefined && py === baseY) {
        const paragraph = parent?.closest("p");
        const candidate =
          paragraph && paragraph.getBoundingClientRect().top > py
            ? paragraph
            : paragraph?.nextElementSibling;
        if (candidate?.matches("p")) {
          const top = candidate.getBoundingClientRect().top;
          const lineHeight = Number.parseFloat(getComputedStyle(candidate).lineHeight);
          if (
            top > py &&
            top - py <= lineHeight &&
            (py < measured.top || py >= measured.top + measured.height - 2)
          ) {
            yProbes.splice(1, 0, top + lineHeight / 2);
            break;
          }
        }
      }
      if (measured.top + measured.height < viewport.top - 4 || measured.top > viewport.bottom + 4) {
        continue;
      }
      const itemEl = parent?.closest<HTMLElement>("[data-side-item-id]");
      const itemId = itemEl?.dataset.sideItemId;
      let textNodeIndex: number | undefined;
      if (typeof document !== "undefined" && typeof document.createTreeWalker === "function") {
        const scope = itemEl ?? section;
        const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
        let ordinal = 0;
        let cursor = walker.nextNode();
        while (cursor) {
          if (isRejectedTextTarget(cursor, container)) {
            if (cursor === caret.node) {
              textNodeIndex = ordinal;
              break;
            }
            ordinal += 1;
          }
          cursor = walker.nextNode();
        }
      }
      return {
        kind: "text-range",
        turnId,
        itemId: itemId || undefined,
        textNode: caret.node,
        textOffset: caret.offset,
        textNodeIndex,
        snippet: extractSnippet(caret.node.data, caret.offset),
        viewportTop: measured.top - viewport.top,
      };
    }
  }

  return captureBlockFallbackAnchor(container, viewport);
}

function findTurnSection(container: HTMLElement, turnId: string): HTMLElement | undefined {
  return readingDom.turnSections(container).find((section) => section.dataset.turnId === turnId);
}

function relocateTextNode(
  container: HTMLElement,
  anchor: TextRangeReadingAnchor,
  viewport: DOMRect,
): { node: Text; offset: number } | null {
  const section = findTurnSection(container, anchor.turnId);
  if (!section) return null;
  const scope = anchor.itemId
    ? ([...section.querySelectorAll<HTMLElement>("[data-side-item-id]")].find(
        (el) => el.dataset.sideItemId === anchor.itemId,
      ) ?? section)
    : section;
  if (
    !anchor.snippet ||
    typeof document === "undefined" ||
    typeof document.createTreeWalker !== "function"
  ) {
    return null;
  }
  const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
  let ordinal = 0;
  let bestCandidate: { node: Text; offset: number; distance: number } | null = null;
  let current = walker.nextNode();
  while (current) {
    if (isRejectedTextTarget(current, container)) {
      const idx = current.data.indexOf(anchor.snippet);
      if (idx >= 0) {
        const prefixLen = Math.min(8, anchor.textOffset);
        const offset = Math.min(current.data.length - 1, idx + prefixLen);
        // 优先匹配同序号文本节点，防止重复句式（如多段落相同文案）在主题切换重渲染后错跳回首段。
        if (anchor.textNodeIndex !== undefined && ordinal === anchor.textNodeIndex) {
          return { node: current, offset };
        }
        const measured = measureTextOffsetTop(current, offset);
        const distance = measured
          ? Math.abs(measured.top - viewport.top - anchor.viewportTop)
          : Number.POSITIVE_INFINITY;
        if (!bestCandidate || distance < bestCandidate.distance) {
          bestCandidate = { node: current, offset, distance };
        }
      }
      ordinal += 1;
    }
    current = walker.nextNode();
  }
  return bestCandidate ? { node: bestCandidate.node, offset: bestCandidate.offset } : null;
}

/** 计算宽度重排后当前锚点相对捕获位置的视口位移 Δpx（正值表示内容下移，需要增大 scrollTop）。 */
export function resolveReflowAnchorDelta(
  container: HTMLElement,
  anchor: ReflowReadingAnchor,
  allowRelocation = true,
): ReflowAnchorDelta {
  const viewport = container.getBoundingClientRect();
  if (viewport.height <= 0) return { resolved: false, deltaPx: 0 };

  if (anchor.kind === "text-range") {
    let targetNode: Text | null = null;
    let targetOffset = anchor.textOffset;

    if (anchor.textNode.isConnected && container.contains(anchor.textNode)) {
      const enclosingTurnId =
        anchor.textNode.parentElement?.closest<HTMLElement>("section[data-turn-id]")?.dataset
          .turnId;
      const enclosingItemId =
        anchor.textNode.parentElement?.closest<HTMLElement>("[data-side-item-id]")?.dataset
          .sideItemId;
      const matchesIdentity =
        enclosingTurnId === anchor.turnId && (!anchor.itemId || enclosingItemId === anchor.itemId);
      const matchesSnippet =
        !anchor.snippet ||
        extractSnippet(anchor.textNode.data, anchor.textOffset) === anchor.snippet;
      if (matchesIdentity && matchesSnippet && isRejectedTextTarget(anchor.textNode, container)) {
        targetNode = anchor.textNode;
      }
    }

    if (!targetNode && allowRelocation) {
      const relocated = relocateTextNode(container, anchor, viewport);
      if (relocated) {
        targetNode = relocated.node;
        targetOffset = relocated.offset;
      }
    }

    if (!targetNode) return { resolved: false, deltaPx: 0 };
    const measured = measureTextOffsetTop(targetNode, targetOffset);
    if (!measured) return { resolved: false, deltaPx: 0 };
    const currentTop = measured.top - viewport.top;
    return {
      resolved: true,
      deltaPx: currentTop - anchor.viewportTop,
      currentTop,
    };
  }

  let targetElement: HTMLElement | undefined;
  if (anchor.element.isConnected && container.contains(anchor.element)) {
    const enclosingTurnId = anchor.element.matches("section[data-turn-id]")
      ? anchor.element.dataset.turnId
      : anchor.element.closest<HTMLElement>("section[data-turn-id]")?.dataset.turnId;
    if (enclosingTurnId === anchor.turnId) {
      targetElement = anchor.element;
    }
  }
  if (!targetElement && anchor.paragraph) return { resolved: false, deltaPx: 0 };
  if (!targetElement) {
    const section = findTurnSection(container, anchor.turnId);
    if (section) {
      if (anchor.itemId) {
        targetElement = [...section.querySelectorAll<HTMLElement>("[data-side-item-id]")].find(
          (el) => el.dataset.sideItemId === anchor.itemId,
        );
      }
      if (!targetElement && anchor.childElementIndex >= 0) {
        const candidate = section.children[anchor.childElementIndex];
        if (isHtmlElement(candidate)) targetElement = candidate;
      }
      if (!targetElement) targetElement = section;
    }
  }
  if (!targetElement) return { resolved: false, deltaPx: 0 };
  const rect = targetElement.getBoundingClientRect();
  if (rect.height <= 0) return { resolved: false, deltaPx: 0 };
  const currentTop = rect.top - viewport.top;
  return {
    resolved: true,
    deltaPx: currentTop - anchor.viewportTop,
    currentTop,
  };
}

/** 读取 `.message-column` 实际像素内容盒宽度（不经 4px 桶量化，因为桶内折行也会改变词位）。 */
export function measureExactProseWidthPx(container: HTMLElement): number {
  const column = container.querySelector<HTMLElement>(":scope > .message-column");
  if (!column) return container.clientWidth;
  const style = getComputedStyle(column);
  const paddingLeft = parseFloat(style.paddingLeft) || 0;
  const paddingRight = parseFloat(style.paddingRight) || 0;
  const width = column.getBoundingClientRect().width - paddingLeft - paddingRight;
  return Number.isFinite(width) && width > 0 ? width : container.clientWidth;
}

// 整窗缩放会同时改变多段的行数。用当前连续正文中完整可见的
// 中间段落作块锚点。只遍历相邻可见段落，单段长文仍由原有词锚点负责。
function visibleParagraphAnchor(
  container: HTMLElement,
  anchor?: ReflowReadingAnchor,
): BlockFallbackReadingAnchor | undefined {
  if (anchor?.kind !== "text-range") return;
  const current = anchor.textNode.parentElement?.closest("p");
  if (!current || !current.closest(".conversation-markdown")) return;
  const viewport = container.getBoundingClientRect();
  let first = current;
  while (
    first.previousElementSibling instanceof HTMLParagraphElement &&
    first.previousElementSibling.getBoundingClientRect().bottom > viewport.top
  ) {
    first = first.previousElementSibling;
  }
  const visible: HTMLParagraphElement[] = [];
  for (
    let node: Element | null = first;
    node instanceof HTMLParagraphElement;
    node = node.nextElementSibling
  ) {
    const rect = node.getBoundingClientRect();
    if (rect.bottom > viewport.bottom) break;
    if (rect.top >= viewport.top && rect.height > 0) visible.push(node);
  }
  if (visible.length < 2) return;
  const element = visible[Math.floor(visible.length / 2)];
  return {
    kind: "block-fallback",
    turnId: anchor.turnId,
    itemId: anchor.itemId,
    childElementIndex: -1,
    element,
    paragraph: true,
    viewportTop: element.getBoundingClientRect().top - viewport.top,
  };
}

export type WidthReflowController = {
  /** 在 holding 稳定态下主动捕获首锚点；若正在连续拖拽窗口期内则保持原锚点不重采。 */
  captureProactive: (container: HTMLElement) => ReflowReadingAnchor | undefined;
  /** 观察精确像素内容盒宽度变化；返回当前是否处于需要由本控制器仲裁的宽度重排窗口。 */
  observeWidth: (container: HTMLElement, proseWidthPx: number) => boolean;
  /** 执行同步校正并安排单次下一帧精对齐（收到新用户意图时立即取消）。 */
  reconcile: (
    container: HTMLElement,
    writeScrollTop: (nextTop: number) => void,
    options?: { isCancelled?: () => boolean },
  ) => boolean;
  /** 当前是否处于连续宽度拖拽重排激活窗口（用于单一几何事务互斥仲裁）。 */
  isActive: () => boolean;
  /** 读取当前已锁定的重排锚点（用于诊断与测试）。 */
  getAnchor: () => ReflowReadingAnchor | undefined;
  /** 取消挂起精对齐并重置活跃拖拽态（用户滚动、意图切换或 owner 换代时调用）。 */
  cancel: (options?: { clearAnchor?: boolean }) => void;
  /** 销毁所有 rAF 句柄。 */
  dispose: () => void;
};

/**
 * 宽度重排锚定控制器：
 * - 不以宽度桶门控，检测任意 >0.5px 精确内容盒宽变动；
 * - 在整个连续拖拽脉冲（200ms 稳定窗口，基于 rAF + performance.now）内始终钉住拖拽前捕获的原单词；
 * - 严格在单一几何事务内运行，下一帧精对齐对新用户意图立即可取消。
 */
export function createWidthReflowController(options?: {
  settleMs?: number;
  now?: () => number;
  requestFrame?: (cb: FrameRequestCallback) => number;
  cancelFrame?: (id: number) => void;
}): WidthReflowController {
  const settleMs = options?.settleMs ?? WIDTH_REFLOW_SETTLE_MS;
  const now = options?.now ?? (() => performance.now());
  const requestFrame =
    options?.requestFrame ??
    ((cb: FrameRequestCallback) =>
      typeof requestAnimationFrame === "function" ? requestAnimationFrame(cb) : 0);
  const cancelFrame =
    options?.cancelFrame ??
    ((id: number) => {
      if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(id);
    });

  let lastWidthPx: number | undefined;
  let activeAnchor: ReflowReadingAnchor | undefined;
  let paragraph: BlockFallbackReadingAnchor | undefined;
  let panelReflow = false;
  let lastWindowWidth: number | undefined;
  let lastWindowHeight: number | undefined;
  const capture = (container: HTMLElement) => {
    // 面板反向收合时，同一横坐标已落到别的字。原字仍在原阅读行时沿用它，
    // 用户滚动、内容变化或视口移动后再按新位置捕获。
    const view = container.ownerDocument?.defaultView;
    if (
      panelReflow &&
      activeAnchor?.kind === "text-range" &&
      lastWindowHeight === view?.innerHeight &&
      lastWindowWidth === view?.innerWidth
    ) {
      const delta = resolveReflowAnchorDelta(container, activeAnchor, false);
      if (delta.resolved && Math.abs(delta.deltaPx) <= 0.5) {
        paragraph = visibleParagraphAnchor(container, activeAnchor);
        return;
      }
    }
    panelReflow = false;
    activeAnchor = captureReflowReadingAnchor(container);
    paragraph = visibleParagraphAnchor(container, activeAnchor);
    lastWindowHeight = view?.innerHeight;
    lastWindowWidth = view?.innerWidth;
  };
  let burstActive = false;
  let lastResizeAt = 0;
  let settleRafId: number | undefined;
  let fineAlignRafId: number | undefined;
  let activeContainer: HTMLElement | undefined;

  const stopSettleWatch = () => {
    if (settleRafId !== undefined) {
      cancelFrame(settleRafId);
      settleRafId = undefined;
    }
  };

  const stopFineAlign = () => {
    if (fineAlignRafId !== undefined) {
      cancelFrame(fineAlignRafId);
      fineAlignRafId = undefined;
    }
  };

  const startSettleWatch = () => {
    stopSettleWatch();
    const tick = () => {
      settleRafId = undefined;
      if (!burstActive) return;
      if (now() - lastResizeAt >= settleMs) {
        burstActive = false;
        if (activeContainer?.isConnected) {
          capture(activeContainer);
        }
        return;
      }
      settleRafId = requestFrame(tick);
    };
    settleRafId = requestFrame(tick);
  };

  return {
    captureProactive(container) {
      activeContainer = container;
      if (burstActive && activeAnchor) return activeAnchor;
      const width = measureExactProseWidthPx(container);
      if (width > 0) lastWidthPx = width;
      capture(container);
      return activeAnchor;
    },

    observeWidth(container, proseWidthPx) {
      activeContainer = container;
      if (!Number.isFinite(proseWidthPx) || proseWidthPx <= 0) return burstActive;
      if (lastWidthPx === undefined) {
        lastWidthPx = proseWidthPx;
        return false;
      }
      if (Math.abs(proseWidthPx - lastWidthPx) <= 0.5) {
        return burstActive;
      }
      lastWidthPx = proseWidthPx;
      if (!burstActive) {
        // 拖拽开始前若尚未主动捕获，立刻兜底捕获；已捕获时坚决保留原锚点以防累计漂移。
        if (paragraph && lastWindowHeight !== container.ownerDocument?.defaultView?.innerHeight) {
          activeAnchor = paragraph;
        }
        if (!activeAnchor) {
          activeAnchor = captureReflowReadingAnchor(container);
        }
        // 减少动效和左侧栏不会标记动画。以外窗是否同步改变尺寸区分面板重排和拖窗。
        const view = container.ownerDocument?.defaultView;
        panelReflow =
          !!view && lastWindowWidth === view.innerWidth && lastWindowHeight === view.innerHeight;
        burstActive = true;
      }
      lastResizeAt = now();
      startSettleWatch();
      return true;
    },

    reconcile(container, writeScrollTop, reconcileOptions) {
      if (!burstActive || !activeAnchor) return false;
      const checkCancelled = reconcileOptions?.isCancelled;
      if (checkCancelled?.()) {
        stopFineAlign();
        return false;
      }
      const anchorSnapshot = activeAnchor;
      const resolved = resolveReflowAnchorDelta(container, anchorSnapshot);
      if (!resolved.resolved) return false;

      if (Math.abs(resolved.deltaPx) > 0.5) {
        writeScrollTop(Math.max(0, container.scrollTop + resolved.deltaPx));
      }

      // 安排单次下一帧精对齐以吸收异步字体/媒体/Flex 折行尾差；收到新用户意图立即取消。
      stopFineAlign();
      fineAlignRafId = requestFrame(() => {
        fineAlignRafId = undefined;
        if (!burstActive || activeAnchor !== anchorSnapshot) return;
        if (!container.isConnected || checkCancelled?.()) return;
        const followUp = resolveReflowAnchorDelta(container, anchorSnapshot);
        if (followUp.resolved && Math.abs(followUp.deltaPx) > 0.5) {
          writeScrollTop(Math.max(0, container.scrollTop + followUp.deltaPx));
        }
      });
      return true;
    },

    isActive() {
      return burstActive;
    },

    getAnchor() {
      return activeAnchor;
    },

    cancel(cancelOptions) {
      stopSettleWatch();
      stopFineAlign();
      panelReflow = false;
      burstActive = false;
      if (cancelOptions?.clearAnchor) {
        // 仅清除失效的旧词锚点，保留 lastWidthPx，确保下一次宽度拖拽首帧即可触发词级重排。
        activeAnchor = undefined;
        paragraph = undefined;
      }
    },

    dispose() {
      stopSettleWatch();
      stopFineAlign();
      panelReflow = false;
      burstActive = false;
      activeAnchor = undefined;
      lastWidthPx = undefined;
      paragraph = undefined;
      activeContainer = undefined;
    },
  };
}

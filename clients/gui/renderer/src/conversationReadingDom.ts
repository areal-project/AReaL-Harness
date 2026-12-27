import type { ReadingAnchor } from "./readingViews.js";
// 发送后、Core 受理前，阅读目标是本地待发消息；受理后换成同位置的真实用户消息。
export const pendingTurnTarget = "pending-turn-start";
/** 懒加载 Markdown 正文首次提交到 DOM 时冒泡通知阅读容器，在绘制前同步重算贴底/阅读锚点。 */
export const messageResponseSettled = "areal:message-response-settled";
/** 轮次导览条或会话内查找发起平滑滚动时，向阅读容器申请手势归属，避免流式增量中途打断动画。 */
export const readingSmoothNavigate = "areal:reading-smooth-navigate";
export type SmoothNavigateDetail = {
  top?: number;
  target?: HTMLElement;
  block?: ScrollLogicalPosition;
  behavior: ScrollBehavior;
};
export function navigateToReadingTarget(
  target: HTMLElement | undefined | null,
  options: { block?: ScrollLogicalPosition; behavior?: ScrollBehavior } = {},
) {
  if (!target) return;
  const behavior = options.behavior ?? "smooth";
  const block = options.block ?? "center";
  const detail: SmoothNavigateDetail = { target, block, behavior };
  const handled = !target.dispatchEvent(
    new CustomEvent<SmoothNavigateDetail>(readingSmoothNavigate, {
      bubbles: true,
      cancelable: true,
      detail,
    }),
  );
  if (!handled) target.scrollIntoView({ block, behavior });
}
/** 发送目标所在分区：待发消息或最新轮次；其他轮次不再是发送目标。 */
export function responseSection(element: HTMLElement, turnId?: string, latestTurnId?: string) {
  if (turnId === pendingTurnTarget)
    return (
      element.querySelector<HTMLElement>(":scope > .message-column > .pending-message") ?? undefined
    );
  if (!turnId || turnId !== latestTurnId) return undefined;
  return turnSections(element).findLast((section) => section.dataset.turnId === turnId);
}
// 回应区从阅读列内边距处开始；之前的操作行与轮次间距属于历史，不计入预留，
// 否则重排后会露出上一轮的文件卡。长回复自然占满，主动回看会释放预留。
export function responseTrackHeight(element: HTMLElement, section: HTMLElement) {
  const column = getComputedStyle(section.parentElement!);
  return Math.max(
    0,
    element.clientHeight - parseFloat(column.paddingTop) - parseFloat(column.paddingBottom),
  );
}
/**
 * 把发送目标的用户消息放到阅读区上沿。已受理轮次的回复写满阅读区时返回 "tail"：
 * 此后跟随最新内容（同 T3 Code），预留空间保留，过程收起后用户消息回到上沿。
 */
export function positionTurnStart(
  element: HTMLElement,
  turnId?: string,
  latestTurnId?: string,
  writeScrollTop?: (nextTop: number) => void,
) {
  const section = responseSection(element, turnId, latestTurnId);
  const user = section?.querySelector<HTMLElement>(".user-message");
  if (!section || !user) return "missing";
  const top = user.getBoundingClientRect().top;
  if (
    turnId !== pendingTurnTarget &&
    section.getBoundingClientRect().bottom - top > responseTrackHeight(element, section) + 1
  )
    return "tail";
  const inset = parseFloat(getComputedStyle(section.parentElement!).paddingTop);
  const delta = top - element.getBoundingClientRect().top - inset;
  if (Math.abs(delta) > 0.5) {
    const nextTop = element.scrollTop + delta;
    if (writeScrollTop) writeScrollTop(nextTop);
    else element.scrollTop = nextTop;
  }
  return "placed";
}
function readingBlocks(item: HTMLElement) {
  // 占位文本只按空行分段，不能用它的索引定位解析后的 Markdown 块。
  if (item.querySelector("[data-reading-pending]")) return [];
  const root = item.querySelector<HTMLElement>(".conversation-markdown");
  if (!root) return [];
  const children = [...root.children].filter(
    (element): element is HTMLElement => element instanceof HTMLElement,
  );
  // MarkdownSurface 渲染单层 Streamdown 根容器；穿透该容器以按真实 Markdown 块定位阅读锚点。
  const container =
    children.length === 1 && children[0].tagName === "DIV" && children[0].children.length > 0
      ? children[0]
      : root;
  return [...container.children].filter(
    (element): element is HTMLElement => element instanceof HTMLElement,
  );
}
/** 时间线的轮次分区，按文档顺序自上而下排列。 */
export function turnSections(element: HTMLElement) {
  return [
    ...element.querySelectorAll<HTMLElement>(":scope > .message-column > section[data-turn-id]"),
  ];
}
/** 第一个底边低于 y 的轮次下标；轮次纵向依次排列，可二分，滚动时不必逐条量位置。 */
export function firstTurnBelow(sections: readonly HTMLElement[], y: number) {
  let low = 0,
    high = sections.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sections[middle].getBoundingClientRect().bottom <= y) low = middle + 1;
    else high = middle;
  }
  return low;
}
/** 最后一个顶边不低于 y 的轮次下标；没有时为 -1。 */
export function lastTurnAbove(sections: readonly HTMLElement[], y: number) {
  let low = 0,
    high = sections.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sections[middle].getBoundingClientRect().top <= y) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}
function* visibleItems(element: HTMLElement, viewport: DOMRect) {
  const sections = turnSections(element);
  if (!sections.length) {
    yield* element.querySelectorAll<HTMLElement>("[data-side-item-id]");
    return;
  }
  // 视口上方的轮次整体不可见，从第一个与视口相交的轮次开始逐条检查。
  for (let index = firstTurnBelow(sections, viewport.top); index < sections.length; index++) {
    if (sections[index].getBoundingClientRect().top >= viewport.bottom) return;
    yield* sections[index].querySelectorAll<HTMLElement>("[data-side-item-id]");
  }
}
export function readingAnchor(element: HTMLElement): ReadingAnchor | undefined {
  const viewport = element.getBoundingClientRect();
  for (const item of visibleItems(element, viewport)) {
    const turnId = item.closest<HTMLElement>("[data-turn-id]")?.dataset.turnId;
    if (!turnId || !item.dataset.sideItemId) continue;
    const blocks = readingBlocks(item);
    const blockIndex = blocks.findIndex(
      (block) =>
        block.getBoundingClientRect().bottom > viewport.top &&
        block.getBoundingClientRect().top < viewport.bottom,
    );
    const block = blocks[blockIndex] ?? item;
    const box = block.getBoundingClientRect();
    if (box.bottom > viewport.top && box.top < viewport.bottom)
      return {
        turnId,
        itemId: item.dataset.sideItemId,
        blockIndex: blockIndex < 0 ? null : blockIndex,
        offset: box.top - viewport.top,
      };
  }
}
/** 读取已捕获阅读锚点当前在滚动视口中的实测顶部 Y 与高度；无法解析或惰性正文未就绪时返回 undefined。 */
export function measureReadingAnchorTop(
  element: HTMLElement,
  anchor: ReadingAnchor,
): { readonly top: number; readonly height: number } | undefined {
  const turn = [...element.querySelectorAll<HTMLElement>("[data-turn-id]")].find(
    (node) => node.dataset.turnId === anchor.turnId,
  );
  const item = [...(turn?.querySelectorAll<HTMLElement>("[data-side-item-id]") ?? [])].find(
    (node) => node.dataset.sideItemId === anchor.itemId,
  );
  if (!item) return undefined;
  if (anchor.blockIndex !== null && item.querySelector("[data-reading-pending]")) return undefined;
  const block = anchor.blockIndex === null ? item : readingBlocks(item)[anchor.blockIndex];
  if (!block) return undefined;
  const box = block.getBoundingClientRect();
  if (box.height <= 0 || element.clientHeight <= 0) return undefined;
  return {
    top: box.top - element.getBoundingClientRect().top,
    height: box.height,
  };
}

export function restoreReadingAnchor(
  element: HTMLElement,
  anchor: ReadingAnchor,
  writeScrollTop?: (nextTop: number) => void,
  { clampOffset = true } = {},
) {
  const turn = [...element.querySelectorAll<HTMLElement>("[data-turn-id]")].find(
    (turn) => turn.dataset.turnId === anchor.turnId,
  );
  const item = [...(turn?.querySelectorAll<HTMLElement>("[data-side-item-id]") ?? [])].find(
    (item) => item.dataset.sideItemId === anchor.itemId,
  );
  // 仅当锚点指向具体 Markdown 段落（blockIndex !== null）时等待惰性 Markdown 拆段完成；
  // 若锚点指向消息容器本身（blockIndex === null），容器位置已可确定，必须立刻补偿前置插页或高度变化。
  if (anchor.blockIndex !== null && item?.querySelector("[data-reading-pending]")) return "pending";
  const block =
    item && (anchor.blockIndex === null ? item : readingBlocks(item)[anchor.blockIndex]);
  if (!block) return false;
  const box = block.getBoundingClientRect();
  if (box.height <= 0 || element.clientHeight <= 0) return false;
  // 与 readingAnchor 的可见条件一致：底边只露出不足 1px 时仍保留原位，否则每次恢复都可能多滚 1px。
  // 仅当块收缩后按原偏移会完全不可见时才露出 1px，同帧用户滚动仍允许旧锚点离开视口。
  const offset = clampOffset && anchor.offset + box.height <= 0 ? 1 - box.height : anchor.offset;
  const delta = box.top - element.getBoundingClientRect().top - offset;
  // 忽略 <=0.5px 的亚像素误差，避免无实际位移时反复写 scrollTop 打断触控板惯性滚动或造成 ±1px 取整抖动。
  if (Math.abs(delta) > 0.5) {
    const nextTop = element.scrollTop + delta;
    if (writeScrollTop) writeScrollTop(nextTop);
    else element.scrollTop = nextTop;
  }
  return (
    Math.abs(block.getBoundingClientRect().top - element.getBoundingClientRect().top - offset) <= 1
  );
}

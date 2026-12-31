import { pixelRatio } from "nsh";
import { windowState } from "nsh/desktop";
import type { TextViewBlock, TextViewDocument, TextViewInline } from "nsh/base";

/** 物理像素漂移预算上限（px）。 */
export const ANCHOR_DRIFT_BUDGET_PX = 4;

/** 触底自动跟随判定阈值（逻辑 pt）。 */
export const BOTTOM_STICK_THRESHOLD_PT = 12;
const NATIVE_SETTLE_JITTER_PT = 2;

export type AnchorMetrics = {
  logicalPt: number;
  physicalPx: number;
  dpr: number;
  driftPt?: number;
  driftPx?: number;
  withinBudget?: boolean;
};

export type Anchor = {
  firstVisibleKey: string | null;
  offsetPt: number;
  atEnd: boolean;
  /** 行内 Markdown 块索引（从 0 计）。 */
  blockIndex?: number;
  /** 块内 UTF-16 字符偏移。 */
  charOffset?: number;
  /** 捕获锚点时目标块在 `charOffset` 之前的前缀文本，用于识别纯尾部追加。 */
  anchoredPrefix?: string;
  /** 捕获锚点时 `0..charOffset` 的估算行高和（逻辑 pt）。 */
  prefixLinesHeightPt?: number;
  /** 捕获锚点时该行的测量宽度（逻辑 pt）。 */
  rowWidthPt?: number;
  /** 捕获锚点时该行的测量高度（逻辑 pt）。 */
  rowHeightPt?: number;
  /** 捕获锚点时目标块之前的累计估算高度（逻辑 pt）。 */
  blockPrefixPt?: number;
  /** 捕获锚点时目标块自身的估算高度（逻辑 pt）。 */
  blockHeightPt?: number;
  /** 捕获锚点时的相对比例 [0, 1]。 */
  offsetRatio?: number;
  /** 逻辑 pt / 物理 px / DPR 采样指标。 */
  metrics?: AnchorMetrics;
};

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** 安全读取当前窗口或屏幕设备像素比（DPR），无头环境回落为 1。 */
export function currentDpr(): number {
  try {
    const winScale = windowState()?.scaleFactor;
    if (typeof winScale === "number" && Number.isFinite(winScale) && winScale > 0) {
      return winScale;
    }
  } catch {
    // 无窗口上下文时回落到全局 pixelRatio。
  }
  try {
    const ratio = pixelRatio();
    if (typeof ratio === "number" && Number.isFinite(ratio) && ratio > 0) {
      return ratio;
    }
  } catch {
    // 无头测试环境无屏幕比例。
  }
  return 1;
}

export function inlinePlainText(inlines: TextViewInline[] | undefined): string {
  if (!inlines?.length) return "";
  let out = "";
  for (const node of inlines) {
    switch (node.type) {
      case "text":
      case "keyboard":
        out += node.text;
        break;
      case "code":
        out += node.code;
        break;
      case "math":
        out += node.tex;
        break;
      case "break":
        out += "\n";
        break;
      case "image":
        out += node.alt ?? "";
        break;
      case "footnoteReference":
        out += `[${node.index}]`;
        break;
      case "strong":
      case "emphasis":
      case "strikethrough":
      case "underline":
      case "superscript":
      case "subscript":
      case "small":
      case "highlight":
      case "textStyle":
      case "link":
        out += inlinePlainText(node.content);
        break;
      case "custom":
        out += node.text ?? inlinePlainText(node.content);
        break;
    }
  }
  return out;
}

export function blockPlainText(block: TextViewBlock): string {
  switch (block.type) {
    case "paragraph":
    case "heading":
      return inlinePlainText(block.content);
    case "codeBlock":
      return block.code;
    case "math":
      return block.tex;
    case "rule":
      return "";
    case "blockquote":
      return block.children.map(blockPlainText).filter(Boolean).join("\n\n");
    case "list":
      return block.items
        .map((item) => item.children.map(blockPlainText).filter(Boolean).join("\n"))
        .join("\n");
    case "table": {
      const head = block.head.map((c) => inlinePlainText(c.content)).join("\t");
      const rows = (block.rows ?? []).map((row) =>
        row.map((c) => inlinePlainText(c.content)).join("\t"),
      );
      return [head, ...rows].filter(Boolean).join("\n");
    }
    case "details":
      return [inlinePlainText(block.summary), ...block.children.map(blockPlainText)]
        .filter(Boolean)
        .join("\n\n");
    case "custom":
      return (
        block.text ??
        (block.children
          ? block.children.map(blockPlainText).filter(Boolean).join("\n\n")
          : inlinePlainText(block.content))
      );
  }
}

export function plainTextOfDocument(doc: TextViewDocument): string {
  const parts = doc.blocks.map(blockPlainText).filter((text) => text.length > 0);
  if (doc.footnotes?.length) {
    for (const footnote of doc.footnotes) {
      const body = footnote.children.map(blockPlainText).filter(Boolean).join("\n\n");
      if (body) parts.push(body);
    }
  }
  return parts.join("\n\n");
}

type BlockMetricsSpec = {
  charsPerLine: number;
  lineHeightPt: number;
  padTopPt: number;
  padExtraPt: number;
  wrap: boolean;
};

function blockMetricsSpec(block: TextViewBlock | undefined, rowWidthPt: number): BlockMetricsSpec {
  const safeWidth = Number.isFinite(rowWidthPt) && rowWidthPt > 120 ? rowWidthPt : 640;
  if (block?.type === "codeBlock") {
    return {
      charsPerLine: Math.max(12, Math.floor((safeWidth - 48) / 7.5)),
      lineHeightPt: 19,
      padTopPt: 9,
      padExtraPt: 18,
      wrap: block.wrap !== false,
    };
  }
  if (block?.type === "heading") {
    return {
      charsPerLine: Math.max(10, Math.floor((safeWidth - 28) / 9.2)),
      lineHeightPt: 23,
      padTopPt: 2,
      padExtraPt: 4,
      wrap: true,
    };
  }
  if (block?.type === "table") {
    return {
      charsPerLine: Math.max(12, Math.floor((safeWidth - 28) / 7.8)),
      lineHeightPt: 26,
      padTopPt: 6,
      padExtraPt: 12,
      wrap: false,
    };
  }
  if (block?.type === "rule") {
    return { charsPerLine: 1, lineHeightPt: 12, padTopPt: 0, padExtraPt: 0, wrap: false };
  }
  return {
    charsPerLine: Math.max(12, Math.floor((safeWidth - 28) / 7.8)),
    lineHeightPt: 22,
    padTopPt: 0,
    padExtraPt: 0,
    wrap: true,
  };
}

/** 按物理换行与当前宽度折行计算 `0..charOffset` 的前缀高度（pt），完全不依赖 `charOffset` 之后的文本。 */
export function estimatePrefixHeightPt(
  block: TextViewBlock | undefined,
  text: string,
  charOffset: number,
  rowWidthPt = 640,
): number {
  const spec = blockMetricsSpec(block, rowWidthPt);
  const clamped = Math.min(text.length, Math.max(0, Math.floor(charOffset)));
  if (clamped === 0) return 0;
  const lines = text.split("\n");
  let consumed = 0;
  let heightPt = spec.padTopPt;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineEnd = consumed + line.length;
    if (clamped <= lineEnd) {
      const col = clamped - consumed;
      const wrappedBeforeCol = spec.wrap ? Math.floor(col / spec.charsPerLine) : 0;
      return round2(heightPt + wrappedBeforeCol * spec.lineHeightPt);
    }
    const visualLines = spec.wrap ? Math.max(1, Math.ceil(line.length / spec.charsPerLine)) : 1;
    heightPt += visualLines * spec.lineHeightPt;
    consumed = lineEnd + 1;
  }
  return round2(heightPt);
}

/** 由块内纵向逻辑偏移（pt）按逐行折行定位对应的 UTF-16 字符偏移。 */
function locateCharOffsetInBlock(
  block: TextViewBlock | undefined,
  text: string,
  inBlockPt: number,
  rowWidthPt = 640,
): number {
  const spec = blockMetricsSpec(block, rowWidthPt);
  if (inBlockPt <= spec.padTopPt || !text.length) return 0;
  const lines = text.split("\n");
  let consumed = 0;
  let cursorPt = spec.padTopPt;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const visualLines = spec.wrap ? Math.max(1, Math.ceil(line.length / spec.charsPerLine)) : 1;
    const lineHeight = visualLines * spec.lineHeightPt;
    if (cursorPt + lineHeight > inBlockPt) {
      const subRow = Math.max(0, Math.floor((inBlockPt - cursorPt) / spec.lineHeightPt));
      const col = spec.wrap ? Math.min(line.length, subRow * spec.charsPerLine) : 0;
      return consumed + col;
    }
    cursorPt += lineHeight;
    consumed += line.length + 1;
  }
  return text.length;
}

type BlockLayoutEstimate = {
  index: number;
  block?: TextViewBlock;
  text: string;
  textLength: number;
  topPt: number;
  heightPt: number;
};

/**
 * 结合实际容器宽度（逻辑 pt）按 Markdown 块类型估算每块绝对高度：
 * - 代码块开启 `wrap: true` 时按等宽字宽逐行统计折行高度；
 * - 仅改变下方块（如底部代码换行或流式追加）时，上方块的 `topPt` 与 `heightPt` 保持不变。
 */
export function estimateBlockLayouts(
  doc: TextViewDocument | undefined,
  plainText: string,
  rowWidthPt = 640,
): BlockLayoutEstimate[] {
  const blockGapPt = 8;
  if (!doc || !doc.blocks.length) {
    const spec = blockMetricsSpec(undefined, rowWidthPt);
    const wrapped = plainText
      .split("\n")
      .reduce((sum, line) => sum + Math.max(1, Math.ceil(line.length / spec.charsPerLine)), 0);
    return [
      {
        index: 0,
        text: plainText,
        textLength: plainText.length,
        topPt: 0,
        heightPt: Math.max(22, wrapped * spec.lineHeightPt),
      },
    ];
  }

  const layouts: BlockLayoutEstimate[] = [];
  let cursorPt = 0;
  for (let index = 0; index < doc.blocks.length; index++) {
    const block = doc.blocks[index];
    const text = blockPlainText(block);
    const spec = blockMetricsSpec(block, rowWidthPt);
    const lines = text.split("\n");
    let heightPt = spec.lineHeightPt;
    if (block.type === "rule") {
      heightPt = 12;
    } else if (block.type === "table") {
      heightPt = ((block.rows?.length ?? 0) + 1) * spec.lineHeightPt + spec.padExtraPt;
    } else {
      const wrapped = spec.wrap
        ? lines.reduce(
            (sum, line) => sum + Math.max(1, Math.ceil(line.length / spec.charsPerLine)),
            0,
          )
        : Math.max(1, lines.length);
      heightPt = Math.max(spec.lineHeightPt, wrapped * spec.lineHeightPt + spec.padExtraPt);
    }
    layouts.push({
      index,
      block,
      text,
      textLength: text.length,
      topPt: round2(cursorPt),
      heightPt: round2(heightPt),
    });
    cursorPt += heightPt + blockGapPt;
  }
  return layouts;
}

export function captureReadingAnchor(input: {
  firstVisibleKey: string | null;
  offsetPt: number;
  atEnd: boolean;
  doc?: TextViewDocument;
  plainText?: string;
  rowWidthPt?: number;
  rowHeightPt?: number;
  dpr?: number;
}): Anchor {
  const dpr = input.dpr && input.dpr > 0 ? input.dpr : currentDpr();
  const offsetPt = Number.isFinite(input.offsetPt) ? Math.max(0, input.offsetPt) : 0;
  const rowWidthPt =
    typeof input.rowWidthPt === "number" && Number.isFinite(input.rowWidthPt) && input.rowWidthPt > 0
      ? input.rowWidthPt
      : undefined;
  const rowHeightPt =
    typeof input.rowHeightPt === "number" && Number.isFinite(input.rowHeightPt) && input.rowHeightPt > 0
      ? input.rowHeightPt
      : undefined;
  const ratio = rowHeightPt ? Math.min(1, Math.max(0, offsetPt / rowHeightPt)) : 0;
  const layouts = estimateBlockLayouts(input.doc, input.plainText ?? "", rowWidthPt);

  let chosen = layouts[layouts.length - 1];
  for (const item of layouts) {
    if (offsetPt < item.topPt + item.heightPt + 8) {
      chosen = item;
      break;
    }
  }
  const inBlockPt = Math.max(0, offsetPt - chosen.topPt);
  const charOffset = locateCharOffsetInBlock(chosen.block, chosen.text, inBlockPt, rowWidthPt);
  const anchoredPrefix = chosen.text.slice(0, charOffset);
  const prefixLinesHeightPt = estimatePrefixHeightPt(
    chosen.block,
    chosen.text,
    charOffset,
    rowWidthPt,
  );

  return {
    firstVisibleKey: input.firstVisibleKey,
    offsetPt: round2(offsetPt),
    atEnd: input.atEnd,
    blockIndex: chosen.index,
    charOffset,
    anchoredPrefix,
    prefixLinesHeightPt,
    ...(rowWidthPt !== undefined ? { rowWidthPt: round2(rowWidthPt) } : {}),
    ...(rowHeightPt !== undefined ? { rowHeightPt: round2(rowHeightPt), offsetRatio: round2(ratio) } : {}),
    blockPrefixPt: chosen.topPt,
    blockHeightPt: chosen.heightPt,
    metrics: {
      logicalPt: round2(offsetPt),
      physicalPx: round2(offsetPt * dpr),
      dpr,
    },
  };
}

/**
 * 依据块级 + 前缀字符行高计算恢复目标逻辑偏移（pt）：
 * - 同宽纯尾部追加（新块文本以 `anchoredPrefix` 开头且上方块高度未变）时，上半部文字完全未动，严格保持原 `anchor.offsetPt`；
 * - 窗口缩放或上方块变化时，仅按 `0..charOffset` 前缀行高变化量 + 上方块前缀增量平移，不受块尾部不对称长行追加影响。
 */
export function resolveAnchorOffsetPt(
  anchor: Anchor,
  doc?: TextViewDocument,
  plainText = "",
  currentRowHeightPt?: number,
  currentRowWidthPt?: number,
): number {
  const baseOffset = Math.max(0, anchor.offsetPt);
  const effectiveWidth = currentRowWidthPt ?? anchor.rowWidthPt;
  const widthChanged =
    typeof currentRowWidthPt === "number" &&
    Number.isFinite(currentRowWidthPt) &&
    currentRowWidthPt > 0 &&
    typeof anchor.rowWidthPt === "number" &&
    Math.abs(currentRowWidthPt - anchor.rowWidthPt) > 0.5;
  const heightChanged =
    typeof currentRowHeightPt === "number" &&
    Number.isFinite(currentRowHeightPt) &&
    currentRowHeightPt > 0 &&
    typeof anchor.rowHeightPt === "number" &&
    Math.abs(currentRowHeightPt - anchor.rowHeightPt) > 0.5;

  if (!widthChanged && !heightChanged) {
    return baseOffset;
  }
  if (anchor.blockIndex === undefined || anchor.charOffset === undefined) {
    return baseOffset;
  }

  const nextLayouts = estimateBlockLayouts(doc, plainText, effectiveWidth);
  const clampedIndex = Math.min(nextLayouts.length - 1, Math.max(0, anchor.blockIndex));
  const target = nextLayouts[clampedIndex];
  const prevTopPt = anchor.blockPrefixPt ?? target.topPt;
  const precedingBlocksDelta = target.topPt - prevTopPt;

  // 同宽且目标块前缀完全不变（例如代码块或段落纯尾部流式追加），且上方块未变高 -> 严格保留原偏移（0px 漂移）。
  const prefixUnchanged =
    anchor.anchoredPrefix !== undefined && target.text.startsWith(anchor.anchoredPrefix);
  if (!widthChanged && prefixUnchanged && Math.abs(precedingBlocksDelta) <= 0.5) {
    return baseOffset;
  }

  // 仅依据 0..charOffset 的前缀行高变化量平移，完全不受 charOffset 之后不对称长行追加干扰。
  const nextPrefixHeightPt = estimatePrefixHeightPt(
    target.block,
    target.text,
    anchor.charOffset,
    effectiveWidth,
  );
  const prevPrefixHeightPt = anchor.prefixLinesHeightPt ?? nextPrefixHeightPt;
  const withinBlockDelta = nextPrefixHeightPt - prevPrefixHeightPt;
  const adjusted = baseOffset + precedingBlocksDelta + withinBlockDelta;
  const maxOffset =
    typeof currentRowHeightPt === "number" && currentRowHeightPt > 0
      ? currentRowHeightPt
      : Math.max(adjusted, baseOffset);
  return round2(Math.min(maxOffset, Math.max(0, adjusted)));
}

/** 记录锚点恢复后的逻辑 pt / 物理 px / DPR 偏差并核对 `<= 4px` 预算。 */
export function measureAnchorDrift(
  targetPt: number,
  actualPt: number,
  dpr = currentDpr(),
): AnchorMetrics {
  const safeDpr = dpr > 0 ? dpr : 1;
  const driftPt = Math.abs(actualPt - targetPt);
  const driftPx = driftPt * safeDpr;
  return {
    logicalPt: round2(actualPt),
    physicalPx: round2(actualPt * safeDpr),
    dpr: safeDpr,
    driftPt: round2(driftPt),
    driftPx: round2(driftPx),
    withinBudget: driftPx <= ANCHOR_DRIFT_BUDGET_PX,
  };
}

export type StampedAnchor = {
  anchor: Anchor;
  interactionGeneration: number;
};

/**
 * 贴底自动跟随与用户主动滚动让渡控制器：
 * - 在底部时跟随新流式内容自动贴底；
 * - 用户一旦手动拖拽或滚动，立即让渡控制权并递增交互代次，且令旧的已采样锚点立刻失效，
 *   防止流式更新在异步测量未完成时把陈旧锚点重新标代并把用户拉回旧位置。
 */
export class ReadingFollowController {
  private atEnd = true;
  private userHolding = false;
  private interactionSeq = 0;
  private lastOffsetY: number | undefined;
  private lastContentHeight = 0;
  private lastViewportHeight = 0;
  private lastDistanceFromEnd = 0;
  // Native height updates can precede the offset correction. Bound the total reversal,
  // even if more stream chunks request follow before the previous scroll settles.
  private pendingEndPeak?: number;
  private stableAnchor: StampedAnchor | null = null;

  isScrollable(): boolean {
    return this.lastContentHeight > this.lastViewportHeight + BOTTOM_STICK_THRESHOLD_PT;
  }

  expectScrollToEnd(): void {
    this.pendingEndPeak ??= this.lastOffsetY ?? 0;
  }

  cancelPendingEnd(): void {
    this.pendingEndPeak = undefined;
  }

  isAtEnd(): boolean {
    return this.atEnd;
  }

  isUserHolding(): boolean {
    return this.userHolding;
  }

  interactionGeneration(): number {
    return this.interactionSeq;
  }

  shouldAutoFollow(): boolean {
    return this.atEnd && !this.userHolding;
  }

  /** 读取仅在当前交互代次下仍然有效的稳定锚点；一旦用户开始拖动或滚动即返回 `null`。 */
  currentStableAnchor(): StampedAnchor | null {
    if (!this.stableAnchor) return null;
    if (this.stableAnchor.interactionGeneration !== this.interactionSeq) return null;
    return this.stableAnchor;
  }

  recordStableAnchor(anchor: Anchor, sampledGeneration: number): boolean {
    if (sampledGeneration !== this.interactionSeq) return false;
    this.stableAnchor = { anchor, interactionGeneration: sampledGeneration };
    return true;
  }

  invalidateStableAnchor(): void {
    this.stableAnchor = null;
  }

  jumpToBottomButton(scrollToEnd: () => void) {
    return {
      visible: !this.shouldAutoFollow() && this.isScrollable() &&
        this.lastDistanceFromEnd > BOTTOM_STICK_THRESHOLD_PT,
      onPress: () => {
        this.interactionSeq++;
        this.invalidateStableAnchor();
        this.setRestoredAtEnd(true);
        scrollToEnd();
      },
    };
  }

  setRestoredAtEnd(atEnd: boolean): void {
    this.cancelPendingEnd();
    this.atEnd = atEnd;
    this.userHolding = !atEnd;
  }

  onUserDragStart(): void {
    this.interactionSeq += 1;
    this.stableAnchor = null;
    // A drag before the first measurement must still cancel a pending restore.
    this.setRestoredAtEnd(this.lastOffsetY !== undefined && !this.isScrollable());
  }

  onScroll(event: {
    contentHeight: number;
    offsetY: number;
    viewportHeight: number;
    isProgrammatic: boolean;
  }): void {
    const distanceFromEnd = Math.max(0, event.contentHeight - event.offsetY - event.viewportHeight);
    const previousY = this.lastOffsetY;
    const grew = previousY !== undefined && event.contentHeight > this.lastContentHeight;
    const movedUp = previousY !== undefined && event.offsetY < previousY - (grew ? 0.5 : 0);
    this.lastOffsetY = event.offsetY;
    this.lastContentHeight = event.contentHeight;
    this.lastViewportHeight = event.viewportHeight;
    this.lastDistanceFromEnd = distanceFromEnd;
    if (!this.isScrollable()) {
      this.setRestoredAtEnd(true);
      return;
    }
    // Native layout can report the new height, the old offset, then several settle frames.
    const peak = this.pendingEndPeak;
    const settling = peak !== undefined && event.offsetY >= peak - NATIVE_SETTLE_JITTER_PT;
    if (this.shouldAutoFollow() && (peak === undefined ? grew && !movedUp : settling)) {
      this.pendingEndPeak = distanceFromEnd > 0.5
        ? Math.max(peak ?? event.offsetY, event.offsetY)
        : undefined;
      return;
    }
    this.cancelPendingEnd();
    if (!event.isProgrammatic) {
      const movedDown = previousY !== undefined && event.offsetY > previousY;
      if (previousY === undefined || Math.abs(event.offsetY - previousY) > 0.5 || movedUp) {
        this.interactionSeq += 1;
        this.stableAnchor = null;
      }
      if (distanceFromEnd <= 0.5) {
        // AppKit 弹性回滚或视口变高时 offset 会减小，但内容此刻已完全可见。
        this.setRestoredAtEnd(true);
      } else if (movedUp) {
        // 用户主动向上滚动优先让渡控制权，即使仍在 12pt 贴底阈值内也绝不重新激活自动跟随。
        this.atEnd = false;
        this.userHolding = true;
      } else if (distanceFromEnd <= BOTTOM_STICK_THRESHOLD_PT) {
        // 仅在向下返回贴底阈值（或初始未脱离底部）时恢复跟随，避免静止/近底上拖后被拉回底部。
        if (movedDown || (previousY === undefined && !this.userHolding)) {
          this.atEnd = true;
          this.userHolding = false;
        }
      } else {
        this.atEnd = false;
        this.userHolding = true;
      }
    } else if (distanceFromEnd <= BOTTOM_STICK_THRESHOLD_PT) {
      this.setRestoredAtEnd(true);
    }
  }
}

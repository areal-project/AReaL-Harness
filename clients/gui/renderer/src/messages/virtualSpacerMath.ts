/** 虚拟化器已挂载行的几何快照，start/end 为包含 scrollMargin 的虚拟坐标系像素值。 */
export type VirtualSpacerItem = {
  readonly index: number;
  readonly start: number;
  readonly end: number;
};

/** 两个非连续已挂载行之间的内部占位间隙。 */
export type InternalSpacerGap = {
  readonly afterIndex: number;
  readonly beforeIndex: number;
  readonly heightPx: number;
};

export type FlowSpacersInput = {
  readonly mountedItems: readonly VirtualSpacerItem[];
  readonly scrollMargin: number;
  readonly totalSize: number;
  readonly holdOffset?: number;
};

export type FlowSpacersResult = {
  readonly layoutTopSpacerPx: number;
  readonly layoutBottomSpacerPx: number;
  readonly internalGaps: readonly InternalSpacerGap[];
  readonly renderedTopSpacerPx: number;
  readonly firstMountedIndex: number | null;
  readonly lastMountedIndex: number | null;
};

/** 忽略亚像素噪声的残差位移阈值（CSS px）。 */
export const RESIDUAL_HOLD_EPSILON_PX = 0.5;

export type ResidualHoldFlushReason =
  | "not-holding"
  | "wheel-idle"
  | "row-0-pinned"
  | "first-run-changed"
  | "top-edge"
  | "top-spacer-exhausted"
  | "programmatic-interrupt";

export type ResidualHoldFallbackReason = "provenance-unproven" | "not-above-reading-point";

export type ResidualHoldInput = {
  /** 当前阅读状态是否为 holding。 */
  readonly holding: boolean;
  /** 当前是否处于滚轮/惯性滚动活跃窗口内。 */
  readonly wheelMomentumActive: boolean;
  /** 显式强制刷新（如编程跳转、恢复、End、宽度重排或折叠收拢）。 */
  readonly forceFlush?: boolean;
  /** owner 或 viewGeneration 是否相对激活 hold 时发生变化。 */
  readonly ownerOrGenerationChanged: boolean;
  /** 首个连续挂载区间的身份是否相对激活 hold 时发生变化。 */
  readonly firstRunChanged: boolean;
  /** 锚点与 shrink-clamp / 用户滚动归因是否已被明确证明；模糊时禁止入账 holdOffset。 */
  readonly provenanceProven: boolean;
  /** 高度变化是否严格发生在当前阅读点之上。 */
  readonly displacementAboveReadingPoint: boolean;
  /** 原锚点当前实测视口 Y（anchorBox.top - containerBox.top）。 */
  readonly currentAnchorTop: number;
  /** 原锚点预期视口 Y（anchor.offset - genuineUserScrollDelta）。 */
  readonly intendedAnchorTop: number;
  /** 首个已挂载行索引；列表为空时为 null。 */
  readonly firstMountedIndex: number | null;
  /** 未扣减 holdOffset 的布局顶部占位高度。 */
  readonly layoutTopSpacerPx: number;
  /** 当前已由顶部占位吸收的延迟位移偏移量。 */
  readonly holdOffset: number;
  /** 变更任何 spacer 样式前快照的原生 element.scrollTop。 */
  readonly preFlushNativeTop: number;
  /** 滚动容器可视高度 element.clientHeight。 */
  readonly clientHeight: number;
  /** 可选残差忽略阈值，默认 0.5px。 */
  readonly epsilonPx?: number;
};

export type ResidualHoldDecision =
  | { readonly action: "noop" }
  | {
      readonly action: "absorb";
      readonly residualDelta: number;
      readonly nextHoldOffset: number;
      readonly renderedTopSpacerPx: number;
      readonly logicalScrollOffset: number;
    }
  | {
      readonly action: "flush";
      readonly reason: ResidualHoldFlushReason;
      readonly targetNativeScrollTop: number;
      readonly restoredTopSpacerPx: number;
      readonly logicalScrollOffset: number;
    }
  | {
      readonly action: "fallback-reconcile";
      readonly reason: ResidualHoldFallbackReason;
      readonly mustFlushExistingHold: boolean;
      readonly flushTargetNativeScrollTop?: number;
      readonly restoredTopSpacerPx: number;
      readonly logicalScrollOffset: number;
    }
  | {
      readonly action: "cancel";
      readonly restoredTopSpacerPx: number;
      readonly logicalScrollOffset: number;
    };

/**
 * 基于 @tanstack/virtual-core 的公开坐标契约计算流式占位高度。
 * virtual-core 会将 scrollMargin 加到每个 item.start/item.end 上并从 totalSize 中扣除。
 */
export function computeFlowSpacers({
  mountedItems,
  scrollMargin,
  totalSize,
  holdOffset = 0,
}: FlowSpacersInput): FlowSpacersResult {
  if (mountedItems.length === 0) {
    return {
      layoutTopSpacerPx: 0,
      layoutBottomSpacerPx: 0,
      internalGaps: [],
      renderedTopSpacerPx: 0,
      firstMountedIndex: null,
      lastMountedIndex: null,
    };
  }

  const first = mountedItems[0]!;
  const last = mountedItems[mountedItems.length - 1]!;
  const layoutTopSpacerPx = Math.max(0, first.start - scrollMargin);
  const layoutBottomSpacerPx = Math.max(0, scrollMargin + totalSize - last.end);
  const internalGaps: InternalSpacerGap[] = [];

  for (let i = 0; i < mountedItems.length - 1; i += 1) {
    const prev = mountedItems[i]!;
    const next = mountedItems[i + 1]!;
    if (next.index > prev.index + 1) {
      internalGaps.push({
        afterIndex: prev.index,
        beforeIndex: next.index,
        heightPx: Math.max(0, next.start - prev.end),
      });
    }
  }

  const renderedTopSpacerPx = Math.max(0, layoutTopSpacerPx - holdOffset);

  return {
    layoutTopSpacerPx,
    layoutBottomSpacerPx,
    internalGaps,
    renderedTopSpacerPx,
    firstMountedIndex: first.index,
    lastMountedIndex: last.index,
  };
}

/** 将物理 nativeScrollTop 与顶部占位吸收的 holdOffset 映射回虚拟化器使用的逻辑滚动坐标。 */
export function toLogicalScrollOffset(nativeScrollTop: number, holdOffset: number): number {
  return nativeScrollTop + holdOffset;
}

function buildFlushDecision(
  reason: ResidualHoldFlushReason,
  preFlushNativeTop: number,
  holdOffset: number,
  pendingUnappliedResidual: number,
  restoredTopSpacerPx: number,
): Extract<ResidualHoldDecision, { readonly action: "flush" }> {
  const targetNativeScrollTop = Math.max(
    0,
    preFlushNativeTop + holdOffset + pendingUnappliedResidual,
  );
  return {
    action: "flush",
    reason,
    targetNativeScrollTop,
    restoredTopSpacerPx,
    logicalScrollOffset: targetNativeScrollTop,
  };
}

function buildFallbackDecision(
  reason: ResidualHoldFallbackReason,
  preFlushNativeTop: number,
  holdOffset: number,
  restoredTopSpacerPx: number,
): Extract<ResidualHoldDecision, { readonly action: "fallback-reconcile" }> {
  const mustFlushExistingHold = holdOffset !== 0;
  const flushTargetNativeScrollTop = mustFlushExistingHold
    ? Math.max(0, preFlushNativeTop + holdOffset)
    : undefined;
  return {
    action: "fallback-reconcile",
    reason,
    mustFlushExistingHold,
    flushTargetNativeScrollTop,
    restoredTopSpacerPx,
    logicalScrollOffset: flushTargetNativeScrollTop ?? preFlushNativeTop,
  };
}

/**
 * Round 3 残差锚点位移判定规则（严禁直接使用原始行高增量）：
 * 仅在锚点与 clamp 归因均被明确证明且满足全部安全前置条件时，才用顶部占位吸收 residualDelta；
 * 否则执行原子 flush（基于变更 spacer 前快照的 preFlushNativeTop）、回退常规锚点对账或取消归零。
 */
export function evaluateResidualHold(input: ResidualHoldInput): ResidualHoldDecision {
  const {
    holding,
    wheelMomentumActive,
    forceFlush = false,
    ownerOrGenerationChanged,
    firstRunChanged,
    provenanceProven,
    displacementAboveReadingPoint,
    currentAnchorTop,
    intendedAnchorTop,
    firstMountedIndex,
    layoutTopSpacerPx,
    holdOffset,
    preFlushNativeTop,
    clientHeight,
    epsilonPx = RESIDUAL_HOLD_EPSILON_PX,
  } = input;

  const restoredTopSpacerPx = Math.max(0, layoutTopSpacerPx);
  const hasExistingHold = holdOffset !== 0;

  // owner 或代际切换时直接清零 holdOffset，不触发任何 scrollTop 回写。
  if (ownerOrGenerationChanged) {
    return {
      action: "cancel",
      restoredTopSpacerPx,
      logicalScrollOffset: preFlushNativeTop,
    };
  }

  if (forceFlush) {
    if (!hasExistingHold) {
      return { action: "noop" };
    }
    return buildFlushDecision(
      "programmatic-interrupt",
      preFlushNativeTop,
      holdOffset,
      0,
      restoredTopSpacerPx,
    );
  }

  if (!holding) {
    if (!hasExistingHold) {
      return { action: "noop" };
    }
    return buildFlushDecision("not-holding", preFlushNativeTop, holdOffset, 0, restoredTopSpacerPx);
  }

  // 无法明确证明锚点归属或原生 clamp / 用户滚动归因时，禁止入账 holdOffset，回退常规锚点对账。
  if (!provenanceProven) {
    return buildFallbackDecision(
      "provenance-unproven",
      preFlushNativeTop,
      holdOffset,
      restoredTopSpacerPx,
    );
  }

  const residualDelta = currentAnchorTop - intendedAnchorTop;
  const hasResidual = Number.isFinite(residualDelta) && Math.abs(residualDelta) > epsilonPx;
  const pendingResidual = displacementAboveReadingPoint && hasResidual ? residualDelta : 0;

  if (!wheelMomentumActive) {
    if (!hasExistingHold && pendingResidual === 0) {
      return { action: "noop" };
    }
    return buildFlushDecision(
      "wheel-idle",
      preFlushNativeTop,
      holdOffset,
      pendingResidual,
      restoredTopSpacerPx,
    );
  }

  if (firstRunChanged) {
    if (!hasExistingHold && pendingResidual === 0) {
      return { action: "noop" };
    }
    return buildFlushDecision(
      "first-run-changed",
      preFlushNativeTop,
      holdOffset,
      pendingResidual,
      restoredTopSpacerPx,
    );
  }

  if (firstMountedIndex === null || firstMountedIndex <= 0) {
    if (!hasExistingHold && pendingResidual === 0) {
      return { action: "noop" };
    }
    return buildFlushDecision(
      "row-0-pinned",
      preFlushNativeTop,
      holdOffset,
      pendingResidual,
      restoredTopSpacerPx,
    );
  }

  if (preFlushNativeTop <= clientHeight) {
    if (!hasExistingHold && pendingResidual === 0) {
      return { action: "noop" };
    }
    return buildFlushDecision(
      "top-edge",
      preFlushNativeTop,
      holdOffset,
      pendingResidual,
      restoredTopSpacerPx,
    );
  }

  if (!hasResidual) {
    return { action: "noop" };
  }

  if (!displacementAboveReadingPoint) {
    return buildFallbackDecision(
      "not-above-reading-point",
      preFlushNativeTop,
      holdOffset,
      restoredTopSpacerPx,
    );
  }

  const nextHoldOffset = holdOffset + residualDelta;
  const candidateTopSpacer = restoredTopSpacerPx - nextHoldOffset;

  if (candidateTopSpacer < 0) {
    return buildFlushDecision(
      "top-spacer-exhausted",
      preFlushNativeTop,
      holdOffset,
      residualDelta,
      restoredTopSpacerPx,
    );
  }

  return {
    action: "absorb",
    residualDelta,
    nextHoldOffset,
    renderedTopSpacerPx: candidateTopSpacer,
    logicalScrollOffset: toLogicalScrollOffset(preFlushNativeTop, nextHoldOffset),
  };
}

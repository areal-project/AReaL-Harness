/**
 * 历史已完结 Turn 的 Chromium 原生离屏跳过渲染契约：
 * - 仅对远离尾部与恢复锚点、且非运行中、无待处理交互（审批/提问）的历史 Turn 启用 `content-visibility: auto`，
 *   使超长会话（1,000+ Turn）离屏布局与绘制成本从 O(N) 降至 O(视口)；
 * - 尾部与恢复锚点邻域必须首帧同步排版，避免切会话时先按 `contain-intrinsic-size: auto 240px`
 *   占位、次帧进入视口邻近区后突然展开并触发大幅布局偏移与滚动回拉；
 * - 保留完整 DOM 语义、Cmd+F 页内搜索、`scrollIntoView` 与滚动高度记忆（`contain-intrinsic-size: auto 240px`）。
 */
export const SETTLED_HISTORICAL_TURN_CLASS =
  "[content-visibility:auto] [contain-intrinsic-size:auto_240px]";

/** 尾部常驻同步排版的 Turn 数量，覆盖视口内及 Chromium 邻近预渲染边缘。 */
export const TAIL_EAGER_TURNS = 8;

/** 锚点恢复模式下，目标锚点 Turn 及其前后同步排版的邻域半径。 */
export const ANCHOR_EAGER_RADIUS = 3;

/** 单次分页/缺口补读插入提交中，允许同步排版并实测高度的最大新增轮次预算（覆盖 >12 批）。 */
export const MAX_BATCH_EAGER_TURNS = 32;

/**
 * 纯函数派生本次插入提交的新增同步排版轮次集合，避免在渲染期内就地修改已提交 ref，
 * 并保证 8/9/12/13 等分页批次在降级为 `content-visibility: auto` 前完成完整实测。
 */
export function computeIncomingEagerTurnIds(
  turnIds: readonly string[],
  committedIds: ReadonlySet<string> | undefined,
  budget = MAX_BATCH_EAGER_TURNS,
): ReadonlySet<string> {
  if (!committedIds || committedIds.size === 0 || turnIds.length === 0 || budget <= 0) {
    return new Set<string>();
  }
  const added: string[] = [];
  for (let i = 0; i < turnIds.length; i++) {
    const id = turnIds[i];
    if (!committedIds.has(id)) added.push(id);
  }
  if (added.length === 0) return new Set<string>();
  if (added.length <= budget) return new Set(added);
  // 超过单批预算时优先保留最贴近当前已提交边界的末尾段，防止超大批次拖慢主线程。
  return new Set(added.slice(-budget));
}

export type TurnVisibilityWindow = {
  turnIndex?: number;
  totalTurns?: number;
  anchorTurnIndex?: number;
  /** 分页补读或缺口回读刚插入的邻近轮次：首帧同步排版，避免 240px 占位再二次展开。 */
  forceEager?: boolean;
  /** Phase 2 流式占位虚拟化激活时禁用 content-visibility:auto，避免与真实卸载窗口叠加产生双层占位误差。 */
  virtualized?: boolean;
};

export function isSettledHistoricalTurn(params: {
  turnId: string;
  latestTurnId: string | undefined;
  status: string | undefined;
  pendingInput: boolean;
  turnIndex?: number;
  totalTurns?: number;
  anchorTurnIndex?: number;
  forceEager?: boolean;
  virtualized?: boolean;
}): boolean {
  if (
    params.virtualized ||
    params.forceEager ||
    params.turnId === params.latestTurnId ||
    params.status === "inProgress" ||
    params.pendingInput
  ) {
    return false;
  }
  if (
    typeof params.turnIndex === "number" &&
    typeof params.totalTurns === "number" &&
    params.turnIndex >= params.totalTurns - TAIL_EAGER_TURNS
  ) {
    return false;
  }
  if (
    typeof params.turnIndex === "number" &&
    typeof params.anchorTurnIndex === "number" &&
    params.anchorTurnIndex >= 0 &&
    Math.abs(params.turnIndex - params.anchorTurnIndex) <= ANCHOR_EAGER_RADIUS
  ) {
    return false;
  }
  return true;
}

export function settledTurnClassName(
  turn: { id?: string; status?: string },
  latestTurnId: string | undefined,
  pendingInput: boolean,
  window?: TurnVisibilityWindow,
): string | undefined {
  return isSettledHistoricalTurn({
    turnId: String(turn.id ?? ""),
    latestTurnId,
    status: turn.status,
    pendingInput,
    turnIndex: window?.turnIndex,
    totalTurns: window?.totalTurns,
    anchorTurnIndex: window?.anchorTurnIndex,
    forceEager: window?.forceEager,
    virtualized: window?.virtualized,
  })
    ? SETTLED_HISTORICAL_TURN_CLASS
    : undefined;
}

/**
 * 轮次由同步排版转入离屏虚拟化或驱逐后重载时，把最近实测高度写入 `contain-intrinsic-block-size: auto <h>px`，
 * 避免 Chromium 缺少记忆尺寸而瞬间坍缩回 240px 默认占位导致高度跳变。
 */
export function settledTurnStyle(
  settledClassName: string | undefined,
  measuredHeight: number | undefined,
): { containIntrinsicBlockSize: string } | undefined {
  if (
    !settledClassName ||
    typeof measuredHeight !== "number" ||
    !Number.isFinite(measuredHeight) ||
    measuredHeight <= 0
  ) {
    return undefined;
  }
  return { containIntrinsicBlockSize: `auto ${Math.round(measuredHeight)}px` };
}

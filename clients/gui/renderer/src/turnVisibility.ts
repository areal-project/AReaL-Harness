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

export type TurnVisibilityWindow = {
  turnIndex?: number;
  totalTurns?: number;
  anchorTurnIndex?: number;
};

export function isSettledHistoricalTurn(params: {
  turnId: string;
  latestTurnId: string | undefined;
  status: string | undefined;
  pendingInput: boolean;
  turnIndex?: number;
  totalTurns?: number;
  anchorTurnIndex?: number;
}): boolean {
  if (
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
  })
    ? SETTLED_HISTORICAL_TURN_CLASS
    : undefined;
}

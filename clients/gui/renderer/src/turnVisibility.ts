/**
 * 历史已完结 Turn 的 Chromium 原生离屏跳过渲染契约：
 * - 仅对非最新且非运行中、无待处理交互（审批/提问）的历史 Turn 启用 `content-visibility: auto`，
 *   使超长会话（1,000+ Turn）离屏布局与绘制成本从 O(N) 降至 O(视口)；
 * - 保留完整 DOM 语义、Cmd+F 页内搜索、`scrollIntoView` 与滚动高度记忆（`contain-intrinsic-size: auto 240px`）。
 */
export const SETTLED_HISTORICAL_TURN_CLASS =
  "[content-visibility:auto] [contain-intrinsic-size:auto_240px]";

export function isSettledHistoricalTurn(params: {
  turnId: string;
  latestTurnId: string | undefined;
  status: string | undefined;
  pendingInput: boolean;
}): boolean {
  return (
    params.turnId !== params.latestTurnId && params.status !== "inProgress" && !params.pendingInput
  );
}

export function settledTurnClassName(
  turn: { id?: string; status?: string },
  latestTurnId: string | undefined,
  pendingInput: boolean,
): string | undefined {
  return isSettledHistoricalTurn({
    turnId: String(turn.id ?? ""),
    latestTurnId,
    status: turn.status,
    pendingInput,
  })
    ? SETTLED_HISTORICAL_TURN_CLASS
    : undefined;
}

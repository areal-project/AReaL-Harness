import { describe, expect, test } from "vite-plus/test";
import {
  computeIncomingEagerTurnIds,
  isSettledHistoricalTurn,
  MAX_BATCH_EAGER_TURNS,
  SETTLED_HISTORICAL_TURN_CLASS,
  settledTurnClassName,
  settledTurnStyle,
} from "./turnVisibility.ts";

describe("turnVisibility offscreen rendering optimization", () => {
  test("enables content-visibility virtualization for completed historical turns", () => {
    const params = {
      turnId: "turn-1",
      latestTurnId: "turn-50",
      status: "completed",
      pendingInput: false,
    };
    expect(isSettledHistoricalTurn(params)).toBe(true);
    expect(settledTurnClassName({ id: "turn-1", status: "completed" }, "turn-50", false)).toBe(
      SETTLED_HISTORICAL_TURN_CLASS,
    );
  });

  test("never virtualizes the latest turn, streaming inProgress turns, or turns awaiting user input", () => {
    expect(
      settledTurnClassName({ id: "turn-50", status: "completed" }, "turn-50", false),
    ).toBeUndefined();

    expect(
      settledTurnClassName({ id: "turn-12", status: "inProgress" }, "turn-50", false),
    ).toBeUndefined();

    expect(
      settledTurnClassName({ id: "turn-12", status: "completed" }, "turn-50", true),
    ).toBeUndefined();
  });

  test("keeps near-tail turns and anchor-neighborhood turns eager to prevent post-paint jump on session switch", () => {
    // 2 轮会话中第 0 轮紧邻视口尾部，不能先以 240px 占位再在次帧展开造成跳动。
    expect(
      settledTurnClassName({ id: "turn-0", status: "completed" }, "turn-1", false, {
        turnIndex: 0,
        totalTurns: 2,
      }),
    ).toBeUndefined();

    // 超长会话中远离尾部与锚点的深层历史仍保持 content-visibility: auto 离屏跳过优化。
    expect(
      settledTurnClassName({ id: "turn-0", status: "completed" }, "turn-49", false, {
        turnIndex: 0,
        totalTurns: 50,
      }),
    ).toBe(SETTLED_HISTORICAL_TURN_CLASS);

    // 锚点恢复模式下，目标锚点及其紧邻历史轮次保持同步排版，不触发恢复二次跳动。
    expect(
      settledTurnClassName({ id: "turn-10", status: "completed" }, "turn-49", false, {
        turnIndex: 10,
        totalTurns: 50,
        anchorTurnIndex: 11,
      }),
    ).toBeUndefined();
    expect(
      settledTurnClassName({ id: "turn-2", status: "completed" }, "turn-49", false, {
        turnIndex: 2,
        totalTurns: 50,
        anchorTurnIndex: 20,
      }),
    ).toBe(SETTLED_HISTORICAL_TURN_CLASS);
  });

  test("keeps newly loaded paginated turns eager and preserves measured height when virtualized", () => {
    expect(
      settledTurnClassName({ id: "turn-0", status: "completed" }, "turn-49", false, {
        turnIndex: 0,
        totalTurns: 50,
        forceEager: true,
      }),
    ).toBeUndefined();

    expect(settledTurnStyle(SETTLED_HISTORICAL_TURN_CLASS, 1096.4)).toEqual({
      containIntrinsicBlockSize: "auto 1096px",
    });
    expect(settledTurnStyle(undefined, 1096)).toBeUndefined();
    expect(settledTurnStyle(SETTLED_HISTORICAL_TURN_CLASS, 0)).toBeUndefined();
    expect(settledTurnStyle(SETTLED_HISTORICAL_TURN_CLASS, undefined)).toBeUndefined();
  });

  test("disables content-visibility:auto when Phase 2 flow-spacer virtualization is active", () => {
    expect(
      settledTurnClassName({ id: "turn-0", status: "completed" }, "turn-49", false, {
        turnIndex: 0,
        totalTurns: 50,
        virtualized: true,
      }),
    ).toBeUndefined();
  });

  test("derives incoming eager batches cleanly for 8/9/12/13 turns and caps oversize batches", () => {
    const committed = new Set(["base", "live"]);
    // 初次挂载无 committed 快照时不强行同步排版历史。
    expect(computeIncomingEagerTurnIds(["a", "b", "c"], undefined).size).toBe(0);
    expect(computeIncomingEagerTurnIds(["a", "b", "c"], new Set()).size).toBe(0);

    for (const batchSize of [8, 9, 12, 13]) {
      const added = Array.from({ length: batchSize }, (_, i) => `p-${i}`);
      const eager = computeIncomingEagerTurnIds([...added, "base", "live"], committed);
      expect(eager.size).toBe(batchSize);
      for (const id of added) expect(eager.has(id)).toBe(true);
      expect(eager.has("base")).toBe(false);
    }

    // 超过单批预算时保留最贴近边界的 MAX_BATCH_EAGER_TURNS 个轮次。
    const huge = Array.from({ length: MAX_BATCH_EAGER_TURNS + 10 }, (_, i) => `h-${i}`);
    const capped = computeIncomingEagerTurnIds([...huge, "base", "live"], committed);
    expect(capped.size).toBe(MAX_BATCH_EAGER_TURNS);
    expect(capped.has("h-0")).toBe(false);
    expect(capped.has(`h-${MAX_BATCH_EAGER_TURNS + 9}`)).toBe(true);
  });
});

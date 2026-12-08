import { describe, expect, test } from "vite-plus/test";
import {
  isSettledHistoricalTurn,
  SETTLED_HISTORICAL_TURN_CLASS,
  settledTurnClassName,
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
});

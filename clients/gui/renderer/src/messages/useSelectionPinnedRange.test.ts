import { describe, expect, it } from "vite-plus/test";
import type { Data } from "../services.js";
import {
  MAX_SELECTION_PIN_TURNS,
  resolveSelectionPinPlan,
  serializeResidentTurnSpan,
} from "./useSelectionPinnedRange.js";

function makeTurns(count: number, prefix = "t"): Data[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: `${prefix}-${idx}`,
    status: "completed",
    items: [
      {
        id: `${prefix}-${idx}-u`,
        type: "userMessage",
        content: [{ type: "text", text: `User ${idx}` }],
      },
      { id: `${prefix}-${idx}-a`, type: "agentMessage", text: `Reply ${idx}` },
    ],
  }));
}

describe("useSelectionPinnedRange pure resolution & deterministic copy", () => {
  it("resolves contiguous pinned turn IDs in both downward and upward directions and survives older-page prepends", () => {
    const initial = makeTurns(10, "t");
    const downward = resolveSelectionPinPlan({
      turns: initial,
      anchorTurnId: "t-2",
      focusTurnId: "t-5",
    });
    expect(downward).toEqual({
      status: "pinned",
      startIndex: 2,
      endIndex: 5,
      pinnedTurnIds: ["t-2", "t-3", "t-4", "t-5"],
      exceedsPinCap: false,
    });

    const upward = resolveSelectionPinPlan({
      turns: initial,
      anchorTurnId: "t-5",
      focusTurnId: "t-2",
    });
    expect(upward).toEqual(downward);

    // Prepend 6 older turns: indices shift by +6, but stable turn IDs resolve the exact same span!
    const afterPrepend = [...makeTurns(6, "old"), ...initial];
    const shifted = resolveSelectionPinPlan({
      turns: afterPrepend,
      anchorTurnId: "t-5",
      focusTurnId: "t-2",
    });
    expect(shifted).toEqual({
      status: "pinned",
      startIndex: 8,
      endIndex: 11,
      pinnedTurnIds: ["t-2", "t-3", "t-4", "t-5"],
      exceedsPinCap: false,
    });
  });

  it("switches to logical-overflow beyond 120 turns and serializes verbatim resident text without silent truncation", () => {
    const turns = makeTurns(MAX_SELECTION_PIN_TURNS + 25, "t");
    const plan = resolveSelectionPinPlan({
      turns,
      anchorTurnId: "t-5",
      focusTurnId: `t-${MAX_SELECTION_PIN_TURNS + 20}`,
    });
    expect(plan.status).toBe("logical-overflow");
    expect(plan.exceedsPinCap).toBe(true);
    expect(plan.pinnedTurnIds).toEqual(["t-5", `t-${MAX_SELECTION_PIN_TURNS + 20}`]);

    // Upward and downward directions produce identical verbatim text across all 136 turns.
    const downCopy = serializeResidentTurnSpan(
      turns,
      { turnId: "t-5", charOffset: 0 },
      { turnId: `t-${MAX_SELECTION_PIN_TURNS + 20}`, charOffset: 999 },
    );
    const upCopy = serializeResidentTurnSpan(
      turns,
      { turnId: `t-${MAX_SELECTION_PIN_TURNS + 20}`, charOffset: 999 },
      { turnId: "t-5", charOffset: 0 },
    );
    expect(downCopy.evicted).toBe(false);
    expect(upCopy.text).toBe(downCopy.text);
    expect(downCopy.text).toContain("User 5\nReply 5");
    expect(downCopy.text).toContain("User 70\nReply 70");
    expect(downCopy.text).toContain(
      `User ${MAX_SELECTION_PIN_TURNS + 20}\nReply ${MAX_SELECTION_PIN_TURNS + 20}`,
    );
    expect(downCopy.text).not.toContain("User 4\n");
    expect(downCopy.text).not.toContain(`User ${MAX_SELECTION_PIN_TURNS + 21}\n`);
  });

  it("explicitly reports evicted endpoints when resident history no longer contains an endpoint", () => {
    const turns = makeTurns(5, "t");
    expect(
      resolveSelectionPinPlan({
        turns,
        anchorTurnId: "evicted-turn",
        focusTurnId: "t-3",
      }),
    ).toEqual({
      status: "evicted",
      missingEndpoint: "anchor",
      pinnedTurnIds: [],
      exceedsPinCap: false,
    });
    expect(
      serializeResidentTurnSpan(
        turns,
        { turnId: "evicted-turn", charOffset: 0 },
        { turnId: "t-3", charOffset: 5 },
      ),
    ).toEqual({ text: "", evicted: true });
  });
});

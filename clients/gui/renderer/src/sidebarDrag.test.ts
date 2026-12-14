import { describe, expect, it } from "vite-plus/test";
import { computeSidebarDropEdge } from "./sidebarDrag.js";

describe("computeSidebarDropEdge (Round 3 N7)", () => {
  const target = { top: 100, height: 40 }; // midpoint = 120

  it("uses pointerY relative to target midpoint during pointer drags", () => {
    expect(computeSidebarDropEdge(target, 105, { top: 180, height: 40 })).toBe("before");
    expect(computeSidebarDropEdge(target, 119.9, { top: 180, height: 40 })).toBe("before");
    expect(computeSidebarDropEdge(target, 120, { top: 60, height: 40 })).toBe("after");
    expect(computeSidebarDropEdge(target, 135, { top: 60, height: 40 })).toBe("after");
  });

  it("uses activeRect vertical center relative to target midpoint during keyboard drags", () => {
    // active center = 90 + 20 = 110 < 120 => before
    expect(computeSidebarDropEdge(target, null, { top: 90, height: 40 })).toBe("before");
    // active center = 100 + 20 = 120 >= 120 => after
    expect(computeSidebarDropEdge(target, null, { top: 100, height: 40 })).toBe("after");
    // active center = 130 + 16 = 146 >= 120 => after
    expect(computeSidebarDropEdge(target, null, { top: 130, height: 32 })).toBe("after");
  });

  it("falls back deterministically when both pointerY and activeRect are null", () => {
    expect(computeSidebarDropEdge(target, null, null)).toBe("before");
  });
});

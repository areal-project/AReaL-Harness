import { describe, expect, it } from "vite-plus/test";
import {
  computeFlowSpacers,
  evaluateResidualHold,
  toLogicalScrollOffset,
  type ResidualHoldInput,
  type VirtualSpacerItem,
} from "./virtualSpacerMath.js";

function makeUniformItems(
  count: number,
  rowHeight: number,
  gap: number,
  scrollMargin: number,
): { items: VirtualSpacerItem[]; totalSize: number } {
  const items: VirtualSpacerItem[] = [];
  for (let index = 0; index < count; index += 1) {
    const start = scrollMargin + index * (rowHeight + gap);
    items.push({ index, start, end: start + rowHeight });
  }
  const totalSize = count === 0 ? 0 : count * rowHeight + (count - 1) * gap;
  return { items, totalSize };
}

function makeBaseHoldInput(overrides?: Partial<ResidualHoldInput>): ResidualHoldInput {
  return {
    holding: true,
    wheelMomentumActive: true,
    ownerOrGenerationChanged: false,
    firstRunChanged: false,
    provenanceProven: true,
    displacementAboveReadingPoint: true,
    currentAnchorTop: 60,
    intendedAnchorTop: 60,
    firstMountedIndex: 4,
    layoutTopSpacerPx: 1200,
    holdOffset: 0,
    preFlushNativeTop: 1500,
    clientHeight: 400,
    ...overrides,
  };
}

describe("computeFlowSpacers & toLogicalScrollOffset", () => {
  it("matches the exact Codex Astra spacer probe (10 x 100px, gap=20, scrollMargin=80, rows 4..6)", () => {
    const { items, totalSize } = makeUniformItems(10, 100, 20, 80);
    expect(totalSize).toBe(1180);

    const mounted = items.slice(4, 7);
    expect(mounted[0]).toEqual({ index: 4, start: 560, end: 660 });
    expect(mounted[2]).toEqual({ index: 6, start: 800, end: 900 });

    const spacers = computeFlowSpacers({
      mountedItems: mounted,
      scrollMargin: 80,
      totalSize,
      holdOffset: 0,
    });
    expect(spacers).toEqual({
      layoutTopSpacerPx: 480,
      layoutBottomSpacerPx: 360,
      internalGaps: [],
      renderedTopSpacerPx: 480,
      firstMountedIndex: 4,
      lastMountedIndex: 6,
    });
  });

  it("computes internal gaps between non-contiguous mounted runs and clamps rendered top spacer", () => {
    const { items, totalSize } = makeUniformItems(10, 100, 20, 80);
    // Mount row 1 (pinned) + rows 4..6 + row 9 (pinned tail)
    const mounted = [items[1]!, items[4]!, items[5]!, items[6]!, items[9]!];

    const spacers = computeFlowSpacers({
      mountedItems: mounted,
      scrollMargin: 80,
      totalSize,
      holdOffset: 40,
    });

    expect(spacers.layoutTopSpacerPx).toBe(120);
    expect(spacers.renderedTopSpacerPx).toBe(80);
    expect(spacers.layoutBottomSpacerPx).toBe(0);
    expect(spacers.internalGaps).toEqual([
      { afterIndex: 1, beforeIndex: 4, heightPx: 260 },
      { afterIndex: 6, beforeIndex: 9, heightPx: 260 },
    ]);
    expect(spacers.firstMountedIndex).toBe(1);
    expect(spacers.lastMountedIndex).toBe(9);

    // Negative holdOffset expands renderedTopSpacerPx; excessive positive holdOffset clamps to 0.
    expect(
      computeFlowSpacers({
        mountedItems: mounted,
        scrollMargin: 80,
        totalSize,
        holdOffset: -30,
      }).renderedTopSpacerPx,
    ).toBe(150);
    expect(
      computeFlowSpacers({
        mountedItems: mounted,
        scrollMargin: 80,
        totalSize,
        holdOffset: 999,
      }).renderedTopSpacerPx,
    ).toBe(0);
  });

  it("returns zeroed spacers when no rows are mounted", () => {
    expect(
      computeFlowSpacers({
        mountedItems: [],
        scrollMargin: 80,
        totalSize: 1000,
        holdOffset: 50,
      }),
    ).toEqual({
      layoutTopSpacerPx: 0,
      layoutBottomSpacerPx: 0,
      internalGaps: [],
      renderedTopSpacerPx: 0,
      firstMountedIndex: null,
      lastMountedIndex: null,
    });
  });

  it("translates nativeScrollTop and holdOffset into logical scroll offset", () => {
    expect(toLogicalScrollOffset(1840, -10)).toBe(1830);
    expect(toLogicalScrollOffset(1500, 440)).toBe(1940);
    expect(toLogicalScrollOffset(1500, 0)).toBe(1500);
  });
});

describe("evaluateResidualHold", () => {
  it("handles Codex Astra near-bottom Chromium 151 shrink-clamp case (-10px residual, not -440px raw delta)", () => {
    // 400px scroller, 80px header, 1200px leading spacer, 800->360px upper row while 10px above bottom.
    // Chromium clamps native scrollTop 2270 -> 1840 before ResizeObserver; anchor Y moves 60 -> 50.
    const absorb = evaluateResidualHold(
      makeBaseHoldInput({
        currentAnchorTop: 50,
        intendedAnchorTop: 60,
        layoutTopSpacerPx: 1200,
        holdOffset: 0,
        preFlushNativeTop: 1840,
        clientHeight: 400,
      }),
    );

    expect(absorb).toEqual({
      action: "absorb",
      residualDelta: -10,
      nextHoldOffset: -10,
      renderedTopSpacerPx: 1210,
      logicalScrollOffset: 1830,
    });

    // Verify anchor stays at Y=60 with 0 scrollTop writes: topSpacer grew +10px (1200->1210), moving 50 -> 60.
    if (absorb.action !== "absorb") throw new Error("expected absorb");
    const anchorTopAfterAbsorb = 50 + (absorb.renderedTopSpacerPx - 1200);
    expect(anchorTopAfterAbsorb).toBe(60);

    // 140ms later, wheel momentum ends -> atomic idle flush restores topSpacer=1200 and writes scrollTop 1840->1830.
    const flush = evaluateResidualHold(
      makeBaseHoldInput({
        wheelMomentumActive: false,
        displacementAboveReadingPoint: false,
        currentAnchorTop: 60,
        intendedAnchorTop: 60,
        layoutTopSpacerPx: 1200,
        holdOffset: absorb.nextHoldOffset,
        preFlushNativeTop: 1840,
        clientHeight: 400,
      }),
    );

    expect(flush).toEqual({
      action: "flush",
      reason: "wheel-idle",
      targetNativeScrollTop: 1830,
      restoredTopSpacerPx: 1200,
      logicalScrollOffset: 1830,
    });

    // Verify anchor stays at Y=60 after flush: topSpacer -10px, scrollTop -10px -> net 0px displacement.
    if (flush.action !== "flush") throw new Error("expected flush");
    const anchorTopAfterFlush =
      anchorTopAfterAbsorb +
      (flush.restoredTopSpacerPx - absorb.renderedTopSpacerPx) -
      (flush.targetNativeScrollTop - 1840);
    expect(anchorTopAfterFlush).toBe(60);
  });

  it("absorbs positive +440px above-viewport growth and flushes cleanly at idle", () => {
    const absorb = evaluateResidualHold(
      makeBaseHoldInput({
        currentAnchorTop: 500,
        intendedAnchorTop: 60,
        layoutTopSpacerPx: 1200,
        holdOffset: 0,
        preFlushNativeTop: 1500,
        clientHeight: 400,
      }),
    );

    expect(absorb).toEqual({
      action: "absorb",
      residualDelta: 440,
      nextHoldOffset: 440,
      renderedTopSpacerPx: 760,
      logicalScrollOffset: 1940,
    });

    const flush = evaluateResidualHold(
      makeBaseHoldInput({
        wheelMomentumActive: false,
        currentAnchorTop: 60,
        intendedAnchorTop: 60,
        layoutTopSpacerPx: 1200,
        holdOffset: 440,
        preFlushNativeTop: 1500,
        clientHeight: 400,
      }),
    );

    expect(flush).toEqual({
      action: "flush",
      reason: "wheel-idle",
      targetNativeScrollTop: 1940,
      restoredTopSpacerPx: 1200,
      logicalScrollOffset: 1940,
    });
  });

  it("absorbs negative -440px mid-list non-clamped shrink and flushes cleanly at idle", () => {
    const absorb = evaluateResidualHold(
      makeBaseHoldInput({
        currentAnchorTop: -380,
        intendedAnchorTop: 60,
        layoutTopSpacerPx: 1200,
        holdOffset: 0,
        preFlushNativeTop: 1500,
        clientHeight: 400,
      }),
    );

    expect(absorb).toEqual({
      action: "absorb",
      residualDelta: -440,
      nextHoldOffset: -440,
      renderedTopSpacerPx: 1640,
      logicalScrollOffset: 1060,
    });

    const flush = evaluateResidualHold(
      makeBaseHoldInput({
        wheelMomentumActive: false,
        currentAnchorTop: 60,
        intendedAnchorTop: 60,
        layoutTopSpacerPx: 1200,
        holdOffset: -440,
        preFlushNativeTop: 1500,
        clientHeight: 400,
      }),
    );

    expect(flush).toEqual({
      action: "flush",
      reason: "wheel-idle",
      targetNativeScrollTop: 1060,
      restoredTopSpacerPx: 1200,
      logicalScrollOffset: 1060,
    });
  });

  it("accumulates multi-row growth > overscan in logical coordinates and flushes once topSpacer exhausts", () => {
    let holdOffset = 0;
    const layoutTopSpacerPx = 2200;
    const nativeScrollTop = 2600;

    // 4 consecutive rows above viewport grow by +500px each (= +2000px > typical overscan)
    for (let step = 1; step <= 4; step += 1) {
      const decision = evaluateResidualHold(
        makeBaseHoldInput({
          currentAnchorTop: 60 + 500,
          intendedAnchorTop: 60,
          layoutTopSpacerPx,
          holdOffset,
          preFlushNativeTop: nativeScrollTop,
          clientHeight: 600,
        }),
      );
      expect(decision.action).toBe("absorb");
      if (decision.action !== "absorb") throw new Error("expected absorb");
      holdOffset = decision.nextHoldOffset;
      expect(holdOffset).toBe(step * 500);
      expect(decision.renderedTopSpacerPx).toBe(layoutTopSpacerPx - step * 500);
      expect(decision.logicalScrollOffset).toBe(nativeScrollTop + step * 500);
    }

    // 5th +500px row pushes holdOffset to 2500 > layoutTopSpacerPx (2200) -> flush counting residual once!
    const exhausted = evaluateResidualHold(
      makeBaseHoldInput({
        currentAnchorTop: 60 + 500,
        intendedAnchorTop: 60,
        layoutTopSpacerPx,
        holdOffset,
        preFlushNativeTop: nativeScrollTop,
        clientHeight: 600,
      }),
    );

    expect(exhausted).toEqual({
      action: "flush",
      reason: "top-spacer-exhausted",
      targetNativeScrollTop: nativeScrollTop + 2000 + 500,
      restoredTopSpacerPx: layoutTopSpacerPx,
      logicalScrollOffset: nativeScrollTop + 2500,
    });
  });

  it("flushes immediately when row 0 becomes pinned", () => {
    const decision = evaluateResidualHold(
      makeBaseHoldInput({
        firstMountedIndex: 0,
        layoutTopSpacerPx: 0,
        holdOffset: 180,
        preFlushNativeTop: 900,
        clientHeight: 400,
      }),
    );
    expect(decision).toEqual({
      action: "flush",
      reason: "row-0-pinned",
      targetNativeScrollTop: 1080,
      restoredTopSpacerPx: 0,
      logicalScrollOffset: 1080,
    });
  });

  it("flushes immediately when the first contiguous mounted run changes", () => {
    const decision = evaluateResidualHold(
      makeBaseHoldInput({
        firstRunChanged: true,
        layoutTopSpacerPx: 960,
        holdOffset: 120,
        preFlushNativeTop: 1100,
        clientHeight: 400,
      }),
    );
    expect(decision).toEqual({
      action: "flush",
      reason: "first-run-changed",
      targetNativeScrollTop: 1220,
      restoredTopSpacerPx: 960,
      logicalScrollOffset: 1220,
    });
  });

  it("flushes immediately at or below the top-edge margin (nativeScrollTop <= clientHeight)", () => {
    const atBoundary = evaluateResidualHold(
      makeBaseHoldInput({
        preFlushNativeTop: 400,
        clientHeight: 400,
        holdOffset: 150,
        layoutTopSpacerPx: 800,
      }),
    );
    expect(atBoundary).toEqual({
      action: "flush",
      reason: "top-edge",
      targetNativeScrollTop: 550,
      restoredTopSpacerPx: 800,
      logicalScrollOffset: 550,
    });

    // When a new residual triggers while already at top edge, it is applied once in the flush target.
    const atBoundaryWithResidual = evaluateResidualHold(
      makeBaseHoldInput({
        preFlushNativeTop: 320,
        clientHeight: 400,
        holdOffset: 0,
        currentAnchorTop: 160,
        intendedAnchorTop: 60,
        layoutTopSpacerPx: 800,
      }),
    );
    expect(atBoundaryWithResidual).toEqual({
      action: "flush",
      reason: "top-edge",
      targetNativeScrollTop: 420,
      restoredTopSpacerPx: 800,
      logicalScrollOffset: 420,
    });
  });

  it("returns fallback-reconcile when anchor or clamp provenance is ambiguous", () => {
    const freshFallback = evaluateResidualHold(
      makeBaseHoldInput({
        provenanceProven: false,
        currentAnchorTop: 50,
        intendedAnchorTop: 60,
        holdOffset: 0,
        preFlushNativeTop: 1840,
      }),
    );
    expect(freshFallback).toEqual({
      action: "fallback-reconcile",
      reason: "provenance-unproven",
      mustFlushExistingHold: false,
      flushTargetNativeScrollTop: undefined,
      restoredTopSpacerPx: 1200,
      logicalScrollOffset: 1840,
    });

    const withExistingHold = evaluateResidualHold(
      makeBaseHoldInput({
        provenanceProven: false,
        currentAnchorTop: 50,
        intendedAnchorTop: 60,
        holdOffset: -10,
        preFlushNativeTop: 1840,
      }),
    );
    expect(withExistingHold).toEqual({
      action: "fallback-reconcile",
      reason: "provenance-unproven",
      mustFlushExistingHold: true,
      flushTargetNativeScrollTop: 1830,
      restoredTopSpacerPx: 1200,
      logicalScrollOffset: 1830,
    });
  });

  it("returns cancel on owner/generation change without writing scrollTop", () => {
    const decision = evaluateResidualHold(
      makeBaseHoldInput({
        ownerOrGenerationChanged: true,
        holdOffset: 240,
        preFlushNativeTop: 1400,
        layoutTopSpacerPx: 1000,
      }),
    );
    expect(decision).toEqual({
      action: "cancel",
      restoredTopSpacerPx: 1000,
      logicalScrollOffset: 1400,
    });
  });

  it("returns noop for sub-threshold residuals or quiescent states, and handles forceFlush/not-holding", () => {
    expect(
      evaluateResidualHold(
        makeBaseHoldInput({
          currentAnchorTop: 60.4,
          intendedAnchorTop: 60,
        }),
      ),
    ).toEqual({ action: "noop" });

    expect(
      evaluateResidualHold(
        makeBaseHoldInput({
          forceFlush: true,
          holdOffset: 80,
          preFlushNativeTop: 1000,
          layoutTopSpacerPx: 900,
        }),
      ),
    ).toEqual({
      action: "flush",
      reason: "programmatic-interrupt",
      targetNativeScrollTop: 1080,
      restoredTopSpacerPx: 900,
      logicalScrollOffset: 1080,
    });

    expect(
      evaluateResidualHold(
        makeBaseHoldInput({
          holding: false,
          holdOffset: -20,
          preFlushNativeTop: 1000,
          layoutTopSpacerPx: 900,
        }),
      ),
    ).toEqual({
      action: "flush",
      reason: "not-holding",
      targetNativeScrollTop: 980,
      restoredTopSpacerPx: 900,
      logicalScrollOffset: 980,
    });

    expect(
      evaluateResidualHold(
        makeBaseHoldInput({
          displacementAboveReadingPoint: false,
          currentAnchorTop: 120,
          intendedAnchorTop: 60,
          holdOffset: 0,
        }),
      ),
    ).toEqual({
      action: "fallback-reconcile",
      reason: "not-above-reading-point",
      mustFlushExistingHold: false,
      flushTargetNativeScrollTop: undefined,
      restoredTopSpacerPx: 1200,
      logicalScrollOffset: 1500,
    });
  });
});

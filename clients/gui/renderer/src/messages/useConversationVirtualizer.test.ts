import { describe, expect, it, vi } from "vite-plus/test";
import type { Data } from "../services.js";
import { createTurnPinRegistry } from "./transcriptHandle.js";
import { TurnHeightCache } from "./turnHeightCache.js";
import { createConversationVirtualizerController } from "./useConversationVirtualizer.js";

function makeTurns(count: number): {
  turns: Data[];
  turnIds: string[];
  signatures: Map<string, string>;
} {
  const turns: Data[] = [];
  const turnIds: string[] = [];
  const signatures = new Map<string, string>();
  for (let i = 0; i < count; i += 1) {
    const id = `turn-${i}`;
    turns.push({ id, status: "completed", items: [] });
    turnIds.push(id);
    signatures.set(id, `sig-${i}`);
  }
  return { turns, turnIds, signatures };
}

function makeFakeScroller(initialTop = 0, clientHeight = 400, clientWidth = 720) {
  const listeners = new Map<string, Set<() => void>>();
  let scrollTopWrites = 0;
  let _scrollTop = initialTop;
  const el = {
    clientHeight,
    clientWidth,
    scrollHeight: 12000,
    get scrollTop() {
      return _scrollTop;
    },
    set scrollTop(value: number) {
      scrollTopWrites += 1;
      _scrollTop = value;
    },
    getBoundingClientRect: () => ({
      top: 0,
      bottom: clientHeight,
      left: 0,
      right: clientWidth,
      width: clientWidth,
      height: clientHeight,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }),
    querySelector: () => null,
    contains: () => true,
    addEventListener: (type: string, cb: () => void) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(cb);
    },
    removeEventListener: (type: string, cb: () => void) => {
      listeners.get(type)?.delete(cb);
    },
    dispatchScroll: (nextTop: number) => {
      _scrollTop = nextTop;
      for (const cb of listeners.get("scroll") ?? []) cb();
    },
    getScrollTopWrites: () => scrollTopWrites,
  };
  return el as unknown as HTMLDivElement & {
    dispatchScroll: (nextTop: number) => void;
    getScrollTopWrites: () => number;
  };
}

describe("createConversationVirtualizerController", () => {
  it("never writes scrollTop, immediately republishes pins on stationary viewport, and emits 0 snapshot updates on stable-window scroll", () => {
    const { turns, turnIds, signatures } = makeTurns(50);
    const pinRegistry = createTurnPinRegistry();
    const heightCache = new TurnHeightCache();
    for (const id of turnIds) {
      heightCache.setHeight("owner-1", 720, id, 200, signatures.get(id)!);
    }
    const scroller = makeFakeScroller(0, 400, 720);

    const controller = createConversationVirtualizerController({
      enabled: true,
      owner: "owner-1",
      turns,
      turnIds,
      signatures,
      pinRegistry,
      mandatoryPinnedTurnIds: new Set(),
      getScrollElement: () => scroller,
      heightCache,
      overscan: 2,
    });

    const cleanup = controller.mount();
    expect(scroller.getScrollTopWrites()).toBe(0);

    // Cold mount includes visible window + mandatory tail 2 turns.
    const initialIds = controller.getMountedTurnIds();
    expect(initialIds).toContain("turn-0");
    expect(initialIds).toContain("turn-48");
    expect(initialIds).toContain("turn-49");
    expect(initialIds.length).toBeLessThan(20);

    // Subscribe to mounted-set changes: tiny scroll inside same window (bottom 405..420 <= row 1 end 424) must emit 0 notifications!
    const onMountedChange = vi.fn();
    const unsub = controller.subscribeMounted(onMountedChange);
    scroller.dispatchScroll(5);
    scroller.dispatchScroll(15);
    scroller.dispatchScroll(20);
    expect(onMountedChange).toHaveBeenCalledTimes(0);

    // Pinning an offscreen turn on a stationary viewport MUST immediately mount it via fresh rangeExtractor!
    pinRegistry.setPinnedTurnIds("find", ["turn-25"]);
    expect(controller.getMountedTurnIds()).toContain("turn-25");
    expect(onMountedChange).toHaveBeenCalledTimes(1);

    // Unpinning immediately removes it on stationary viewport.
    pinRegistry.clearSource("find");
    expect(controller.getMountedTurnIds()).not.toContain("turn-25");
    expect(onMountedChange).toHaveBeenCalledTimes(2);

    // Verify virtualizer NEVER wrote scrollTop across mount, scroll, or pin updates.
    expect(scroller.getScrollTopWrites()).toBe(0);

    unsub();
    cleanup();
  });

  it("translates holdOffset synchronously into logical offset and imperative topSpacer height", () => {
    const { turns, turnIds, signatures } = makeTurns(40);
    const pinRegistry = createTurnPinRegistry();
    const heightCache = new TurnHeightCache();
    for (const id of turnIds) {
      heightCache.setHeight("owner-1", 720, id, 200, signatures.get(id)!);
    }
    const scroller = makeFakeScroller(3000, 400, 720);
    const topSpacer = { style: { height: "" } } as unknown as HTMLDivElement;
    const bottomSpacer = { style: { height: "" } } as unknown as HTMLDivElement;

    const controller = createConversationVirtualizerController({
      enabled: true,
      owner: "owner-1",
      turns,
      turnIds,
      signatures,
      pinRegistry,
      mandatoryPinnedTurnIds: new Set(),
      getScrollElement: () => scroller,
      initialOffset: 3000,
      heightCache,
      overscan: 2,
    });
    controller.setSpacerElements({ top: topSpacer, bottom: bottomSpacer });
    const cleanup = controller.mount();

    const baseTopSpacer = controller.getLayoutTopSpacerPx();
    expect(baseTopSpacer).toBeGreaterThan(1000);
    expect(topSpacer.style.height).toBe(`${baseTopSpacer}px`);

    // Absorb -10px residual hold -> topSpacer expands +10px, logical offset shifts by -10px synchronously!
    controller.setHoldOffset(-10, 3000, true);
    expect(controller.getHoldOffset()).toBe(-10);
    expect(topSpacer.style.height).toBe(`${baseTopSpacer + 10}px`);

    // Active turn lookup uses logical offset (+72 inset) and public getVirtualItemForOffset.
    const activeTurn = controller.getActiveTurnId(72);
    expect(activeTurn).toBeTruthy();
    expect(controller.getOffsetForTurnId("turn-20", "start")).toBeGreaterThan(0);

    // Flush hold back to 0 restores topSpacer to layoutTopSpacerPx.
    controller.setHoldOffset(0, 2990, false);
    expect(topSpacer.style.height).toBe(`${controller.getLayoutTopSpacerPx()}px`);
    expect(scroller.getScrollTopWrites()).toBe(0);

    cleanup();
  });

  it("prunes stale offscreen signatures and reseeds mounted rows on explicit measure invalidation", () => {
    const { turns, turnIds, signatures } = makeTurns(20);
    const pinRegistry = createTurnPinRegistry();
    const heightCache = new TurnHeightCache();
    for (const id of turnIds) {
      heightCache.setHeight("owner-1", 720, id, 180, signatures.get(id)!);
    }
    const scroller = makeFakeScroller(0, 400, 720);
    const controller = createConversationVirtualizerController({
      enabled: true,
      owner: "owner-1",
      turns,
      turnIds,
      signatures,
      pinRegistry,
      mandatoryPinnedTurnIds: new Set(),
      getScrollElement: () => scroller,
      heightCache,
    });
    const cleanup = controller.mount();
    const totalBefore = controller.getTotalHeight();

    // Update offscreen turn-15 signature without mounting it -> stale cache must be pruned immediately.
    const nextSignatures = new Map(signatures);
    nextSignatures.set("turn-15", "sig-15-v2");
    controller.syncConfig({
      enabled: true,
      owner: "owner-1",
      turns,
      turnIds,
      signatures: nextSignatures,
      pinRegistry,
      mandatoryPinnedTurnIds: new Set(),
      getScrollElement: () => scroller,
      heightCache,
    });

    expect(heightCache.getHeight("owner-1", 720, "turn-15", "sig-15")).toBeUndefined();
    // turn-15 fell back from 180px to 240px estimate (+60px)
    expect(controller.getTotalHeight()).toBe(totalBefore + 60);

    cleanup();
  });
});

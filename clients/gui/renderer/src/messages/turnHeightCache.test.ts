import { describe, expect, it } from "vite-plus/test";
import {
  MAX_HEIGHT_ENTRIES_PER_BUCKET,
  MAX_HEIGHT_OWNERS,
  MAX_WIDTH_BUCKETS,
  TurnHeightCache,
  quantizeProseWidth,
  turnGeometrySignature,
} from "./turnHeightCache.js";

describe("TurnHeightCache width-bucketed bounded bridge", () => {
  it("isolates owners, retains exact heights across 1280 -> 440 -> 1280 round trips, and serves provisional heights for unseen widths", () => {
    const cache = new TurnHeightCache();
    const sig = turnGeometrySignature({
      id: "t1",
      status: "completed",
      items: [{ id: "a1", type: "agentMessage", text: "Hello world" }],
    });

    cache.setHeight("owner-a", 720, "t1", 848, sig);
    cache.setHeight("owner-b", 720, "t1", 310, sig);

    // owner 严格隔离
    expect(cache.getHeight("owner-a", 720, "t1", sig)).toEqual({ height: 848, exact: true });
    expect(cache.getHeight("owner-b", 720, "t1", sig)).toEqual({ height: 310, exact: true });

    // 切到未见宽度 408：不坍缩回 240px，而是临时沿用最近宽度桶的实测值
    cache.setActiveWidthBucket("owner-a", 408);
    expect(cache.getHeight("owner-a", 408, "t1", sig)).toEqual({ height: 848, exact: false });

    // 在 408 测得新高度并切回 720：720 桶仍完整保留精确 848px
    cache.setHeight("owner-a", 408, "t1", 1420, sig);
    expect(cache.getHeight("owner-a", 408, "t1", sig)).toEqual({ height: 1420, exact: true });
    expect(cache.getHeight("owner-a", 720, "t1", sig)).toEqual({ height: 848, exact: true });

    // 切到中间未见宽度 620：就近选取 720 桶（距离 100 < 距离 212）作为临时高度
    expect(cache.getHeight("owner-a", 620, "t1", sig)).toEqual({ height: 848, exact: false });
  });

  it("evicts width buckets, turn entries, and owners with strict LRU bounds", () => {
    const cache = new TurnHeightCache();
    for (let i = 0; i < MAX_WIDTH_BUCKETS + 2; i++) {
      cache.setHeight("owner-a", 400 + i * 40, "t1", 500 + i, "sig");
    }
    expect(cache.stats("owner-a").widthBuckets).toHaveLength(MAX_WIDTH_BUCKETS);

    for (let i = 0; i < MAX_HEIGHT_ENTRIES_PER_BUCKET + 20; i++) {
      cache.setHeight("owner-a", 720, `turn-${i}`, 600, "sig");
    }
    expect(cache.stats("owner-a").entryCounts[720]).toBe(MAX_HEIGHT_ENTRIES_PER_BUCKET);
    expect(cache.getHeight("owner-a", 720, "turn-0", "sig")).toBeUndefined();
    expect(
      cache.getHeight("owner-a", 720, `turn-${MAX_HEIGHT_ENTRIES_PER_BUCKET + 19}`, "sig"),
    ).toEqual({ height: 600, exact: true });

    for (let i = 0; i < MAX_HEIGHT_OWNERS + 3; i++) {
      cache.setHeight(`owner-${i}`, 720, "t1", 500, "sig");
    }
    expect(cache.stats(`owner-${MAX_HEIGHT_OWNERS + 2}`).ownerCount).toBe(MAX_HEIGHT_OWNERS);
  });

  it("invalidates cached turn height on content signature change, explicit turn invalidation, or metrics change", () => {
    const cache = new TurnHeightCache();
    const sig1 = turnGeometrySignature({
      id: "t1",
      status: "inProgress",
      items: [{ id: "a1", type: "agentMessage", text: "short" }],
    });
    const sig2 = turnGeometrySignature({
      id: "t1",
      status: "completed",
      items: [{ id: "a1", type: "agentMessage", text: "short + expanded final text" }],
    });
    cache.setHeight("owner-a", 720, "t1", 400, sig1);
    expect(cache.getHeight("owner-a", 720, "t1", sig2)).toBeUndefined();

    cache.setHeight("owner-a", 720, "t1", 820, sig2);
    cache.invalidateTurn("owner-a", "t1");
    expect(cache.getInvalidationVersion("owner-a", "t1")).toBe(1);
    expect(cache.getHeight("owner-a", 720, "t1", sig2)).toBeUndefined();

    cache.setHeight("owner-a", 720, "t2", 700, "s");
    cache.invalidateMetrics("owner-a");
    expect(cache.getMetricsVersion("owner-a")).toBe(1);
    expect(cache.getHeight("owner-a", 720, "t2", "s")).toBeUndefined();

    // Offscreen stale signature pruning without waiting for unmounted nodes.
    cache.setHeight("owner-a", 720, "t3", 500, "sig-old");
    cache.setHeight("owner-a", 720, "t4", 600, "sig-same");
    const pruned = cache.pruneStaleSignatures(
      "owner-a",
      new Map([
        ["t3", "sig-new"],
        ["t4", "sig-same"],
      ]),
    );
    expect(Array.from(pruned)).toEqual(["t3"]);
    expect(cache.getHeight("owner-a", 720, "t3", "sig-old")).toBeUndefined();
    expect(cache.getHeight("owner-a", 720, "t4", "sig-same")).toEqual({ height: 600, exact: true });
  });

  it("quantizes prose content-box widths into 4px buckets", () => {
    expect(quantizeProseWidth(719.4)).toBe(720);
    expect(quantizeProseWidth(721.2)).toBe(720);
    expect(quantizeProseWidth(0)).toBe(0);
  });

  it("changes turnGeometrySignature when canFork capability flips", () => {
    const turn = {
      id: "t-fork",
      status: "completed",
      items: [{ id: "a1", type: "agentMessage", text: "Completed reply" }],
    };
    const withoutFork = turnGeometrySignature(turn, 0, 0, false);
    const withFork = turnGeometrySignature(turn, 0, 0, true);
    expect(withFork).not.toBe(withoutFork);
  });
});

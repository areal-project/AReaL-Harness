import { describe, expect, it, vi } from "vite-plus/test";
import {
  isStaleTurnResourceError,
  MAX_TURN_RESOURCE_ENTRIES,
  TurnResourceCache,
  type TurnResourceKey,
} from "./turnResourceCache.js";

function makeKey(overrides: Partial<TurnResourceKey> = {}): TurnResourceKey {
  return {
    connectionId: "conn-1",
    projectId: "proj-1",
    sourceThreadId: "thread-1",
    resourceKind: "turn-review",
    generation: "gen-1",
    turnId: "turn-1",
    itemId: "item-1",
    identitySig: "sig-1",
    ...overrides,
  };
}

describe("TurnResourceCache", () => {
  it("isolates entries by connectionId, sourceThreadId, resourceKind, generation, turnId, itemId, and identitySig", () => {
    const cache = new TurnResourceCache();
    const base = makeKey();
    cache.set(base, { label: "base" });
    cache.set(makeKey({ connectionId: "conn-2" }), { label: "other-conn" });
    cache.set(makeKey({ sourceThreadId: "inherited-parent" }), { label: "inherited" });
    cache.set(makeKey({ resourceKind: "tool-review" }), { label: "tool-review" });
    cache.set(makeKey({ itemId: "item-2" }), { label: "item-2" });

    expect(cache.get(base)).toMatchObject({ status: "ready", value: { label: "base" } });
    expect(cache.get(makeKey({ connectionId: "conn-2" }))).toMatchObject({
      status: "ready",
      value: { label: "other-conn" },
    });
    expect(cache.get(makeKey({ sourceThreadId: "inherited-parent" }))).toMatchObject({
      status: "ready",
      value: { label: "inherited" },
    });
    expect(cache.get(makeKey({ resourceKind: "tool-review" }))).toMatchObject({
      status: "ready",
      value: { label: "tool-review" },
    });
    expect(cache.get(makeKey({ itemId: "item-2" }))).toMatchObject({
      status: "ready",
      value: { label: "item-2" },
    });
  });

  it("deduplicates concurrent in-flight RPCs and serves subsequent remounts synchronously with 0 RPCs", async () => {
    const cache = new TurnResourceCache();
    const key = makeKey();
    let resolveRpc!: (value: { diff: string }) => void;
    const loader = vi.fn(
      () =>
        new Promise<{ diff: string }>((resolve) => {
          resolveRpc = resolve;
        }),
    );

    const p1 = cache.fetch(key, loader);
    const p2 = cache.fetch(key, loader);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(cache.isInFlight(key)).toBe(true);

    resolveRpc({ diff: "+hello" });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ diff: "+hello" });
    expect(r2).toEqual({ diff: "+hello" });
    expect(cache.isInFlight(key)).toBe(false);

    // Remount reads synchronously and issues 0 RPCs.
    expect(cache.get(key)).toMatchObject({ status: "ready", value: { diff: "+hello" } });
    const r3 = await cache.fetch(key, loader);
    expect(r3).toEqual({ diff: "+hello" });
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("caches error states to prevent retry loops and supports explicit forceRefresh retry", async () => {
    const cache = new TurnResourceCache();
    const key = makeKey({ resourceKind: "tool-details" });
    const loader = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error("RPC offline"))
      .mockResolvedValueOnce("recovered details");

    await expect(
      cache.fetch(key, loader, { formatError: () => "读取失败，请重试" }),
    ).rejects.toThrow("RPC offline");
    expect(cache.get(key)).toMatchObject({ status: "error", errorMessage: "读取失败，请重试" });

    // Non-forced remount reuses cached error without hammering RPC.
    await expect(cache.fetch(key, loader)).rejects.toThrow("RPC offline");
    expect(loader).toHaveBeenCalledTimes(1);

    // Explicit retry bypasses cached error and stores fresh success.
    await expect(cache.fetch(key, loader, { forceRefresh: true })).resolves.toBe(
      "recovered details",
    );
    expect(loader).toHaveBeenCalledTimes(2);
    expect(cache.get(key)).toMatchObject({ status: "ready", value: "recovered details" });
  });

  it("fences late completions from superseded generations or disposed connections", async () => {
    const cache = new TurnResourceCache();
    const gen1Key = makeKey({ generation: "gen-1" });
    const gen2Key = makeKey({ generation: "gen-2" });

    let resolveGen1!: (value: string) => void;
    const p1 = cache.fetch(
      gen1Key,
      () =>
        new Promise<string>((resolve) => {
          resolveGen1 = resolve;
        }),
    );

    // Advance generation before gen-1 settles.
    const p2 = cache.fetch(gen2Key, async () => "fresh-gen-2");
    await expect(p2).resolves.toBe("fresh-gen-2");

    // Late gen-1 completion must be fenced and must NOT enter cache.
    resolveGen1("stale-gen-1");
    await expect(p1).rejects.toSatisfy((err: unknown) => isStaleTurnResourceError(err));
    expect(cache.get(gen1Key)).toBeUndefined();
    expect(cache.get(gen2Key)).toMatchObject({ status: "ready", value: "fresh-gen-2" });

    // Dispose connection fences in-flight loads and clears cached entries for that connection only.
    const otherConnKey = makeKey({ connectionId: "conn-2", generation: "gen-1" });
    cache.set(otherConnKey, "keep-me");
    let resolveDisposed!: (value: string) => void;
    const pDisposed = cache.fetch(
      makeKey({ turnId: "turn-9", generation: "gen-2" }),
      () =>
        new Promise<string>((resolve) => {
          resolveDisposed = resolve;
        }),
    );
    cache.disposeConnection("conn-1");
    resolveDisposed("late-after-disconnect");
    await expect(pDisposed).rejects.toSatisfy((err: unknown) => isStaleTurnResourceError(err));
    expect(cache.get(gen2Key)).toBeUndefined();
    expect(cache.get(otherConnKey)).toMatchObject({ status: "ready", value: "keep-me" });
  });

  it("enforces both entry count cap (max 256) and retained byte budget for large reviews", async () => {
    // 1. Entry count cap
    const countCache = new TurnResourceCache();
    for (let i = 0; i < MAX_TURN_RESOURCE_ENTRIES + 25; i += 1) {
      countCache.set(makeKey({ turnId: `t-${i}` }), { ok: i });
    }
    expect(countCache.stats().entryCount).toBe(MAX_TURN_RESOURCE_ENTRIES);
    expect(countCache.get(makeKey({ turnId: "t-0" }))).toBeUndefined();
    expect(
      countCache.get(makeKey({ turnId: `t-${MAX_TURN_RESOURCE_ENTRIES + 24}` })),
    ).toMatchObject({ status: "ready", value: { ok: MAX_TURN_RESOURCE_ENTRIES + 24 } });

    // 2. Retained byte budget cap
    const byteCache = new TurnResourceCache({ maxEntries: 256, maxBytes: 4096 });
    const chunkA = "a".repeat(900); // ~1840 bytes
    const chunkB = "b".repeat(900); // ~1840 bytes
    const chunkC = "c".repeat(900); // ~1840 bytes -> forces eviction of A!
    byteCache.set(makeKey({ turnId: "big-a" }), chunkA);
    byteCache.set(makeKey({ turnId: "big-b" }), chunkB);
    expect(byteCache.stats().entryCount).toBe(2);
    expect(byteCache.stats().totalBytes).toBeLessThanOrEqual(4096);

    byteCache.set(makeKey({ turnId: "big-c" }), chunkC);
    expect(byteCache.stats().totalBytes).toBeLessThanOrEqual(4096);
    expect(byteCache.get(makeKey({ turnId: "big-a" }))).toBeUndefined();
    expect(byteCache.get(makeKey({ turnId: "big-c" }))).toMatchObject({
      status: "ready",
      value: chunkC,
    });

    // 3. Single review larger than total byte budget delivers value without retaining over budget.
    const huge = "x".repeat(5000);
    const delivered = await byteCache.fetch(makeKey({ turnId: "huge" }), async () => huge);
    expect(delivered).toBe(huge);
    expect(byteCache.get(makeKey({ turnId: "huge" }))).toBeUndefined();
    expect(byteCache.stats().totalBytes).toBeLessThanOrEqual(4096);
  });
});

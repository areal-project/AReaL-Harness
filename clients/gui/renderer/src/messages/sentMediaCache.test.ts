import { describe, expect, it, vi } from "vite-plus/test";
import {
  MAX_SENT_MEDIA_BYTES,
  MAX_SENT_MEDIA_ENTRIES,
  SentMediaCache,
  StaleSentMediaError,
  type SentMediaKey,
} from "./sentMediaCache.js";

function makeMediaKey(overrides: Partial<SentMediaKey> = {}): SentMediaKey {
  return {
    connectionId: "conn-1",
    sourceThreadId: "thread-1",
    resourceKind: "attachment-image",
    generation: "gen-1",
    turnId: "turn-1",
    itemId: "item-1",
    uri: "areal://blob/img-1",
    ...overrides,
  };
}

function createHarness(options?: { maxEntries?: number; maxBytes?: number }) {
  let seq = 0;
  const created: string[] = [];
  const revoked: string[] = [];
  const createObjectUrl = vi.fn((_blob: Blob) => {
    seq += 1;
    const url = `blob:test/${seq}`;
    created.push(url);
    return url;
  });
  const revokeObjectUrl = vi.fn((url: string) => {
    revoked.push(url);
  });
  const cache = new SentMediaCache({
    ...options,
    createObjectUrl,
    revokeObjectUrl,
  });
  return { cache, created, revoked, createObjectUrl, revokeObjectUrl };
}

describe("SentMediaCache", () => {
  it("isolates by connectionId, sourceThreadId, resourceKind, generation, turnId, itemId, and uri", () => {
    const { cache, createObjectUrl, revokeObjectUrl } = createHarness();
    const leaseA = cache.putAndAcquire(makeMediaKey(), {
      bytes: new Uint8Array([1, 2, 3]),
      mime: "image/png",
    });
    const leaseInherited = cache.putAndAcquire(makeMediaKey({ sourceThreadId: "parent-thread" }), {
      bytes: new Uint8Array([4, 5, 6]),
      mime: "image/png",
    });
    const leaseAudio = cache.putAndAcquire(makeMediaKey({ resourceKind: "attachment-audio" }), {
      bytes: new Uint8Array([7, 8, 9]),
      mime: "audio/mpeg",
    });

    expect(leaseA.entry.url).not.toBe(leaseInherited.entry.url);
    expect(leaseA.entry.url).not.toBe(leaseAudio.entry.url);
    expect(createObjectUrl).toHaveBeenCalledTimes(3);

    leaseA.release();
    leaseInherited.release();
    leaseAudio.release();
    // Last component unmount keeps warm LRU entries intact without revoking!
    expect(revokeObjectUrl).toHaveBeenCalledTimes(0);

    cache.disposeAll();
    expect(revokeObjectUrl).toHaveBeenCalledTimes(3);
    expect(cache.stats().liveUrlCount).toBe(0);
  });

  it("keeps warm LRU entry across unmount/remount with 0 redundant fetches and preserves dimensions", async () => {
    const { cache, createObjectUrl, revokeObjectUrl } = createHarness();
    const key = makeMediaKey();
    const loader = vi.fn(async () => ({
      bytes: new Uint8Array(128),
      mime: "image/png",
    }));

    const lease1 = await cache.fetchAndAcquire(key, loader);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(createObjectUrl).toHaveBeenCalledTimes(1);

    cache.updateDimensions(key, 640, 480);
    // Component unmounts -> release lease, warm entry stays intact without revoking.
    lease1.release();
    lease1.release(); // idempotent release
    expect(revokeObjectUrl).toHaveBeenCalledTimes(0);
    expect(cache.stats().activeLeases).toBe(0);

    // Component remounts -> synchronous hit with preserved naturalWidth/naturalHeight and 0 IPC!
    const syncHit = cache.get(key);
    expect(syncHit).toMatchObject({
      url: lease1.entry.url,
      mime: "image/png",
      bytes: 128,
      naturalWidth: 640,
      naturalHeight: 480,
    });
    const lease2 = await cache.fetchAndAcquire(key, loader);
    expect(loader).toHaveBeenCalledTimes(1);
    expect(lease2.entry.url).toBe(lease1.entry.url);

    // Dispose while leased -> MUST NOT revoke yet!
    cache.disposeConnection("conn-1");
    expect(revokeObjectUrl).toHaveBeenCalledTimes(0);

    // Once last consumer releases -> revokes strictly once!
    lease2.release();
    expect(revokeObjectUrl).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrl).toHaveBeenCalledWith(lease1.entry.url);
    expect(cache.stats().createdUrlCount).toBe(cache.stats().revokedUrlCount);
  });

  it("protects leased media from eviction and enforces both entry count (64) and byte budget (64MB) with exact revoke parity", () => {
    expect(MAX_SENT_MEDIA_ENTRIES).toBe(64);
    expect(MAX_SENT_MEDIA_BYTES).toBe(64 * 1024 * 1024);

    // Byte budget + leased protection check
    const { cache, created, revoked } = createHarness({ maxEntries: 4, maxBytes: 1024 });

    // Entry 0 stays leased (simulating currently mounted/playing media).
    const leased0 = cache.putAndAcquire(makeMediaKey({ uri: "u0" }), {
      bytes: new Uint8Array(400),
      mime: "audio/mpeg",
    });
    // Entries 1 & 2 are unleased (scrolled away).
    const l1 = cache.putAndAcquire(makeMediaKey({ uri: "u1" }), {
      bytes: new Uint8Array(400),
      mime: "image/png",
    });
    l1.release();
    // Adding u2 (400B -> total 1200B > 1024B) must evict unleased u1 (NOT leased u0!) and revoke u1 immediately.
    const l2 = cache.putAndAcquire(makeMediaKey({ uri: "u2" }), {
      bytes: new Uint8Array(400),
      mime: "image/png",
    });
    expect(cache.peek(makeMediaKey({ uri: "u0" }))).toBeDefined();
    expect(cache.peek(makeMediaKey({ uri: "u1" }))).toBeUndefined();
    expect(revoked).toEqual([l1.entry.url]);

    // Adding u3 (400B) while u0 and u2 are BOTH leased: must detach u0 from cache map without revoking yet.
    const l3 = cache.putAndAcquire(makeMediaKey({ uri: "u3" }), {
      bytes: new Uint8Array(400),
      mime: "image/png",
    });
    expect(cache.stats().totalBytes).toBeLessThanOrEqual(1024);
    // u0 is still leased so its URL must NOT be revoked yet!
    expect(revoked).not.toContain(leased0.entry.url);

    // Releasing u0 now revokes its URL strictly once.
    leased0.release();
    expect(revoked).toContain(leased0.entry.url);

    l2.release();
    l3.release();
    cache.disposeAll();

    // Exact 1:1 parity: every created Blob URL was revoked strictly once.
    expect(revoked.length).toBe(created.length);
    expect(new Set(revoked).size).toBe(created.length);
    expect(cache.stats().liveUrlCount).toBe(0);
  });

  it("enforces entry count cap of 64 and revokes evicted unleased entries with exact 1:1 count", () => {
    const { cache, createObjectUrl, revokeObjectUrl } = createHarness();
    for (let i = 0; i < MAX_SENT_MEDIA_ENTRIES + 20; i += 1) {
      const lease = cache.putAndAcquire(makeMediaKey({ uri: `blob-${i}` }), {
        bytes: new Uint8Array(64),
        mime: "image/png",
      });
      lease.release();
    }
    expect(cache.stats().entryCount).toBe(MAX_SENT_MEDIA_ENTRIES);
    expect(revokeObjectUrl).toHaveBeenCalledTimes(20);

    cache.disposeAll();
    expect(createObjectUrl).toHaveBeenCalledTimes(MAX_SENT_MEDIA_ENTRIES + 20);
    expect(revokeObjectUrl).toHaveBeenCalledTimes(MAX_SENT_MEDIA_ENTRIES + 20);
    expect(cache.stats().liveUrlCount).toBe(0);
  });

  it("deduplicates concurrent fetches, skips Blob URL creation if all waiters abort, and fences disposed connections", async () => {
    const { cache, createObjectUrl, revokeObjectUrl } = createHarness();

    // 1. Partial abort: waiter A aborts, waiter B receives valid lease with 1 RPC & 1 Blob URL.
    let resolveLoad!: (val: { bytes: Uint8Array; mime: string }) => void;
    const loader = vi.fn(
      () =>
        new Promise<{ bytes: Uint8Array; mime: string }>((resolve) => {
          resolveLoad = resolve;
        }),
    );
    const abortA = new AbortController();
    const pA = cache.fetchAndAcquire(makeMediaKey({ uri: "shared" }), loader, {
      signal: abortA.signal,
    });
    const pB = cache.fetchAndAcquire(makeMediaKey({ uri: "shared" }), loader);
    expect(loader).toHaveBeenCalledTimes(1);

    abortA.abort();
    await expect(pA).rejects.toThrow();

    resolveLoad({ bytes: new Uint8Array(32), mime: "image/png" });
    const leaseB = await pB;
    expect(createObjectUrl).toHaveBeenCalledTimes(1);
    leaseB.release();

    // 2. All waiters abort -> 0 Blob URLs created!
    let resolveAllAborted!: (val: { bytes: Uint8Array; mime: string }) => void;
    const abortOnly = new AbortController();
    const pOnly = cache.fetchAndAcquire(
      makeMediaKey({ uri: "aborted-only" }),
      () =>
        new Promise((resolve) => {
          resolveAllAborted = resolve;
        }),
      { signal: abortOnly.signal },
    );
    abortOnly.abort();
    await expect(pOnly).rejects.toThrow();
    resolveAllAborted({ bytes: new Uint8Array(32), mime: "image/png" });
    await Promise.resolve();
    expect(createObjectUrl).toHaveBeenCalledTimes(1);

    // 3. Dispose connection fences in-flight fetch.
    let resolveFenced!: (val: { bytes: Uint8Array; mime: string }) => void;
    const pFenced = cache.fetchAndAcquire(
      makeMediaKey({ uri: "fenced" }),
      () =>
        new Promise((resolve) => {
          resolveFenced = resolve;
        }),
    );
    cache.disposeConnection("conn-1");
    await expect(pFenced).rejects.toBeInstanceOf(StaleSentMediaError);
    resolveFenced({ bytes: new Uint8Array(32), mime: "image/png" });
    await Promise.resolve();

    expect(createObjectUrl).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrl).toHaveBeenCalledTimes(1);
    expect(cache.stats().liveUrlCount).toBe(0);
  });
});

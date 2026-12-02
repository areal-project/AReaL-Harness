import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  SESSION_DISPLAY_CACHE_MS,
  sanitizeSessionDisplay,
  sessionDisplayKey,
  type SessionRead,
} from "@areal/client";
import { createDesktopSessionCache } from "./desktop-session-cache.js";

function sampleSession(overrides: Partial<SessionRead> = {}): SessionRead {
  return {
    connectionId: "conn-1",
    gatewayGeneration: "gw-1",
    subscriptionId: "sub-1",
    sequence: 0,
    projectId: "proj-local",
    serviceGeneration: "gen-1",
    threadId: "thread-1",
    view: "conversation",
    snapshot: {
      cwd: "/tmp/proj",
      thread: {
        id: "thread-1",
        sessionId: "thread-1",
        preview: "hello",
        turns: [
          {
            id: "turn-1",
            status: "completed",
            items: [{ type: "agentMessage", id: "item-1", text: "cached body" }],
          },
        ],
        desktop: {
          archived: false,
          queue: { items: [{ id: "q-1", status: "queued" }] },
          interactions: [{ id: "i-1", status: "pending" }],
          interactionRevision: 7,
          promptPrediction: { status: "ready", text: "stale prediction" },
          receipts: [{ id: "r-1" }],
        },
      },
      history: { snapshotId: "snap-1", nextCursor: null, complete: true },
    },
    ...overrides,
  } as SessionRead;
}

describe("desktop session display cache", () => {
  it("strips live controls and receipts before caching and marks cachedDisplay", () => {
    const sanitized = sanitizeSessionDisplay(sampleSession());
    expect(sanitized.cachedDisplay).toBe(true);
    const desktop = (sanitized.snapshot as { thread: { desktop: Record<string, unknown> } }).thread
      .desktop;
    expect(desktop.queue).toBeUndefined();
    expect(desktop.interactions).toBeUndefined();
    expect(desktop.interactionRevision).toBeUndefined();
    expect(desktop.promptPrediction).toBeUndefined();
    expect(desktop.receipts).toBeUndefined();
    expect(desktop.archived).toBe(false);
  });

  it("synchronously peeks saved local sessions and isolates by hostId, projectId, and threadId", async () => {
    const cache = createDesktopSessionCache("areal-ui://app");
    try {
      const session = sampleSession({
        access: { kind: "persisted", readOnly: true, snapshotId: "snap-1" },
      });
      await cache.saveSession?.(session, "host-a");

      // 同 host/project/thread 同步命中且已剥离运行态控件
      const hit = cache.peekSession?.({
        hostId: "host-a",
        projectId: "proj-local",
        threadId: "thread-1",
      });
      expect(hit).toBeDefined();
      expect(hit?.cachedDisplay).toBe(true);
      expect(
        (hit!.snapshot as { thread: { desktop: Record<string, unknown> } }).thread.desktop.queue,
      ).toBeUndefined();

      // 不同 hostId 或不同执行项目（如 Worktree）绝不串用
      expect(
        cache.peekSession?.({
          hostId: "host-b",
          projectId: "proj-local",
          threadId: "thread-1",
        }),
      ).toBeUndefined();
      expect(
        cache.peekSession?.({
          hostId: "host-a",
          projectId: "proj-worktree-2",
          threadId: "thread-1",
        }),
      ).toBeUndefined();
    } finally {
      cache.dispose();
    }
  });

  it("excludes cloud sessions from local display cache", async () => {
    const cache = createDesktopSessionCache("areal-ui://app");
    try {
      const cloud = sampleSession({ projectId: "cloud-session:src:rec", threadId: "t-cloud" });
      await cache.saveSession?.(cloud, "host-a");
      expect(
        cache.peekSession?.({
          hostId: "host-a",
          projectId: "cloud-session:src:rec",
          threadId: "t-cloud",
        }),
      ).toBeUndefined();
    } finally {
      cache.dispose();
    }
  });

  it("keys display cache independently of serviceGeneration so hibernated projects still hit", () => {
    const a = sessionDisplayKey("host-1", { projectId: "proj-1", threadId: "thread-1" });
    const b = sessionDisplayKey("host-1", { projectId: "proj-1", threadId: "thread-1" });
    const otherWorktree = sessionDisplayKey("host-1", {
      projectId: "proj-wt",
      threadId: "thread-1",
    });
    expect(a).toBe(b);
    expect(a).not.toBe(otherWorktree);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("enforces 30-minute TTL across RAM peekSession, IndexedDB prewarmSessions, and loadSession", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));

    const records = new Map<string, unknown>();
    const fakeIdb = {
      open: () => {
        const req: Record<string, unknown> = {};
        const db = {
          objectStoreNames: { contains: () => true },
          close: () => {},
          transaction: () => {
            const tx: Record<string, unknown> = {};
            const complete = () => {
              queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.());
            };
            return Object.assign(tx, {
              objectStore: () => ({
                get: (key: string) => {
                  const getReq: Record<string, unknown> = {};
                  queueMicrotask(() => {
                    getReq.result = records.get(key);
                    (getReq.onsuccess as (() => void) | undefined)?.();
                    complete();
                  });
                  return getReq;
                },
                put: (value: { key: string }) => {
                  records.set(value.key, value);
                  complete();
                },
                delete: (key: string) => {
                  records.delete(key);
                  complete();
                },
                count: () => {
                  const countReq: Record<string, unknown> = { result: records.size };
                  queueMicrotask(() => (countReq.onsuccess as (() => void) | undefined)?.());
                  return countReq;
                },
              }),
            });
          },
        };
        queueMicrotask(() => {
          req.result = db;
          (req.onsuccess as (() => void) | undefined)?.();
        });
        return req;
      },
    };
    vi.stubGlobal("indexedDB", fakeIdb);

    const writer = createDesktopSessionCache("areal-ui://app");
    const reader = createDesktopSessionCache("areal-ui://app");
    try {
      await writer.saveSession?.(sampleSession({ threadId: "t-ttl" }), "host-a");
      expect(
        writer.peekSession?.({ hostId: "host-a", projectId: "proj-local", threadId: "t-ttl" }),
      ).toBeDefined();

      // 未过 30 分钟时，跨实例从 IndexedDB 预热与 loadSession 均可命中
      vi.advanceTimersByTime(SESSION_DISPLAY_CACHE_MS - 1_000);
      await reader.prewarmSessions?.("host-a", [{ projectId: "proj-local", threadId: "t-ttl" }]);
      expect(
        reader.peekSession?.({ hostId: "host-a", projectId: "proj-local", threadId: "t-ttl" }),
      ).toBeDefined();

      // 超过 30 分钟后：RAM peekSession、IDB prewarmSessions 与 loadSession 全部失效并清理
      vi.advanceTimersByTime(1_001);
      expect(
        writer.peekSession?.({ hostId: "host-a", projectId: "proj-local", threadId: "t-ttl" }),
      ).toBeUndefined();
      expect(
        await writer.loadSession?.({
          hostId: "host-a",
          projectId: "proj-local",
          threadId: "t-ttl",
        }),
      ).toBeUndefined();

      // 重新写入一条未过期的记录，再推进超过 30 分钟验证 prewarmSessions 不会复活过期 IDB 项
      await writer.saveSession?.(sampleSession({ threadId: "t-prewarm" }), "host-a");
      vi.advanceTimersByTime(SESSION_DISPLAY_CACHE_MS + 1);
      await reader.prewarmSessions?.("host-a", [
        { projectId: "proj-local", threadId: "t-prewarm" },
      ]);
      expect(
        reader.peekSession?.({ hostId: "host-a", projectId: "proj-local", threadId: "t-prewarm" }),
      ).toBeUndefined();
    } finally {
      writer.dispose();
      reader.dispose();
    }
  });

  it("does not delete a concurrently saved fresh IDB record during expired cleanup", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));

    const records = new Map<string, unknown>();
    const pendingDeleteTxSteps: (() => void)[] = [];
    let holdReadWriteGets = false;

    const fakeIdb = {
      open: () => {
        const req: Record<string, unknown> = {};
        const db = {
          objectStoreNames: { contains: () => true },
          close: () => {},
          transaction: (_store: string, mode: "readonly" | "readwrite") => {
            const tx: Record<string, unknown> = {};
            const complete = () => {
              queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.());
            };
            return Object.assign(tx, {
              objectStore: () => ({
                get: (key: string) => {
                  const getReq: Record<string, unknown> = {};
                  const deliver = () => {
                    getReq.result = records.get(key);
                    (getReq.onsuccess as (() => void) | undefined)?.();
                    complete();
                  };
                  if (mode === "readwrite" && holdReadWriteGets) {
                    pendingDeleteTxSteps.push(deliver);
                  } else {
                    queueMicrotask(deliver);
                  }
                  return getReq;
                },
                put: (value: { key: string }) => {
                  records.set(value.key, value);
                  complete();
                },
                delete: (key: string) => {
                  records.delete(key);
                  complete();
                },
                count: () => {
                  const countReq: Record<string, unknown> = { result: records.size };
                  queueMicrotask(() => (countReq.onsuccess as (() => void) | undefined)?.());
                  return countReq;
                },
              }),
            });
          },
        };
        queueMicrotask(() => {
          req.result = db;
          (req.onsuccess as (() => void) | undefined)?.();
        });
        return req;
      },
    };
    vi.stubGlobal("indexedDB", fakeIdb);

    const writer = createDesktopSessionCache("areal-ui://app");
    const reader = createDesktopSessionCache("areal-ui://app");
    const coldReader = createDesktopSessionCache("areal-ui://app");
    try {
      await writer.saveSession?.(
        sampleSession({
          threadId: "t-race",
          snapshot: {
            cwd: "/tmp/proj",
            thread: {
              id: "t-race",
              sessionId: "t-race",
              turns: [
                {
                  id: "t1",
                  status: "completed",
                  items: [{ type: "agentMessage", id: "i1", text: "old-body" }],
                },
              ],
            },
          },
        }),
        "host-a",
      );

      // 超过 30 分钟：触发 reader.loadSession 发现旧记录过期，暂停其清理写事务
      vi.advanceTimersByTime(SESSION_DISPLAY_CACHE_MS + 1);
      holdReadWriteGets = true;
      expect(
        await reader.loadSession?.({
          hostId: "host-a",
          projectId: "proj-local",
          threadId: "t-race",
        }),
      ).toBeUndefined();
      expect(pendingDeleteTxSteps).toHaveLength(1);

      // 并发保存同 key 的新鲜记录
      holdReadWriteGets = false;
      await writer.saveSession?.(
        sampleSession({
          threadId: "t-race",
          snapshot: {
            cwd: "/tmp/proj",
            thread: {
              id: "t-race",
              sessionId: "t-race",
              turns: [
                {
                  id: "t2",
                  status: "completed",
                  items: [{ type: "agentMessage", id: "i2", text: "fresh-body" }],
                },
              ],
            },
          },
        }),
        "host-a",
      );

      // 放行迟到的过期清理事务：同一写事务内复读发现已刷新，绝不能删掉刚保存的新记录
      for (const step of pendingDeleteTxSteps) step();
      await Promise.resolve();
      await Promise.resolve();

      const fromColdIdb = await coldReader.loadSession?.({
        hostId: "host-a",
        projectId: "proj-local",
        threadId: "t-race",
      });
      expect(fromColdIdb).toBeDefined();
      expect(
        (
          fromColdIdb!.snapshot as {
            thread: { turns: { items: { text: string }[] }[] };
          }
        ).thread.turns[0].items[0].text,
      ).toBe("fresh-body");
    } finally {
      writer.dispose();
      reader.dispose();
      coldReader.dispose();
    }
  });

  it("prevents in-flight loadSession and prewarmSessions reads from repopulating RAM after deleteSession", async () => {
    const records = new Map<string, unknown>();
    const pendingReadGets: (() => void)[] = [];
    let holdReadonlyGets = false;

    const fakeIdb = {
      open: () => {
        const req: Record<string, unknown> = {};
        const db = {
          objectStoreNames: { contains: () => true },
          close: () => {},
          transaction: (_store: string, mode: "readonly" | "readwrite") => {
            const tx: Record<string, unknown> = {};
            const complete = () => {
              queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.());
            };
            return Object.assign(tx, {
              objectStore: () => ({
                get: (key: string) => {
                  const getReq: Record<string, unknown> = {};
                  const snapshotValue = records.get(key);
                  const deliver = () => {
                    getReq.result = snapshotValue;
                    (getReq.onsuccess as (() => void) | undefined)?.();
                    complete();
                  };
                  if (mode === "readonly" && holdReadonlyGets) {
                    pendingReadGets.push(deliver);
                  } else {
                    queueMicrotask(deliver);
                  }
                  return getReq;
                },
                put: (value: { key: string }) => {
                  records.set(value.key, value);
                  complete();
                },
                delete: (key: string) => {
                  records.delete(key);
                  complete();
                },
                count: () => {
                  const countReq: Record<string, unknown> = { result: records.size };
                  queueMicrotask(() => (countReq.onsuccess as (() => void) | undefined)?.());
                  return countReq;
                },
              }),
            });
          },
        };
        queueMicrotask(() => {
          req.result = db;
          (req.onsuccess as (() => void) | undefined)?.();
        });
        return req;
      },
    };
    vi.stubGlobal("indexedDB", fakeIdb);

    const writer = createDesktopSessionCache("areal-ui://app");
    const reader = createDesktopSessionCache("areal-ui://app");
    const verifier = createDesktopSessionCache("areal-ui://app");
    try {
      await writer.saveSession?.(sampleSession({ threadId: "t-del-load" }), "host-a");
      await writer.saveSession?.(sampleSession({ threadId: "t-del-prewarm" }), "host-a");

      // 1. loadSession 在途读到旧快照，期间 deleteSession 删除该 key -> 放行读回调后 RAM 与 IDB 均必须未命中。
      holdReadonlyGets = true;
      const inflightLoad = reader.loadSession?.({
        hostId: "host-a",
        projectId: "proj-local",
        threadId: "t-del-load",
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(pendingReadGets).toHaveLength(1);

      await reader.deleteSession?.({
        hostId: "host-a",
        projectId: "proj-local",
        threadId: "t-del-load",
      });
      pendingReadGets.shift()?.();
      expect(await inflightLoad).toBeUndefined();
      expect(
        reader.peekSession?.({
          hostId: "host-a",
          projectId: "proj-local",
          threadId: "t-del-load",
        }),
      ).toBeUndefined();

      // 2. prewarmSessions 在途读到旧快照，期间 deleteSession 删除该 key -> 放行预热回调后 RAM 绝不能复活。
      const inflightPrewarm = reader.prewarmSessions?.("host-a", [
        { projectId: "proj-local", threadId: "t-del-prewarm" },
      ]);
      await Promise.resolve();
      await Promise.resolve();
      expect(pendingReadGets).toHaveLength(1);

      await reader.deleteSession?.({
        hostId: "host-a",
        projectId: "proj-local",
        threadId: "t-del-prewarm",
      });
      pendingReadGets.shift()?.();
      await inflightPrewarm;
      expect(
        reader.peekSession?.({
          hostId: "host-a",
          projectId: "proj-local",
          threadId: "t-del-prewarm",
        }),
      ).toBeUndefined();

      // 3. 新实例从 IDB 确认两条均已删除
      holdReadonlyGets = false;
      expect(
        await verifier.loadSession?.({
          hostId: "host-a",
          projectId: "proj-local",
          threadId: "t-del-load",
        }),
      ).toBeUndefined();
      expect(
        await verifier.loadSession?.({
          hostId: "host-a",
          projectId: "proj-local",
          threadId: "t-del-prewarm",
        }),
      ).toBeUndefined();
    } finally {
      writer.dispose();
      reader.dispose();
      verifier.dispose();
    }
  });

  it("guards in-instance keyVersion, aborted IDB transactions, oversized payloads, and blocked storage getters", async () => {
    const records = new Map<string, unknown>();
    let abortDeletes = false;
    let abortPutThreadId: string | undefined;
    let holdOpen: (() => void) | undefined;

    const fakeIdb = {
      open: () => {
        const req: Record<string, unknown> = {};
        const db = {
          objectStoreNames: { contains: () => true },
          close: () => {},
          transaction: () => {
            const tx: Record<string, unknown> = {};
            const complete = () => {
              queueMicrotask(() => (tx.oncomplete as (() => void) | undefined)?.());
            };
            return Object.assign(tx, {
              objectStore: () => ({
                get: (key: string) => {
                  const getReq: Record<string, unknown> = {};
                  queueMicrotask(() => {
                    getReq.result = records.get(key);
                    (getReq.onsuccess as (() => void) | undefined)?.();
                    complete();
                  });
                  return getReq;
                },
                put: (value: { key: string; threadId?: string }) => {
                  if (abortPutThreadId && value.threadId === abortPutThreadId) {
                    queueMicrotask(() => (tx.onabort as (() => void) | undefined)?.());
                    return;
                  }
                  records.set(value.key, value);
                  complete();
                },
                delete: (key: string) => {
                  if (abortDeletes) {
                    queueMicrotask(() => (tx.onabort as (() => void) | undefined)?.());
                    return;
                  }
                  records.delete(key);
                  complete();
                },
                count: () => {
                  const countReq: Record<string, unknown> = { result: records.size };
                  queueMicrotask(() => (countReq.onsuccess as (() => void) | undefined)?.());
                  return countReq;
                },
              }),
            });
          },
        };
        const finishOpen = () => {
          req.result = db;
          (req.onsuccess as (() => void) | undefined)?.();
        };
        if (holdOpen === null) {
          holdOpen = finishOpen;
        } else {
          queueMicrotask(finishOpen);
        }
        return req;
      },
    };
    vi.stubGlobal("indexedDB", fakeIdb);

    const cache = createDesktopSessionCache("areal-ui://single-store-test");
    const reader = createDesktopSessionCache("areal-ui://single-store-test");
    try {
      // 1. saveSession 等待 openDatabase 期间被同实例 deleteSession 覆盖：恢复后因 keyVersion 变化绝不落盘旧值。
      holdOpen = null as unknown as () => void;
      const staleSave = cache.saveSession?.(sampleSession({ threadId: "t-superseded" }), "host-a");
      const deleteWhileOpening = cache.deleteSession?.({
        hostId: "host-a",
        projectId: "proj-local",
        threadId: "t-superseded",
      });
      expect(
        cache.peekSession?.({
          hostId: "host-a",
          projectId: "proj-local",
          threadId: "t-superseded",
        }),
      ).toBeUndefined();
      (holdOpen as (() => void) | undefined)?.();
      holdOpen = undefined;
      await Promise.all([staleSave, deleteWhileOpening]);
      expect(
        await reader.loadSession?.({
          hostId: "host-a",
          projectId: "proj-local",
          threadId: "t-superseded",
        }),
      ).toBeUndefined();

      // 2. deleteSession IDB 事务中止后，同实例 prewarmSessions / loadSession 不复活旧记录。
      await cache.saveSession?.(sampleSession({ threadId: "t-abort-del" }), "host-a");
      abortDeletes = true;
      await cache.deleteSession?.({
        hostId: "host-a",
        projectId: "proj-local",
        threadId: "t-abort-del",
      });
      abortDeletes = false;
      await cache.prewarmSessions?.("host-a", [
        { projectId: "proj-local", threadId: "t-abort-del" },
      ]);
      expect(
        cache.peekSession?.({ hostId: "host-a", projectId: "proj-local", threadId: "t-abort-del" }),
      ).toBeUndefined();
      expect(
        await cache.loadSession?.({
          hostId: "host-a",
          projectId: "proj-local",
          threadId: "t-abort-del",
        }),
      ).toBeUndefined();

      // 3. saveSession(NEW) IDB put 事务中止：RAM 立即返回 NEW，被淘汰后不回退 IDB 旧值；后续提交后冷读返回新值。
      await cache.saveSession?.(sampleSession({ threadId: "t-abort-put" }), "host-a");
      abortPutThreadId = "t-abort-put";
      await cache.saveSession?.(
        sampleSession({
          threadId: "t-abort-put",
          snapshot: {
            cwd: "/tmp/proj",
            thread: {
              id: "t-abort-put",
              sessionId: "t-abort-put",
              turns: [
                {
                  id: "t-new",
                  status: "completed",
                  items: [{ type: "agentMessage", id: "i-new", text: "new-body" }],
                },
              ],
            },
          },
        }),
        "host-a",
      );
      const fromRam = cache.peekSession?.({
        hostId: "host-a",
        projectId: "proj-local",
        threadId: "t-abort-put",
      });
      expect(
        (fromRam!.snapshot as { thread: { turns: { items: { text: string }[] }[] } }).thread
          .turns[0].items[0].text,
      ).toBe("new-body");
      for (let i = 0; i < 65; ++i) {
        await cache.saveSession?.(sampleSession({ threadId: `filler-${i}` }), "host-a");
      }
      expect(
        await cache.loadSession?.({
          hostId: "host-a",
          projectId: "proj-local",
          threadId: "t-abort-put",
        }),
      ).toBeUndefined();
      abortPutThreadId = undefined;
      await cache.saveSession?.(
        sampleSession({
          threadId: "t-abort-put",
          snapshot: {
            cwd: "/tmp/proj",
            thread: {
              id: "t-abort-put",
              sessionId: "t-abort-put",
              turns: [
                {
                  id: "t-ok",
                  status: "completed",
                  items: [{ type: "agentMessage", id: "i-ok", text: "committed-new-body" }],
                },
              ],
            },
          },
        }),
        "host-a",
      );
      const cold = await reader.loadSession?.({
        hostId: "host-a",
        projectId: "proj-local",
        threadId: "t-abort-put",
      });
      expect(
        (cold!.snapshot as { thread: { turns: { items: { text: string }[] }[] } }).thread.turns[0]
          .items[0].text,
      ).toBe("committed-new-body");

      // 4. 超过 512 KiB 的新权威正文会淘汰同 key 之前缓存的小快照。
      await cache.saveSession?.(sampleSession({ threadId: "t-oversize" }), "host-a");
      await cache.saveSession?.(
        sampleSession({
          threadId: "t-oversize",
          snapshot: {
            cwd: "/tmp/proj",
            thread: {
              id: "t-oversize",
              sessionId: "t-oversize",
              turns: [
                {
                  id: "t-big",
                  status: "completed",
                  items: [{ type: "agentMessage", id: "i-big", text: "x".repeat(300_000) }],
                },
              ],
            },
          },
        }),
        "host-a",
      );
      expect(
        cache.peekSession?.({ hostId: "host-a", projectId: "proj-local", threadId: "t-oversize" }),
      ).toBeUndefined();
      expect(
        await reader.loadSession?.({
          hostId: "host-a",
          projectId: "proj-local",
          threadId: "t-oversize",
        }),
      ).toBeUndefined();

      // 5. 存储访问受限抛出 SecurityError 时，deleteSession 仍同步清空 RAM 且不抛错拒绝。
      await cache.saveSession?.(sampleSession({ threadId: "t-sec" }), "host-a");
      const originalDesc = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
      Object.defineProperty(globalThis, "indexedDB", {
        configurable: true,
        get() {
          throw new DOMException("SecurityError", "SecurityError");
        },
      });
      try {
        await expect(
          cache.deleteSession?.({
            hostId: "host-a",
            projectId: "proj-local",
            threadId: "t-sec",
          }),
        ).resolves.toBeUndefined();
        expect(
          cache.peekSession?.({ hostId: "host-a", projectId: "proj-local", threadId: "t-sec" }),
        ).toBeUndefined();
      } finally {
        if (originalDesc) {
          Object.defineProperty(globalThis, "indexedDB", originalDesc);
        }
      }
    } finally {
      cache.dispose();
      reader.dispose();
    }
  });
});

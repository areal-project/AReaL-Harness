import {
  SESSION_DISPLAY_CACHE_MS,
  sanitizeSessionDisplay,
  type HostReadCache,
  type SessionRead,
} from "@areal/client";

const DB_NAME = "areal-session-display-cache-v1";
const DB_VERSION = 1;
const STORE_NAME = "sessions";
const MAX_RAM_ENTRIES = 64;
const MAX_RAM_BYTES = 16 * 1024 * 1024;
const MAX_IDB_ENTRIES = 120;
const MAX_ENTRY_BYTES = 512 * 1024;

type StoredEntry = {
  key: string;
  origin: string;
  hostId: string;
  projectId: string;
  threadId: string;
  updatedAt: number;
  expiresAt?: number;
  approxBytes: number;
  session: SessionRead;
};

function getIndexedDB(): IDBFactory | undefined {
  try {
    return typeof globalThis !== "undefined" ? globalThis.indexedDB : undefined;
  } catch {
    return undefined;
  }
}

function cacheKey(origin: string, hostId: string, projectId: string, threadId: string): string {
  return JSON.stringify([origin, hostId, projectId, threadId]);
}

/**
 * 有界估算对象序列化占用的 UTF-16 字节数，超过上限立即早退，
 * 避免长会话流式落盘检查时通过 JSON.stringify 分配数 MB 临时大串。
 */
function estimateBytes(value: unknown, limit = MAX_ENTRY_BYTES): number {
  let bytes = 0;
  const seen = new Set<object>();
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === null || current === undefined) {
      bytes += 8;
    } else if (typeof current === "string") {
      bytes += (current.length + 2) * 2;
    } else if (typeof current === "number" || typeof current === "boolean") {
      bytes += 16;
    } else if (typeof current === "object") {
      if (seen.has(current)) return limit + 1;
      seen.add(current);
      if (Array.isArray(current)) {
        bytes += 4 + current.length * 2;
        if (bytes > limit) return bytes;
        for (let i = current.length - 1; i >= 0; i -= 1) {
          stack.push(current[i]);
        }
      } else {
        bytes += 4;
        const record = current as Record<string, unknown>;
        for (const key in record) {
          if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
          const entry = record[key];
          if (entry === undefined) continue;
          bytes += (key.length + 4) * 2;
          if (bytes > limit) return bytes;
          stack.push(entry);
        }
      }
    }
    if (bytes > limit) return bytes;
  }
  return bytes;
}

function isCloudProjectId(projectId: string): boolean {
  return projectId.startsWith("cloud-session:");
}

function openDatabase(): Promise<IDBDatabase | undefined> {
  const idb = getIndexedDB();
  if (!idb) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    try {
      const request = idb.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: "key" });
          store.createIndex("updatedAt", "updatedAt", { unique: false });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(undefined);
      request.onblocked = () => resolve(undefined);
    } catch {
      resolve(undefined);
    }
  });
}

/**
 * 桌面与本地网页的纯历史展示缓存（可丢弃只读预览，权威结果由打开会话时的 Host 校验兜底）：
 * - IndexedDB 负责跨重启持久化最近活跃本地会话的纯历史尾窗；
 * - 有界同步内存镜像负责在点击会话的当帧零延迟同步命中，消除“先发 loading 再异步读 IDB”的闪屏；
 * - 严格按 (origin, hostId, projectId, threadId) 隔离，排除 Cloud 会话，并剥离所有队列/审批/交互控件。
 */
export function createDesktopSessionCache(origin: string): HostReadCache & { dispose(): void } {
  const ram = new Map<string, { session: SessionRead; bytes: number; expiresAt: number }>();
  // 按 key 维护单调变更代数：deleteSession / saveSession 立即推进，使更早发起的在途读或迟到写不再污染当前状态。
  const keyVersion = new Map<string, number>();
  // 实例内未确认 IDB 失效标记：删除/覆盖事务未提交前阻止同实例从 IDB 读回旧快照。
  const tombstones = new Map<string, { version: number; expiresAt: number }>();
  let ramBytes = 0;
  let disposed = false;
  let dbPromise: Promise<IDBDatabase | undefined> | undefined;
  let prunePending = false;

  const currentVersion = (key: string) => keyVersion.get(key) ?? 0;
  const bumpVersion = (key: string) => {
    const next = currentVersion(key) + 1;
    keyVersion.set(key, next);
    return next;
  };

  const hasTombstone = (key: string, now = Date.now()) => {
    const mark = tombstones.get(key);
    if (!mark) return false;
    if (mark.expiresAt > now) return true;
    tombstones.delete(key);
    return false;
  };

  const database = () => {
    if (disposed) return Promise.resolve(undefined);
    dbPromise ??= openDatabase();
    return dbPromise;
  };

  const entryExpiresAt = (entry: StoredEntry) =>
    typeof entry.expiresAt === "number"
      ? entry.expiresAt
      : entry.updatedAt + SESSION_DISPLAY_CACHE_MS;

  const isExpired = (expiresAt: number, now = Date.now()) => expiresAt <= now;

  const evictRam = (key: string) => {
    const existing = ram.get(key);
    if (!existing) return;
    ramBytes -= existing.bytes;
    ram.delete(key);
  };

  const deleteExpiredFromIdb = (db: IDBDatabase, keys: string[]) => {
    if (disposed || !keys.length) return;
    try {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const store = tx.objectStore(STORE_NAME);
      for (const key of keys) {
        // 在同一 readwrite 事务内复读确认仍过期后再删除，避免误删并发刚写入的新缓存记录。
        const req = store.get(key);
        req.onsuccess = () => {
          const current = req.result as StoredEntry | undefined;
          if (current && isExpired(entryExpiresAt(current))) store.delete(key);
        };
      }
    } catch {
      // 过期清理失败不影响主流程。
    }
  };

  const putRam = (key: string, session: SessionRead, bytes: number, expiresAt: number) => {
    if (disposed || bytes > MAX_ENTRY_BYTES || isExpired(expiresAt)) return;
    evictRam(key);
    ram.set(key, { session, bytes, expiresAt });
    ramBytes += bytes;
    while (ram.size > MAX_RAM_ENTRIES || ramBytes > MAX_RAM_BYTES) {
      const oldest = ram.keys().next().value;
      if (!oldest) break;
      evictRam(oldest);
    }
  };

  const schedulePruneIdb = (db: IDBDatabase) => {
    if (prunePending || disposed) return;
    prunePending = true;
    setTimeout(() => {
      prunePending = false;
      if (disposed) return;
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        const countReq = store.count();
        countReq.onsuccess = () => {
          const excess = countReq.result - MAX_IDB_ENTRIES;
          if (excess <= 0) return;
          let remaining = excess;
          const cursorReq = store.index("updatedAt").openCursor();
          cursorReq.onsuccess = () => {
            const cursor = cursorReq.result;
            if (!cursor || remaining <= 0) return;
            cursor.delete();
            remaining -= 1;
            cursor.continue();
          };
        };
      } catch {
        // 清理失败不影响权威读取与后续写入。
      }
    }, 1000);
  };

  const removeByKey = async (key: string) => {
    const version = bumpVersion(key);
    evictRam(key);
    tombstones.set(key, { version, expiresAt: Date.now() + SESSION_DISPLAY_CACHE_MS });
    const db = await database();
    if (!db || disposed || currentVersion(key) !== version) return;
    const committed = await new Promise<boolean>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).delete(key);
        tx.oncomplete = () => {
          if (tombstones.get(key)?.version === version) tombstones.delete(key);
          resolve(true);
        };
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
    void committed;
  };

  return {
    peekSession(target) {
      if (disposed || !target.hostId || isCloudProjectId(target.projectId)) return undefined;
      const key = cacheKey(origin, target.hostId, target.projectId, target.threadId);
      const hit = ram.get(key);
      if (!hit) return undefined;
      if (isExpired(hit.expiresAt)) {
        evictRam(key);
        return undefined;
      }
      // 命中后刷新 LRU 顺序。
      ram.delete(key);
      ram.set(key, hit);
      return hit.session;
    },

    async prewarmSessions(hostId, targets) {
      if (disposed || !hostId || !targets.length) return;
      const now = Date.now();
      const missing = targets
        .filter((target) => !isCloudProjectId(target.projectId))
        .map((target) => {
          const key = cacheKey(origin, hostId, target.projectId, target.threadId);
          return {
            ...target,
            key,
            readVersion: currentVersion(key),
          };
        })
        .filter((item) => {
          if (hasTombstone(item.key, now)) return false;
          const hit = ram.get(item.key);
          if (!hit) return true;
          if (isExpired(hit.expiresAt, now)) {
            evictRam(item.key);
            return true;
          }
          return false;
        })
        .slice(0, MAX_RAM_ENTRIES);
      if (!missing.length) return;
      const db = await database();
      if (!db || disposed) return;
      const expiredKeys: string[] = [];
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, "readonly");
          const store = tx.objectStore(STORE_NAME);
          for (const item of missing) {
            const req = store.get(item.key);
            req.onsuccess = () => {
              const entry = req.result as StoredEntry | undefined;
              if (
                !disposed &&
                !hasTombstone(item.key) &&
                currentVersion(item.key) === item.readVersion &&
                entry &&
                entry.origin === origin &&
                entry.hostId === hostId &&
                entry.projectId === item.projectId &&
                entry.threadId === item.threadId
              ) {
                const expiresAt = entryExpiresAt(entry);
                if (isExpired(expiresAt)) {
                  expiredKeys.push(item.key);
                  return;
                }
                if (!ram.has(item.key)) {
                  const sanitized = sanitizeSessionDisplay(entry.session);
                  putRam(
                    item.key,
                    sanitized,
                    entry.approxBytes || estimateBytes(sanitized),
                    expiresAt,
                  );
                }
              }
            };
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => resolve();
          tx.onabort = () => resolve();
        } catch {
          resolve();
        }
      });
      if (expiredKeys.length) deleteExpiredFromIdb(db, expiredKeys);
    },

    async loadSession(target) {
      if (disposed || !target.hostId || isCloudProjectId(target.projectId)) return undefined;
      const key = cacheKey(origin, target.hostId, target.projectId, target.threadId);
      const mem = ram.get(key);
      if (mem) {
        if (!isExpired(mem.expiresAt)) return mem.session;
        evictRam(key);
      }
      if (hasTombstone(key)) return undefined;
      const readVersion = currentVersion(key);
      const db = await database();
      if (!db || disposed || hasTombstone(key) || currentVersion(key) !== readVersion) {
        return undefined;
      }
      return new Promise<SessionRead | undefined>((resolve) => {
        try {
          const tx = db.transaction(STORE_NAME, "readonly");
          const req = tx.objectStore(STORE_NAME).get(key);
          req.onsuccess = () => {
            const entry = req.result as StoredEntry | undefined;
            if (
              disposed ||
              hasTombstone(key) ||
              currentVersion(key) !== readVersion ||
              !entry ||
              entry.origin !== origin ||
              entry.hostId !== target.hostId ||
              entry.projectId !== target.projectId ||
              entry.threadId !== target.threadId
            ) {
              resolve(undefined);
              return;
            }
            const expiresAt = entryExpiresAt(entry);
            if (isExpired(expiresAt)) {
              deleteExpiredFromIdb(db, [key]);
              resolve(undefined);
              return;
            }
            const sanitized = sanitizeSessionDisplay(entry.session);
            putRam(key, sanitized, entry.approxBytes || estimateBytes(sanitized), expiresAt);
            resolve(sanitized);
          };
          req.onerror = () => resolve(undefined);
          tx.onerror = () => resolve(undefined);
          tx.onabort = () => resolve(undefined);
        } catch {
          resolve(undefined);
        }
      });
    },

    async saveSession(session, hostId) {
      if (disposed || !hostId || isCloudProjectId(session.projectId)) return;
      const sanitized = sanitizeSessionDisplay(session);
      const bytes = estimateBytes(sanitized);
      const key = cacheKey(origin, hostId, session.projectId, session.threadId);
      if (bytes > MAX_ENTRY_BYTES) {
        await removeByKey(key);
        return;
      }
      const now = Date.now();
      const expiresAt = now + SESSION_DISPLAY_CACHE_MS;
      const saveVersion = bumpVersion(key);
      putRam(key, sanitized, bytes, expiresAt);
      // IDB put 提交前保持实例内失效标记，避免写事务中止后 RAM 被淘汰时回退读到旧 IDB 记录。
      tombstones.set(key, { version: saveVersion, expiresAt });
      const db = await database();
      if (!db || disposed || currentVersion(key) !== saveVersion) return;
      const committed = await new Promise<boolean>((resolve) => {
        try {
          if (currentVersion(key) !== saveVersion) {
            resolve(false);
            return;
          }
          const tx = db.transaction(STORE_NAME, "readwrite");
          const record: StoredEntry = {
            key,
            origin,
            hostId,
            projectId: session.projectId,
            threadId: session.threadId,
            updatedAt: now,
            expiresAt,
            approxBytes: bytes,
            session: sanitized,
          };
          tx.objectStore(STORE_NAME).put(record);
          tx.oncomplete = () => {
            if (tombstones.get(key)?.version === saveVersion) tombstones.delete(key);
            schedulePruneIdb(db);
            resolve(true);
          };
          tx.onerror = () => resolve(false);
          tx.onabort = () => resolve(false);
        } catch {
          resolve(false);
        }
      });
      void committed;
    },

    async deleteSession(target) {
      if (disposed || !target.hostId || isCloudProjectId(target.projectId)) return;
      await removeByKey(cacheKey(origin, target.hostId, target.projectId, target.threadId));
    },

    dispose() {
      disposed = true;
      ram.clear();
      keyVersion.clear();
      tombstones.clear();
      ramBytes = 0;
      void dbPromise?.then((db) => db?.close()).catch(() => {});
      dbPromise = undefined;
    },
  };
}

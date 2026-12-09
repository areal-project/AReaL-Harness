/**
 * 阅读器作用域的字节与 Blob URL 媒体缓存：
 * - 按 (connectionId, sourceThreadId, resourceKind, generation, turnId, itemId, uri) 隔离；
 * - 受条目上限（64）与总字节预算（64 MiB）双重约束；
 * - 引用计数租约保护正在挂载或播放中的媒体；
 * - 严格保证仅在「缓存所有权移除 且 所有消费租约归零」时调用一次 URL.revokeObjectURL(url)。
 */

export const MAX_SENT_MEDIA_ENTRIES = 64;
export const MAX_SENT_MEDIA_BYTES = 64 * 1024 * 1024;

export type SentMediaResourceKind =
  | "attachment-image"
  | "attachment-audio"
  | "attachment-file"
  | "workspace-image"
  | (string & {});

export type SentMediaKey = {
  readonly connectionId: string;
  readonly sourceThreadId: string;
  readonly resourceKind: SentMediaResourceKind;
  readonly generation: string;
  readonly turnId: string;
  readonly itemId: string;
  readonly uri: string;
};

export type SentMediaEntry = {
  readonly url: string;
  readonly mime: string;
  readonly bytes: number;
  naturalWidth?: number;
  naturalHeight?: number;
};

export type SentMediaLease = {
  readonly entry: SentMediaEntry;
  readonly release: () => void;
};

export type SentMediaPayload = {
  readonly bytes: Uint8Array | ArrayBuffer;
  readonly mime: string;
  readonly naturalWidth?: number;
  readonly naturalHeight?: number;
};

export type SentMediaStats = {
  readonly entryCount: number;
  readonly totalBytes: number;
  readonly activeLeases: number;
  readonly inFlightCount: number;
  readonly createdUrlCount: number;
  readonly revokedUrlCount: number;
  readonly liveUrlCount: number;
};

export class StaleSentMediaError extends Error {
  readonly isStaleSentMedia = true;
  constructor(message = "Stale media load discarded") {
    super(message);
    this.name = "StaleSentMediaError";
  }
}

export function serializeSentMediaKey(key: SentMediaKey): string {
  return JSON.stringify([
    key.connectionId,
    key.sourceThreadId,
    key.resourceKind,
    key.generation,
    key.turnId,
    key.itemId,
    key.uri,
  ]);
}

type InternalMediaRecord = {
  readonly key: SentMediaKey;
  readonly serializedKey: string;
  readonly entry: SentMediaEntry;
  leases: number;
  inCache: boolean;
  revoked: boolean;
};

type InFlightWaiter = {
  readonly resolve: (lease: SentMediaLease) => void;
  readonly reject: (reason: unknown) => void;
  aborted: boolean;
  cleanupAbort?: () => void;
};

type InFlightMediaLoad = {
  readonly key: SentMediaKey;
  readonly token: number;
  readonly waiters: Set<InFlightWaiter>;
};

function makeAbortError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("The media load was aborted.", "AbortError");
  }
  const err = new Error("The media load was aborted.");
  err.name = "AbortError";
  return err;
}

function toBlobPartAndLength(data: Uint8Array | ArrayBuffer): {
  part: BlobPart;
  byteLength: number;
} {
  if (data instanceof ArrayBuffer) {
    return { part: data, byteLength: data.byteLength };
  }
  // 拷贝或切出精确视图，防止共享底层 ArrayBuffer 引入多余字节。
  const view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return { part: copy.buffer, byteLength: copy.byteLength };
}

export class SentMediaCache {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly createUrlFn: (blob: Blob) => string;
  private readonly revokeUrlFn: (url: string) => void;
  private readonly entries = new Map<string, InternalMediaRecord>();
  private readonly inFlight = new Map<string, InFlightMediaLoad>();
  private readonly connectionEpochs = new Map<string, number>();
  private readonly threadEpochs = new Map<string, number>();
  private totalBytes = 0;
  private activeLeases = 0;
  private createdUrlCount = 0;
  private revokedUrlCount = 0;
  private nextToken = 1;

  constructor(options?: {
    maxEntries?: number;
    maxBytes?: number;
    createObjectUrl?: (blob: Blob) => string;
    revokeObjectUrl?: (url: string) => void;
  }) {
    this.maxEntries = options?.maxEntries ?? MAX_SENT_MEDIA_ENTRIES;
    this.maxBytes = options?.maxBytes ?? MAX_SENT_MEDIA_BYTES;
    this.createUrlFn = options?.createObjectUrl ?? ((blob: Blob) => URL.createObjectURL(blob));
    this.revokeUrlFn = options?.revokeObjectUrl ?? ((url: string) => URL.revokeObjectURL(url));
  }

  private getConnectionEpoch(connectionId: string): number {
    return this.connectionEpochs.get(connectionId) ?? 0;
  }

  private getThreadEpoch(connectionId: string, sourceThreadId: string): number {
    return this.threadEpochs.get(`${connectionId}\u0000${sourceThreadId}`) ?? 0;
  }

  private createBlobUrl(
    data: Uint8Array | ArrayBuffer,
    mime: string,
  ): {
    url: string;
    byteLength: number;
  } {
    const { part, byteLength } = toBlobPartAndLength(data);
    const url = this.createUrlFn(new Blob([part], { type: mime }));
    this.createdUrlCount += 1;
    return { url, byteLength };
  }

  /**
   * 唯一允许触发 URL.revokeObjectURL 的出口：
   * 仅当缓存已放弃所有权（!inCache）且所有消费租约归零（leases === 0）时撤销且只撤销一次。
   */
  private revokeIfUnowned(record: InternalMediaRecord): void {
    if (record.revoked || record.inCache || record.leases > 0) return;
    record.revoked = true;
    this.revokedUrlCount += 1;
    this.revokeUrlFn(record.entry.url);
  }

  private detachFromCache(record: InternalMediaRecord): void {
    if (!record.inCache) return;
    this.entries.delete(record.serializedKey);
    record.inCache = false;
    this.totalBytes = Math.max(0, this.totalBytes - record.entry.bytes);
    this.revokeIfUnowned(record);
  }

  private createLease(record: InternalMediaRecord): SentMediaLease {
    let released = false;
    record.leases += 1;
    this.activeLeases += 1;
    return {
      entry: record.entry,
      release: () => {
        if (released) return;
        released = true;
        record.leases = Math.max(0, record.leases - 1);
        this.activeLeases = Math.max(0, this.activeLeases - 1);
        // 最后一个组件卸载时若仍在 LRU 缓存中则不撤销，保留温缓存供同步重挂；
        // 若此前已被淘汰或显式销毁，则在此刻准确撤销一次。
        this.revokeIfUnowned(record);
      },
    };
  }

  private enforceLimits(protectedKey?: string): void {
    // 第一轮：优先淘汰无活跃租约的最旧条目（保护已挂载/播放中的媒体不被逐出）。
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      let victim: InternalMediaRecord | undefined;
      for (const candidate of this.entries.values()) {
        if (candidate.serializedKey === protectedKey) continue;
        if (candidate.leases === 0) {
          victim = candidate;
          break;
        }
      }
      if (!victim) break;
      this.detachFromCache(victim);
    }

    // 第二轮：若仍超预算且仅剩活跃租约条目，从缓存表剥离最旧条目（不立即撤销 URL，待其租约归零自动撤销）。
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      let victim: InternalMediaRecord | undefined;
      for (const candidate of this.entries.values()) {
        if (candidate.serializedKey === protectedKey) continue;
        victim = candidate;
        break;
      }
      if (!victim) break;
      this.detachFromCache(victim);
    }
  }

  /** 同步读取温缓存（刷新 LRU 序位），供组件首帧无闪烁初始化使用。 */
  get(key: SentMediaKey): SentMediaEntry | undefined {
    const serializedKey = serializeSentMediaKey(key);
    const record = this.entries.get(serializedKey);
    if (!record) return undefined;
    this.entries.delete(serializedKey);
    this.entries.set(serializedKey, record);
    return record.entry;
  }

  /** 只读检查缓存而不改变 LRU 序位。 */
  peek(key: SentMediaKey): SentMediaEntry | undefined {
    return this.entries.get(serializeSentMediaKey(key))?.entry;
  }

  /** 若条目已命中缓存，则为其签发一个引用计数租约。 */
  acquire(key: SentMediaKey): SentMediaLease | undefined {
    const serializedKey = serializeSentMediaKey(key);
    const record = this.entries.get(serializedKey);
    if (!record) return undefined;
    this.entries.delete(serializedKey);
    this.entries.set(serializedKey, record);
    return this.createLease(record);
  }

  /** 记录已解码图片的自然宽高，供下次同步重挂预设尺寸与 aspectRatio，杜绝高度跳动。 */
  updateDimensions(key: SentMediaKey, naturalWidth: number, naturalHeight: number): void {
    if (naturalWidth <= 0 || naturalHeight <= 0) return;
    const record = this.entries.get(serializeSentMediaKey(key));
    if (!record) return;
    record.entry.naturalWidth = naturalWidth;
    record.entry.naturalHeight = naturalHeight;
  }

  /** 直接写入媒体载荷并签发租约；若单条字节数超出总预算，仅由租约持有直至释放后撤销。 */
  putAndAcquire(key: SentMediaKey, payload: SentMediaPayload): SentMediaLease {
    const serializedKey = serializeSentMediaKey(key);
    const existing = this.entries.get(serializedKey);
    if (existing) {
      this.detachFromCache(existing);
    }
    const { url, byteLength } = this.createBlobUrl(payload.bytes, payload.mime);
    const canCache = byteLength <= this.maxBytes && this.maxEntries > 0;
    const record: InternalMediaRecord = {
      key,
      serializedKey,
      entry: {
        url,
        mime: payload.mime,
        bytes: byteLength,
        naturalWidth: payload.naturalWidth,
        naturalHeight: payload.naturalHeight,
      },
      leases: 0,
      inCache: canCache,
      revoked: false,
    };
    const lease = this.createLease(record);
    if (canCache) {
      this.entries.set(serializedKey, record);
      this.totalBytes += byteLength;
      this.enforceLimits(serializedKey);
    }
    return lease;
  }

  /**
   * 命中温缓存直接返回租约；未命中则去重并发读取、围栏拦截过期连接/线程，
   * 并在全部等待方取消时跳过创建 Blob URL，保证零泄漏。
   */
  fetchAndAcquire(
    key: SentMediaKey,
    loader: () => Promise<SentMediaPayload>,
    options?: { signal?: AbortSignal },
  ): Promise<SentMediaLease> {
    if (options?.signal?.aborted) {
      return Promise.reject(makeAbortError());
    }
    const warmLease = this.acquire(key);
    if (warmLease) {
      return Promise.resolve(warmLease);
    }

    const serializedKey = serializeSentMediaKey(key);
    let pending = this.inFlight.get(serializedKey);
    if (!pending) {
      const connEpoch = this.getConnectionEpoch(key.connectionId);
      const threadEpoch = this.getThreadEpoch(key.connectionId, key.sourceThreadId);
      const token = this.nextToken;
      this.nextToken += 1;
      const waiters = new Set<InFlightWaiter>();
      pending = { key, token, waiters };
      this.inFlight.set(serializedKey, pending);

      const isFenced = (): boolean => {
        if (this.getConnectionEpoch(key.connectionId) !== connEpoch) return true;
        if (this.getThreadEpoch(key.connectionId, key.sourceThreadId) !== threadEpoch) return true;
        const current = this.inFlight.get(serializedKey);
        return !current || current.token !== token;
      };

      let loaderPromise: Promise<SentMediaPayload>;
      try {
        loaderPromise = Promise.resolve(loader());
      } catch (cause) {
        loaderPromise = Promise.reject(cause);
      }

      void loaderPromise.then(
        (payload) => {
          const currentWaiters = Array.from(waiters).filter((w) => !w.aborted);
          for (const waiter of waiters) {
            waiter.cleanupAbort?.();
          }
          waiters.clear();

          if (isFenced()) {
            for (const waiter of currentWaiters) {
              waiter.reject(new StaleSentMediaError());
            }
            return;
          }
          this.inFlight.delete(serializedKey);

          // 若所有调用方在等待期间均已卸载取消，不创建无主 Blob URL。
          if (currentWaiters.length === 0) {
            return;
          }

          const existing = this.entries.get(serializedKey);
          if (existing) {
            this.detachFromCache(existing);
          }
          const { url, byteLength } = this.createBlobUrl(payload.bytes, payload.mime);
          const canCache = byteLength <= this.maxBytes && this.maxEntries > 0;
          const record: InternalMediaRecord = {
            key,
            serializedKey,
            entry: {
              url,
              mime: payload.mime,
              bytes: byteLength,
              naturalWidth: payload.naturalWidth,
              naturalHeight: payload.naturalHeight,
            },
            leases: 0,
            inCache: canCache,
            revoked: false,
          };
          const leases = currentWaiters.map(() => this.createLease(record));
          if (canCache) {
            this.entries.set(serializedKey, record);
            this.totalBytes += byteLength;
            this.enforceLimits(serializedKey);
          }
          currentWaiters.forEach((waiter, idx) => {
            waiter.resolve(leases[idx]);
          });
        },
        (cause) => {
          const currentWaiters = Array.from(waiters).filter((w) => !w.aborted);
          for (const waiter of waiters) {
            waiter.cleanupAbort?.();
          }
          waiters.clear();
          const current = this.inFlight.get(serializedKey);
          if (current && current.token === token) {
            this.inFlight.delete(serializedKey);
          }
          for (const waiter of currentWaiters) {
            waiter.reject(cause);
          }
        },
      );
    }

    const activePending = pending;
    return new Promise<SentMediaLease>((resolve, reject) => {
      const waiter: InFlightWaiter = {
        resolve,
        reject,
        aborted: false,
      };
      if (options?.signal) {
        const onAbort = () => {
          if (waiter.aborted) return;
          waiter.aborted = true;
          activePending.waiters.delete(waiter);
          waiter.cleanupAbort?.();
          reject(makeAbortError());
        };
        options.signal.addEventListener("abort", onAbort, { once: true });
        waiter.cleanupAbort = () => {
          options.signal?.removeEventListener("abort", onAbort);
        };
      }
      activePending.waiters.add(waiter);
    });
  }

  /** 显式销毁指定连接下的所有缓存媒体：未持有租约的立即撤销 Blob URL，持有租约的在释放时撤销。 */
  disposeConnection(connectionId: string): void {
    this.connectionEpochs.set(connectionId, this.getConnectionEpoch(connectionId) + 1);
    const prefix = `${connectionId}\u0000`;
    for (const key of Array.from(this.threadEpochs.keys())) {
      if (key.startsWith(prefix)) {
        this.threadEpochs.delete(key);
      }
    }
    for (const [sKey, pending] of Array.from(this.inFlight.entries())) {
      if (pending.key.connectionId === connectionId) {
        this.inFlight.delete(sKey);
        for (const waiter of pending.waiters) {
          if (!waiter.aborted) {
            waiter.aborted = true;
            waiter.cleanupAbort?.();
            waiter.reject(new StaleSentMediaError());
          }
        }
        pending.waiters.clear();
      }
    }
    for (const record of Array.from(this.entries.values())) {
      if (record.key.connectionId === connectionId) {
        this.detachFromCache(record);
      }
    }
  }

  /** 显式销毁指定连接与来源线程下的所有缓存媒体。 */
  disposeThread(connectionId: string, sourceThreadId: string): void {
    const threadKey = `${connectionId}\u0000${sourceThreadId}`;
    this.threadEpochs.set(threadKey, this.getThreadEpoch(connectionId, sourceThreadId) + 1);
    for (const [sKey, pending] of Array.from(this.inFlight.entries())) {
      if (
        pending.key.connectionId === connectionId &&
        pending.key.sourceThreadId === sourceThreadId
      ) {
        this.inFlight.delete(sKey);
        for (const waiter of pending.waiters) {
          if (!waiter.aborted) {
            waiter.aborted = true;
            waiter.cleanupAbort?.();
            waiter.reject(new StaleSentMediaError());
          }
        }
        pending.waiters.clear();
      }
    }
    for (const record of Array.from(this.entries.values())) {
      if (
        record.key.connectionId === connectionId &&
        record.key.sourceThreadId === sourceThreadId
      ) {
        this.detachFromCache(record);
      }
    }
  }

  /** 清空所有缓存条目并按租约生命周期安全撤销全部无租约 Blob URL。 */
  disposeAll(): void {
    for (const connectionId of new Set([
      ...this.connectionEpochs.keys(),
      ...Array.from(this.entries.values(), (r) => r.key.connectionId),
      ...Array.from(this.inFlight.values(), (r) => r.key.connectionId),
    ])) {
      this.connectionEpochs.set(connectionId, this.getConnectionEpoch(connectionId) + 1);
    }
    this.threadEpochs.clear();
    for (const pending of this.inFlight.values()) {
      for (const waiter of pending.waiters) {
        if (!waiter.aborted) {
          waiter.aborted = true;
          waiter.cleanupAbort?.();
          waiter.reject(new StaleSentMediaError());
        }
      }
      pending.waiters.clear();
    }
    this.inFlight.clear();
    for (const record of Array.from(this.entries.values())) {
      this.detachFromCache(record);
    }
  }

  stats(): SentMediaStats {
    return {
      entryCount: this.entries.size,
      totalBytes: this.totalBytes,
      activeLeases: this.activeLeases,
      inFlightCount: this.inFlight.size,
      createdUrlCount: this.createdUrlCount,
      revokedUrlCount: this.revokedUrlCount,
      liveUrlCount: this.createdUrlCount - this.revokedUrlCount,
    };
  }
}

/** 渲染层默认共享的阅读器媒体缓存实例。 */
export const sentMediaCache = new SentMediaCache();

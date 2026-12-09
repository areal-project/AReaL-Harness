import { currentErrorText } from "../errors/currentErrorText.js";

/**
 * 权威远端读取缓存：按 (connectionId, sourceThreadId, resourceKind, generation, turnId, itemId, identitySig)
 * 隔离，去重并发 RPC、围栏拦截旧连接/旧代际迟到结果、缓存成功与失败态并支持显式重试，
 * 同时受条目上限（256）与保留字节预算（16 MiB）双重 LRU 约束，防止大文件 Diff 导致内存膨胀。
 */

export const MAX_TURN_RESOURCE_ENTRIES = 256;
export const MAX_TURN_RESOURCE_BYTES = 16 * 1024 * 1024;

export type TurnResourceKind =
  | "turn-review"
  | "tool-review"
  | "tool-details"
  | "scheduled-task"
  | "user-feedback"
  | (string & {});

export type TurnResourceKey = {
  readonly connectionId: string;
  readonly projectId?: string;
  readonly sourceThreadId: string;
  readonly resourceKind: TurnResourceKind;
  readonly generation: string;
  readonly turnId: string;
  readonly itemId: string;
  readonly identitySig: string;
};

export type TurnResourceReadyEntry<T = unknown> = {
  readonly status: "ready";
  readonly value: T;
  readonly bytes: number;
  readonly updatedAt: number;
};

export type TurnResourceErrorEntry = {
  readonly status: "error";
  readonly error: unknown;
  readonly errorMessage: string;
  readonly bytes: number;
  readonly updatedAt: number;
};

export type TurnResourceEntry<T = unknown> = TurnResourceReadyEntry<T> | TurnResourceErrorEntry;

export type TurnResourceStats = {
  readonly entryCount: number;
  readonly totalBytes: number;
  readonly inFlightCount: number;
};

export class StaleTurnResourceError extends Error {
  readonly isStaleTurnResource = true;
  constructor(message = "Stale turn resource response discarded") {
    super(message);
    this.name = "StaleTurnResourceError";
  }
}

export function isStaleTurnResourceError(cause: unknown): cause is StaleTurnResourceError {
  return cause instanceof StaleTurnResourceError;
}

export function serializeTurnResourceKey(key: TurnResourceKey): string {
  return JSON.stringify([
    key.connectionId,
    key.projectId ?? "",
    key.sourceThreadId,
    key.resourceKind,
    key.generation,
    key.turnId,
    key.itemId,
    key.identitySig,
  ]);
}

function makeGenerationScopeKey(
  connectionId: string,
  sourceThreadId: string,
  resourceKind: string,
): string {
  return JSON.stringify([connectionId, sourceThreadId, resourceKind]);
}

/** 估算缓存值占用的保留字节数，用于在虚拟化长会话中约束大型 Review/Diff 的内存占用。 */
export function estimateResourceBytes(value: unknown, maxDepth = 6): number {
  const seen = new WeakSet<object>();
  const walk = (node: unknown, depth: number): number => {
    if (node === null || node === undefined) return 8;
    const type = typeof node;
    if (type === "string") return 40 + (node as string).length * 2;
    if (type === "number" || type === "boolean") return 16;
    if (type !== "object") return 16;
    if (depth <= 0) return 64;
    const obj = node as object;
    if (seen.has(obj)) return 8;
    seen.add(obj);

    if (obj instanceof ArrayBuffer) return obj.byteLength + 32;
    if (ArrayBuffer.isView(obj)) return obj.byteLength + 32;
    if (Array.isArray(obj)) {
      let sum = 32;
      for (let i = 0; i < obj.length; i += 1) {
        sum += walk(obj[i], depth - 1);
      }
      return sum;
    }
    if (obj instanceof Map) {
      let sum = 48;
      for (const [k, v] of obj.entries()) {
        sum += walk(k, depth - 1) + walk(v, depth - 1);
      }
      return sum;
    }
    if (obj instanceof Set) {
      let sum = 48;
      for (const v of obj.values()) {
        sum += walk(v, depth - 1);
      }
      return sum;
    }
    let sum = 48;
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      sum += k.length * 2 + walk(v, depth - 1);
    }
    return sum;
  };
  return Math.max(16, walk(value, maxDepth));
}

type StoredRecord = {
  readonly key: TurnResourceKey;
  readonly serializedKey: string;
  readonly entry: TurnResourceEntry<unknown>;
};

type InFlightRecord = {
  readonly key: TurnResourceKey;
  readonly promise: Promise<unknown>;
  readonly token: number;
};

export class TurnResourceCache {
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly entries = new Map<string, StoredRecord>();
  private readonly inFlight = new Map<string, InFlightRecord>();
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly connectionEpochs = new Map<string, number>();
  private readonly threadEpochs = new Map<string, number>();
  private readonly activeGenerations = new Map<string, string>();
  private totalBytes = 0;
  private nextToken = 1;

  constructor(options?: { maxEntries?: number; maxBytes?: number }) {
    this.maxEntries = options?.maxEntries ?? MAX_TURN_RESOURCE_ENTRIES;
    this.maxBytes = options?.maxBytes ?? MAX_TURN_RESOURCE_BYTES;
  }

  private getConnectionEpoch(connectionId: string): number {
    return this.connectionEpochs.get(connectionId) ?? 0;
  }

  private getThreadEpoch(connectionId: string, sourceThreadId: string): number {
    return this.threadEpochs.get(`${connectionId}\u0000${sourceThreadId}`) ?? 0;
  }

  private emit(serializedKey: string): void {
    const set = this.listeners.get(serializedKey);
    if (!set) return;
    for (const listener of set) {
      listener();
    }
  }

  private removeRecord(serializedKey: string): boolean {
    const existing = this.entries.get(serializedKey);
    if (!existing) return false;
    this.entries.delete(serializedKey);
    this.totalBytes = Math.max(0, this.totalBytes - existing.entry.bytes);
    return true;
  }

  private enforceLimits(): void {
    while (
      this.entries.size > 0 &&
      (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.removeRecord(oldestKey);
    }
  }

  private storeEntry(
    key: TurnResourceKey,
    serializedKey: string,
    entry: TurnResourceEntry<unknown>,
  ): void {
    this.removeRecord(serializedKey);
    // 单条超大结果若本身超出总字节预算，仍交付给当前调用方但不驻留缓存，保证总字节硬上限不被突破。
    if (entry.bytes <= this.maxBytes && this.maxEntries > 0) {
      this.entries.set(serializedKey, { key, serializedKey, entry });
      this.totalBytes += entry.bytes;
      this.enforceLimits();
    }
    this.emit(serializedKey);
  }

  /** 注册当前活跃代际；若同一 (connectionId, sourceThreadId, resourceKind) 代际前进，则旧代际自动围栏失效。 */
  markActiveGeneration(
    connectionId: string,
    sourceThreadId: string,
    resourceKind: string,
    generation: string,
  ): void {
    if (!generation) return;
    const scopeKey = makeGenerationScopeKey(connectionId, sourceThreadId, resourceKind);
    const prev = this.activeGenerations.get(scopeKey);
    if (prev === generation) return;
    this.activeGenerations.set(scopeKey, generation);
    if (prev !== undefined) {
      for (const [sKey, record] of Array.from(this.entries.entries())) {
        if (
          record.key.connectionId === connectionId &&
          record.key.sourceThreadId === sourceThreadId &&
          record.key.resourceKind === resourceKind &&
          record.key.generation !== generation
        ) {
          this.removeRecord(sKey);
          this.emit(sKey);
        }
      }
      for (const [sKey, pending] of Array.from(this.inFlight.entries())) {
        if (
          pending.key.connectionId === connectionId &&
          pending.key.sourceThreadId === sourceThreadId &&
          pending.key.resourceKind === resourceKind &&
          pending.key.generation !== generation
        ) {
          this.inFlight.delete(sKey);
        }
      }
    }
  }

  get<T>(key: TurnResourceKey): TurnResourceEntry<T> | undefined {
    const serializedKey = serializeTurnResourceKey(key);
    const record = this.entries.get(serializedKey);
    if (!record) return undefined;
    // 刷新 LRU 序位
    this.entries.delete(serializedKey);
    this.entries.set(serializedKey, record);
    return record.entry as TurnResourceEntry<T>;
  }

  peek<T>(key: TurnResourceKey): TurnResourceEntry<T> | undefined {
    const record = this.entries.get(serializeTurnResourceKey(key));
    return record?.entry as TurnResourceEntry<T> | undefined;
  }

  isInFlight(key: TurnResourceKey): boolean {
    return this.inFlight.has(serializeTurnResourceKey(key));
  }

  set<T>(key: TurnResourceKey, value: T, explicitBytes?: number): TurnResourceReadyEntry<T> {
    if (key.generation) {
      this.markActiveGeneration(
        key.connectionId,
        key.sourceThreadId,
        key.resourceKind,
        key.generation,
      );
    }
    const serializedKey = serializeTurnResourceKey(key);
    const entry: TurnResourceReadyEntry<T> = {
      status: "ready",
      value,
      bytes: explicitBytes ?? estimateResourceBytes(value),
      updatedAt: Date.now(),
    };
    this.storeEntry(key, serializedKey, entry);
    return entry;
  }

  setError(key: TurnResourceKey, error: unknown, errorMessage?: string): TurnResourceErrorEntry {
    const serializedKey = serializeTurnResourceKey(key);
    const message = errorMessage ?? (currentErrorText(error) || "Read failed");
    const entry: TurnResourceErrorEntry = {
      status: "error",
      error,
      errorMessage: message,
      bytes: estimateResourceBytes(message),
      updatedAt: Date.now(),
    };
    this.storeEntry(key, serializedKey, entry);
    return entry;
  }

  delete(key: TurnResourceKey): boolean {
    const serializedKey = serializeTurnResourceKey(key);
    this.inFlight.delete(serializedKey);
    const removed = this.removeRecord(serializedKey);
    if (removed) this.emit(serializedKey);
    return removed;
  }

  fetch<T>(
    key: TurnResourceKey,
    loader: () => Promise<T>,
    options?: {
      forceRefresh?: boolean;
      formatError?: (cause: unknown) => string;
      measureBytes?: (value: T) => number;
    },
  ): Promise<T> {
    if (key.generation) {
      this.markActiveGeneration(
        key.connectionId,
        key.sourceThreadId,
        key.resourceKind,
        key.generation,
      );
    }

    const serializedKey = serializeTurnResourceKey(key);
    if (!options?.forceRefresh) {
      const cached = this.get<T>(key);
      if (cached) {
        if (cached.status === "ready") {
          return Promise.resolve(cached.value);
        }
        return Promise.reject(cached.error);
      }
      const existingInFlight = this.inFlight.get(serializedKey);
      if (existingInFlight) {
        return existingInFlight.promise as Promise<T>;
      }
    } else {
      this.removeRecord(serializedKey);
      this.inFlight.delete(serializedKey);
    }

    const connEpoch = this.getConnectionEpoch(key.connectionId);
    const threadEpoch = this.getThreadEpoch(key.connectionId, key.sourceThreadId);
    const genScopeKey = makeGenerationScopeKey(
      key.connectionId,
      key.sourceThreadId,
      key.resourceKind,
    );
    const token = this.nextToken;
    this.nextToken += 1;

    const isFenced = (): boolean => {
      if (this.getConnectionEpoch(key.connectionId) !== connEpoch) return true;
      if (this.getThreadEpoch(key.connectionId, key.sourceThreadId) !== threadEpoch) return true;
      const activeGen = this.activeGenerations.get(genScopeKey);
      if (key.generation && activeGen && activeGen !== key.generation) return true;
      const currentInFlight = this.inFlight.get(serializedKey);
      if (!currentInFlight || currentInFlight.token !== token) return true;
      return false;
    };

    let loaderPromise: Promise<T>;
    try {
      loaderPromise = Promise.resolve(loader());
    } catch (cause) {
      loaderPromise = Promise.reject(cause);
    }

    const promise = loaderPromise.then(
      (value) => {
        if (isFenced()) {
          throw new StaleTurnResourceError();
        }
        this.inFlight.delete(serializedKey);
        const bytes = options?.measureBytes
          ? Math.max(16, options.measureBytes(value))
          : estimateResourceBytes(value);
        this.storeEntry(key, serializedKey, {
          status: "ready",
          value,
          bytes,
          updatedAt: Date.now(),
        });
        return value;
      },
      (cause) => {
        if (isStaleTurnResourceError(cause)) {
          throw cause;
        }
        if (isFenced()) {
          throw new StaleTurnResourceError();
        }
        this.inFlight.delete(serializedKey);
        const message = options?.formatError
          ? options.formatError(cause)
          : currentErrorText(cause) || "Read failed";
        this.storeEntry(key, serializedKey, {
          status: "error",
          error: cause,
          errorMessage: message,
          bytes: estimateResourceBytes(message),
          updatedAt: Date.now(),
        });
        throw cause;
      },
    );

    this.inFlight.set(serializedKey, { key, promise, token });
    return promise;
  }

  subscribe(key: TurnResourceKey, listener: () => void): () => void {
    const serializedKey = serializeTurnResourceKey(key);
    let set = this.listeners.get(serializedKey);
    if (!set) {
      set = new Set();
      this.listeners.set(serializedKey, set);
    }
    set.add(listener);
    return () => {
      const current = this.listeners.get(serializedKey);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.listeners.delete(serializedKey);
      }
    };
  }

  disposeConnection(connectionId: string): void {
    this.connectionEpochs.set(connectionId, this.getConnectionEpoch(connectionId) + 1);
    const prefix = `${connectionId}\u0000`;
    for (const key of Array.from(this.threadEpochs.keys())) {
      if (key.startsWith(prefix)) {
        this.threadEpochs.delete(key);
      }
    }
    for (const [scopeKey] of Array.from(this.activeGenerations.entries())) {
      try {
        const parsed = JSON.parse(scopeKey) as [string, string, string];
        if (parsed[0] === connectionId) {
          this.activeGenerations.delete(scopeKey);
        }
      } catch {}
    }
    for (const [sKey, pending] of Array.from(this.inFlight.entries())) {
      if (pending.key.connectionId === connectionId) {
        this.inFlight.delete(sKey);
      }
    }
    for (const [sKey, record] of Array.from(this.entries.entries())) {
      if (record.key.connectionId === connectionId) {
        this.removeRecord(sKey);
        this.emit(sKey);
      }
    }
  }

  disposeThread(connectionId: string, sourceThreadId: string): void {
    const threadKey = `${connectionId}\u0000${sourceThreadId}`;
    this.threadEpochs.set(threadKey, this.getThreadEpoch(connectionId, sourceThreadId) + 1);
    for (const [scopeKey] of Array.from(this.activeGenerations.entries())) {
      try {
        const parsed = JSON.parse(scopeKey) as [string, string, string];
        if (parsed[0] === connectionId && parsed[1] === sourceThreadId) {
          this.activeGenerations.delete(scopeKey);
        }
      } catch {}
    }
    for (const [sKey, pending] of Array.from(this.inFlight.entries())) {
      if (
        pending.key.connectionId === connectionId &&
        pending.key.sourceThreadId === sourceThreadId
      ) {
        this.inFlight.delete(sKey);
      }
    }
    for (const [sKey, record] of Array.from(this.entries.entries())) {
      if (
        record.key.connectionId === connectionId &&
        record.key.sourceThreadId === sourceThreadId
      ) {
        this.removeRecord(sKey);
        this.emit(sKey);
      }
    }
  }

  clear(): void {
    for (const connectionId of new Set([
      ...this.connectionEpochs.keys(),
      ...Array.from(this.entries.values(), (r) => r.key.connectionId),
      ...Array.from(this.inFlight.values(), (r) => r.key.connectionId),
    ])) {
      this.connectionEpochs.set(connectionId, this.getConnectionEpoch(connectionId) + 1);
    }
    this.threadEpochs.clear();
    this.activeGenerations.clear();
    this.inFlight.clear();
    const keys = Array.from(this.entries.keys());
    this.entries.clear();
    this.totalBytes = 0;
    for (const sKey of keys) {
      this.emit(sKey);
    }
  }

  stats(): TurnResourceStats {
    return {
      entryCount: this.entries.size,
      totalBytes: this.totalBytes,
      inFlightCount: this.inFlight.size,
    };
  }
}

/** 渲染层默认共享的权威资源读取缓存。 */
export const turnResourceCache = new TurnResourceCache();

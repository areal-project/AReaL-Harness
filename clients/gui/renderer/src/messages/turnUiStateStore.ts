import { useCallback, useRef, useSyncExternalStore } from "react";
import type { DisclosureRevealStoreContract } from "./transcriptHandle.js";

/** 每个视图（viewId）保留的最近 owner 上限（LRU）。 */
export const MAX_OWNERS = 8;
/** 每个 (viewId, ownerKey) 保留的瞬态 UI 状态条目上限（LRU）。 */
export const MAX_ENTRIES_PER_OWNER = 512;

function touchLru<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function makeScopeKey(viewId: string, ownerKey: string): string {
  return `${viewId}\u0000${ownerKey}`;
}

function makeRevealItemKey(turnId: string, itemId: string): string {
  return `${turnId}\u0000${itemId}`;
}

/**
 * 反应式披露展开存储：当 ThreadFindBar 或来源定位请求展开某轮次/条目时递增版本号，
 * 使已挂载或即将重新挂载的 TurnProgress / TurnExecution / ToolEvent / CollapsibleText 同步响应。
 */
export class DisclosureRevealStore implements DisclosureRevealStoreContract {
  private readonly turnVersions = new Map<string, number>();
  private readonly itemVersions = new Map<string, number>();
  private readonly latestItemByTurn = new Map<string, string>();
  private readonly listeners = new Set<() => void>();

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getRevealVersion = (turnId: string, itemId?: string): number => {
    if (!turnId) return 0;
    if (itemId !== undefined && itemId !== "") {
      return this.itemVersions.get(makeRevealItemKey(turnId, itemId)) ?? 0;
    }
    return this.turnVersions.get(turnId) ?? 0;
  };

  getLatestRevealItemId = (turnId: string): string | undefined => {
    return this.latestItemByTurn.get(turnId);
  };

  requestReveal = (turnId: string, itemId?: string): number => {
    if (!turnId) return 0;
    const nextTurnVersion = (this.turnVersions.get(turnId) ?? 0) + 1;
    this.turnVersions.set(turnId, nextTurnVersion);

    let returnedVersion = nextTurnVersion;
    if (itemId !== undefined && itemId !== "") {
      const key = makeRevealItemKey(turnId, itemId);
      const nextItemVersion = (this.itemVersions.get(key) ?? 0) + 1;
      this.itemVersions.set(key, nextItemVersion);
      this.latestItemByTurn.set(turnId, itemId);
      returnedVersion = nextItemVersion;
    } else {
      this.latestItemByTurn.delete(turnId);
    }

    this.notify();
    return returnedVersion;
  };

  clear = (turnId?: string): void => {
    let changed = false;
    if (turnId === undefined) {
      changed =
        this.turnVersions.size > 0 || this.itemVersions.size > 0 || this.latestItemByTurn.size > 0;
      this.turnVersions.clear();
      this.itemVersions.clear();
      this.latestItemByTurn.clear();
    } else {
      if (this.turnVersions.delete(turnId)) changed = true;
      if (this.latestItemByTurn.delete(turnId)) changed = true;
      const prefix = `${turnId}\u0000`;
      for (const key of Array.from(this.itemVersions.keys())) {
        if (key.startsWith(prefix)) {
          this.itemVersions.delete(key);
          changed = true;
        }
      }
    }
    if (changed) {
      this.notify();
    }
  };
}

export function createDisclosureRevealStore(): DisclosureRevealStore {
  return new DisclosureRevealStore();
}

type OwnerEntryBucket = {
  entries: Map<string, unknown>;
};

export type TurnUiStateStats = {
  readonly viewCount: number;
  readonly ownerCount: number;
  readonly entryCount: number;
  readonly draftCount: number;
};

/**
 * 按 (viewId, ownerKey) 隔离的有界瞬态 UI 状态存储。
 * - 普通 UI 开关（折叠、换行、音频进度等）受 MAX_OWNERS=8 与 MAX_ENTRIES_PER_OWNER=512 双重 LRU 约束；
 * - 活跃草稿（如未提交的 UserFeedback / 编辑器草稿）存放在独立租约保护表中，免疫一切 LRU 淘汰，
 *   仅在持久保存/取消释放或 owner/view 显式销毁时移除。
 */
export class TurnUiStateStore {
  private readonly maxOwners: number;
  private readonly maxEntriesPerOwner: number;
  private readonly views = new Map<string, Map<string, OwnerEntryBucket>>();
  private readonly protectedDrafts = new Map<string, Map<string, unknown>>();
  private readonly revealStores = new Map<string, DisclosureRevealStore>();
  private readonly entryListeners = new Map<string, Set<() => void>>();
  private readonly draftListeners = new Map<string, Set<() => void>>();

  constructor(options?: { maxOwners?: number; maxEntriesPerOwner?: number }) {
    this.maxOwners = options?.maxOwners ?? MAX_OWNERS;
    this.maxEntriesPerOwner = options?.maxEntriesPerOwner ?? MAX_ENTRIES_PER_OWNER;
  }

  private getOrCreateOwnerBucket(viewId: string, ownerKey: string): OwnerEntryBucket {
    let owners = this.views.get(viewId);
    if (!owners) {
      owners = new Map();
      this.views.set(viewId, owners);
    }
    const existing = owners.get(ownerKey);
    if (existing) {
      touchLru(owners, ownerKey, existing, this.maxOwners);
      return existing;
    }
    const created: OwnerEntryBucket = { entries: new Map() };
    touchLru(owners, ownerKey, created, this.maxOwners);
    return created;
  }

  private emitEntry(viewId: string, ownerKey: string, entryKey: string): void {
    const key = `${makeScopeKey(viewId, ownerKey)}\u0000${entryKey}`;
    const listeners = this.entryListeners.get(key);
    if (!listeners) return;
    for (const listener of listeners) {
      listener();
    }
  }

  private emitAllEntriesForScope(viewId: string, ownerKey: string): void {
    const prefix = `${makeScopeKey(viewId, ownerKey)}\u0000`;
    for (const [key, listeners] of this.entryListeners) {
      if (!key.startsWith(prefix)) continue;
      for (const listener of listeners) {
        listener();
      }
    }
  }

  private emitDraft(viewId: string, ownerKey: string, draftKey: string): void {
    const key = `${makeScopeKey(viewId, ownerKey)}\u0000${draftKey}`;
    const listeners = this.draftListeners.get(key);
    if (!listeners) return;
    for (const listener of listeners) {
      listener();
    }
  }

  private emitAllDraftsForScope(viewId: string, ownerKey: string): void {
    const prefix = `${makeScopeKey(viewId, ownerKey)}\u0000`;
    for (const [key, listeners] of this.draftListeners) {
      if (!key.startsWith(prefix)) continue;
      for (const listener of listeners) {
        listener();
      }
    }
  }

  getEntry<T>(viewId: string, ownerKey: string, entryKey: string): T | undefined {
    const owners = this.views.get(viewId);
    const bucket = owners?.get(ownerKey);
    if (!bucket || !bucket.entries.has(entryKey)) return undefined;
    return bucket.entries.get(entryKey) as T;
  }

  hasEntry(viewId: string, ownerKey: string, entryKey: string): boolean {
    return this.views.get(viewId)?.get(ownerKey)?.entries.has(entryKey) ?? false;
  }

  setEntry<T>(viewId: string, ownerKey: string, entryKey: string, value: T): void {
    const bucket = this.getOrCreateOwnerBucket(viewId, ownerKey);
    const hadPrevious = bucket.entries.has(entryKey);
    const previous = bucket.entries.get(entryKey);
    touchLru(bucket.entries, entryKey, value, this.maxEntriesPerOwner);
    if (!hadPrevious || !Object.is(previous, value)) {
      this.emitEntry(viewId, ownerKey, entryKey);
    }
  }

  deleteEntry(viewId: string, ownerKey: string, entryKey: string): boolean {
    const bucket = this.views.get(viewId)?.get(ownerKey);
    if (!bucket || !bucket.entries.delete(entryKey)) return false;
    this.emitEntry(viewId, ownerKey, entryKey);
    return true;
  }

  subscribeEntry(
    viewId: string,
    ownerKey: string,
    entryKey: string,
    listener: () => void,
  ): () => void {
    const key = `${makeScopeKey(viewId, ownerKey)}\u0000${entryKey}`;
    let set = this.entryListeners.get(key);
    if (!set) {
      set = new Set();
      this.entryListeners.set(key, set);
    }
    set.add(listener);
    return () => {
      const current = this.entryListeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.entryListeners.delete(key);
      }
    };
  }

  // --- 独立租约保护草稿层（免疫 owner 与 entry 级 LRU 淘汰） ---

  getDraft<T>(viewId: string, ownerKey: string, draftKey: string): T | undefined {
    const scope = this.protectedDrafts.get(makeScopeKey(viewId, ownerKey));
    if (!scope || !scope.has(draftKey)) return undefined;
    return scope.get(draftKey) as T;
  }

  hasDraft(viewId: string, ownerKey: string, draftKey: string): boolean {
    return this.protectedDrafts.get(makeScopeKey(viewId, ownerKey))?.has(draftKey) ?? false;
  }

  setDraft<T>(viewId: string, ownerKey: string, draftKey: string, value: T): void {
    const scopeKey = makeScopeKey(viewId, ownerKey);
    let scope = this.protectedDrafts.get(scopeKey);
    if (!scope) {
      scope = new Map();
      this.protectedDrafts.set(scopeKey, scope);
    }
    const hadPrevious = scope.has(draftKey);
    const previous = scope.get(draftKey);
    scope.set(draftKey, value);
    if (!hadPrevious || !Object.is(previous, value)) {
      this.emitDraft(viewId, ownerKey, draftKey);
    }
  }

  releaseDraft(viewId: string, ownerKey: string, draftKey: string): boolean {
    const scopeKey = makeScopeKey(viewId, ownerKey);
    const scope = this.protectedDrafts.get(scopeKey);
    if (!scope || !scope.delete(draftKey)) return false;
    if (scope.size === 0) {
      this.protectedDrafts.delete(scopeKey);
    }
    this.emitDraft(viewId, ownerKey, draftKey);
    return true;
  }

  listDraftKeys(viewId: string, ownerKey: string): string[] {
    const scope = this.protectedDrafts.get(makeScopeKey(viewId, ownerKey));
    return scope ? Array.from(scope.keys()) : [];
  }

  subscribeDraft(
    viewId: string,
    ownerKey: string,
    draftKey: string,
    listener: () => void,
  ): () => void {
    const key = `${makeScopeKey(viewId, ownerKey)}\u0000${draftKey}`;
    let set = this.draftListeners.get(key);
    if (!set) {
      set = new Set();
      this.draftListeners.set(key, set);
    }
    set.add(listener);
    return () => {
      const current = this.draftListeners.get(key);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.draftListeners.delete(key);
      }
    };
  }

  // --- 反应式披露展开存储（按 (viewId, ownerKey) 隔离） ---

  getDisclosureRevealStore(viewId: string, ownerKey: string): DisclosureRevealStore {
    const scopeKey = makeScopeKey(viewId, ownerKey);
    let store = this.revealStores.get(scopeKey);
    if (!store) {
      store = createDisclosureRevealStore();
      this.revealStores.set(scopeKey, store);
    }
    return store;
  }

  // --- 生命周期清理 ---

  disposeOwner(viewId: string, ownerKey: string): void {
    const owners = this.views.get(viewId);
    const hadBucket = owners?.delete(ownerKey) ?? false;
    if (owners && owners.size === 0) {
      this.views.delete(viewId);
    }
    const scopeKey = makeScopeKey(viewId, ownerKey);
    const hadDrafts = this.protectedDrafts.delete(scopeKey);
    const reveal = this.revealStores.get(scopeKey);
    if (reveal) {
      reveal.clear();
      this.revealStores.delete(scopeKey);
    }
    if (hadBucket) {
      this.emitAllEntriesForScope(viewId, ownerKey);
    }
    if (hadDrafts) {
      this.emitAllDraftsForScope(viewId, ownerKey);
    }
  }

  disposeView(viewId: string): void {
    const ownersToNotify = new Set<string>();
    const owners = this.views.get(viewId);
    if (owners) {
      for (const ownerKey of owners.keys()) {
        ownersToNotify.add(ownerKey);
      }
      this.views.delete(viewId);
    }
    const prefix = `${viewId}\u0000`;
    for (const scopeKey of Array.from(this.protectedDrafts.keys())) {
      if (scopeKey.startsWith(prefix)) {
        ownersToNotify.add(scopeKey.slice(prefix.length));
        this.protectedDrafts.delete(scopeKey);
      }
    }
    for (const [scopeKey, reveal] of Array.from(this.revealStores.entries())) {
      if (scopeKey.startsWith(prefix)) {
        reveal.clear();
        this.revealStores.delete(scopeKey);
      }
    }
    for (const ownerKey of ownersToNotify) {
      this.emitAllEntriesForScope(viewId, ownerKey);
      this.emitAllDraftsForScope(viewId, ownerKey);
    }
  }

  stats(viewId?: string, ownerKey?: string): TurnUiStateStats {
    if (viewId !== undefined && ownerKey !== undefined) {
      const owners = this.views.get(viewId);
      const bucket = owners?.get(ownerKey);
      const drafts = this.protectedDrafts.get(makeScopeKey(viewId, ownerKey));
      return {
        viewCount: this.views.size,
        ownerCount: owners?.size ?? 0,
        entryCount: bucket?.entries.size ?? 0,
        draftCount: drafts?.size ?? 0,
      };
    }
    let ownerCount = 0;
    let entryCount = 0;
    for (const owners of this.views.values()) {
      ownerCount += owners.size;
      for (const bucket of owners.values()) {
        entryCount += bucket.entries.size;
      }
    }
    let draftCount = 0;
    for (const scope of this.protectedDrafts.values()) {
      draftCount += scope.size;
    }
    return {
      viewCount: this.views.size,
      ownerCount,
      entryCount,
      draftCount,
    };
  }
}

/** 渲染层默认共享的瞬态 UI 状态存储实例。 */
export const turnUiStateStore = new TurnUiStateStore();

const noopSubscribe = () => () => {};

/**
 * 订阅并持久化按 (viewId, ownerKey, entryKey) 隔离的瞬态 UI 状态，
 * 避免虚拟化卸载再挂载时丢失折叠/换行/进度状态。
 */
export function usePersistedTurnState<T>(
  viewId: string,
  ownerKey: string,
  entryKey: string,
  initialValue: T | (() => T),
  store: TurnUiStateStore = turnUiStateStore,
): readonly [T, (next: T | ((prev: T) => T)) => void] {
  const initialRef = useRef<{ initialized: boolean; value: T }>({
    initialized: false,
    value: undefined as T,
  });
  if (!initialRef.current.initialized) {
    initialRef.current = {
      initialized: true,
      value: typeof initialValue === "function" ? (initialValue as () => T)() : initialValue,
    };
  }

  const subscribe = useCallback(
    (listener: () => void) => store.subscribeEntry(viewId, ownerKey, entryKey, listener),
    [store, viewId, ownerKey, entryKey],
  );

  const getSnapshot = useCallback((): T => {
    if (store.hasEntry(viewId, ownerKey, entryKey)) {
      return store.getEntry<T>(viewId, ownerKey, entryKey) as T;
    }
    return initialRef.current.value;
  }, [store, viewId, ownerKey, entryKey]);

  const value = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const setValue = useCallback(
    (next: T | ((prev: T) => T)) => {
      const current = store.hasEntry(viewId, ownerKey, entryKey)
        ? (store.getEntry<T>(viewId, ownerKey, entryKey) as T)
        : initialRef.current.value;
      const resolved = typeof next === "function" ? (next as (prev: T) => T)(current) : next;
      store.setEntry(viewId, ownerKey, entryKey, resolved);
    },
    [store, viewId, ownerKey, entryKey],
  );

  return [value, setValue] as const;
}

export type DraftLeaseHandle<T> = {
  readonly value: T | undefined;
  readonly hasLease: boolean;
  readonly setDraft: (value: T) => void;
  readonly releaseDraft: () => void;
};

/**
 * 订阅租约保护草稿：草稿一旦写入即进入受保护表，不受 LRU 淘汰影响，
 * 直到调用 releaseDraft（持久保存/取消）或所属 owner/view 显式销毁。
 */
export function useDraftLease<T>(
  viewId: string,
  ownerKey: string,
  draftKey: string,
  store: TurnUiStateStore = turnUiStateStore,
): DraftLeaseHandle<T> {
  const subscribe = useCallback(
    (listener: () => void) => store.subscribeDraft(viewId, ownerKey, draftKey, listener),
    [store, viewId, ownerKey, draftKey],
  );

  const getSnapshot = useCallback(
    () => store.getDraft<T>(viewId, ownerKey, draftKey),
    [store, viewId, ownerKey, draftKey],
  );

  const value = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  const hasLease = store.hasDraft(viewId, ownerKey, draftKey);

  const setDraft = useCallback(
    (next: T) => {
      store.setDraft(viewId, ownerKey, draftKey, next);
    },
    [store, viewId, ownerKey, draftKey],
  );

  const releaseDraft = useCallback(() => {
    store.releaseDraft(viewId, ownerKey, draftKey);
  }, [store, viewId, ownerKey, draftKey]);

  return { value, hasLease, setDraft, releaseDraft };
}

/**
 * 订阅特定轮次（或其中条目）的反应式展开版本号；版本号递增时组件可立即展开对应折叠区。
 */
export function useDisclosureReveal(
  revealStore: DisclosureRevealStoreContract | undefined,
  turnId: string,
  itemId?: string,
): number {
  const subscribe = useCallback(
    (listener: () => void) => (revealStore ? revealStore.subscribe(listener) : noopSubscribe()),
    [revealStore],
  );

  const getSnapshot = useCallback(
    () => (revealStore ? revealStore.getRevealVersion(turnId, itemId) : 0),
    [revealStore, turnId, itemId],
  );

  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

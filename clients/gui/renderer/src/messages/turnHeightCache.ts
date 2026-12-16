import type { Data } from "../services.js";

/** 每个会话保留的最近正文列宽度桶上限（LRU），覆盖如 1280 ↔ 440 ↔ 620 往返。 */
export const MAX_WIDTH_BUCKETS = 3;
/** 每个宽度桶保留的轮次高度条目上限（LRU）。 */
export const MAX_HEIGHT_ENTRIES_PER_BUCKET = 512;
/** 跨会话保留的独立 owner 缓存上限（LRU）。 */
export const MAX_HEIGHT_OWNERS = 8;
/** 宽度桶量化步长（CSS px），避免滚动条或亚像素微抖生成冗余桶。 */
export const PROSE_WIDTH_BUCKET_STEP = 4;

type CachedTurnHeight = {
  height: number;
  signature: string;
};

type OwnerHeightStore = {
  /** 按最近使用顺序保存 widthBucket -> (turnId -> entry)。 */
  buckets: Map<number, Map<string, CachedTurnHeight>>;
  /** 每个轮次的几何失效版本号（折叠切换、媒体加载、字体重排等递增）。 */
  invalidations: Map<string, number>;
  /** 针对某个 owner 的全局排版版本号（如字体就绪后递增）。 */
  metricsVersion: number;
  /** 当前激活的正文列宽度桶。 */
  activeWidthBucket: number | undefined;
};

function touchMap<K, V>(map: Map<K, V>, key: K, value: V, limit: number) {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

const turnBaseGeometryCache = new WeakMap<object, string>();

/** 计算单轮的轻量级几何签名：内容长度、条目数量、状态、底部能力位或显式几何失效变化时自动失效旧高度。 */
export function turnGeometrySignature(
  turn: Data,
  invalidationVersion = 0,
  metricsVersion = 0,
  canFork = false,
): string {
  let base = turn && typeof turn === "object" ? turnBaseGeometryCache.get(turn) : undefined;
  if (base === undefined) {
    const items = Array.isArray(turn.items) ? (turn.items as Data[]) : [];
    let textBytes = 0;
    let lastItemId = "";
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (typeof item.id === "string") lastItemId = item.id;
      if (typeof item.text === "string") textBytes += item.text.length;
      if (Array.isArray(item.content)) {
        for (const part of item.content as Data[]) {
          if (typeof part?.text === "string") textBytes += part.text.length;
        }
      }
      if (Array.isArray(item.summary)) textBytes += item.summary.length * 16;
      if (Array.isArray(item.contentItems)) textBytes += item.contentItems.length * 24;
    }
    const files = Array.isArray(turn.files) ? turn.files.length : 0;
    base = `${String(turn.status ?? "")}|${items.length}|${lastItemId}|${textBytes}|${files}`;
    if (turn && typeof turn === "object") turnBaseGeometryCache.set(turn, base);
  }
  return `${base}|${invalidationVersion}|${metricsVersion}|${canFork ? 1 : 0}`;
}

/** 量化正文列内容盒宽度到固定步长桶。 */
export function quantizeProseWidth(contentWidth: number): number {
  if (!Number.isFinite(contentWidth) || contentWidth <= 0) return 0;
  return Math.max(
    PROSE_WIDTH_BUCKET_STEP,
    Math.round(contentWidth / PROSE_WIDTH_BUCKET_STEP) * PROSE_WIDTH_BUCKET_STEP,
  );
}

/** 读取 `.message-column` 的实际内容盒宽度（而非外层 `.messages` 的 clientWidth）。 */
export function measureProseWidthBucket(container: HTMLElement): number {
  const column = container.querySelector<HTMLElement>(":scope > .message-column");
  if (!column) return 0;
  const style = getComputedStyle(column);
  const paddingLeft = parseFloat(style.paddingLeft) || 0;
  const paddingRight = parseFloat(style.paddingRight) || 0;
  const contentWidth = column.getBoundingClientRect().width - paddingLeft - paddingRight;
  return quantizeProseWidth(contentWidth);
}

export class TurnHeightCache {
  private readonly owners = new Map<string, OwnerHeightStore>();

  private getOrCreateOwner(ownerKey: string): OwnerHeightStore {
    const existing = this.owners.get(ownerKey);
    if (existing) {
      touchMap(this.owners, ownerKey, existing, MAX_HEIGHT_OWNERS);
      return existing;
    }
    const created: OwnerHeightStore = {
      buckets: new Map(),
      invalidations: new Map(),
      metricsVersion: 0,
      activeWidthBucket: undefined,
    };
    touchMap(this.owners, ownerKey, created, MAX_HEIGHT_OWNERS);
    return created;
  }

  getActiveWidthBucket(ownerKey: string): number | undefined {
    return this.owners.get(ownerKey)?.activeWidthBucket;
  }

  setActiveWidthBucket(ownerKey: string, widthBucket: number): boolean {
    if (widthBucket <= 0) return false;
    const store = this.getOrCreateOwner(ownerKey);
    const changed = store.activeWidthBucket !== widthBucket;
    store.activeWidthBucket = widthBucket;
    const existingBucket = store.buckets.get(widthBucket);
    if (existingBucket) {
      touchMap(store.buckets, widthBucket, existingBucket, MAX_WIDTH_BUCKETS);
    }
    return changed;
  }

  getInvalidationVersion(ownerKey: string, turnId: string): number {
    return this.owners.get(ownerKey)?.invalidations.get(turnId) ?? 0;
  }

  getMetricsVersion(ownerKey: string): number {
    return this.owners.get(ownerKey)?.metricsVersion ?? 0;
  }

  invalidateTurn(ownerKey: string, turnId: string): void {
    const store = this.getOrCreateOwner(ownerKey);
    const next = (store.invalidations.get(turnId) ?? 0) + 1;
    touchMap(store.invalidations, turnId, next, MAX_HEIGHT_ENTRIES_PER_BUCKET * 2);
    for (const bucket of store.buckets.values()) {
      bucket.delete(turnId);
    }
  }

  invalidateMetrics(ownerKey: string): void {
    const store = this.getOrCreateOwner(ownerKey);
    store.metricsVersion += 1;
    store.buckets.clear();
  }

  /**
   * 同步清理离屏轮次已过期的签名缓存（无需等待卸载节点重新挂载），
   * 返回实际失效的 turnId 集合，供虚拟化器即时刷新估算高度。
   */
  pruneStaleSignatures(
    ownerKey: string,
    currentSignatures: ReadonlyMap<string, string>,
  ): Set<string> {
    const store = this.owners.get(ownerKey);
    const invalidated = new Set<string>();
    if (!store) return invalidated;
    for (const bucket of store.buckets.values()) {
      for (const [turnId, entry] of bucket.entries()) {
        const latestSig = currentSignatures.get(turnId);
        if (latestSig !== undefined && entry.signature !== latestSig) {
          bucket.delete(turnId);
          invalidated.add(turnId);
        }
      }
    }
    return invalidated;
  }

  setHeight(
    ownerKey: string,
    widthBucket: number,
    turnId: string,
    height: number,
    signature: string,
  ): void {
    if (widthBucket <= 0 || !Number.isFinite(height) || height <= 0) return;
    const rounded = Math.round(height);
    if (rounded <= 0) return;
    const store = this.getOrCreateOwner(ownerKey);
    store.activeWidthBucket = widthBucket;
    let bucket = store.buckets.get(widthBucket);
    if (!bucket) {
      bucket = new Map();
    }
    touchMap(store.buckets, widthBucket, bucket, MAX_WIDTH_BUCKETS);
    touchMap(bucket, turnId, { height: rounded, signature }, MAX_HEIGHT_ENTRIES_PER_BUCKET);
  }

  /**
   * 按 `(ownerKey, widthBucket, turnId)` 查询高度：
   * - 命中当前宽度桶且签名一致 -> 返回精确测量值 (`exact: true`)；
   * - 当前宽度桶未命中（如首次切到中间宽度）-> 选取最近已测宽度桶中签名一致的记录作为临时固有高度 (`exact: false`)，
   *   避免坍缩回 240px 或使用不稳定的固定倍率猜测。
   */
  getHeight(
    ownerKey: string,
    widthBucket: number | undefined,
    turnId: string,
    signature: string,
  ): { height: number; exact: boolean } | undefined {
    const store = this.owners.get(ownerKey);
    if (!store) return undefined;
    const targetBucket = widthBucket && widthBucket > 0 ? widthBucket : store.activeWidthBucket;
    if (targetBucket !== undefined) {
      const exactBucket = store.buckets.get(targetBucket);
      const exactEntry = exactBucket?.get(turnId);
      if (exactEntry) {
        if (exactEntry.signature === signature) {
          touchMap(exactBucket!, turnId, exactEntry, MAX_HEIGHT_ENTRIES_PER_BUCKET);
          return { height: exactEntry.height, exact: true };
        }
        exactBucket!.delete(turnId);
      }
    }
    let best: { distance: number; height: number } | undefined;
    for (const [bucketWidth, bucket] of store.buckets) {
      if (bucketWidth === targetBucket) continue;
      const entry = bucket.get(turnId);
      if (!entry) continue;
      if (entry.signature !== signature) {
        bucket.delete(turnId);
        continue;
      }
      const distance = targetBucket !== undefined ? Math.abs(bucketWidth - targetBucket) : 0;
      if (!best || distance < best.distance) {
        best = { distance, height: entry.height };
      }
    }
    return best ? { height: best.height, exact: false } : undefined;
  }

  /** 仅供测试和诊断检查桶与条目有界性。 */
  stats(ownerKey: string): {
    ownerCount: number;
    widthBuckets: number[];
    entryCounts: Record<number, number>;
  } {
    const store = this.owners.get(ownerKey);
    const entryCounts: Record<number, number> = {};
    if (store) {
      for (const [width, bucket] of store.buckets) entryCounts[width] = bucket.size;
    }
    return {
      ownerCount: this.owners.size,
      widthBuckets: store ? [...store.buckets.keys()] : [],
      entryCounts,
    };
  }
}

/** 全局共享的进程内有界高度缓存实例（按 ownerKey 隔离，受 MAX_HEIGHT_OWNERS/MAX_WIDTH_BUCKETS/MAX_HEIGHT_ENTRIES_PER_BUCKET 严格有界）。 */
export const sharedTurnHeightCache = new TurnHeightCache();

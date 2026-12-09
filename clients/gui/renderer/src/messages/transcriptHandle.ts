/**
 * 会话虚拟列表的共享契约（按稳定 turnId / itemId 寻址，不依赖易随前置加载偏移的数值索引）。
 * Workstream A / B / C 共同依赖此契约，互不反向引用实现细节。
 */

export type ThreadFindTargetKind = "side-item" | "question-answer" | "turn";

export type ThreadFindMatch = {
  /** 本次查找命中的唯一标识（用于列表定位与高亮索引）。 */
  readonly id: string;
  readonly turnId: string;
  readonly itemId?: string;
  readonly targetKind?: ThreadFindTargetKind;
  /** 同一目标文本内的第几次命中（从 0 开始）。 */
  readonly occurrenceIndex: number;
  /** 命中文本在目标投影文本中的起止字符偏移。 */
  readonly startOffset: number;
  readonly endOffset: number;
  readonly matchedText: string;
  /** 若命中位于折叠组/披露面板内，记录需要展开的祖先标识（供反应式展开使用）。 */
  readonly collapsedAncestorIds?: readonly string[];
};

export type TranscriptScrollAlign = "start" | "center" | "end" | "auto";

export type TranscriptScrollBehavior = "auto" | "smooth";

export type TranscriptScrollOptions = {
  readonly align?: TranscriptScrollAlign;
  readonly behavior?: TranscriptScrollBehavior;
  /** 目标对齐时相对视口顶部的安全边距（CSS px，例如 TurnNavigation 默认 24px）。 */
  readonly insetPx?: number;
  /** 可选目标条目 ID（如工具调用、引用证据或回答块）。 */
  readonly itemId?: string;
  /** 调用方传入的意图代际号；与当前活跃命令不一致时旧命令自动取消。 */
  readonly intentEpoch?: number;
  /** 定位完成后是否将焦点移回触发元素或目标区域。 */
  readonly focusTrigger?: boolean;
  /** 可选外部取消信号。 */
  readonly signal?: AbortSignal;
};

export type LocateTurnResult = "located" | "evicted" | "missing" | "cancelled";

export type TurnPinSource =
  | "selection"
  | "find"
  | "navigation"
  | "focus"
  | "portal"
  | "audio-playing"
  | "gap"
  | "anchor"
  | "draft"
  | (string & {});

export type TurnPinLease = {
  readonly release: () => void;
};

/**
 * 基于稳定 turnId 的固定（pin）与交互租约注册表。
 * 渲染层通过版本递增通知虚拟化器刷新 rangeExtractor 缓存。
 */
export type TurnPinRegistry = {
  setPinnedTurnIds: (source: TurnPinSource, turnIds: Iterable<string>) => void;
  clearSource: (source: TurnPinSource) => void;
  acquirePinLease: (source: TurnPinSource, turnId: string) => TurnPinLease;
  getPinnedTurnIds: () => ReadonlySet<string>;
  getVersion: () => number;
  subscribe: (listener: () => void) => () => void;
};

/** 供测试与诊断读取的常驻历史/挂载窗口快照（对应 Option A 常驻页边界）。 */
export type ResidentPageSnapshot = {
  readonly owner: string;
  readonly viewId: string;
  readonly residentTurnIds: readonly string[];
  readonly mountedTurnIds: readonly string[];
  readonly pinnedTurnIds: readonly string[];
  readonly residentPageIds?: readonly string[];
  readonly stalePageIds?: readonly string[];
  readonly totalHeightPx: number;
};

/** 反应式披露展开存储契约，使 TurnProgress / ToolEvent / CollapsibleText 响应查找或来源跳转。 */
export type DisclosureRevealStoreContract = {
  subscribe: (listener: () => void) => () => void;
  getRevealVersion: (turnId: string, itemId?: string) => number;
  getLatestRevealItemId: (turnId: string) => string | undefined;
  requestReveal: (turnId: string, itemId?: string) => number;
  clear: (turnId?: string) => void;
};

/** 虚拟化消息流向 TurnNavigation / ThreadFindBar / SideChat / 工具跳转暴露的稳定句柄。 */
export type VirtualTranscriptHandle = {
  readonly viewId: string;
  readonly owner: string;
  /** 返回当前阅读锚定轮次 ID（保留 TurnNavigation 的 insetPx = 72 判定与底部末轮规则）。 */
  getActiveTurnId: (insetPx?: number) => string | undefined;
  /** 返回虚拟列表当前总内容高度（CSS px）。 */
  getTotalHeight: () => number;
  /** 定位到指定 turnId，等待真实挂载与高度就绪；若已淘汰/不存在/被新意图打断则返回对应状态。 */
  scrollToTurn: (turnId: string, options?: TranscriptScrollOptions) => Promise<LocateTurnResult>;
  /** 定位并高亮会话内查找命中项，自动触发所属折叠区反应式展开。 */
  scrollToFindMatch: (
    match: ThreadFindMatch,
    options?: TranscriptScrollOptions,
  ) => Promise<LocateTurnResult>;
  /** 按来源批量声明需要常驻 DOM 的 turnId 集合。 */
  setPinnedTurnIds: (source: TurnPinSource, turnIds: Iterable<string>) => void;
  /** 请求反应式展开指定轮次（或其中条目）所在的折叠容器。 */
  revealItemInTurn: (turnId: string, itemId?: string) => number;
  /** 可选常驻页与挂载窗口快照（用于 Option A 边界核验与诊断）。 */
  getResidentPageSnapshot?: () => ResidentPageSnapshot;
};

function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

/** 创建轻量级、纯内存的 ID 固定与交互租约注册表实例。 */
export function createTurnPinRegistry(): TurnPinRegistry {
  const sourcePins = new Map<TurnPinSource, Set<string>>();
  const leaseCounts = new Map<string, number>();
  const listeners = new Set<() => void>();
  let snapshot: ReadonlySet<string> = new Set();
  let version = 0;

  const recompute = () => {
    const next = new Set<string>();
    for (const ids of sourcePins.values()) {
      for (const id of ids) next.add(id);
    }
    for (const [id, count] of leaseCounts) {
      if (count > 0) next.add(id);
    }
    if (setsEqual(snapshot, next)) return;
    snapshot = next;
    version += 1;
    for (const listener of listeners) {
      listener();
    }
  };

  return {
    setPinnedTurnIds(source, turnIds) {
      const nextSet = new Set<string>();
      for (const id of turnIds) {
        if (id) nextSet.add(id);
      }
      const prevSet = sourcePins.get(source);
      if (nextSet.size === 0) {
        if (!prevSet) return;
        sourcePins.delete(source);
      } else {
        if (prevSet && setsEqual(prevSet, nextSet)) return;
        sourcePins.set(source, nextSet);
      }
      recompute();
    },
    clearSource(source) {
      if (!sourcePins.delete(source)) return;
      recompute();
    },
    acquirePinLease(_source, turnId) {
      if (!turnId) {
        return { release: () => {} };
      }
      let released = false;
      leaseCounts.set(turnId, (leaseCounts.get(turnId) ?? 0) + 1);
      recompute();
      return {
        release() {
          if (released) return;
          released = true;
          const current = leaseCounts.get(turnId) ?? 0;
          if (current <= 1) {
            leaseCounts.delete(turnId);
          } else {
            leaseCounts.set(turnId, current - 1);
          }
          recompute();
        },
      };
    },
    getPinnedTurnIds() {
      return snapshot;
    },
    getVersion() {
      return version;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

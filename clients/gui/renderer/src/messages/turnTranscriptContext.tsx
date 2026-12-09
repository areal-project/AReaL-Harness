import { createContext, useContext, useEffect, useMemo, type ReactNode } from "react";
import type {
  DisclosureRevealStoreContract,
  TurnPinRegistry,
  TurnPinSource,
} from "./transcriptHandle.js";
import {
  turnUiStateStore,
  useDisclosureReveal,
  type TurnUiStateStore,
} from "./turnUiStateStore.js";

/**
 * 会话虚拟化视图向轮次子组件提供的轻量运行期作用域。
 * Workstream B 的 Messages 挂载 Provider 后自动生效；独立渲染或单测时安全退回默认值。
 */
export type TurnTranscriptScope = {
  readonly viewId: string;
  readonly ownerKey?: string;
  readonly connectionId?: string;
  readonly generation?: string;
  readonly turnId?: string;
  readonly virtualized?: boolean;
  readonly pinRegistry?: TurnPinRegistry;
  readonly revealStore?: DisclosureRevealStoreContract;
  readonly uiStateStore?: TurnUiStateStore;
};

const DEFAULT_SCOPE: TurnTranscriptScope = {
  viewId: "default",
  uiStateStore: turnUiStateStore,
};

const TurnTranscriptContext = createContext<TurnTranscriptScope>(DEFAULT_SCOPE);

export function TurnTranscriptProvider({
  value,
  children,
}: {
  value: Partial<TurnTranscriptScope>;
  children?: ReactNode;
}) {
  const parent = useContext(TurnTranscriptContext);
  const merged = useMemo<TurnTranscriptScope>(
    () => ({
      viewId: value.viewId ?? parent.viewId,
      ownerKey: value.ownerKey ?? parent.ownerKey,
      connectionId: value.connectionId ?? parent.connectionId,
      generation: value.generation ?? parent.generation,
      turnId: value.turnId ?? parent.turnId,
      virtualized: value.virtualized ?? parent.virtualized,
      pinRegistry: value.pinRegistry ?? parent.pinRegistry,
      revealStore: value.revealStore ?? parent.revealStore,
      uiStateStore: value.uiStateStore ?? parent.uiStateStore ?? turnUiStateStore,
    }),
    [
      parent.viewId,
      parent.ownerKey,
      parent.connectionId,
      parent.generation,
      parent.turnId,
      parent.virtualized,
      parent.pinRegistry,
      parent.revealStore,
      parent.uiStateStore,
      value.viewId,
      value.ownerKey,
      value.connectionId,
      value.generation,
      value.turnId,
      value.virtualized,
      value.pinRegistry,
      value.revealStore,
      value.uiStateStore,
    ],
  );
  return <TurnTranscriptContext.Provider value={merged}>{children}</TurnTranscriptContext.Provider>;
}

export function useTurnTranscriptScope(): TurnTranscriptScope {
  return useContext(TurnTranscriptContext);
}

/**
 * 获取当前视图与 owner 对应的反应式披露展开存储：
 * 优先使用 Provider 注入的 revealStore，否则落回 turnUiStateStore 内建的同名作用域实例。
 */
export function useTurnRevealStore(
  ownerKeyFallback?: string,
): DisclosureRevealStoreContract | undefined {
  const scope = useTurnTranscriptScope();
  if (scope.revealStore) return scope.revealStore;
  const effectiveOwner = scope.ownerKey ?? ownerKeyFallback;
  if (!effectiveOwner) return undefined;
  const store = scope.uiStateStore ?? turnUiStateStore;
  return store.getDisclosureRevealStore(scope.viewId, effectiveOwner);
}

/**
 * 当音频播放中、弹窗/门户打开或交互草稿进行中时，向 TurnPinRegistry 申请稳定 turnId 固定租约，
 * 避免虚拟化器在交互期间卸载宿主轮次；条件结束或卸载时自动释放租约。
 */
export function usePinTurnWhile(
  turnId: string | undefined,
  source: TurnPinSource,
  active: boolean,
  registryOverride?: TurnPinRegistry,
): void {
  const scope = useTurnTranscriptScope();
  const registry = registryOverride ?? scope.pinRegistry;
  const targetTurnId = turnId ?? scope.turnId;

  useEffect(() => {
    if (!active || !registry || !targetTurnId) return;
    const lease = registry.acquirePinLease(source, targetTurnId);
    return () => {
      lease.release();
    };
  }, [active, registry, source, targetTurnId]);
}

const authorityIds = new WeakMap<object, string>();
let nextAuthoritySeq = 1;

/** 为无显式 connectionId 的读取器/动作函数分配稳定的进程内隔离标识，防止不同测试夹具或连接串扰。 */
export function objectAuthorityId(target: object | undefined | null): string {
  if (!target || (typeof target !== "object" && typeof target !== "function")) {
    return "default";
  }
  let id = authorityIds.get(target);
  if (!id) {
    id = `obj:${nextAuthoritySeq}`;
    nextAuthoritySeq += 1;
    authorityIds.set(target, id);
  }
  return id;
}

/**
 * 解析权威连接标识：优先消费上层显式 connectionId，其次组合项目 ID 与连接代际，
 * 最后回退到读取器/动作对象实例标识。
 */
export function resolveConnectionId(
  explicitConnectionId: string | undefined,
  options?: {
    projectId?: string;
    connectionGeneration?: string | number | null;
    fallbackObject?: object | null;
  },
): string {
  if (explicitConnectionId) return explicitConnectionId;
  const gen = options?.connectionGeneration;
  if (gen !== undefined && gen !== null && String(gen) !== "") {
    return `conn:${options?.projectId ?? ""}:${String(gen)}`;
  }
  if (options?.fallbackObject) {
    return objectAuthorityId(options.fallbackObject);
  }
  return options?.projectId ? `proj:${options.projectId}` : "default";
}

/** 解析 JSON 编码的 readingKey（形如 [projectId, threadId, turnId, ...]），提取回退作用域字段。 */
export function parseReadingKeyTuple(readingKey: string | undefined): {
  projectId?: string;
  threadId?: string;
  turnId?: string;
  ownerKey?: string;
} {
  if (!readingKey) return {};
  try {
    const parsed: unknown = JSON.parse(readingKey);
    if (!Array.isArray(parsed)) return {};
    const [p0, p1, p2] = parsed;
    // TurnExecution 的 readingKey 可能是 [parentReadingKey, runId, "activity"]，递归解一层。
    if (typeof p0 === "string" && p0.startsWith("[")) {
      return parseReadingKeyTuple(p0);
    }
    const projectId = typeof p0 === "string" && p0 ? p0 : undefined;
    const threadId = typeof p1 === "string" && p1 ? p1 : undefined;
    const turnId = typeof p2 === "string" && p2 ? p2 : undefined;
    const ownerKey = projectId && threadId ? JSON.stringify([projectId, threadId]) : undefined;
    return { projectId, threadId, turnId, ownerKey };
  } catch {
    return {};
  }
}

/**
 * 判断某轮次/条目是否有尚未消费的 DisclosureReveal 请求。
 * 将已处理的版本号写入 turnUiStateStore，保证：
 * 1. 虚拟化卸载前已发出的 reveal 在首次挂载时同步生效；
 * 2. 已挂载组件收到新 reveal 时实时展开；
 * 3. 用户随后手动收起并发生卸载重挂时，不会因旧版本号而错误重新展开。
 */
export function usePendingDisclosureReveal({
  revealStore,
  turnId,
  itemId,
  matchesItem,
  handledKey,
  viewId,
  ownerKey,
  uiStateStore = turnUiStateStore,
}: {
  revealStore: DisclosureRevealStoreContract | undefined;
  turnId: string;
  itemId?: string;
  matchesItem?: (latestItemId: string) => boolean;
  handledKey: string;
  viewId: string;
  ownerKey: string;
  uiStateStore?: TurnUiStateStore;
}): { pending: boolean; version: number; markHandled: () => void } {
  const turnVersion = useDisclosureReveal(revealStore, turnId);
  const itemVersion = useDisclosureReveal(revealStore, turnId, itemId);
  const latestItemId =
    revealStore && turnId ? revealStore.getLatestRevealItemId(turnId) : undefined;

  let effectiveVersion = 0;
  if (itemId) {
    // 精准目标条目（ToolEvent / CollapsibleText）：响应定向 item reveal 或无具体 itemId 的整轮 reveal。
    if (itemVersion > 0) {
      effectiveVersion = Math.max(turnVersion, itemVersion);
    } else if (turnVersion > 0 && !latestItemId) {
      effectiveVersion = turnVersion;
    }
  } else if (turnVersion > 0) {
    // 容器分组（TurnProgress / ReadingActivityGroup）：无具体 itemId 或命中分组内任一条目即展开。
    if (!matchesItem || !latestItemId || matchesItem(latestItemId)) {
      effectiveVersion = turnVersion;
    }
  }

  const handledVersion = ownerKey
    ? (uiStateStore.getEntry<number>(viewId, ownerKey, handledKey) ?? 0)
    : 0;
  const pending = effectiveVersion > 0 && effectiveVersion > handledVersion;

  const markHandled = () => {
    if (!ownerKey || effectiveVersion <= 0) return;
    const current = uiStateStore.getEntry<number>(viewId, ownerKey, handledKey) ?? 0;
    if (effectiveVersion > current) {
      uiStateStore.setEntry(viewId, ownerKey, handledKey, effectiveVersion);
    }
  };

  return { pending, version: effectiveVersion, markHandled };
}

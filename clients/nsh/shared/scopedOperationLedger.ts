export type OperationScope = Readonly<{
  hostId: string;
  generation: string;
  scopeKey: string;
  scopeEpoch?: number;
}>;

export type OperationAttempt<Meta> = Readonly<{
  operationId: string;
  requestId: string;
  kind: string;
  expectedRevision?: number | string;
  meta: Meta;
}>;

export type ScopedOperation<Meta> = OperationScope &
  OperationAttempt<Meta> &
  Readonly<{ state: "pending" | "unknown" | "settled" }>;

// 每个独立写锁使用一个 scopeKey。组件重挂载沿用业务代际，不把渲染次数当作 scopeEpoch。
function key(scope: OperationScope) {
  return JSON.stringify([scope.hostId, scope.generation, scope.scopeKey, scope.scopeEpoch]);
}

// 需要特定 Meta 类型时在功能模块顶层创建一次，所有挂载实例共享。
export function createScopedOperationLedger<Meta>() {
  type Record = ScopedOperation<Meta>;
  const records = new Map<string, Record>();
  const listeners = new Set<() => void>();
  const get = (scope: OperationScope) => records.get(key(scope));
  function notify() {
    for (const listener of [...listeners]) listener();
  }
  function store(record: Record) {
    records.set(key(record), Object.freeze(record));
    notify();
    return record;
  }

  // 只接受读到的原快照。即使重用了业务 ID，迟到的结果也不能结算下一次尝试。
  function release(record: Record) {
    if (get(record) !== record) return false;
    records.delete(key(record));
    notify();
    return true;
  }
  function reject(record: Record) {
    if (get(record) !== record || record.state === "settled") return false;
    store({ ...record, state: "settled" });
    return true;
  }
  return {
    get,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    begin(scope: OperationScope, attempt: OperationAttempt<Meta>) {
      const previous = get(scope);
      if (previous && previous.state !== "settled") return undefined;
      const { hostId, generation, scopeKey, scopeEpoch } = scope;
      return store({ ...attempt, hostId, generation, scopeKey, scopeEpoch, state: "pending" });
    },
    markUnknown(record: Record) {
      if (get(record) !== record || record.state !== "pending") return undefined;
      return store({ ...record, state: "unknown" });
    },
    // 确定拒绝仅结束本次忙态，保留原上下文供显式重试。确认完成或显式放弃才删除。
    reject,
    release,
    async checkReceipt(
      scope: OperationScope,
      read: (requestId: string, record: Record) => Promise<"confirmed" | "rejected" | "unknown">,
    ) {
      const record = get(scope);
      if (record?.state !== "unknown") return false;
      const outcome = await read(record.requestId, record);
      if (outcome === "confirmed") return release(record);
      if (outcome === "rejected") return reject(record);
      return false;
    },
  };
}

export const scopedOperationLedger = createScopedOperationLedger<unknown>();

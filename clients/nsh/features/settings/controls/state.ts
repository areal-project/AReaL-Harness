import {
  createScopedOperationLedger,
  type OperationScope,
  type ScopedOperation,
} from "../../../shared/scopedOperationLedger";
import { createScopedReadGuard } from "../../../shared/scopedAsync";
import { record, requireValue, safeObject, text } from "../crud/session";
import type {
  Fields,
  SettingsCall,
  SettingsMethod,
  SettingsTarget,
  SettingsTransport,
} from "./wire";

export type SettingsStorage = {
  getItem(key: string): Promise<string | null | undefined>;
  setItem(key: string, value: string): Promise<unknown>;
};
export type SettingsContext = {
  host: SettingsTransport;
  target: SettingsTarget;
  storage?: SettingsStorage;
  native?: Partial<
    Record<
      | "retryNetworkPolicy"
      | "relaunch"
      | "screenAccess"
      | "accessibility"
      | "previewSound"
      | "registerShortcut"
      | "loginItem"
      | "notificationStatus",
      (request: Fields, owner: Pick<SettingsContext, "host" | "target">) => Promise<Fields>
    >
  >;
};
type Recovery = "remoteControl" | "command" | "configure" | "local" | "none";
type Meta = { recovery: Recovery; thread?: string; action?: string };
const ledger = createScopedOperationLedger<Meta>();

// gateway.replace 由 Host 归一化为 remote.replace。持久替换回执只有来源和修订，交接及升级还必须核对宿主代际。
function localReceipt(r: Fields, op: ScopedOperation<Meta>, target: SettingsTarget) {
  if (r.requestId !== op.requestId) return "unknown";
  if (op.kind === "remote.replace" || op.kind === "remote.gateway.replace") {
    if (
      r.method !== "remote.replace" ||
      r.sourceId !== target.sourceId ||
      r.previousRevision !== op.expectedRevision
    )
      return "unknown";
  } else {
    if (r.method !== op.kind || r.hostId !== op.hostId || r.generation !== op.generation)
      return "unknown";
    if (
      op.kind === "remote.gateway.handoff" &&
      (r.sourceId !== target.sourceId || r.revision !== op.expectedRevision)
    )
      return "unknown";
    if (
      op.kind === "host.update" &&
      (r.action !== op.meta.action || r.targetVersion !== op.expectedRevision)
    )
      return "unknown";
  }
  if (r.state === "completed" || (op.meta.action === "prepare" && r.state === "prepared"))
    return "confirmed";
  return r.state === "blocked" ? "rejected" : "unknown";
}
type State = {
  remoteTimeoutRequestId?: string;
  lastRequestId?: string;
  values: Fields;
  loading: Set<string>;
  errors: Record<string, string>;
  listeners: Set<() => void>;
  guards: Map<string, ReturnType<typeof createScopedReadGuard>>;
};
const pages = new Map<string, State>();
const stores = new Map<string, Promise<void>>();
export function copy<T>(data: T): T {
  return JSON.parse(JSON.stringify(data));
}
export function object(value: unknown): Fields {
  requireValue(record(value));
  return value;
}
export function list(value: unknown) {
  requireValue(Array.isArray(value));
  return value as unknown[];
}
export function integer(
  value: unknown,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): asserts value is number {
  requireValue(
    typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max,
  );
}
function errorCode(error: unknown) {
  const code = (error as { code?: unknown })?.code;
  return typeof code === "string" && /^[A-Z_]{2,50}$/.test(code) ? code : "UNAVAILABLE";
}
function confirmed(raw: unknown, id: string, method: string) {
  if (
    !record(raw) ||
    raw.commandId !== id ||
    raw.method !== method ||
    raw.submissionUnknown !== false
  )
    return "unknown";
  if (raw.admissionState === "rejected") return "rejected";
  if (raw.admissionState !== "accepted") return "unknown";
  if (method === "browser.profile.command") {
    const result = record(raw.browserResult) ? raw.browserResult : raw;
    return result.completed === true && result.commandId === id && result.method === method
      ? "confirmed"
      : "unknown";
  }
  if (record(raw.receipt) && Object.keys(raw.receipt).length > 0) return "confirmed";
  return "unknown";
}
export function desktop(sourceId: string, command: string, request: Fields): SettingsCall {
  return { method: "desktop.command", params: { sourceId, command, request } };
}
export type SettingsSnapshot = {
  lastRequestId?: string;
  values: Fields;
  loading: string[];
  errors: Record<string, string>;
  operation: ReturnType<typeof ledger.get> | null;
  localAvailable: boolean;
  native: string[];
};
export function page(ctx: SettingsContext, name: string, initial: Fields = {}, domain = name) {
  const host = ctx.host,
    t = Object.freeze({ ...ctx.target });
  text(t.hostId);
  text(t.generation);
  text(t.connectionId);
  text(t.sourceId);
  const project = ["session", "browser", "diagnostics"].includes(name);
  const identity = [
    t.hostId,
    t.sourceId,
    project ? t.projectId : null,
    name === "session" ? t.threadId : null,
  ];
  const scope: OperationScope = {
    hostId: t.hostId,
    generation: t.generation,
    scopeKey: JSON.stringify([
      "settings",
      domain,
      ...identity,
      project ? t.serviceGeneration : null,
    ]),
  };
  const key = JSON.stringify([scope, name]);
  const storageKey = "areal:nsh:settings:v1:" + JSON.stringify([...identity, name]);
  if (!pages.has(key))
    pages.set(key, {
      values: copy(initial),
      loading: new Set(),
      errors: {},
      listeners: new Set(),
      guards: new Map(),
    });
  const state = pages.get(key)!;
  const current = () => {
    const c = host.connectionIdentity();
    return (
      c?.connectionId === t.connectionId &&
      c.generation === t.generation &&
      Object.entries(t).every(([key, value]) => ctx.target[key as keyof SettingsTarget] === value)
    );
  };
  function guard(slot: string) {
    if (!state.guards.has(slot)) state.guards.set(slot, createScopedReadGuard());
    return state.guards.get(slot)!;
  }
  function notify() {
    for (const f of [...state.listeners]) f();
  }
  // 渲染异常不得中断写准入或改变 Host 的操作结论。
  function safeListener(listener: () => void) {
    return () => {
      try {
        listener();
      } catch {
        state.errors.render = "LISTENER_FAILED";
      }
    };
  }
  function set(patch: Fields) {
    Object.assign(state.values, copy(patch));
    notify();
  }
  function persist(data: Fields) {
    if (!ctx.storage) return;
    const raw = JSON.stringify(data);
    const next = (stores.get(storageKey) ?? Promise.resolve())
      .then(async () => {
        await ctx.storage!.setItem(storageKey, raw);
        delete state.errors.storage;
      })
      .catch(() => {
        state.errors.storage = "STORAGE_FAILED";
      })
      .finally(() => {
        if (stores.get(storageKey) === next) stores.delete(storageKey);
        notify();
      });
    stores.set(storageKey, next);
  }
  function invalidate() {
    for (const g of state.guards.values()) g.invalidate();
    state.loading.clear();
  }
  async function read(
    slot: string,
    load: () => Promise<unknown>,
    project: (value: unknown) => Fields = (v) => ({ [slot]: v }),
  ) {
    if (!current() || ledger.get(scope)?.state === "pending") return false;
    const g = guard(slot),
      token = g.begin();
    state.loading.add(slot);
    delete state.errors[slot];
    notify();
    try {
      const raw = await load();
      if (!g.isCurrent(token) || !current()) return false;
      set(project(raw));
      return true;
    } catch (error) {
      if (g.isCurrent(token) && current()) state.errors[slot] = errorCode(error);
      return false;
    } finally {
      if (g.isCurrent(token)) {
        state.loading.delete(slot);
        notify();
      }
    }
  }
  // 全局偏好写入可能重启项目服务。只有使用该项目上下文的方法才绑定服务代际。
  const request = (call: SettingsCall) => host.settingsRequest(
    project || !t.serviceGeneration ? t : { ...t, serviceGeneration: undefined }, call);
  function restore(validate: (saved: Fields) => Fields) {
    if (!ctx.storage) return Promise.resolve(false);
    return read(
      "storage",
      async () => {
        await stores.get(storageKey);
        const raw = await ctx.storage!.getItem(storageKey);
        if (!raw) return null;
        const saved: unknown = JSON.parse(raw);
        safeObject(saved);
        return object(saved);
      },
      (saved) => (saved ? validate(object(saved)) : {}),
    );
  }
  function start(
    kind: string,
    recovery: Recovery,
    expectedRevision?: string | number,
    action?: string,
  ) {
    const requestId = crypto.randomUUID();
    requireValue(current(), "Settings target changed");
    const op = ledger.begin(scope, {
      operationId: requestId,
      requestId,
      kind,
      expectedRevision,
      meta: { recovery, action, thread: name === "session" ? t.threadId : undefined },
    });
    requireValue(op, "Settings operation unresolved");
    state.lastRequestId = requestId;
    invalidate();
    delete state.errors.write;
    return op;
  }
  function local(patch: Fields, saved?: Fields) {
    const op = start("preference", "none");
    try {
      set(patch);
      if (saved) persist(saved);
    } finally {
      ledger.release(op);
    }
  }
  async function write(
    kind: string,
    send: (id: string) => Promise<unknown>,
    project: (raw: unknown) => Fields,
    recovery: Recovery = "none",
    expectedRevision?: number | string,
    action?: string,
  ) {
    const op = start(kind, recovery, expectedRevision, action);
    try {
      const raw = await send(op.requestId);
      if (!current() || ledger.get(scope) !== op) throw Error("Changed");
      let value = raw;
      if (recovery === "command") {
        const outcome = confirmed(raw, op.requestId, kind);
        if (outcome === "rejected") {
          state.errors.write = "REJECTED";
          ledger.reject(op);
          return false;
        }
        requireValue(outcome === "confirmed");
        value = object(raw).receipt ?? raw;
      }
      if (recovery === "local") {
        const outcome = localReceipt(object(raw), op, t);
        if (outcome === "rejected") {
          state.errors.write = "BLOCKED";
          ledger.reject(op);
          return false;
        }
        requireValue(outcome === "confirmed");
      }
      invalidate();
      set(project(value));
      ledger.release(op);
      return true;
    } catch (error) {
      const failure = error as {
        notDispatched?: boolean;
        submissionUnknown?: boolean;
        rpcError?: boolean;
        code?: string;
      };
      if (
        failure?.notDispatched === true ||
        (failure?.rpcError === true && failure.submissionUnknown === false)
      ) {
        state.errors.write = errorCode(error);
        ledger.reject(op);
      } else {
        if (recovery === "remoteControl" && failure?.rpcError && failure.code === "outcomeUnknown")
          state.remoteTimeoutRequestId = op.requestId;
        ledger.markUnknown(op);
      }
      return false;
    }
  }
  async function checkReceipt() {
    const g = guard("receipt"),
      token = g.begin();
    try {
      return await ledger.checkReceipt(scope, async (id, op) => {
        if (!current()) return "unknown";
        const mode = op.meta.recovery;
        if (mode==="none" && host.readNativeReceipt && (op.kind==="hooksSave"||op.kind==="worktree.project.add")) {
          const result=await host.readNativeReceipt(id,op.kind==="hooksSave"?"resources.command":op.kind,t.connectionId);
          if (!g.isCurrent(token)||!current()||ledger.get(scope)!==op)return "unknown";
          return result.status==="accepted"?"confirmed":result.status==="rejected"?"rejected":"unknown";
        }
        if (mode === "none") return "unknown";
        if (mode === "remoteControl") {
          // 远控操作可能在首次写入凭据时失败，尚未生成原请求的回执。状态读不能替代原请求查询。
          const status = object(await request(desktop(t.sourceId, "remoteControl", { operation: "status" })));
          if (!g.isCurrent(token) || !current() || ledger.get(scope) !== op ||
              typeof status.enabled !== "boolean" || typeof status.directEnabled !== "boolean" ||
              !Array.isArray(status.pending) || status.pendingOperation != null) return "unknown";
          const proof = object(await request({ method: "host.operation", params: { requestId: id } }));
          if (!g.isCurrent(token) || !current() || ledger.get(scope) !== op) return "unknown";
          // 断连时原写入仍可能在准备中。只有 Host 已返回未决结果时，双重查空才可解锁。
          if (proof.operation === null) return state.remoteTimeoutRequestId === id ? "rejected" : "unknown";
          const receipt = object(proof.operation);
          if (receipt.sourceId !== t.sourceId || receipt.requestId !== id) return "unknown";
          // 持久化的控制变更以 remote.replace 落盘，普通配置替换没有控制摘要。
          if (receipt.method === "remote.replace" && typeof receipt.controlDigest === "string" &&
              /^[a-f0-9]{64}$/.test(receipt.controlDigest)) {
            if (receipt.state === "completed") return "confirmed";
            return receipt.state === "blocked" ? "rejected" : "unknown";
          }
          if (receipt.ephemeral !== true) return "unknown";
          return localReceipt(receipt, op, t);
        }
        const raw = await request(
          mode === "configure"
            ? desktop(t.sourceId, "reconcile", {
                projectId: t.aliasProjectId ?? t.projectId,
                requestId: id,
              })
            : mode === "local"
              ? { method: "host.operation", params: { requestId: id } }
              : { method: "command.read", params: { commandId: id } },
        );
        if (!g.isCurrent(token) || !current() || ledger.get(scope) !== op) return "unknown";
        if (mode === "command") return confirmed(raw, id, op.kind);
        if (mode === "configure") {
          const result = object(object(object(raw).outcomes)[id]);
          if (
            result.method !== "areal/thread/configure" ||
            (result.threadId != null && result.threadId !== op.meta.thread)
          )
            return "unknown";
          if (result.status === "failed" || result.accepted === false) return "rejected";
          return result.accepted === true && result.status === "completed"
            ? "confirmed"
            : "unknown";
        }
        const r = object(object(raw).operation);
        return localReceipt(r, op, t);
      });
    } catch {
      return false;
    }
  }
  function command(
    method: SettingsMethod,
    params: Fields,
    project: (value: unknown) => Fields,
    expectedRevision?: string | number,
  ) {
    return write(
      method,
      (id) => request({ method, params, commandId: id }),
      project,
      "command",
      expectedRevision,
    );
  }
  function native(action: keyof NonNullable<SettingsContext["native"]>, params: Fields = {}) {
    const invoke = ctx.native?.[action];
    requireValue(invoke, "Native capability unavailable");
    const owner = { host, target: t };
    // 本机能力读取与即时反馈没有 Host 写回执，失败不能把整个资料库锁在未知态。
    if (action !== "relaunch" && action !== "screenAccess" && action !== "accessibility") {
      if (state.loading.has(action)) return Promise.resolve(false);
      return read(action, () => invoke(params, owner), raw => ({ [action]: object(raw) }));
    }
    return write(
      action,
      (id) => invoke({ ...params, requestId: id }, owner),
      (raw) => ({ [action]: object(raw) }),
    );
  }
  // 等本轮返回再安排下一轮，卸载时仅取消此观察者的定时器。
  function poll(refresh: () => Promise<boolean>, interval: number) {
    let stopped = false,
      timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async () => {
      if (stopped || !current()) return;
      await refresh();
      if (!stopped && current()) timer = setTimeout(() => void tick(), interval);
    };
    void tick();
    return () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }
  function query(slot: string, call: SettingsCall, project?: (value: unknown) => Fields) {
    return read(slot, () => request(call), project);
  }
  const api = {
    snapshot(): SettingsSnapshot {
      return copy({
        lastRequestId: state.lastRequestId,
        values: state.values,
        loading: [...state.loading],
        errors: state.errors,
        operation: ledger.get(scope) ?? null,
        localAvailable: host.settingsLocalAvailable === true,
        native: Object.keys(ctx.native ?? {}),
      });
    },
    subscribe(listener: () => void) {
      const deliver = safeListener(listener);
      state.listeners.add(deliver);
      let previous = ledger.get(scope);
      const off = ledger.subscribe(() => {
        const next = ledger.get(scope);
        if (previous !== next) {
          previous = next;
          deliver();
        }
      });
      return () => {
        state.listeners.delete(deliver);
        off();
      };
    },
    checkReceipt,
    abandon(requestId: string) {
      const op = ledger.get(scope);
      return (
        current() &&
        !!op &&
        op.state === "unknown" &&
        op.requestId === requestId &&
        ledger.release(op)
      );
    },
    flushed: async () => {
      await stores.get(storageKey);
    },
  };
  return {
    api,
    values: state.values,
    poll,
    read,
    query,
    write,
    request,
    command,
    native,
    local,
    restore,
    persist,
    set,
    desktop: (command: string, request: Fields) => desktop(t.sourceId, command, request),
    project() {
      const id = t.aliasProjectId ?? t.projectId;
      text(id);
      return id;
    },
  };
}

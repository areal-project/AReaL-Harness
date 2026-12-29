import type { HostClient } from "@areal/client";

export type ReadCacheDomain = "plugins" | "skills" | "workspace" | "trajectory" | "feedback";

type CacheEntry = {
  domain: ReadCacheDomain;
  expiresAt: number;
  value: unknown;
};

type InFlightEntry = {
  domain: ReadCacheDomain;
  promise: Promise<unknown>;
  generation: number;
};

type CacheState = {
  connectionKey: string;
  entries: Map<string, CacheEntry>;
  inFlight: Map<string, InFlightEntry>;
  domainGenerations: Map<ReadCacheDomain, number>;
  resolveProjectGeneration?: (projectId?: string, threadId?: string) => string | undefined;
  pluginListener?: () => void;
  clientRef?: WeakRef<HostClient>;
};

const MAX_CACHE_ENTRIES = 128;

const cacheByClient = new WeakMap<HostClient, CacheState>();
const activeClientRefs = new Set<WeakRef<HostClient>>();

const READ_ONLY_WORKSPACE_OPS = new Set([
  "info",
  "review",
  "list",
  "search",
  "status",
  "gitState",
  "reviewCommits",
  "reviewBranches",
  "worktreeOptions",
  "turnReview",
  "localDirectoryReference",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** 稳定序列化 JSON 参数，避免键顺序差异导致相同只读请求命中失败。 */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entryValue]) => entryValue !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

function hasResponseErrors(value: unknown): boolean {
  return isRecord(value) && Array.isArray(value.errors) && value.errors.length > 0;
}

function getOrCreateState(client: HostClient): CacheState {
  let state = cacheByClient.get(client);
  if (!state) {
    const clientRef = new WeakRef(client);
    activeClientRefs.add(clientRef);
    state = {
      connectionKey: "",
      entries: new Map(),
      inFlight: new Map(),
      domainGenerations: new Map(),
      clientRef,
    };
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      const onPluginsChanged = () => {
        invalidateHostReadCache(client, ["plugins", "skills"]);
      };
      const onManualInvalidate = (event: Event) => {
        const detail = (event as CustomEvent<readonly ReadCacheDomain[] | undefined>).detail;
        invalidateHostReadCache(client, Array.isArray(detail) ? detail : undefined);
      };
      window.addEventListener("areal-plugins-changed", onPluginsChanged);
      window.addEventListener("areal-read-cache-invalidate", onManualInvalidate);
      state.pluginListener = () => {
        window.removeEventListener("areal-plugins-changed", onPluginsChanged);
        window.removeEventListener("areal-read-cache-invalidate", onManualInvalidate);
      };
    }
    cacheByClient.set(client, state);
  }
  return state;
}

export function configureHostReadCache(
  client: HostClient,
  resolveProjectGeneration: (projectId?: string, threadId?: string) => string | undefined,
) {
  getOrCreateState(client).resolveProjectGeneration = resolveProjectGeneration;
}

export function disposeHostReadCache(client: HostClient) {
  const state = cacheByClient.get(client);
  if (!state) return;
  if (state.clientRef) activeClientRefs.delete(state.clientRef);
  state.pluginListener?.();
  state.entries.clear();
  state.inFlight.clear();
  cacheByClient.delete(client);
}

export function invalidateHostReadCache(client: HostClient, domains?: readonly ReadCacheDomain[]) {
  const state = cacheByClient.get(client);
  if (!state) return;
  if (!domains || domains.length === 0) {
    state.entries.clear();
    state.inFlight.clear();
    for (const domain of ["plugins", "skills", "workspace", "trajectory", "feedback"] as const) {
      state.domainGenerations.set(domain, (state.domainGenerations.get(domain) ?? 0) + 1);
    }
    return;
  }
  const target = new Set(domains);
  for (const domain of target) {
    state.domainGenerations.set(domain, (state.domainGenerations.get(domain) ?? 0) + 1);
  }
  for (const [key, entry] of state.entries) {
    if (target.has(entry.domain)) state.entries.delete(key);
  }
  for (const [key, flight] of state.inFlight) {
    if (target.has(flight.domain)) state.inFlight.delete(key);
  }
}

/** 供手动刷新或工具结算在明确触发重读前清除所有活跃客户端对应域缓存。 */
export function invalidateAllHostReadCaches(domains: readonly ReadCacheDomain[]) {
  if (domains.length === 0) return;
  for (const ref of activeClientRefs) {
    const client = ref.deref();
    if (!client) {
      activeClientRefs.delete(ref);
      continue;
    }
    invalidateHostReadCache(client, domains);
  }
  if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    // 同时通过自定义事件广播，确保跨实例场景也同步清理对应域缓存。
    window.dispatchEvent(new CustomEvent("areal-read-cache-invalidate", { detail: domains }));
  }
}

function resolveConnectionKey(client: HostClient, sourceId?: string): string | undefined {
  if (typeof client.snapshot !== "function") return undefined;
  const snap = client.snapshot();
  if (!snap || snap.connection !== "ready") return undefined;
  const { hostId, hostGeneration, connectionId } = snap.identity;
  if (!hostId || !hostGeneration || !connectionId) return undefined;
  return JSON.stringify([hostId, hostGeneration, connectionId, sourceId ?? ""]);
}

function resolveProjectGeneration(
  client: HostClient,
  state: CacheState,
  projectId?: string,
  threadId?: string,
): string {
  if (!projectId && !threadId) return "";
  if (state.resolveProjectGeneration) {
    return state.resolveProjectGeneration(projectId, threadId) ?? "";
  }
  if (!projectId) return threadId ? `:${threadId}` : "";
  if (typeof client.readsSnapshot !== "function") return threadId ? `:${threadId}` : "";
  const shellState = client.readsSnapshot().shell;
  const shell = "value" in shellState ? shellState.value : shellState.previous;
  const projects = shell?.snapshot.projects;
  if (!projects) return threadId ? `:${threadId}` : "";
  const direct = projects.find(
    (project) => project.projectId === projectId || project.alias?.projectId === projectId,
  );
  if (direct) return `${direct.serviceGeneration ?? ""}${threadId ? `:${threadId}` : ""}`;
  const binding = shell?.snapshot.navigation
    ?.flatMap((nav) => nav.bindings ?? [])
    .find((item) => item.alias === projectId);
  if (binding) {
    const gen =
      projects.find((project) => project.projectId === binding.projectId)?.serviceGeneration ?? "";
    return `${gen}${threadId ? `:${threadId}` : ""}`;
  }
  return threadId ? `:${threadId}` : "";
}

type CachePolicy = {
  domain: ReadCacheDomain;
  ttlMs: number;
  projectId?: string;
  threadId?: string;
  supersetParams?: Record<string, unknown>;
};

export function classifyWorkbenchRead(
  method: string,
  params: Record<string, unknown>,
): CachePolicy | undefined {
  const projectId =
    typeof params.executionProjectId === "string"
      ? params.executionProjectId
      : typeof params.projectId === "string"
        ? params.projectId
        : undefined;
  const threadId = typeof params.threadId === "string" ? params.threadId : undefined;
  const operation = typeof params.operation === "string" ? params.operation : "";
  if (method === "worktree.read" && operation === "worktreeOptions") {
    return { domain: "workspace", ttlMs: 3000, projectId };
  }
  if (method === "plugins.read" && operation === "plugins") {
    return { domain: "plugins", ttlMs: 5000, projectId, threadId };
  }
  if (method === "manage.read") {
    if (operation === "pluginMcp") return { domain: "plugins", ttlMs: 5000, projectId, threadId };
    if (operation === "skills") return { domain: "skills", ttlMs: 5000, projectId, threadId };
  }
  if (method === "trajectory.read" && operation === "status") {
    return { domain: "trajectory", ttlMs: 2000 };
  }
  if (method === "feedback.read" && operation === "status") {
    return { domain: "feedback", ttlMs: 2000 };
  }
  return undefined;
}

export function classifyDesktopCommandRead(
  command: string,
  request: Record<string, unknown>,
): CachePolicy | undefined {
  const projectId =
    typeof request.executionProjectId === "string"
      ? request.executionProjectId
      : typeof request.projectId === "string"
        ? request.projectId
        : undefined;
  const threadId = typeof request.threadId === "string" ? request.threadId : undefined;
  const operation = typeof request.operation === "string" ? request.operation : "";
  if (command === "resources" && operation === "skills") {
    // Draft 阶段请求带 includeDefaultSelection: true 的项目技能目录是普通查询的严格超集，
    // 建会切入新线程时可直接复用同一代际下的新鲜结果，避免重复扫描项目目录。
    const supersetParams =
      request.scope === "project" && request.includeDefaultSelection !== true
        ? { ...request, includeDefaultSelection: true }
        : undefined;
    return { domain: "skills", ttlMs: 5000, projectId, threadId, supersetParams };
  }
  if (command === "workspace") {
    if (operation === "info") return { domain: "workspace", ttlMs: 2000, projectId, threadId };
    if (operation === "review" && request.summaryOnly === true) {
      // 摘要 review 仅做并发在途单飞去重（ttlMs: 0），避免工具结算或手动刷新在短时间内命中编辑前空摘要。
      return { domain: "workspace", ttlMs: 0, projectId, threadId };
    }
  }
  return undefined;
}

export function invalidatedDomainsForWorkbenchWrite(method: string): ReadCacheDomain[] {
  if (method === "plugins.command" || method === "manage.command") return ["plugins", "skills"];
  if (method === "worktree.command") return ["workspace"];
  if (method === "trajectory.command") return ["trajectory"];
  if (method === "feedback.command") return ["feedback"];
  return [];
}

export function invalidatedDomainsForDesktopCommand(
  command: string,
  request: Record<string, unknown>,
): ReadCacheDomain[] {
  const operation = typeof request.operation === "string" ? request.operation : "";
  if (command === "resources") {
    if (operation !== "skills" && operation !== "status" && operation !== "hooks") {
      return ["skills"];
    }
    return [];
  }
  if (command === "configure") return ["skills"];
  if (command === "workspace") {
    return READ_ONLY_WORKSPACE_OPS.has(operation) ? [] : ["workspace"];
  }
  if (command === "connect" || command === "cloudSession") {
    return ["plugins", "skills", "workspace"];
  }
  return [];
}

function pruneOverflow(entries: Map<string, CacheEntry>) {
  while (entries.size > MAX_CACHE_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest === undefined) break;
    entries.delete(oldest);
  }
}

/**
 * 面向只读目录/元数据的单飞去重 + 同代际短 TTL 缓存：
 * - 严格按 (hostId, hostGeneration, connectionId, sourceId, projectGeneration, method, params) 分桶；
 * - 连接变更或写操作触发立即失效，绝不返回跨代陈旧数据；
 * - 失败绝不缓存、绝不吞错，同飞调用方均收到原始异常。
 */
export async function cachedHostRead<T>({
  client,
  method,
  params,
  sourceId,
  policy,
  execute,
}: {
  client: HostClient;
  method: string;
  params: Record<string, unknown>;
  sourceId?: string;
  policy: CachePolicy | undefined;
  execute: () => Promise<T>;
}): Promise<T> {
  if (!policy) return execute();
  const connectionKey = resolveConnectionKey(client, sourceId);
  if (!connectionKey) return execute();

  const state = getOrCreateState(client);
  if (state.connectionKey !== connectionKey) {
    state.connectionKey = connectionKey;
    state.entries.clear();
    state.inFlight.clear();
  }

  const projectGen = resolveProjectGeneration(client, state, policy.projectId, policy.threadId);
  const buildKey = (targetParams: Record<string, unknown>) =>
    `${connectionKey}|${projectGen}|${policy.threadId ?? ""}|${method}|${canonicalJson(targetParams)}`;

  const key = buildKey(params);
  const now = Date.now();
  const exact = state.entries.get(key);
  if (exact) {
    if (exact.expiresAt > now) {
      return exact.value as T;
    }
    state.entries.delete(key);
  }
  if (policy.supersetParams) {
    const supersetKey = buildKey(policy.supersetParams);
    const superset = state.entries.get(supersetKey);
    if (superset && superset.expiresAt > now) {
      return superset.value as T;
    }
    const supersetFlight = state.inFlight.get(supersetKey);
    if (supersetFlight) {
      return supersetFlight.promise as Promise<T>;
    }
  }

  const existingFlight = state.inFlight.get(key);
  if (existingFlight) {
    return existingFlight.promise as Promise<T>;
  }

  const domainGen = state.domainGenerations.get(policy.domain) ?? 0;
  let rawPromise: Promise<T>;
  try {
    rawPromise = execute();
  } catch (error) {
    return Promise.reject(error);
  }
  const promise = rawPromise
    .then((value) => {
      // 仅在仍属同一连接、同一项目/工作树代际、该域未在途失效、TTL>0 且响应不含非空 errors 时落缓存。
      const stillCurrent =
        state.connectionKey === connectionKey &&
        resolveConnectionKey(client, sourceId) === connectionKey &&
        resolveProjectGeneration(client, state, policy.projectId, policy.threadId) === projectGen &&
        (state.domainGenerations.get(policy.domain) ?? 0) === domainGen;
      if (
        stillCurrent &&
        policy.ttlMs > 0 &&
        !hasResponseErrors(value) &&
        (isRecord(value) || Array.isArray(value))
      ) {
        state.entries.delete(key);
        state.entries.set(key, {
          domain: policy.domain,
          expiresAt: Date.now() + policy.ttlMs,
          value,
        });
        pruneOverflow(state.entries);
      }
      return value;
    })
    .finally(() => {
      const currentFlight = state.inFlight.get(key);
      if (currentFlight?.promise === promise) {
        state.inFlight.delete(key);
      }
    });

  state.inFlight.set(key, {
    domain: policy.domain,
    promise,
    generation: domainGen,
  });
  return promise;
}

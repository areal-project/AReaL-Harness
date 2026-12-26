import { isThreadArchived } from "./threadArchived.js";
import type { HostClient } from "@areal/client";
import { configurationIdentity, type ReadProject } from "./host-snapshot.js";

type CacheEntry = {
  identity: string;
  scope?: string;
  providerKey?: string;
  connectionId?: string;
  state?: string;
  failed?: boolean;
  unavailable?: boolean;
  inFlight?: boolean;
  retries?: number;
  retryDue?: boolean;
  retryTimer?: ReturnType<typeof setTimeout>;
  revisionDue?: boolean;
  revisionTimer?: ReturnType<typeof setTimeout>;
  revisionCoalesceStartedAt?: number;
  pendingIdentity?: string;
  value?: Record<string, unknown>;
};
type Cache = Map<string, CacheEntry>;
type ShellProject = {
  projectId: string;
  state: string;
  kind?: "local" | "cloud";
  serviceGeneration?: unknown;
  modelCatalogRevision?: unknown;
};

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
// 目录读取是后台补全，不把暂时未就绪的项目变成可见的五秒空白。
const RETRY_MS = 1000;
// 已有完整实时目录（含 features）时，对同代际内仅 modelCatalogRevision 连续推进（如发送消息记住最近模型）做短尾合并，
// 避免单次会话发送期间叠加多次 project.models 与服务端 hydrate 级联；同时设 maxWait 上界防止连续通知饿死待读修订。
const REVISION_COALESCE_MS = 400;
const REVISION_COALESCE_MAX_WAIT_MS = 1000;
const inspectionFlights = new WeakMap<HostClient, { connectionId: string; count: number }>();
const catalogFlights = new WeakMap<
  HostClient,
  { connectionId: string; count: number; priorityActive: boolean }
>();

// 每个连接一份：模型服务设置变化后加一，同一代 Core 的目录重读，重读期间继续显示旧目录。
const stalenessByClient = new WeakMap<
  HostClient,
  { epoch: number; seen?: string; catalogs?: Cache; wake?: () => void }
>();
function staleness(client: HostClient) {
  let entry = stalenessByClient.get(client);
  if (!entry) stalenessByClient.set(client, (entry = { epoch: 0 }));
  return entry;
}
/**
 * 每次拿到模型服务设置（providers 命令的结果）都对一下：保存先落盘、再逐个应用到各项目的 Core，
 * 写入返回时目录可能还是旧的。修订号、凭据状态或任一项目的应用状态变了，就让模型目录重读。
 */
export function modelServiceObserved(client: HostClient, value: unknown, recheck = false) {
  if (!object(value) || !Array.isArray(value.projects)) return;
  const entry = staleness(client);
  const seen = JSON.stringify([value.revision, value.credentialStates, value.projects]);
  const first = entry.seen === undefined;
  if (!recheck && entry.seen === seen) return;
  entry.seen = seen;
  // 首次进入设置之前，系统凭据可能已经恢复。离线目录不会轮询，混合目录也可能只有选中的模型被锁定。
  if (first && !recheck) {
    const states = object(value.credentialStates) ? value.credentialStates : {};
    const stale = Array.from(entry.catalogs?.values() ?? []).some(({ value }) => {
      const models = value?.models;
      return (
        Array.isArray(models) &&
        models.some((model) => {
          if (!object(model)) return false;
          const observed =
            typeof model.providerId === "string" ? states[model.providerId] : undefined;
          return (
            model.available === false ||
            model.availability === "unavailable" ||
            model.credentialState === "unavailable" ||
            !!model.unavailableReason ||
            (observed !== undefined && observed !== model.credentialState)
          );
        })
      );
    });
    if (!stale) return;
  }
  entry.epoch++;
  entry.wake?.();
}

/** 模型、配置档与 Core 能力都由 Host 的 project.models 提供，桌面与网页同一来源。 */
export function refreshModelCatalogs(
  client: HostClient,
  projects: readonly ShellProject[],
  catalogs: Cache,
  publish: () => void,
  providerRevision?: string,
  activeProjectId?: string,
) {
  const stale = staleness(client);
  stale.wake = publish;
  stale.catalogs = catalogs;
  const connection = client.snapshot();
  if (connection.connection !== "ready") {
    catalogFlights.delete(client);
    for (const entry of catalogs.values()) {
      clearTimeout(entry.retryTimer);
      clearTimeout(entry.revisionTimer);
    }
    catalogs.clear();
    return;
  }
  const present = new Set(projects.map((project) => project.projectId));
  for (const [id, entry] of catalogs) {
    if (!present.has(id)) {
      clearTimeout(entry.retryTimer);
      clearTimeout(entry.revisionTimer);
      catalogs.delete(id);
    }
  }
  let owner = catalogFlights.get(client);
  if (!owner || owner.connectionId !== connection.identity.connectionId) {
    owner = { connectionId: connection.identity.connectionId, count: 0, priorityActive: false };
    catalogFlights.set(client, owner);
  }
  const flights = owner;
  const foreground = activeProjectId ?? (projects.length === 1 ? projects[0].projectId : undefined);
  // 只更新当前项目，不为后台项目启动轮询或激活 Core。
  const scheduleRetry = (project: ShellProject, entry: CacheEntry) => {
    if (
      entry.retryTimer !== undefined ||
      entry.retryDue ||
      (entry.retries ?? 0) >= 2 ||
      project.projectId !== foreground ||
      project.state !== "ready"
    )
      return;
    entry.retryTimer = setTimeout(
      () => {
        entry.retryTimer = undefined;
        if (catalogs.get(project.projectId) !== entry || catalogFlights.get(client) !== flights)
          return;
        entry.retryDue = true;
        publish();
      },
      RETRY_MS * (1 + (entry.retries ?? 0)),
    );
  };
  const ordered =
    activeProjectId && projects.some((p) => p.projectId === activeProjectId)
      ? [
          ...projects.filter((p) => p.projectId === activeProjectId),
          ...projects.filter((p) => p.projectId !== activeProjectId),
        ]
      : projects;
  // 先按当前 (connectionId, serviceGeneration) 立即失效旧代能力与配置档；
  // 即使优先槽位正被占用导致本项排队，也不能让旧代 features/profiles 残留到新代投影中。
  for (const project of ordered) {
    const scope = JSON.stringify([connection.identity.connectionId, project.serviceGeneration]);
    const previous = catalogs.get(project.projectId);
    if (previous && (project.projectId !== foreground || project.state !== "ready")) {
      clearTimeout(previous.retryTimer);
      previous.retryTimer = undefined;
      previous.retryDue = false;
    }
    if (!previous || previous.scope === scope) continue;
    if (previous.retryTimer !== undefined) {
      clearTimeout(previous.retryTimer);
      previous.retryTimer = undefined;
    }
    if (previous.revisionTimer !== undefined) {
      clearTimeout(previous.revisionTimer);
      previous.revisionTimer = undefined;
    }
    if (previous.connectionId === connection.identity.connectionId && previous.value) {
      catalogs.set(project.projectId, {
        identity: "",
        scope,
        connectionId: connection.identity.connectionId,
        state: project.state,
        value: {
          models: previous.value.models,
          ...(previous.value.defaultProfile !== undefined
            ? { defaultProfile: previous.value.defaultProfile }
            : {}),
        },
      });
    } else {
      catalogs.delete(project.projectId);
    }
  }
  for (const project of ordered) {
    // 过渡：到 0.2.0 删；0.1.23 首次公开发布完成一次停机导入后移除隔离状态。
    if (project.state === "legacyPending") continue;
    // 未连接的 Cloud 会话没有持久化模型目录，避免每秒轮询触发无意义的 CORE_UNAVAILABLE 重绘风暴。
    if (
      (project.kind === "cloud" || project.projectId.startsWith("cloud-session:")) &&
      project.state !== "ready"
    )
      continue;
    const isActive = !!activeProjectId && project.projectId === activeProjectId;
    const scope = JSON.stringify([connection.identity.connectionId, project.serviceGeneration]);
    const providerKey = `${stale.epoch}#${providerRevision ?? ""}`;
    const identity = `${scope}#${providerKey}#${String(project.modelCatalogRevision ?? "")}`;
    const previous = catalogs.get(project.projectId);
    const retryOnReady =
      previous?.identity === identity &&
      (previous.failed || previous.unavailable) &&
      previous.state !== "ready" &&
      project.state === "ready";
    if (previous?.identity === identity && !retryOnReady && !previous.retryDue) {
      if (
        previous.revisionTimer !== undefined ||
        previous.revisionDue ||
        previous.revisionCoalesceStartedAt !== undefined ||
        previous.pendingIdentity !== undefined
      ) {
        if (previous.revisionTimer !== undefined) {
          clearTimeout(previous.revisionTimer);
          previous.revisionTimer = undefined;
        }
        previous.revisionDue = false;
        previous.revisionCoalesceStartedAt = undefined;
        previous.pendingIdentity = undefined;
      }
      if (previous.failed || previous.unavailable) scheduleRetry(project, previous);
      continue;
    }
    // 同连接、同 Core 代际、同 provider 修订下若已有完整实时目录（含 features），
    // 仅 modelCatalogRevision 抖动（例如 session.send 触发 remember_accepted_model / hydrate）走短尾合并，
    // 不在发送热路径上连续叠加 project.models RPC；providerRevision / epoch / scope 变化仍立即重读。
    const liveRevisionBurst =
      previous !== undefined &&
      previous.scope === scope &&
      previous.providerKey === providerKey &&
      previous.value !== undefined &&
      previous.value.features !== undefined &&
      !previous.failed &&
      !previous.unavailable &&
      !retryOnReady &&
      !previous.retryDue;
    if (liveRevisionBurst) {
      if (previous.inFlight) {
        previous.pendingIdentity = identity;
        continue;
      }
      if (!previous.revisionDue || previous.pendingIdentity !== identity) {
        // 相同待读修订已在尾合并计时中时，重复通知不得重置计时器，避免无限饿死待读请求。
        if (previous.revisionTimer !== undefined && previous.pendingIdentity === identity) {
          continue;
        }
        const now = Date.now();
        const startedAt = previous.revisionCoalesceStartedAt ?? now;
        const remainingMaxWait = REVISION_COALESCE_MAX_WAIT_MS - (now - startedAt);
        if (remainingMaxWait <= 0) {
          if (previous.revisionTimer !== undefined) {
            clearTimeout(previous.revisionTimer);
            previous.revisionTimer = undefined;
          }
          previous.pendingIdentity = identity;
          previous.revisionDue = true;
        } else {
          previous.revisionCoalesceStartedAt = startedAt;
          previous.pendingIdentity = identity;
          previous.revisionDue = false;
          if (previous.revisionTimer !== undefined) clearTimeout(previous.revisionTimer);
          const delay = Math.min(REVISION_COALESCE_MS, remainingMaxWait);
          previous.revisionTimer = setTimeout(() => {
            previous.revisionTimer = undefined;
            if (
              catalogs.get(project.projectId) !== previous ||
              catalogFlights.get(client) !== flights
            )
              return;
            // 保留 revisionCoalesceStartedAt 直到真正派发新请求，避免异步 scheduleAuxRefresh 前新修订重置 maxWait。
            previous.revisionDue = true;
            publish();
          }, delay);
          continue;
        }
      }
    }
    // 后台目录最多占 2 个槽位；当前选中项目在后台已满时额外拥有最多 1 个有界优先槽位，
    // 快速扫过 16 个项目时排队等待最新选中项，不会并发打满 Host 查询容量。
    const usesPrioritySlot = isActive && flights.count >= 2;
    if (usesPrioritySlot) {
      if (flights.priorityActive) continue;
    } else if (flights.count >= 2) {
      break;
    }
    if (previous?.retryTimer !== undefined) {
      clearTimeout(previous.retryTimer);
      previous.retryTimer = undefined;
    }
    if (previous?.revisionTimer !== undefined) {
      clearTimeout(previous.revisionTimer);
      previous.revisionTimer = undefined;
    }
    if (usesPrioritySlot) flights.priorityActive = true;
    else flights.count++;
    const carriedValue =
      previous?.connectionId === connection.identity.connectionId && previous.value
        ? previous.scope === scope
          ? previous.value
          : {
              // 同一连接上 Core 换代时，不把旧代的实时能力（features）或旧 Profile 列表带入新代，
              // 等当前 Core 返回完整的 14 项能力投影后再启用入口。
              models: previous.value.models,
              ...(previous.value.defaultProfile !== undefined
                ? { defaultProfile: previous.value.defaultProfile }
                : {}),
            }
        : undefined;
    const entry: CacheEntry = {
      identity,
      scope,
      providerKey,
      connectionId: connection.identity.connectionId,
      state: project.state,
      inFlight: true,
      retries: previous?.identity === identity && !retryOnReady ? (previous.retries ?? 0) + 1 : 0,
      ...(carriedValue ? { value: carriedValue } : {}),
    };
    catalogs.set(project.projectId, entry);
    const current = () => {
      const latest = client.snapshot();
      return (
        latest.connection === "ready" &&
        latest.identity.connectionId === entry.connectionId &&
        catalogFlights.get(client) === flights &&
        catalogs.get(project.projectId) === entry
      );
    };
    void client
      .query("project.models", project.projectId, {})
      .then((value) => {
        if (!current()) return;
        if (!object(value) || !Array.isArray(value.models)) throw new Error("INVALID_RESPONSE");
        entry.unavailable =
          value.models.length > 0 &&
          value.models.every(
            (model) =>
              object(model) &&
              (model.available === false ||
                model.availability === "unavailable" ||
                model.availability === "checking"),
          );
        // 同一 Core 代际下目录刷新若回退到持久化模型列表，不擦除本代已确认的完整能力。
        entry.value =
          carriedValue &&
          previous?.scope === scope &&
          value.features === undefined &&
          carriedValue.features !== undefined
            ? { ...value, features: carriedValue.features }
            : value;
      })
      .catch(() => {
        if (current()) entry.failed = true;
      })
      .finally(() => {
        entry.inFlight = false;
        if (usesPrioritySlot) flights.priorityActive = false;
        else flights.count--;
        // 退避从请求结束算起，等下次合并刷新再计时会额外延迟重试。
        if ((entry.failed || entry.unavailable) && current()) scheduleRetry(project, entry);
        if (catalogFlights.get(client) === flights) publish();
      });
  }
}

/** 会话配置不带解析后的模型名；网页经后台 inspect 补上，与桌面一致。 */
export function refreshInspections(
  client: HostClient,
  projects: readonly ReadProject[],
  inspections: Cache,
  publish: () => void,
) {
  const connection = client.snapshot();
  if (connection.connection !== "ready") return;
  let flights = inspectionFlights.get(client);
  if (!flights || flights.connectionId !== connection.identity.connectionId) {
    flights = { connectionId: connection.identity.connectionId, count: 0 };
    inspectionFlights.set(client, flights);
  }
  const owner = flights;
  for (const project of projects) {
    if (!project.state.connected) continue;
    for (const threadId of Object.keys(project.state.threads)) {
      const thread = project.state.threads[threadId];
      if (thread?.cloud) continue;
      const key = `${project.id}:${threadId}`;
      if (thread?.desktop?.archived) {
        inspections.delete(key);
        continue;
      }
      const configuration = thread?.desktop?.configuration;
      if (!object(configuration)) continue;
      const identity = configurationIdentity(configuration);
      const scope = JSON.stringify([
        connection.identity.connectionId,
        project.core?.serviceGeneration,
      ]);
      if (inspections.get(key)?.identity === identity && inspections.get(key)?.scope === scope)
        continue;
      if (owner.count >= 2) continue;
      owner.count++;
      const entry: { identity: string; scope: string; value?: Record<string, unknown> } = {
        identity,
        scope,
      };
      inspections.set(key, entry);
      void client
        .workbench("desktop.command", {
          command: "manage",
          request: { projectId: project.id, threadId, operation: "inspect" },
        })
        .then((value) => {
          if (!object(value)) throw new Error("INVALID_RESPONSE");
          const current = client.snapshot();
          if (
            inspections.get(key) !== entry ||
            current.connection !== "ready" ||
            current.identity.connectionId !== connection.identity.connectionId
          )
            return;
          entry.value = {
            ...(typeof value.modelName === "string" ? { modelName: value.modelName } : {}),
            ...(object(value.resolvedParameters)
              ? { resolvedParameters: value.resolvedParameters }
              : {}),
          };
          publish();
        })
        .catch((cause) => {
          // 保留本代配置的占位，避免投影追上归档前再次派发。
          if (isThreadArchived(cause)) return;
          setTimeout(() => {
            if (inspections.get(key) !== entry) return;
            inspections.delete(key);
            publish();
          }, RETRY_MS);
        })
        .finally(() => {
          owner.count--;
          publish();
        });
    }
  }
}

const MAX_ATTENTION_REVIEW_BYTES = 16 * 1024 * 1024;
const ATTENTION_RATE_LIMIT_DELAYS_MS = [250, 500, 1000, 1000, 1500] as const;
const MAX_ATTENTION_RATE_LIMIT_RETRIES = 120;

function isRateLimitError(cause: unknown): boolean {
  return object(cause) && cause.code === "LIMIT_EXCEEDED";
}

export type AttentionDetail = {
  reviewToken: string;
  argumentsDigest?: string;
  status?: string;
  expiresAt?: number;
  body?: {
    tool?: string;
    generation?: string | null;
    effectiveArguments?: unknown;
    effectivePermissions?: Record<string, unknown> | null;
    questions?: unknown[];
  };
};

export async function readAttentionDetail(
  client: HostClient,
  hostProjectId: string,
  target: Record<string, string>,
): Promise<AttentionDetail> {
  let cursor: string | undefined;
  let offset = 0;
  let expectedTotal: number | undefined;
  let raw = "";
  let pageRateLimitAttempts = 0;
  let totalRateLimitRetries = 0;
  const encoder = new TextEncoder();
  for (;;) {
    let value: Record<string, unknown>;
    try {
      value = (await client.query("attention.read", hostProjectId, {
        ...target,
        ...(cursor && { cursor }),
      })) as Record<string, unknown>;
      pageRateLimitAttempts = 0;
    } catch (cause) {
      if (
        isRateLimitError(cause) &&
        pageRateLimitAttempts < ATTENTION_RATE_LIMIT_DELAYS_MS.length &&
        totalRateLimitRetries < MAX_ATTENTION_RATE_LIMIT_RETRIES
      ) {
        // 远程/配对网关按每秒 20 次只读限流；超大详情多页续读命中限流时有界退避后沿当前签名游标继续。
        const delayMs = ATTENTION_RATE_LIMIT_DELAYS_MS[pageRateLimitAttempts++];
        totalRateLimitRetries += 1;
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      throw cause;
    }
    const review = value.review as
      | { encoding?: unknown; offset?: unknown; totalBytes?: unknown; chunk?: unknown }
      | undefined;
    if (
      review &&
      typeof review.offset === "number" &&
      typeof review.totalBytes === "number" &&
      typeof review.chunk === "string"
    ) {
      if (review.totalBytes > MAX_ATTENTION_REVIEW_BYTES) {
        throw new Error("审批详情超出显示上限");
      }
      if (expectedTotal === undefined) {
        expectedTotal = review.totalBytes;
      } else if (review.totalBytes !== expectedTotal) {
        throw new Error("审批详情已变化，请重试");
      }
      if (review.offset !== offset) {
        throw new Error("审批详情分片不连续");
      }
      raw += review.chunk;
      offset += encoder.encode(review.chunk).length;
      if (offset > expectedTotal) {
        throw new Error("审批详情长度异常");
      }
    }
    if (typeof value.reviewToken === "string") {
      if (expectedTotal !== undefined && offset !== expectedTotal) {
        throw new Error("审批详情未完整读取");
      }
      let body: AttentionDetail["body"];
      if (raw) {
        try {
          body = JSON.parse(raw) as AttentionDetail["body"];
        } catch {
          throw new Error("审批详情格式无效");
        }
      } else if (
        "effectiveArguments" in value ||
        "effectivePermissions" in value ||
        "questions" in value
      ) {
        body = {
          tool: typeof value.tool === "string" ? value.tool : undefined,
          generation:
            typeof value.generation === "string" || value.generation === null
              ? (value.generation as string | null)
              : undefined,
          effectiveArguments: value.effectiveArguments,
          effectivePermissions: object(value.effectivePermissions)
            ? (value.effectivePermissions as Record<string, unknown>)
            : null,
          questions: Array.isArray(value.questions) ? value.questions : undefined,
        };
      }
      return {
        reviewToken: value.reviewToken,
        argumentsDigest:
          typeof value.argumentsDigest === "string" ? value.argumentsDigest : undefined,
        status: typeof value.status === "string" ? value.status : undefined,
        expiresAt: typeof value.expiresAt === "number" ? value.expiresAt : undefined,
        body,
      };
    }
    if (typeof value.nextCursor !== "string" || value.nextCursor === cursor) break;
    cursor = value.nextCursor;
  }
  throw new Error("审批详情未读完");
}

export async function reviewToken(
  client: HostClient,
  hostProjectId: string,
  target: Record<string, string>,
) {
  return readAttentionDetail(client, hostProjectId, target);
}

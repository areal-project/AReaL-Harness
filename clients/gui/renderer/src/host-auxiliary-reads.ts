import type { HostClient } from "@areal/client";
import type { PickBrowserProject } from "./services.js";
import { configurationIdentity, type ReadProject } from "./host-snapshot.js";

type Cache = Map<
  string,
  { identity: string; scope?: string; connectionId?: string; value?: Record<string, unknown> }
>;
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
const inspectionFlights = new WeakMap<HostClient, { connectionId: string; count: number }>();
const catalogFlights = new WeakMap<HostClient, { connectionId: string; count: number }>();

// 每个连接一份：模型服务设置变化后加一，同一代 Core 的目录重读，重读期间继续显示旧目录。
const stalenessByClient = new WeakMap<
  HostClient,
  { epoch: number; seen?: string; wake?: () => void }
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
export function modelServiceObserved(client: HostClient, value: unknown) {
  if (!object(value) || !Array.isArray(value.projects)) return;
  const entry = staleness(client);
  const seen = JSON.stringify([value.revision, value.credentialStates, value.projects]);
  const first = entry.seen === undefined;
  if (entry.seen === seen) return;
  entry.seen = seen;
  if (first) return;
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
) {
  const stale = staleness(client);
  stale.wake = publish;
  const connection = client.snapshot();
  if (connection.connection !== "ready") return;
  let owner = catalogFlights.get(client);
  if (!owner || owner.connectionId !== connection.identity.connectionId) {
    owner = { connectionId: connection.identity.connectionId, count: 0 };
    catalogFlights.set(client, owner);
  }
  const flights = owner;
  for (const project of projects) {
    // 过渡：到 0.2.0 删；0.1.23 首次公开发布完成一次停机导入后移除隔离状态。
    if (project.state === "legacyPending") continue;
    // 未连接的 Cloud 会话没有持久化模型目录，避免每秒轮询触发无意义的 CORE_UNAVAILABLE 重绘风暴。
    if (
      (project.kind === "cloud" || project.projectId.startsWith("cloud-session:")) &&
      project.state !== "ready"
    )
      continue;
    const scope = JSON.stringify([connection.identity.connectionId, project.serviceGeneration]);
    const identity = `${scope}#${stale.epoch}#${String(project.modelCatalogRevision ?? "")}#${providerRevision ?? ""}`;
    const previous = catalogs.get(project.projectId);
    if (previous?.identity === identity) continue;
    // 后台目录逐批读取，让用户请求有连接容量。
    if (flights.count >= 2) break;
    flights.count++;
    const carriedValue =
      previous?.connectionId === connection.identity.connectionId && previous.value
        ? previous.scope === scope
          ? previous.value
          : {
              // 同一连接上 Core 换代时，不把旧代的实时能力（如 fullAccess）或旧 Profile 列表带入新代。
              models: previous.value.models,
              ...(previous.value.defaultProfile !== undefined
                ? { defaultProfile: previous.value.defaultProfile }
                : {}),
            }
        : undefined;
    const entry: NonNullable<ReturnType<Cache["get"]>> = {
      identity,
      scope,
      connectionId: connection.identity.connectionId,
      ...(carriedValue ? { value: carriedValue } : {}),
    };
    catalogs.set(project.projectId, entry);
    void client
      .query("project.models", project.projectId, {})
      .then((value) => {
        if (catalogs.get(project.projectId) !== entry) return;
        if (!object(value) || !Array.isArray(value.models)) throw new Error("INVALID_RESPONSE");
        // 同一 Core 代际下目录刷新若回退到持久化模型列表，不擦除本代已确认的实时能力。
        entry.value =
          carriedValue &&
          previous?.scope === scope &&
          value.features === undefined &&
          carriedValue.features !== undefined
            ? { ...value, features: carriedValue.features }
            : value;
      })
      .catch(() => {
        // 后台可能还在连接；这一代的条目先占着挡住重绘重读，过了退避再放开重试。
        setTimeout(() => {
          if (catalogs.get(project.projectId) !== entry) return;
          catalogs.delete(project.projectId);
          publish();
        }, RETRY_MS);
      })
      .finally(() => {
        flights.count--;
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
      if (project.state.threads[threadId]?.cloud) continue;
      const configuration = project.state.threads[threadId]?.desktop?.configuration;
      if (!object(configuration)) continue;
      const key = `${project.id}:${threadId}`;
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
        .catch(() => {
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

/** 本机网页接受文件夹路径，由 Host 登记后刷新项目列表。 */
export async function chooseHostProject(client: HostClient, pick: PickBrowserProject) {
  if (!client.writable("worktree.project.add")) throw new Error("当前连接无法登记项目");
  return pick(async (root) => {
    const value = await client.workbench("worktree.project.add", { root });
    if (!object(value) || typeof value.projectId !== "string") throw new Error("项目登记结果无效");
    await client.refreshShell();
    return value.projectId;
  });
}

export async function reviewToken(
  client: HostClient,
  hostProjectId: string,
  target: Record<string, string>,
) {
  let cursor: string | undefined;
  for (let page = 0; page < 64; page++) {
    const value = (await client.query("attention.read", hostProjectId, {
      ...target,
      ...(cursor && { cursor }),
    })) as Record<string, unknown>;
    if (typeof value.reviewToken === "string") return value;
    if (typeof value.nextCursor !== "string") break;
    cursor = value.nextCursor;
  }
  throw new Error("审批详情未读完");
}

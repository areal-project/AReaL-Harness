// 插件库登记归 Host（plugins.read / plugins.command）；这里是这些操作在界面侧的请求与回执形状。
import { modelRecord } from "@areal/workbench/core-model-contract";
import type { ResponseMap as ProtocolResponseMap } from "@areal/workbench/desktop-contract/generated/management-protocol";
export type { ProtocolResponseMap };
export type Base = { projectId?: string; requestId?: string; expectedRevision: number };
export type PluginStoreRequestMap = {
  pluginInstall: Base & {
    operation: "pluginInstall";
    id: string;
    source: string;
    expectedDigest: string;
    scope?: "user" | "project";
  };
  pluginUninstall: Base & { operation: "pluginUninstall"; id: string };
  pluginResolve: Base & { operation: "pluginResolve"; id: string };
  pluginConfigure: Base & {
    operation: "pluginConfigure";
    id: string;
    enabled: boolean;
    scope?: "user" | "project";
  };
  marketplaceAdd: Base & { operation: "marketplaceAdd"; root: string };
  marketplaceRemove: Base & { operation: "marketplaceRemove"; root: string };
  marketplaceAddGit: Base & {
    operation: "marketplaceAddGit";
    url: string;
    refName?: string;
    sparsePaths?: string[];
  };
  marketplaceUpdate: Base & { operation: "marketplaceUpdate" };
  marketplaceSyncDefault: Base & { operation: "marketplaceSyncDefault" };
  mcp: { operation: "mcp"; projectId?: string };
  mcpSave: {
    operation: "mcpSave";
    name: string;
    server: Record<string, unknown>;
    expectedRevision: number;
  };
  mcpRemove: { operation: "mcpRemove"; name: string; expectedRevision: number };
};
export type LocalMcp = { name: string; id: string; server: Record<string, unknown> };
export type PluginStoreResponseMap = {
  pluginInstall: ProtocolResponseMap["plugin"];
  pluginResolve: ProtocolResponseMap["plugin"];
  pluginConfigure: ProtocolResponseMap["plugin"];
  pluginUninstall: ProtocolResponseMap["plugins"];
  marketplaceAdd: ProtocolResponseMap["plugins"];
  marketplaceRemove: ProtocolResponseMap["plugins"];
  marketplaceAddGit: ProtocolResponseMap["plugins"];
  marketplaceUpdate: ProtocolResponseMap["plugins"];
  marketplaceSyncDefault: ProtocolResponseMap["plugins"];
  mcp: { revision: number; data: LocalMcp[] };
  mcpSave: ProtocolResponseMap["plugin"];
  mcpRemove: ProtocolResponseMap["plugins"];
};
export type PluginStoreOperation = keyof PluginStoreRequestMap;

const results: Readonly<Record<PluginStoreOperation, "detail" | "list" | "mcp">> = Object.freeze({
  pluginInstall: "detail",
  pluginResolve: "detail",
  pluginConfigure: "detail",
  mcpSave: "detail",
  pluginUninstall: "list",
  marketplaceAdd: "list",
  marketplaceRemove: "list",
  marketplaceAddGit: "list",
  marketplaceUpdate: "list",
  marketplaceSyncDefault: "list",
  mcpRemove: "list",
  mcp: "mcp",
});
export function pluginStoreOperation(value: unknown): value is PluginStoreOperation {
  return typeof value === "string" && Object.hasOwn(results, value);
}
// 市场来源统一登记在用户插件库，读写均不依赖项目。
type MarketplaceRequest = Record<string, unknown> & {
  operation: Extract<PluginStoreOperation, `marketplace${string}`>;
};
export function marketplaceRequest(
  request: Record<string, unknown>,
): request is MarketplaceRequest {
  const value = request.operation;
  return (
    value === "marketplaceAdd" ||
    value === "marketplaceAddGit" ||
    value === "marketplaceRemove" ||
    value === "marketplaceUpdate" ||
    value === "marketplaceSyncDefault"
  );
}
const text = (value: unknown) => typeof value === "string" && value.length > 0;
const revision = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;
function base(value: Record<string, unknown>) {
  return (
    revision(value.expectedRevision) &&
    (value.projectId === undefined || text(value.projectId)) &&
    (value.requestId === undefined || typeof value.requestId === "string")
  );
}
export function isPluginStoreRequest(value: unknown) {
  if (!modelRecord(value) || !pluginStoreOperation(value.operation)) return false;
  const scope = value.scope === undefined || value.scope === "user" || value.scope === "project";
  switch (value.operation) {
    case "mcp":
      return value.projectId === undefined || text(value.projectId);
    case "mcpSave":
      return text(value.name) && modelRecord(value.server) && revision(value.expectedRevision);
    case "mcpRemove":
      return text(value.name) && revision(value.expectedRevision);
    case "pluginInstall":
      return (
        base(value) &&
        scope &&
        text(value.id) &&
        text(value.source) &&
        typeof value.expectedDigest === "string" &&
        /^[0-9a-f]{64}$/.test(value.expectedDigest)
      );
    case "pluginConfigure":
      return base(value) && scope && text(value.id) && typeof value.enabled === "boolean";
    case "pluginUninstall":
    case "pluginResolve":
      return base(value) && text(value.id);
    case "marketplaceAdd":
    case "marketplaceRemove":
      return base(value) && text(value.root);
    case "marketplaceAddGit":
      return (
        base(value) &&
        text(value.url) &&
        (value.refName === undefined || typeof value.refName === "string") &&
        (value.sparsePaths === undefined ||
          (Array.isArray(value.sparsePaths) &&
            value.sparsePaths.every((item) => typeof item === "string")))
      );
    case "marketplaceUpdate":
    case "marketplaceSyncDefault":
      return base(value);
  }
}
export function isPluginStoreResponse(
  operation: PluginStoreOperation,
  value: unknown,
  protocolResponse: (operation: string, value: unknown) => boolean,
) {
  const kind = results[operation];
  if (kind === "detail") return protocolResponse("plugin", value);
  if (kind === "list") return protocolResponse("plugins", value);
  return (
    modelRecord(value) &&
    revision(value.revision) &&
    Array.isArray(value.data) &&
    value.data.every(
      (item) => modelRecord(item) && text(item.name) && text(item.id) && modelRecord(item.server),
    )
  );
}
// 安装为用户级；解析与安装用项目 ID 找到项目市场。
export function hostPluginStoreParams(request: Record<string, unknown>) {
  const { requestId: _requestId, scope, projectId, ...rest } = request;
  const keepProject =
    projectId !== undefined &&
    (request.operation === "plugins" ||
      request.operation === "plugin" ||
      request.operation === "mcp" ||
      request.operation === "pluginInstall" ||
      request.operation === "pluginResolve" ||
      (request.operation === "pluginConfigure" && scope === "project"));
  return keepProject ? { ...rest, projectId } : rest;
}

import { tr } from "../../../shared/i18n";
import { SessionBridge } from "../../../shared/sessionStateRuntime";
import type { ShellHostAdapter } from "../../chat/types";
import type {
  WorkbenchManagedPluginsResult as Catalog,
  WorkbenchManagedPluginDetail as Detail,
  WorkbenchManagedPluginMcpResult as Connections,
  WorkbenchManagedPluginHooksResult as Hooks,
  WorkbenchManagedPluginComponentsResult as Components,
  WorkbenchPluginsCommandParams,
  WorkbenchLocalMcpList as Direct,
} from "../../../../client-ts/generated/host-protocol";
import type {
  RequestMap,
  ResponseMap,
  PluginUserConfigSaveRequestValues,
} from "../../../../gui/packages/workbench/client/desktop-contract/generated/management-plugins-protocol";
import type {
  PluginSetupRequest,
  PluginSetupResponse,
} from "../../../../gui/packages/workbench/client/desktop-contract/generated/management-plugin-setup-protocol";
import {
  CrudSession,
  journalMethods,
  record,
  requireValue,
  revision,
  safeObject,
  text,
  type SettingsTarget,
} from "./session";
import { mcpConfig, mcpName } from "./mcp";

const labels = {
  ready: "Connected",
  needsAuth: "Sign in required",
  pendingApply: "Changes not applied",
  configurationRequired: "Check configuration",
  connected: "Connected",
  disconnected: "Disconnected",
  failed: "Connection failed",
  connecting: "Connecting",
  disabled: "Disabled",
  authRequired: "Sign in required",
  partial: "Partially connected",
  cleanupUnknown: "Disconnect not confirmed",
  authentication: "Authentication problem",
  startup: "Startup problem",
  discovery: "Tool discovery failed",
  stale: "Refresh required",
  notApplied: "Changes not applied",
  unknown: "Status unavailable",
  unsupported: "Unsupported connection",
  missingMapping: "Server mapping missing",
  configuration: "Check configuration",
  policy: "Check access policy",
};
export function connectionLabel(state: string) {
  return Object.hasOwn(labels, state) ? labels[state as keyof typeof labels] : labels.unknown;
}
export function diagnosticLabel(issue: unknown) {
  if (record(issue))
    return [
      typeof issue.serverId === "string" ? issue.serverId : "",
      connectionLabel(String(issue.class)),
    ]
      .filter(Boolean)
      .join(" · ");
  return connectionLabel(typeof issue === "string" ? issue : "unknown");
}
export function blocked(item: Detail) {
  const report = item.installedComponentSupport;
  return (
    !!report && report.digest === item.installedDigest && report.compatibility.state === "blocked"
  );
}
export function pluginRows(catalog: Catalog, view: "public" | "personal" | "managed", query = "") {
  return catalog.data
    .filter((item) => {
      const market = catalog.marketplaces.find((m) => item.id.endsWith("@" + m.name));
      const official =
        /^https:\/\/github\.com\/(?:openai\/plugins|sailfishc\/areal-plugin)(?:\.git)?\/?$/i.test(
          market?.sourceUrl ?? "",
        );
      return (
        (view === "managed" ? item.installed : official === (view === "public")) &&
        [item.displayName, item.name, item.id, item.description]
          .join(" ")
          .toLowerCase()
          .includes(query.trim().toLowerCase())
      );
    })
    .map((item) => ({
      item,
      blocked: blocked(item),
      reasons: blocked(item) ? item.installedComponentSupport!.compatibility.reasonCodes : [],
    }));
}
function issues(items: unknown[], id: string) {
  return items.filter(d => !record(d) || !d.serverId || d.serverId === id)
    .map(d => connectionLabel(record(d) ? String(d.class) : String(d)));
}
export function mcpRows(local: Direct, catalog: Catalog, live: Connections, query = "") {
  const rows = local.data.map((m) => {
    const digest = catalog.data.find(p => p.id === m.id)?.installedDigest;
    const state = live.data.find(c => c.pluginId === m.id && (!digest || digest === c.installedDigest));
    // 直连服务也使用运行时生成的服务标识，每个本地包只包含一个服务。
    const server = state?.servers.find(v => v.serverId === m.name || /^p[a-f0-9]{16}_/.test(v.serverId));
    const s = m.server;
    return {
      name: m.name,
      owner: m.id,
      source: "Direct",
      direct: true,
      digest: state?.installedDigest,
      transport: typeof s.url === "string" ? "HTTP" : "stdio",
      endpoint: typeof s.url === "string"
        ? s.url.match(/^https?:\/\/[a-z0-9.\-\[\]:]+(?=[/?#]|$)/i)?.[0]
        : typeof s.command === "string" ? s.command.match(/^(?:[\w./-]*\/)?([\w.-]+)$/)?.[1] : undefined,
      allowed: Array.isArray(s.enabled_tools) ? s.enabled_tools.length : undefined,
      summary:
        typeof s.url === "string"
          ? s.url
          : [s.command, ...(Array.isArray(s.args) ? s.args : [])].join(" "),
      status: connectionLabel(
        server?.state ?? state?.state ?? (s.enabled === false ? "disabled" : "unknown"),
      ),
      diagnostics: issues(state?.diagnostics ?? [], server?.serverId ?? m.name),
    };
  });
  for (const c of live.data) {
    const plugin = catalog.data.find(
      (p) => p.installed && p.id === c.pluginId && p.installedDigest === c.installedDigest,
    );
    if (!plugin || c.pluginId.endsWith("@local-mcp")) continue;
    for (const s of c.servers)
      rows.push({
        name: s.serverId,
        owner: c.pluginId,
        source: plugin.displayName || plugin.name,
        direct: false,
        digest: c.installedDigest,
        transport: s.config.transport === "stdio" ? "stdio" : "HTTP",
        endpoint: undefined,
        allowed: s.config.enabledTools?.length,
        summary: s.config.transport === "stdio" ? "Standard input/output" : "Streamable HTTP",
        status: connectionLabel(s.state),
        diagnostics: issues(c.diagnostics, s.serverId),
      });
  }
  return rows.filter((r) =>
    [r.name, r.owner, r.source, r.endpoint, r.transport]
      .join(" ")
      .toLowerCase()
      .includes(query.trim().toLowerCase()),
  );
}
export class PluginFields {
  private changed = new Map<string, string | number | boolean>();
  private cleared = new Set<string>();
  constructor(private detail: Detail) {}
  private field(key: string) {
    const fields = this.detail.userConfiguration?.fields;
    requireValue(
      fields &&
        Object.hasOwn(fields, key) &&
        !["__proto__", "constructor", "prototype"].includes(key),
      "Unknown configuration field",
    );
    return fields[key].definition;
  }
  set(key: string, value: string | number | boolean) {
    const field = this.field(key);
    requireValue(
      !field.sensitive &&
        typeof value === field.type &&
        (typeof value !== "number" || Number.isFinite(value)),
      "Invalid field type",
    );
    this.changed.set(key, value);
    this.cleared.delete(key);
  }
  clear(key: string, clear = true) {
    this.field(key);
    if (clear) this.cleared.add(key);
    else this.cleared.delete(key);
  }
  build(secrets: Record<string, string> = {}) {
    safeObject(secrets);
    const values: PluginUserConfigSaveRequestValues = {};
    for (const [key, value] of this.changed)
      if (!this.cleared.has(key))
        values[key] =
          typeof value === "number"
            ? { kind: "number", value }
            : typeof value === "boolean"
              ? { kind: "boolean", value }
              : { kind: "string", value };
    for (const [key, value] of Object.entries(secrets)) {
      requireValue(this.field(key).sensitive && !this.cleared.has(key), "Invalid sensitive field");
      text(value);
    }
    const missing = Object.entries(this.detail.userConfiguration?.fields ?? {})
      .filter(
        ([key, f]) =>
          f.definition.required &&
          (this.cleared.has(key) ||
            (!Object.hasOwn(secrets, key) &&
              (this.changed.has(key)
                ? String(this.changed.get(key)).trim() === ""
                : !f.configured && f.definition.default == null))),
      )
      .map(([key]) => key);
    text(this.detail.installedDigest);
    return {
      missing,
      request: {
        operation: "pluginUserConfigSave" as const,
        id: this.detail.id,
        expectedRevision: this.detail.revision,
        expectedDigest: this.detail.installedDigest,
        values,
        ...(Object.keys(secrets).length && { secrets }),
        clearKeys: [...this.cleared],
      },
    };
  }
}
type Managed = Pick<
  RequestMap,
  | "pluginArchiveImport"
  | "pluginHooksConfigure"
  | "pluginConnection"
  | "pluginAuthCredential"
  | "pluginComponentConfigure"
  | "pluginAuth"
  | "pluginDevelopmentLink"
  | "pluginDevelopmentUnlink"
> & {
  pluginSetup: PluginSetupRequest;
  pluginUserConfigSave: RequestMap["pluginUserConfigSave"] & { secrets?: Record<string, string> };
};
type Responses = ResponseMap & { pluginSetup: PluginSetupResponse };
export type PluginMutation = {
  [K in keyof Managed]: Omit<Managed[K], "requestId" | "projectId" | "selectionToken">;
}[keyof Managed];
export type StoreWrite =
  | { operation: "marketplaceAdd" | "marketplaceRemove"; root: string }
  | { operation: "marketplaceAddGit"; url: string; refName?: string; sparsePaths?: string[] }
  | { operation: "marketplaceUpdate" | "marketplaceSyncDefault" }
  | { operation: "pluginResolve" | "pluginUninstall"; id: string }
  | { operation: "pluginInstall"; id: string; source: string; expectedDigest: string }
  | { operation: "pluginConfigure"; id: string; enabled: boolean; scope: "user" | "project" }
  | { operation: "mcpSave"; name: string; server: unknown }
  | { operation: "mcpRemove"; name: string };
export class PluginController extends CrudSession {
  constructor(host: ShellHostAdapter, target: SettingsTarget, readonly serviceGeneration?: string) {
    super(host, target, "plugins");
  }
  private liveProject() {
    requireValue(this.serviceGeneration, "CORE_UNAVAILABLE");
    return this.project();
  }
  async catalog() {
    const r = await this.read<Catalog>("plugins.read", {
      operation: "plugins",
      projectId: this.target.projectId,
    });
    revision(r.revision);
    requireValue(Array.isArray(r.data) && Array.isArray(r.marketplaces));
    return r;
  }
  async catalogView() {
    return { ...await this.catalog(), userOnly: !this.target.projectId };
  }
  async detail(id: string) {
    text(id);
    const r = await this.read<Detail>("plugins.read", {
      operation: "plugin",
      projectId: this.target.projectId,
      id,
    });
    requireValue(r.id === id);
    revision(r.revision);
    return r;
  }
  async direct() {
    const r = await this.read<Direct>("plugins.read", {
      operation: "mcp",
      projectId: this.target.projectId,
    });
    revision(r.revision);
    requireValue(Array.isArray(r.data));
    return r;
  }
  async changeMcp(
    input: Extract<StoreWrite, { operation: "mcpSave" | "mcpRemove" }>,
    expectedRevision: number,
    reload: () => Promise<Direct | null>,
  ) {
    const receipt = await this.store(input, expectedRevision);
    const current = await reload();
    requireValue(
      current && current.revision >= receipt.revision &&
        current.data.some(row => row.name === input.name && row.id === input.name + "@local-mcp") ===
          (input.operation === "mcpSave"),
      tr("Could not confirm the MCP change. Refresh the server list before editing again."),
    );
  }
  connections() {
    return this.read<Connections>("manage.read", {
      operation: "pluginMcp",
      projectId: this.liveProject(),
    });
  }
  hooks() {
    return this.read<Hooks>("manage.read", { operation: "pluginHooks", projectId: this.liveProject() });
  }
  components(id: string) {
    text(id);
    return this.read<Components>("manage.read", {
      operation: "pluginComponents",
      projectId: this.liveProject(),
      id,
    });
  }
  async pickArchive() {
    const paths = await SessionBridge.pickFiles();
    if (!paths?.length) return;
    requireValue(
      paths.length === 1 && paths[0].startsWith("/") && /\.zip$/i.test(paths[0]),
      "Select one ZIP archive",
    );
    return paths[0];
  }
  install(detail: Detail) {
    return this.store(
      {
        operation: "pluginInstall",
        id: detail.id,
        source: detail.source,
        expectedDigest: detail.admissionDigest ?? detail.sourceDigest,
      },
      detail.revision,
    );
  }
  store<C extends StoreWrite>(input: C, expectedRevision: number) {
    safeObject(input);
    revision(expectedRevision);
    let params: WorkbenchPluginsCommandParams;
    const op = input.operation;
    if ("id" in input) text(input.id);
    if ("root" in input) requireValue(input.root.startsWith("/"), "Choose an absolute market path");
    if (op === "marketplaceAddGit") {
      text(input.url);
      if (input.refName !== undefined) text(input.refName);
      input.sparsePaths?.forEach((p) => {
        text(p);
        requireValue(!p.startsWith("/") && !p.split("/").includes(".."));
      });
    }
    if (op === "pluginInstall") {
      text(input.expectedDigest);
      requireValue(input.source.startsWith("/"));
    }
    if (op === "mcpSave" || op === "mcpRemove") mcpName(input.name);
    if (op === "pluginConfigure")
      requireValue(
        (input.scope === "project" || input.scope === "user") && typeof input.enabled === "boolean",
      );
    if (op === "pluginConfigure")
      params = {
        operation: op,
        id: input.id,
        enabled: input.enabled,
        ...(input.scope === "project" && { projectId: this.project() }),
      };
    else if (op === "mcpSave")
      params = { operation: op, projectId: this.target.projectId, name: input.name, server: mcpConfig(input.server) };
    else if (op === "pluginInstall" || op === "pluginResolve" || op === "mcpRemove")
      params = { ...input, projectId: this.target.projectId };
    else params = input;
    const detailId =
      op === "mcpSave"
        ? input.name + "@local-mcp"
        : op === "pluginResolve" || op === "pluginConfigure" || op === "pluginInstall"
          ? input.id
          : undefined;
    return this.write<
      C["operation"] extends "pluginResolve" | "pluginInstall" | "pluginConfigure" | "mcpSave"
        ? Detail
        : Catalog
    >(
      "plugins.command",
      { ...params, expectedRevision },
      (v) =>
        record(v) &&
        Number.isSafeInteger(v.revision) &&
        (detailId ? v.id === detailId : Array.isArray(v.data) && Array.isArray(v.marketplaces)),
    );
  }
  async manage<M extends PluginMutation>(input: M): Promise<Responses[M["operation"]]> {
    safeObject(input);
    const projectId = this.project(),
      op = input.operation;
    requireValue(op === "pluginAuth" || journalMethods.has(op), "Unsupported plugin mutation");
    if (
      op === "pluginArchiveImport" ||
      op === "pluginComponentConfigure" ||
      op === "pluginUserConfigSave" ||
      op === "pluginDevelopmentLink" ||
      op === "pluginDevelopmentUnlink"
    )
      revision(input.expectedRevision);
    if (
      op !== "pluginAuth" &&
      op !== "pluginArchiveImport" &&
      op !== "pluginSetup" &&
      op !== "pluginDevelopmentUnlink"
    )
      text(input.expectedDigest);
    if (op !== "pluginArchiveImport") text(input.id);
    if (op === "pluginAuth" || op === "pluginAuthCredential") text(input.server);
    if (op === "pluginAuth")
      requireValue(["start", "cancel", "status"].includes(input.authOperation));
    if (op === "pluginAuthCredential") {
      requireValue(record(input.configuration));
      for (const [key, secret] of Object.entries(input.credentials ?? {})) {
        requireValue(["clientSecret", "privateKeyPem", "apiKey"].includes(key));
        text(secret);
      }
    }
    if (op === "pluginComponentConfigure") {
      text(input.component.id);
      requireValue(
        ["skill", "mcpServer"].includes(input.component.kind) && typeof input.enabled === "boolean",
      );
    }
    if (op === "pluginConnection") requireValue(typeof input.connect === "boolean");
    if (op === "pluginArchiveImport")
      requireValue(
        typeof input.path === "string" && input.path.startsWith("/") && /\.zip$/i.test(input.path),
      );
    if (op === "pluginHooksConfigure") {
      text(input.definitionDigest);
      requireValue(typeof input.enabled === "boolean" && typeof input.trusted === "boolean");
    }
    if (op === "pluginUserConfigSave") {
      requireValue(record(input.values));
      const clear = new Set(input.clearKeys ?? []);
      for (const k of clear) {
        text(k);
        requireValue(!["constructor", "__proto__", "prototype"].includes(k));
      }
      for (const [key, value] of Object.entries(input.values))
        requireValue(
          !clear.has(key) &&
            record(value) &&
            value.kind === typeof value.value &&
            ["number", "boolean", "string"].includes(value.kind),
        );
      for (const [key, value] of Object.entries(input.secrets ?? {})) {
        text(value);
        requireValue(!clear.has(key) && !Object.hasOwn(input.values, key));
      }
    }
    const run = async (id?: string) => {
      const r = await this.desktop("manage", {
        ...input,
        projectId,
        ...(op !== "pluginAuth" && { requestId: id }),
      });
      requireValue(validResult(input, r, id), "Unconfirmed plugin operation");
      return r as Responses[M["operation"]];
    };
    if (op === "pluginAuth" && input.authOperation === "status") return run();
    const reconcile =
      op === "pluginAuth" && (input.authOperation === "start" || input.authOperation === "cancel")
        ? {
            kind: "pluginAuth" as const,
            pluginId: input.id,
            server: input.server,
            authOperation: input.authOperation,
          }
        : undefined;
    return this.guarded(
      "manage",
      op,
      run,
      "threadId" in input ? input.threadId : undefined,
      undefined,
      reconcile,
    );
  }
}
function validResult(input: PluginMutation, r: unknown, id?: string) {
  if (input.operation === "pluginAuth")
    return (
      (r === null && input.authOperation === "status") ||
      (record(r) &&
        ((r.status === "pending" && typeof r.authorizationUrl === "string") ||
          ["ready", "cancelled", "failed"].includes(String(r.status))))
    );
  if (
    !record(r) ||
    r.submissionUnknown === true ||
    r.accepted === false ||
    ("requestId" in r && r.requestId !== id)
  )
    return false;
  switch (input.operation) {
    case "pluginSetup":
      return (
        r.requestId === id &&
        record(r.thread) &&
        record(r.turn) &&
        typeof r.thread.id === "string" &&
        typeof r.turn.id === "string"
      );
    case "pluginAuthCredential":
      return r.pluginId === input.id && r.serverId === input.server && r.state === "configured";
    case "pluginConnection":
      return Array.isArray(r.data);
    case "pluginHooksConfigure":
      return (
        r.id === input.id &&
        r.installedDigest === input.expectedDigest &&
        r.definitionDigest === input.definitionDigest &&
        r.enabled === input.enabled
      );
    case "pluginArchiveImport":
      return typeof r.id === "string" && Number.isSafeInteger(r.revision);
    case "pluginComponentConfigure":
      return r.id === input.id && Number.isSafeInteger(r.revision);
    default:
      return Number.isSafeInteger(r.revision) && Array.isArray(r.data);
  }
}

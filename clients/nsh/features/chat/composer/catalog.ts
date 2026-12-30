import { resolveNewConversationModel } from "../../../../client-ts/src/model-selection/index.ts";
import type {
  RemoteProjectModelsResult,
  RemoteParameters,
  ModelSummary,
  RemoteConfiguration,
  WorkbenchManagedPluginsResult,
  WorkbenchManagedSkillsResult,
} from "../../../../client-ts/generated/host-protocol";
import type { Permission, ShellHostAdapter, Model, Attachment } from "../types";
import type { ChatTurn } from "../advancedProjection";
import type { ContextUsageResponse } from "../../../../gui/packages/runtime-client/core";

export type Project = {
  projectId: string;
  serviceGeneration: string;
  alias?: { sourceId: string; projectId: string };
};
export type Effort = RemoteParameters["reasoningEffort"];
const efforts: Effort[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"];
export type Catalog = Omit<RemoteProjectModelsResult, "models"> & {
  models: Array<
    RemoteProjectModelsResult["models"][number] & {
      supportedParams?: ModelSummary["supportedParams"];
    }
  >;
};
export type ModelOption = Model & {
  providerName?: string;
  label: string;
  available: boolean;
  reason?: string;
  efforts: Effort[];
  fast: boolean;
};
export function modelAvailable(row: Catalog["models"][number]) {
  return Object.hasOwn(row, "providerId") && !!row.providerId &&
    Object.hasOwn(row, "modelId") && !!row.modelId &&
    Object.hasOwn(row, "available") && row.available === true && !row.unavailableReason &&
    (row.availability === undefined || row.availability === "available");
}

function allowedEfforts(row: Catalog["models"][number]): Effort[] {
  if (row.capabilities?.reasoning === false) return [];
  const options = row.reasoningEffortOptions ?? row.capabilities?.reasoningEffortOptions;
  if (options) return efforts.filter((v) => options.includes(v));
  return row.supportedParams?.reasoningEffort ? ["none", "low", "medium", "high", "xhigh"] : [];
}

export type NewConversationCatalog = {
  models: Catalog["models"];
  lastAcceptedModel?: {
    model: Model | null;
    modelId: string;
    reasoningEffort?: string | null;
  } | null;
};

export function resolveDraftModel(
  catalog: NewConversationCatalog | null,
  draft: { model?: Model; effort?: Effort },
) {
  const last = catalog?.lastAcceptedModel;
  const preference = draft.model
    ? { model: draft.model, modelId: draft.model.modelId, reasoningEffort: draft.effort }
    : last;
  // 共享选择器允许展示检查中的模型。NSH 只用可发送项参与匹配，另保留草稿中的原始选择。
  // 无显式偏好时优先 config.toml 标记的 isDefault 默认模型，避免盲选首项。
  const ready = catalog !== null;
  const availableRows = (catalog?.models ?? []).filter(modelAvailable);
  const orderedRows = [
    ...availableRows.filter((row) => row.isDefault === true),
    ...availableRows.filter((row) => row.isDefault !== true),
  ];
  const models = orderedRows.map(row => ({
    providerId: row.providerId,
    modelId: row.modelId,
    capabilities: { reasoningEffortOptions: allowedEfforts(row) },
  }));
  const { candidate, rememberedEffort, notice } = resolveNewConversationModel(models, preference, ready);
  const sendable = ready && candidate?.providerId
    ? { providerId: candidate.providerId, modelId: candidate.modelId }
    : undefined;
  const requested = draft.effort ?? (notice === "effort-unsupported" ? undefined : rememberedEffort);
  const effort = efforts.find(value => value === requested &&
    candidate?.capabilities?.reasoningEffortOptions?.includes(value));
  return {
    model: preference?.model ?? sendable,
    sendable,
    effort,
    reselect: ready && !!preference && !sendable,
  };
}

export function modelGroups(catalog: Catalog, query = "") {
  const groups = new Map<string, ModelOption[]>();
  for (const row of catalog.models) {
    const { providerId, modelId } = row;
    if (
      !Object.hasOwn(row, "providerId") ||
      !Object.hasOwn(row, "modelId") ||
      !providerId ||
      !modelId ||
      ![providerId, row.providerName, modelId, row.displayName]
        .join(" ")
        .toLowerCase()
        .includes(query.trim().toLowerCase())
    )
      continue;
    const list = groups.get(providerId) ?? [];
    const available = modelAvailable(row);
    list.push({
      providerId,
      providerName: row.providerName,
      modelId,
      label: row.displayName || modelId,
      available,
      reason: available ? undefined : (row.unavailableReason ?? row.availability ?? "unavailable"),
      efforts: allowedEfforts(row),
      fast: row.supportedParams?.serviceTier === true,
    });
    groups.set(providerId, list);
  }
  return groups;
}

// 与桌面端 permissions.ts 的读取白名单一致，仅用于显示，不能授予权限。
const readTools = [
  "fs_read", "fs_list", "read_file", "search_files", "skill_load", "skill_resource_read",
  "skill_read", "plan_read", "plan_update", "task_state", "read_process", "wait_process",
  "agent_read", "agent_wait", "agent_wait_any",
];
// 仅投影当前审批状态，写回仍须经过 requirePreset 的能力检查。
export type PermissionDisplay = Permission | "plan" | "readOnly" | "restricted" | "unsupported" | "custom";
export function displayedPermission(config?: RemoteConfiguration): PermissionDisplay | undefined {
  if (!config) return undefined;
  const options = config.options;
  if (config.readOnly || config.profile?.readOnly || options?.readOnly)
    return options?.appendInstructions?.endsWith(planInstructions) ? "plan" : "readOnly";
  const preset = options?.permissionPreset;
  if (preset && !config.permissions) return "unsupported";
  if (preset === "fullAccess" && (!config.permissions?.fullAccessAvailable || config.permissions.resources !== "deployment"))
    return "restricted";
  if (preset === "autoReview" && config.permissions?.reviewer !== "model") return "ask";
  if (preset) return preset;
  if (!options?.approvalTools?.length && !options?.preapprovedTools?.length) return "fullAccess";
  const approved = options?.preapprovedTools ?? [];
  return options?.approvalTools?.length === 1 && options.approvalTools[0] === "*" &&
    approved.length === readTools.length && readTools.every(name => approved.includes(name))
      ? "ask" : "custom";
}

export function permissionMenu(
  features: Catalog["features"],
  configuration?: RemoteConfiguration,
  lockedReadOnly = false,
) {
  const ownTrue = (source: object | undefined | null, key: string) =>
    !!source && Object.hasOwn(source, key) && (source as Record<string, unknown>)[key] === true;
  const permissions =
    configuration && Object.hasOwn(configuration, "permissions")
      ? configuration.permissions
      : undefined;
  const permissionsSupported = !!permissions || ownTrue(features, "permissionPresets");
  const fullAccessAvailable = permissions
    ? ownTrue(permissions, "fullAccessAvailable")
    : ownTrue(features, "permissionFullAccess");
  const locked = lockedReadOnly || configuration?.profile?.readOnly === true;
  return {
    permissionsSupported,
    fullAccessAvailable,
    lockedReadOnly: locked,
    choices: (["ask", "autoReview", "fullAccess"] as const).map((id) => ({
      id,
      labelId: "chat.permissions." + id,
      descriptionId: "chat.permissions." + id + "Description",
      disabled: locked || !permissionsSupported || (id === "fullAccess" && !fullAccessAvailable),
    })),
  };
}
export function requirePreset(menu: ReturnType<typeof permissionMenu>, preset: Permission) {
  if (!menu.choices.some((c) => c.id === preset && !c.disabled))
    throw Error("Permission unavailable");
  return { permissionPreset: preset, approvalTools: [], preapprovedTools: [] };
}
const planInstructions =
  "\n\n[AReaL Harness: plan mode]\n当前处于计划模式。只进行读取、分析、澄清和计划整理，不修改文件、不执行有副作用的操作、不启动写入任务。给出可执行的计划后结束本轮，等待用户批准。用户在界面点击批准并执行后才会切换到执行模式。\n[/AReaL Harness: plan mode]";
export const isPlan = (config: RemoteConfiguration) =>
  config.options?.readOnly === true &&
  config.options.appendInstructions?.endsWith(planInstructions) === true;
export function planModeOptions(enabled: boolean, prior = "") {
  const base = prior.endsWith(planInstructions) ? prior.slice(0, -planInstructions.length) : prior;
  return { readOnly: enabled, appendInstructions: base + (enabled ? planInstructions : "") };
}

export async function loadCatalog(host: ShellHostAdapter, project: Project) {
  const { projectId } = project;
  let generation = project.serviceGeneration;
  const read = () => host.composerModels!(projectId, generation);
  let value: Catalog;
  try {
    value = await read();
  } catch (error) {
    if (!(error instanceof Error) || !["Catalog changed", "TARGET_CHANGED",
      "Stale project serviceGeneration; resync required"].includes(error.message)) throw error;
    await host.refreshShell?.();
    const latest = host.liveServiceGeneration?.(projectId);
    if (latest === null) throw error;
    generation = latest ?? project.serviceGeneration;
    value = await read();
  }
  for (const delay of [100, 250, 500]) {
    if (!value.models.some((m) => m.availability === "checking")) break;
    await new Promise<void>((resolve) => setTimeout(resolve, delay));
    value = await read();
  }
  return value;
}
export type Candidate = {
  kind: "command" | "file" | "conversation" | "skill" | "plugin";
  id: string;
  label: string;
  description?: string;
  revision?: string;
  dir?: boolean;
};
export function triggerAt(text: string, cursor: number) {
  if (!Number.isInteger(cursor) || cursor < 0 || cursor > text.length) return;
  const hit = /(?:^|[\s，。！？、：；（【])([\/@$])([^\s，。！？、：；（）【】]*)$/.exec(text.slice(0, cursor));
  if (!hit) return;
  return {
    symbol: hit[1],
    query: hit[2],
    start: cursor - hit[2].length - 1,
    end: cursor + (text.slice(cursor).match(/^[^\s，。！？、：；（）【】]*/)?.[0].length ?? 0),
  };
}
export function candidates(trigger: ReturnType<typeof triggerAt>, entries: Candidate[]) {
  if (!trigger) return [];
  const kinds =
    trigger.symbol === "$"
      ? ["skill"]
      : trigger.symbol === "/"
        ? ["skill", "command", "conversation"]
        : ["plugin", "conversation", "file"];
  const matches = entries.filter(
    (c) =>
      kinds.includes(c.kind) &&
      (c.kind === "command"
        ? c.id.startsWith(trigger.query.toLowerCase())
        : [c.id, c.label, c.description].join(" ").toLowerCase().includes(trigger.query.toLowerCase())),
  );
  if (trigger.symbol !== "@") return matches;
  // 空查询先展示最近会话，并给文件保留可发现的入口。输入关键词仍搜索全部历史。
  const recent = matches.filter(item => item.kind === "conversation");
  return [
    ...(trigger.query ? recent : recent.slice(0, 8)),
    ...matches.filter(item => item.kind === "plugin"),
    ...matches.filter(item => item.kind === "file"),
  ];
}
export function swarmBrief(text: string) {
  const command = /^\/swarm(?:\s+|$)/.exec(text.trim());
  return command ? text.trim().slice(command[0].length).trim() : undefined;
}

export function catalogEntries(
  skills: WorkbenchManagedSkillsResult | undefined,
  plugins: WorkbenchManagedPluginsResult | undefined,
  threads: { threadId: string; title: string }[],
  current?: string,
  swarmAvailable = false,
): Candidate[] {
  // NSH 当前无独立截图捕获面，按能力隐藏 /snapshot，避免空承诺命令。
  const desc: Record<string, string> = { swarm: "Coordinate parallel workers on this task", side: "New chat on the right", btw: "Alias for /side · New chat on the right", compact: "Compact the current context", plan: "Plan first, then execute", goal: "Continue until the goal is met", upload: "Add images, documents or other files", files: "Choose a file or folder to reference" };
  return [
    ...["side", "btw", ...(swarmAvailable ? ["swarm"] : []), "compact", "plan", "goal", "upload", "files"].map((id) => ({
      kind: "command" as const,
      id,
      label: id,
      description: desc[id],
    })),
    ...(skills?.data ?? [])
      .filter((s) => s.available === true)
      .map((s) => ({
        kind: "skill" as const,
        id: s.id,
        label: s.name,
        description: s.description,
        revision: s.revision,
      })),
    ...(plugins?.data ?? [])
      .filter(
        (p) =>
          p.enabled === true &&
          p.installed === true &&
          p.installedDigest &&
          p.installedComponentSupport?.digest === p.installedDigest &&
          p.installedComponentSupport.compatibility?.state === "allowed",
      )
      .map((p) => ({
        kind: "plugin" as const,
        id: p.id,
        label: p.displayName,
        revision: p.installedDigest!,
      })),
    ...threads
      .filter((t) => t.threadId !== current)
      .map((t) => ({ kind: "conversation" as const, id: t.threadId, label: t.title })),
  ];
}
export function workspaceParams(p: Project) {
  return {
    projectId: p.alias?.projectId ?? p.projectId,
    ...(p.alias && { sourceId: p.alias.sourceId }),
  };
}
export type AgentProfileRef = { id: string; revision: string };
export async function loadEntries(
  host: ShellHostAdapter,
  p: Project,
  threads: { threadId: string; title: string }[],
  threadId?: string,
  symbol?: string,
  agentProfile?: AgentProfileRef,
  swarmAvailable = false,
) {
  const params = workspaceParams(p);
  const canReadSkills = Boolean(threadId || (agentProfile?.id && agentProfile?.revision));
  const [skills, plugins] = await Promise.allSettled([
    symbol === "@" || !canReadSkills
      ? undefined
      : host.workbenchRead!<WorkbenchManagedSkillsResult>("manage.read", {
          ...params,
          operation: "skills",
          ...(threadId ? { threadId } : { agentProfile }),
        }),
    symbol && symbol !== "@" ? undefined : host.workbenchRead!<WorkbenchManagedPluginsResult>("plugins.read", {
      operation: "plugins",
      projectId: p.projectId,
    }),
  ]);
  // 单个目录不可用时保留其他来源及本地命令。错误只用于提示，不能代替空结果。
  // 未激活项目可能没有可读的可选插件目录。保留目录实际返回的诊断和独立文件查询的重试。
  const errors = plugins.status === "fulfilled" ? [...(plugins.value?.errors ?? [])] : [];
  if (skills.status === "rejected") errors.push("skills-unavailable");
  if (plugins.status === "rejected") errors.push("plugins-unavailable");
  return {
    entries: catalogEntries(
      skills.status === "fulfilled" ? skills.value : undefined,
      plugins.status === "fulfilled" ? plugins.value : undefined,
      threads, threadId, swarmAvailable,
    ),
    errors,
  };
}
export async function searchFiles(host: ShellHostAdapter, p: Project, query: string) {
  if (query.length > 256) throw Error("Query too long");
  const { sourceId, projectId } = host.authority?.()?.nativeDesktop ? { projectId:p.projectId,sourceId:undefined } : workspaceParams(p);
  const result = await host.workbenchRead!<{
    entries: { path?: string; name?: string; dir: boolean }[];
    truncated: boolean;
  }>("desktop.command", {
    sourceId,
    command: "workspace",
    request: {
      projectId,
      ...(query ? { operation: "search", query } : { operation: "list", path: "", showAll: true }),
    },
  });
  return {
    truncated: result.truncated,
    entries: result.entries.map((row): Candidate => {
      const id = query ? row.path : row.name;
      if (!id) throw Error("Invalid file result");
      return { kind: "file", id, label: id, dir: row.dir };
    }),
  };
}

export function projectUsage(
  { contextUsage: u }: ContextUsageResponse,
  last?: ChatTurn,
  configuredWindow?: number,
) {
  const historyWindow = u.budget?.windowTokens ?? configuredWindow;
  // 轮次用量可能合计多次模型调用。仅回显相同配置下最后一次独立请求的历史占用。
  if (u.kind === "unavailable" && u.reason === "instructionBasisChanged" && last &&
      last.status === "completed" && last.id === u.basis.turnId &&
      last.configuration?.revision === u.basis.configurationRevision &&
      last.configuration.model?.modelId === u.basis.model &&
      last.configuration.model?.providerId === u.basis.provider &&
      last.usage && historyWindow && historyWindow > 0 &&
      (last.generation ? last.generation.usageRequests === 1 && last.generation.missingUsageRequests === 0
        : last.items.filter(item => item.type === "agentMessage").length === 1 &&
          last.items.every(item => item.type === "userMessage" || item.type === "agentMessage"))) {
    const used = last.usage.inputTokens + last.usage.outputTokens;
    if ([last.usage.inputTokens, last.usage.outputTokens, used, historyWindow].every(n =>
        Number.isSafeInteger(n) && n >= 0) && used > 0 && used <= historyWindow)
      return { kind: "ready" as const, historical: true, used, window: historyWindow,
        reserve: 0, parts: [] };
  }
  if (u.kind === "unavailable") return u;
  const used = u.estimate.tokens,
    window = u.budget.windowTokens,
    reserve = u.budget.outputReserveTokens;
  const parts = u.estimate.parts.map(({ kind, name, estimatedTokens: tokens }) => ({
    kind,
    name,
    tokens,
    share: used ? tokens / used : 0,
  }));
  if (
    ![used, window, reserve, ...parts.map((p) => p.tokens)].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    )
  )
    throw Error("Invalid token counts");
  return { kind: u.kind, used, window, reserve, parts };
}
export class Reader<T> {
  private epoch = 0;
  state:
    { kind: "idle" | "loading" } | { kind: "ready"; value: T } | { kind: "error"; error: unknown } =
    { kind: "idle" };
  invalidate() {
    this.epoch++;
    this.state = { kind: "idle" };
  }
  async read(load: () => Promise<T>, current: () => boolean) {
    const epoch = ++this.epoch;
    this.state = { kind: "loading" };
    try {
      const value = await load();
      if (epoch === this.epoch)
        this.state = current() ? { kind: "ready", value } : { kind: "idle" };
    } catch (error) {
      if (epoch === this.epoch)
        this.state = current() ? { kind: "error", error } : { kind: "idle" };
    }
    return this.state;
  }
}
export function paste(text: string) {
  return {
    kind:
      text.length > 200 || text.split(/\r\n?|\n/).length >= 5
        ? ("pasted-text" as const)
        : ("text" as const),
    text,
  };
}
export function expand(text: string, cursor: number, block: ReturnType<typeof paste>) {
  if (!Number.isInteger(cursor) || cursor < 0 || cursor > text.length)
    throw Error("Invalid cursor");
  return {
    text: text.slice(0, cursor) + block.text + text.slice(cursor),
    cursor: cursor + block.text.length,
  };
}
export function missingAttachments(files: Partial<Attachment>[]) {
  return files
    .filter(
      (a) => !Object.hasOwn(a, "url") || !a.url || !/^areal:\/\/blob\/[0-9a-f]{64}$/.test(a.url),
    )
    .map((a) => ({ name: a.name, action: "re-attach" as const }));
}

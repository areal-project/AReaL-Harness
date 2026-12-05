import type {
  Fields,
  ModelParameters,
  ModelCapabilities,
  ModelRef,
  ModelConfig,
  ProviderConfig,
  ModelSnapshot,
  ModelCatalogEntry,
  CoreProvider,
  ConfigurationError,
  ConfigurationOperation,
  ConfigurationProof,
  AcceptedModel,
  ProviderDraft,
  DiscoveryConnection,
  ApplicationState,
  Discovery,
  CapabilityDefaults,
  ConnectionMetadata,
  ProviderDefinition,
  ProviderStatus,
  SubscriptionModel,
  Login,
  Diagnostic,
  AccountStatus,
  Request,
  Response,
} from "./types/provider.js";
export type * from "./types/provider.js";

export function record(value: unknown): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
export function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
export function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}
export function stringMap(value: unknown): value is Record<string, string> {
  return record(value) && Object.values(value).every((item) => typeof item === "string");
}
export function parameters(value: unknown): value is ModelParameters {
  return (
    record(value) &&
    ["temperature", "maxOutputTokens", "contextWindowTokens"].every(
      (key) =>
        value[key] == null || (typeof value[key] === "number" && Number.isFinite(value[key])),
    ) &&
    ["reasoningEffort", "reasoningSummary"].every(
      (key) => value[key] == null || typeof value[key] === "string",
    ) &&
    (value.serviceTier == null || value.serviceTier === "fast" || value.serviceTier === "default")
  );
}
export function capabilities(value: unknown): value is ModelCapabilities {
  return (
    record(value) &&
    typeof value.tools === "boolean" &&
    typeof value.vision === "boolean" &&
    typeof value.reasoning === "boolean" &&
    (value.reasoningEffortOptions === undefined || strings(value.reasoningEffortOptions))
  );
}
export function modelRef(value: unknown): value is ModelRef {
  return record(value) && typeof value.providerId === "string" && typeof value.modelId === "string";
}
export function modelConfig(value: unknown): value is ModelConfig {
  return (
    record(value) &&
    typeof value.id === "string" &&
    typeof value.enabled === "boolean" &&
    (value.displayName === undefined || typeof value.displayName === "string") &&
    parameters(value.parameters) &&
    (value.reportedContextWindowTokens === undefined ||
      validContextWindow(value.reportedContextWindowTokens)) &&
    (value.capabilities === undefined || capabilities(value.capabilities))
  );
}
export function providerConfig(value: unknown): value is ProviderConfig {
  return (
    record(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    typeof value.endpoint === "string" &&
    typeof value.protocol === "string" &&
    typeof value.enabled === "boolean" &&
    (value.apiKeyEnv === undefined || typeof value.apiKeyEnv === "string") &&
    Array.isArray(value.models) &&
    value.models.every(modelConfig) &&
    parameters(value.parameters)
  );
}
export function modelSnapshot(value: unknown): ModelSnapshot {
  if (
    !record(value) ||
    typeof value.path !== "string" ||
    typeof value.revision !== "string" ||
    !Array.isArray(value.data) ||
    !value.data.every(providerConfig) ||
    (value.defaultModel !== null && !modelRef(value.defaultModel)) ||
    !stringMap(value.credentialStates) ||
    !stringMap(value.credentialSources) ||
    !record(value.effective)
  )
    throw new Error("Core 返回了无效的模型配置");
  return {
    ...value,
    path: value.path,
    revision: value.revision,
    data: value.data,
    defaultModel: value.defaultModel,
    credentialStates: value.credentialStates,
    credentialSources: value.credentialSources,
    effective: value.effective,
  };
}
function coreProvider(value: unknown): value is CoreProvider {
  return (
    record(value) &&
    typeof value.id === "string" &&
    integer(value.revision) &&
    typeof value.endpoint === "string" &&
    typeof value.protocol === "string" &&
    strings(value.models) &&
    parameters(value.parameters) &&
    (value.modelParameters === undefined ||
      (record(value.modelParameters) && Object.values(value.modelParameters).every(parameters)))
  );
}
export function provider(value: unknown): CoreProvider {
  if (!coreProvider(value)) throw new Error("Core 供应商记录无效");
  return value;
}
export function providers(value: unknown): { data: CoreProvider[] } {
  if (!record(value) || !Array.isArray(value.data) || !value.data.every(coreProvider))
    throw new Error("Core 供应商目录无效");
  return { data: value.data };
}
export function modelEntry(value: unknown): value is ModelCatalogEntry {
  return (
    record(value) &&
    (value.providerId === null || typeof value.providerId === "string") &&
    typeof value.modelId === "string" &&
    (value.providerRevision === null || integer(value.providerRevision)) &&
    (value.providerName === undefined || typeof value.providerName === "string") &&
    (value.displayName === undefined || typeof value.displayName === "string") &&
    (value.available === undefined || typeof value.available === "boolean") &&
    (value.availability === undefined ||
      ["checking", "available", "unavailable"].includes(String(value.availability)))
  );
}
export function models(value: unknown): {
  data: ModelCatalogEntry[];
  lastAcceptedModel?: AcceptedModel | null;
} {
  if (!record(value) || !Array.isArray(value.data) || !value.data.every(modelEntry))
    throw new Error("Core 模型目录无效");
  return {
    data: value.data,
    ...(value.lastAcceptedModel === undefined
      ? {}
      : {
          lastAcceptedModel:
            value.lastAcceptedModel === null ? null : acceptedModel(value.lastAcceptedModel),
        }),
  };
}
function configurationError(value: unknown): value is ConfigurationError {
  return (
    record(value) &&
    typeof value.code === "number" &&
    typeof value.message === "string" &&
    (value.data == null || record(value.data))
  );
}
function proofRecord(value: unknown): value is ConfigurationProof {
  return (
    record(value) &&
    typeof value.serviceId === "string" &&
    typeof value.generation === "string" &&
    record(value.applied) &&
    typeof value.applied.revision === "string" &&
    integer(value.applied.sequence) &&
    typeof value.modelRevision === "string" &&
    stringMap(value.credentialStates) &&
    (value.operation === undefined || operation(value.operation))
  );
}
function operation(value: unknown): value is ConfigurationOperation {
  return (
    record(value) &&
    typeof value.requestId === "string" &&
    (value.state === "applied"
      ? proofRecord(value.result)
      : (value.state === "rejected" || value.state === "unknown" || value.state === "running") &&
        (value.error === undefined || configurationError(value.error)))
  );
}
export function configurationProof(value: unknown): ConfigurationProof {
  if (!proofRecord(value)) throw new Error("Core 模型配置应用证明无效，请刷新核对。");
  return value;
}
export function serverStatus(value: unknown): {
  restartSafe: boolean;
  executionReady: boolean;
  executionError: string | null;
} {
  if (!record(value) || typeof value.restartSafe !== "boolean")
    throw new Error("Core 服务状态无效");
  const error = record(value.configuration) ? value.configuration.error : undefined;
  return {
    restartSafe: value.restartSafe,
    executionReady: value.executionReady !== false,
    executionError: typeof error === "string" ? error : null,
  };
}
export function isAcceptedModel(value: unknown): value is AcceptedModel {
  return (
    record(value) &&
    (value.model === null || modelRef(value.model)) &&
    typeof value.modelId === "string" &&
    (value.reasoningEffort === null || typeof value.reasoningEffort === "string") &&
    integer(value.acceptedAt)
  );
}
export function acceptedModel(value: unknown): AcceptedModel {
  if (!isAcceptedModel(value)) throw new Error("模型选择记录无效");
  return value;
}

export function connection(baseUrl: unknown, protocol: unknown) {
  if (typeof protocol !== "string" || !["chatCompletions", "responses"].includes(protocol))
    throw new Error("请选择 Chat Completions 或 Responses");
  let url;
  try {
    if (typeof baseUrl !== "string") throw new Error();
    url = new URL(baseUrl);
  } catch {
    throw new Error("请输入有效的 Base URL");
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new Error("Base URL 必须是无认证信息、查询参数和片段的 HTTP(S) 地址");
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/\/(chat\/completions|responses)$/, "");
  const base = url.toString().replace(/\/$/, "");
  return {
    baseUrl: base,
    endpoint: base + (protocol === "responses" ? "/responses" : "/chat/completions"),
  };
}

export function validContextWindow(value: unknown): value is number {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 2_000_000
  );
}

export function modelParameters(raw: unknown = {}): ModelParameters {
  if (!record(raw)) throw new Error("模型参数无效");
  if (
    Object.keys(raw).some(
      (key) =>
        ![
          "temperature",
          "maxOutputTokens",
          "contextWindowTokens",
          "reasoningEffort",
          "serviceTier",
        ].includes(key) || raw[key] === undefined,
    )
  )
    throw new Error("模型参数无效");
  const { temperature, maxOutputTokens, contextWindowTokens, reasoningEffort, serviceTier } = raw;
  if (
    (temperature != null &&
      (typeof temperature !== "number" ||
        !Number.isFinite(temperature) ||
        temperature < 0 ||
        temperature > 2)) ||
    (maxOutputTokens != null &&
      (typeof maxOutputTokens !== "number" ||
        !Number.isSafeInteger(maxOutputTokens) ||
        maxOutputTokens <= 0)) ||
    (contextWindowTokens != null && !validContextWindow(contextWindowTokens)) ||
    (serviceTier != null && serviceTier !== "fast" && serviceTier !== "default") ||
    (reasoningEffort != null &&
      (typeof reasoningEffort !== "string" ||
        !["default", "none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(
          reasoningEffort,
        )))
  )
    throw new Error("模型参数无效");
  return {
    ...(temperature == null ? {} : { temperature }),
    ...(maxOutputTokens == null ? {} : { maxOutputTokens }),
    ...(contextWindowTokens == null ? {} : { contextWindowTokens }),
    ...(reasoningEffort == null ? {} : { reasoningEffort }),
    ...(serviceTier == null ? {} : { serviceTier }),
  };
}

export function modelCapabilities(raw: unknown): ModelCapabilities | undefined {
  if (raw === undefined) return undefined;
  if (
    !capabilities(raw) ||
    Object.keys(raw).some(
      (field) => !["tools", "vision", "reasoning", "reasoningEffortOptions"].includes(field),
    ) ||
    raw.reasoningEffortOptions?.some(
      (value) => !["none", "minimal", "low", "medium", "high", "xhigh", "max"].includes(value),
    ) ||
    (raw.reasoningEffortOptions &&
      new Set(raw.reasoningEffortOptions).size !== raw.reasoningEffortOptions.length)
  )
    throw new Error("模型能力配置无效");
  return {
    tools: raw.tools,
    vision: raw.vision,
    reasoning: raw.reasoning,
    ...(raw.reasoningEffortOptions === undefined
      ? {}
      : { reasoningEffortOptions: [...raw.reasoningEffortOptions] }),
  };
}

function text(value: unknown): value is string {
  return typeof value === "string";
}
function nullableText(value: unknown): value is string | null {
  return value === null || text(value);
}
function providerDraft(value: unknown): value is ProviderDraft {
  if (
    !record(value) ||
    !text(value.name) ||
    !text(value.baseUrl) ||
    (value.id !== undefined && !text(value.id)) ||
    (value.enabled !== undefined && typeof value.enabled !== "boolean") ||
    !Array.isArray(value.models)
  )
    return false;
  connection(value.baseUrl, value.protocol);
  modelParameters(value.parameters);
  return value.models.every((item) => {
    if (
      !record(item) ||
      !text(item.id) ||
      (item.displayName !== undefined && !text(item.displayName)) ||
      (item.enabled !== undefined && typeof item.enabled !== "boolean")
    )
      return false;
    modelParameters(item.parameters);
    modelCapabilities(item.capabilities);
    return true;
  });
}
function discoveryConnection(value: unknown): value is DiscoveryConnection {
  if (
    !record(value) ||
    !text(value.baseUrl) ||
    !["chatCompletions", "responses"].some((entry) => entry === value.protocol) ||
    !record(value.credential)
  )
    return false;
  const credential = value.credential;
  return (
    credential.kind === "none" ||
    (credential.kind === "draft" && text(credential.value)) ||
    (credential.kind === "saved" &&
      text(credential.providerId) &&
      text(credential.expectedRevision))
  );
}
function checkRequest<N extends string>(name: N, value: unknown): value is Request<N> {
  if (!record(value)) return false;
  if (name === "chatgpt") {
    if (value.provider !== undefined && value.provider !== "openai") return false;
    if (["status", "forget", "logout", "cancel"].some((entry) => entry === value.operation))
      return true;
    if (value.operation === "login")
      return (
        (value.newAccount === undefined || typeof value.newAccount === "boolean") &&
        (value.accountId === undefined || text(value.accountId))
      );
    if (value.operation === "selectAccount") return text(value.accountId);
    return value.operation === "probe" && (value.model === undefined || text(value.model));
  }
  if (name !== "providers") return false;
  if ("commandId" in value && value.operation !== "resetStorage") return false;
  if (value.operation === "list")
    return value.recheck === undefined || typeof value.recheck === "boolean";
  if (value.operation === "authorizeStorage") return true;
  if (value.operation === "probe") return text(value.id) && text(value.model);
  if (value.operation === "discover")
    return value.connection === undefined ? text(value.id) : discoveryConnection(value.connection);
  if (!text(value.expectedRevision)) return false;
  if (value.operation === "apply") return true;
  if (value.operation === "resetStorage")
    return (
      (value.commandId === undefined ||
        (text(value.commandId) &&
          /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value.commandId))) &&
      Object.keys(value).every((key) =>
        ["operation", "expectedRevision", "commandId"].includes(key),
      )
    );
  if (value.operation === "revealKey")
    return (
      text(value.id) &&
      value.id.trim().length > 0 &&
      value.id.length <= 256 &&
      value.expectedRevision.trim().length > 0 &&
      value.expectedRevision.length <= 256 &&
      Object.keys(value).every((key) => ["operation", "id", "expectedRevision"].includes(key))
    );
  if (["remove", "removeAndApply"].some((entry) => entry === value.operation))
    return text(value.id);
  if (value.operation === "default" || value.operation === "defaultAndApply")
    return value.model == null || modelRef(value.model);
  return (
    (value.operation === "save" || value.operation === "saveAndApply") &&
    providerDraft(value.provider) &&
    (value.authentication === undefined ||
      value.authentication === "none" ||
      value.authentication === "apiKey") &&
    (value.apiKey === undefined || text(value.apiKey)) &&
    (value.discoverModels === undefined || typeof value.discoverModels === "boolean")
  );
}
export function isRequest<N extends string>(name: N, value: unknown): value is Request<N> {
  try {
    return checkRequest(name, value);
  } catch {
    return false;
  }
}
export function readRequest<N extends string>(name: N, value: unknown): Request<N> {
  if (!checkRequest(name, value))
    throw new Error(name === "chatgpt" ? "ChatGPT 操作参数无效" : "供应商操作参数无效");
  return value;
}
function application(value: unknown): value is ApplicationState {
  if (!record(value) || !text(value.revision)) return false;
  if (value.kind === "failed") return text(value.message);
  if (value.kind === "deferred") return value.reason === "disconnected" || value.reason === "busy";
  return value.kind === "saved" || value.kind === "applied" || value.kind === "unknown";
}
function discovery(value: unknown): value is Discovery {
  return record(value) && text(value.strategy) && text(value.path) && text(value.shape);
}
function capabilityDefaults(value: unknown): value is CapabilityDefaults {
  return (
    record(value) &&
    typeof value.stream === "boolean" &&
    (value.tools === null || typeof value.tools === "boolean") &&
    (value.usage === null || typeof value.usage === "boolean") &&
    (value.store === undefined || typeof value.store === "boolean") &&
    (value.unsupportedParameters === undefined || strings(value.unsupportedParameters))
  );
}
export function connectionMetadata(value: unknown): value is ConnectionMetadata {
  return (
    record(value) &&
    ["definitionId", "connectionId", "billing", "authentication", "credentialSource"].every((key) =>
      text(value[key]),
    ) &&
    nullableText(value.region) &&
    discovery(value.discovery) &&
    capabilityDefaults(value.capabilityDefaults)
  );
}
export function providerDefinition(value: unknown): value is ProviderDefinition {
  return (
    record(value) &&
    ["id", "name", "kind", "baseUrl", "protocol", "billing"].every((key) => text(value[key])) &&
    nullableText(value.icon) &&
    strings(value.protocols) &&
    strings(value.authMethods) &&
    Array.isArray(value.models) &&
    value.models.every(
      (item) => record(item) && text(item.id) && typeof item.enabled === "boolean",
    ) &&
    stringMap(value.configurationSchema) &&
    discovery(value.discovery) &&
    capabilityDefaults(value.capabilityDefaults) &&
    Array.isArray(value.regions) &&
    value.regions.every(
      (item) => record(item) && text(item.id) && text(item.name) && text(item.baseUrl),
    )
  );
}
export function providerStatus(value: unknown): value is ProviderStatus {
  return (
    record(value) &&
    text(value.path) &&
    text(value.revision) &&
    (value.defaultModel === null || modelRef(value.defaultModel)) &&
    stringMap(value.credentialStates) &&
    stringMap(value.credentialSources) &&
    (value.refreshing === undefined || typeof value.refreshing === "boolean") &&
    record(value.effective) &&
    Array.isArray(value.data) &&
    value.data.every(
      (item) =>
        record(item) &&
        text(item.baseUrl) &&
        connectionMetadata(item.connection) &&
        providerConfig(item),
    ) &&
    Array.isArray(value.projects) &&
    value.projects.every(
      (item) =>
        record(item) &&
        text(item.projectId) &&
        text(item.root) &&
        typeof item.connected === "boolean" &&
        typeof item.applied === "boolean" &&
        nullableText(item.error) &&
        application(item.application),
    ) &&
    typeof value.pendingApply === "boolean" &&
    application(value.application) &&
    Array.isArray(value.definitions) &&
    value.definitions.every(providerDefinition)
  );
}
function subscriptionModel(value: unknown): value is SubscriptionModel {
  return (
    record(value) &&
    text(value.id) &&
    (value.reasoningEffortOptions === undefined || strings(value.reasoningEffortOptions)) &&
    (value.name === undefined || text(value.name)) &&
    (value.source === undefined || text(value.source)) &&
    (value.parameters === undefined ||
      (record(value.parameters) &&
        integer(value.parameters.contextWindowTokens) &&
        value.parameters.contextWindowTokens > 0))
  );
}
export function subscriptionModels(value: unknown): SubscriptionModel[] {
  if (!Array.isArray(value) || !value.every(subscriptionModel))
    throw new Error("ChatGPT 模型目录无效");
  return value;
}
function login(value: unknown): value is Login {
  return record(value) && text(value.loginId) && text(value.authUrl);
}
function diagnostic(value: unknown): value is Diagnostic {
  return (
    record(value) &&
    text(value.code) &&
    text(value.state) &&
    text(value.phase) &&
    (value.httpStatus === null || integer(value.httpStatus)) &&
    nullableText(value.requestId)
  );
}
export function isAccountStatus(value: unknown): value is AccountStatus {
  return (
    record(value) &&
    typeof value.authenticated === "boolean" &&
    text(value.state) &&
    nullableText(value.email) &&
    nullableText(value.planType) &&
    nullableText(value.modelError) &&
    nullableText(value.error) &&
    (value.diagnostic === null || diagnostic(value.diagnostic)) &&
    (value.login === null || login(value.login)) &&
    Array.isArray(value.models) &&
    value.models.every(subscriptionModel) &&
    (value.activeAccountId === undefined || nullableText(value.activeAccountId)) &&
    (value.accounts === undefined ||
      (Array.isArray(value.accounts) &&
        value.accounts.every(
          (item) =>
            record(item) &&
            text(item.id) &&
            text(item.label) &&
            nullableText(item.email) &&
            typeof item.active === "boolean" &&
            text(item.state) &&
            text(item.billing),
        )))
  );
}
export function accountStatus(value: unknown): AccountStatus {
  if (!isAccountStatus(value)) throw new Error("ChatGPT 账号状态无效");
  return value;
}
export function isResponse<N extends string, P>(
  name: N,
  request: P,
  value: unknown,
): value is Response<N, P> {
  if (!record(request) || !record(value)) return false;
  if (name === "providers") {
    if (request.operation === "resetStorage" && "storageReset" in value)
      return value.storageReset === true && Object.keys(value).length === 1;
    if (request.operation === "revealKey")
      return (
        text(value.apiKey) &&
        value.apiKey.trim().length > 0 &&
        value.apiKey.length <= 16384 &&
        Object.keys(value).every((key) => key === "apiKey")
      );
    if (request.operation === "probe")
      return (
        value.state === "connected" &&
        (value.networkRoute === undefined ||
          value.networkRoute === "proxy" ||
          value.networkRoute === "direct")
      );
    if (request.operation === "discover")
      return (
        strings(value.models) &&
        (value.modelParameters === undefined ||
          (record(value.modelParameters) && Object.values(value.modelParameters).every(parameters)))
      );
    return (
      [
        "list",
        "apply",
        "save",
        "saveAndApply",
        "removeAndApply",
        "defaultAndApply",
        "remove",
        "default",
        "authorizeStorage",
        "resetStorage",
      ].some((entry) => entry === request.operation) && providerStatus(value)
    );
  }
  if (name !== "chatgpt") return false;
  if (request.operation === "login") return login(value);
  if (request.operation === "probe") return value.state === "connected";
  return (
    ["status", "forget", "logout", "selectAccount", "cancel"].some(
      (entry) => entry === request.operation,
    ) &&
    (value.availability === undefined ||
      ["checking", "available", "unavailable"].includes(String(value.availability))) &&
    (value.refreshing === undefined || typeof value.refreshing === "boolean") &&
    text(value.billing) &&
    (value.catalog === null ||
      (record(value.catalog) &&
        text(value.catalog.source) &&
        (value.catalog.fetchedAt === null || integer(value.catalog.fetchedAt)) &&
        typeof value.catalog.fresh === "boolean" &&
        (value.catalog.sessionRevision === null || integer(value.catalog.sessionRevision)) &&
        typeof value.catalog.overrides === "boolean")) &&
    isAccountStatus(value)
  );
}

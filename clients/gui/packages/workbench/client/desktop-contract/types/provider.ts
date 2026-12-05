export type Fields = Record<string, unknown>;
export type ModelParameters = {
  temperature?: number | null;
  maxOutputTokens?: number | null;
  contextWindowTokens?: number | null;
  reasoningEffort?: string | null;
  reasoningSummary?: string | null;
  serviceTier?: "fast" | "default" | null;
};
export type ModelCapabilities = {
  tools: boolean;
  vision: boolean;
  reasoning: boolean;
  reasoningEffortOptions?: string[];
};
export type ModelRef = { providerId: string; modelId: string };
export type ModelConfig = {
  id: string;
  enabled: boolean;
  displayName?: string;
  parameters: ModelParameters;
  capabilities?: ModelCapabilities;
  reportedContextWindowTokens?: number;
};
export type ProviderConfig = {
  id: string;
  name: string;
  endpoint: string;
  protocol: string;
  enabled: boolean;
  apiKeyEnv?: string;
  models: ModelConfig[];
  parameters: ModelParameters;
};
export type ModelSnapshot = Fields & {
  path: string;
  revision: string;
  data: ProviderConfig[];
  defaultModel: ModelRef | null;
  credentialStates: Record<string, string>;
  credentialSources: Record<string, string>;
  effective: Fields;
};
export type ModelUpdate = {
  expectedRevision: string;
  data: ProviderConfig[];
  defaultModel: ModelRef | null;
};
export type ModelCatalogEntry = Fields & {
  providerId: string | null;
  providerName?: string;
  modelId: string;
  providerRevision: number | null;
  displayName?: string;
  available?: boolean;
  availability?: "checking" | "available" | "unavailable";
};
export type CoreProvider = Fields & {
  id: string;
  revision: number;
  endpoint: string;
  protocol: string;
  models: string[];
  modelParameters?: Record<string, ModelParameters>;
  parameters: ModelParameters;
};
export type AppliedConfiguration = { revision: string; sequence: number };
export type ConfigurationError = { code: number; message: string; data?: Fields | null };
export type ConfigurationOperation =
  | { requestId: string; state: "applied"; result: ConfigurationProof }
  | { requestId: string; state: "rejected" | "unknown" | "running"; error?: ConfigurationError };
export type ConfigurationProof = {
  serviceId: string;
  generation: string;
  applied: AppliedConfiguration;
  modelRevision: string;
  credentialStates: Record<string, string>;
  operation?: ConfigurationOperation;
};
export type AcceptedModel = {
  model: ModelRef | null;
  modelId: string;
  reasoningEffort: string | null;
  acceptedAt: number;
};

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type ModelInputParameters = Pick<
  ModelParameters,
  "temperature" | "maxOutputTokens" | "contextWindowTokens" | "serviceTier"
> & { reasoningEffort?: ReasoningEffort | "default" | null };
export type ModelInputCapabilities = Pick<ModelCapabilities, "tools" | "vision" | "reasoning"> & {
  reasoningEffortOptions?: ReasoningEffort[];
};
export type ProviderDraft = {
  id?: string;
  name: string;
  baseUrl: string;
  protocol: "chatCompletions" | "responses";
  enabled?: boolean;
  models: Array<{
    id: string;
    displayName?: string;
    enabled?: boolean;
    parameters?: ModelInputParameters;
    capabilities?: ModelInputCapabilities;
  }>;
  parameters?: ModelInputParameters;
};
export type DiscoveryConnection = {
  baseUrl: string;
  protocol: "chatCompletions" | "responses";
  credential:
    | { kind: "none" }
    | { kind: "draft"; value: string }
    | { kind: "saved"; providerId: string; expectedRevision: string };
};
export type ProviderRequest =
  | { operation: "list"; recheck?: boolean }
  | { operation: "authorizeStorage" }
  | { operation: "revealKey" | "remove" | "removeAndApply"; id: string; expectedRevision: string }
  | { operation: "apply"; expectedRevision: string }
  | { operation: "resetStorage"; expectedRevision: string; commandId?: string }
  | { operation: "default" | "defaultAndApply"; expectedRevision: string; model?: ModelRef | null }
  | {
      operation: "save" | "saveAndApply";
      expectedRevision: string;
      provider: ProviderDraft;
      authentication?: "none" | "apiKey";
      apiKey?: string;
      discoverModels?: boolean;
    }
  | { operation: "probe"; id: string; model: string }
  | { operation: "discover"; id: string; connection?: never }
  | { operation: "discover"; connection: DiscoveryConnection; id?: never };
export type ChatGPTRequest = { provider?: "openai" } & (
  | { operation: "status" | "forget" | "logout" | "cancel" }
  | { operation: "login"; newAccount?: boolean; accountId?: string }
  | { operation: "selectAccount"; accountId: string }
  | { operation: "probe"; model?: string }
);
export type ApplicationState =
  | { kind: "saved" | "applied" | "unknown"; revision: string }
  | { kind: "deferred"; revision: string; reason: "disconnected" | "busy" }
  | { kind: "failed"; revision: string; message: string };
export type Discovery = { strategy: string; path: string; shape: string };
export type CapabilityDefaults = {
  stream: boolean;
  tools: boolean | null;
  usage: boolean | null;
  store?: boolean;
  unsupportedParameters?: string[];
};
export type ConnectionMetadata = {
  definitionId: string;
  connectionId: string;
  billing: string;
  authentication: string;
  credentialSource: string;
  region: string | null;
  discovery: Discovery;
  capabilityDefaults: CapabilityDefaults;
};
export type ProviderDefinition = {
  id: string;
  name: string;
  kind: string;
  icon: string | null;
  baseUrl: string;
  protocol: string;
  protocols: string[];
  authMethods: string[];
  billing: string;
  models: Array<{ id: string; enabled: boolean }>;
  configurationSchema: Record<string, string>;
  discovery: Discovery;
  capabilityDefaults: CapabilityDefaults;
  regions: Array<{ id: string; name: string; baseUrl: string }>;
};
export type ProviderStatus = Pick<
  ModelSnapshot,
  "path" | "revision" | "defaultModel" | "credentialStates" | "credentialSources" | "effective"
> & {
  data: Array<ProviderConfig & { baseUrl: string; connection: ConnectionMetadata }>;
  projects: Array<{
    projectId: string;
    root: string;
    connected: boolean;
    applied: boolean;
    error: string | null;
    application: ApplicationState;
  }>;
  pendingApply: boolean;
  refreshing?: boolean;
  application: ApplicationState;
  definitions: ProviderDefinition[];
};
export type SubscriptionModel = {
  id: string;
  name?: string;
  source?: string;
  parameters?: { contextWindowTokens: number };
  reasoningEffortOptions?: string[];
};
export type Login = { loginId: string; authUrl: string };
export type Diagnostic = {
  code: string;
  state: string;
  phase: string;
  httpStatus: number | null;
  requestId: string | null;
};
export type AccountStatus = {
  authenticated: boolean;
  state: string;
  email: string | null;
  planType: string | null;
  modelError: string | null;
  models: SubscriptionModel[];
  diagnostic: Diagnostic | null;
  login: Login | null;
  error: string | null;
  activeAccountId?: string | null;
  accounts?: Array<{
    id: string;
    label: string;
    email: string | null;
    active: boolean;
    state: string;
    billing: string;
  }>;
};
export type ChatGPTStatus = AccountStatus & {
  availability?: "checking" | "available" | "unavailable";
  refreshing?: boolean;
  billing: string;
  catalog: {
    source: string;
    fetchedAt: number | null;
    fresh: boolean;
    sessionRevision: number | null;
    overrides: boolean;
  } | null;
};
export type Request<N extends string> = N extends "providers"
  ? ProviderRequest
  : N extends "chatgpt"
    ? ChatGPTRequest
    : never;
export type Response<N extends string, P> = N extends "providers"
  ? P extends { operation: "revealKey" }
    ? { apiKey: string }
    : P extends { operation: "probe" }
      ? { state: "connected"; networkRoute?: "proxy" | "direct" }
      : P extends { operation: "discover" }
        ? { models: string[]; modelParameters?: Record<string, ModelParameters> }
        : P extends { operation: "resetStorage" }
          ? ProviderStatus | { storageReset: true }
          : P extends {
                operation:
                  | "list"
                  | "apply"
                  | "save"
                  | "saveAndApply"
                  | "removeAndApply"
                  | "defaultAndApply"
                  | "remove"
                  | "default"
                  | "authorizeStorage";
              }
            ? ProviderStatus
            : never
  : N extends "chatgpt"
    ? P extends { operation: "login" }
      ? Login
      : P extends { operation: "probe" }
        ? { state: "connected" }
        : P extends { operation: "status" | "forget" | "logout" | "selectAccount" | "cancel" }
          ? ChatGPTStatus
          : never
    : never;

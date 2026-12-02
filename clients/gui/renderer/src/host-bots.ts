import type { HostClient, JsonObject } from "@areal/client";
import type {
  ApprovalScope,
  AvatarShape,
  BotActivityState,
  BotApproval,
  BotArtifact,
  BotAsyncWatch,
  BotComputerData,
  BotDeviceGrantView,
  BotExternalThread,
  BotGatewayStatus,
  BotGatewayUrlSource,
  BotItem,
  BotLibraryData,
  BotMessage,
  BotProbeResult,
  BotPromptCard,
  BotRoutine,
  BotStreamPhase,
  BotStreamState,
  BotToolOp,
  BotToolOpsSummary,
  BotUser,
  BotUserIdentity,
  ConnectorAuthMode,
  ConnectorDescriptor,
  ConnectorIconKind,
  ConnectorScopeOption,
  DeviceCodexJob,
  DevicePairingAppInit,
  DevicePairingPreview,
  DeviceSandboxMode,
  OAuthCLIConnectorState,
  OAuthConnectorCatalogResponse,
  PlatformConnectorProvider,
  QuickBotTemplate,
  UserDevice,
  UsernameCheckResult,
} from "./bots/botTypes.js";

export type {
  ApprovalScope,
  AvatarShape,
  BotActivityState,
  BotApproval,
  BotArtifact,
  BotAsyncWatch,
  BotComputerData,
  BotDeviceGrantView,
  BotExternalThread,
  BotGatewayStatus,
  BotItem,
  BotLibraryData,
  BotMessage,
  BotProbeResult,
  BotPromptCard,
  BotRoutine,
  BotStreamState,
  BotToolOp,
  BotToolOpsSummary,
  BotUser,
  BotUserIdentity,
  ConnectorAuthMode,
  ConnectorDescriptor,
  ConnectorIconKind,
  ConnectorScopeOption,
  DeviceCodexJob,
  DevicePairingAppInit,
  DevicePairingPreview,
  DeviceSandboxMode,
  OAuthCLIConnectorState,
  OAuthConnectorCatalogResponse,
  PlatformConnectorProvider,
  QuickBotTemplate,
  UserDevice,
  UsernameCheckResult,
};

export interface GatewayStreamFrame {
  type: string;
  botId?: string;
  botSeq?: number;
  payload?: unknown;
}

export type BotEventNotification =
  | { kind: "gatewayEvent"; event: GatewayStreamFrame }
  | { kind: "streamStateChanged"; state: BotStreamState }
  | {
      kind: "authChanged";
      signedIn: boolean;
      user: BotUser | null;
      reason?: string;
      authEpoch?: number;
    }
  | { kind: "configChanged"; status: BotGatewayStatus };

export type GatewayApiResult<T> = {
  ok: boolean;
  status: number;
  data: T | null;
  error: string;
  code?: string;
} & ReturnType<typeof withUnknownFlag>;

export interface ConfigureGatewayParams {
  gatewayUrl?: string | null;
  apiToken?: string;
  clearApiToken?: boolean;
}

export interface AuthCredentialsParams {
  username: string;
  password: string;
  displayName?: string;
  timezone?: string;
  clientType?: string;
  deviceName?: string;
}

export type AuthActionResult = {
  ok: boolean;
  status: number;
  user?: BotUser;
  claimed?: boolean;
  unclaimed?: boolean;
  code?: string;
  error?: string;
  gatewayStatus?: BotGatewayStatus;
} & ReturnType<typeof withUnknownFlag>;

export interface CreateBotParams {
  name?: string;
  avatarShape?: AvatarShape;
  avatarColor?: string;
  tagline?: string;
  initialPrompt?: string;
  autoGreet?: boolean;
}

export interface UpdateBotParams {
  name?: string;
  avatarShape?: AvatarShape;
  avatarColor?: string;
  tagline?: string;
  notificationsEnabled?: boolean;
  keepAlive?: boolean;
}

export interface UploadAttachmentParams {
  filename: string;
  textContent?: string;
  contentBase64?: string;
  mimeType?: string;
  note?: string;
  taskId?: string;
}

export interface BotServices {
  available(): boolean;
  status(): Promise<BotGatewayStatus>;
  probe(params?: { gatewayUrl?: string; apiToken?: string }): Promise<BotProbeResult>;
  configureGateway(params: ConfigureGatewayParams): Promise<{ status: BotGatewayStatus }>;
  checkUsername(username: string): Promise<UsernameCheckResult | null>;
  login(params: AuthCredentialsParams): Promise<AuthActionResult>;
  register(params: AuthCredentialsParams): Promise<AuthActionResult>;
  logout(): Promise<{ ok: boolean; status?: BotGatewayStatus }>;
  reconnectStream(): Promise<{ ok: boolean; streamState?: BotStreamState }>;
  getMe(): Promise<
    GatewayApiResult<{
      user: BotUser;
      identities?: BotUserIdentity[];
      activeSessions?: number;
    }>
  >;
  updateMe(patch: {
    displayName?: string;
    avatarColor?: string;
    quietHoursStart?: string;
    quietHoursEnd?: string;
    timezone?: string;
  }): Promise<GatewayApiResult<{ user: BotUser }>>;

  listBots(): Promise<GatewayApiResult<{ bots: BotItem[] }>>;
  createBot(
    params: CreateBotParams,
  ): Promise<GatewayApiResult<{ bot: BotItem; message?: BotMessage }>>;
  updateBot(botId: string, patch: UpdateBotParams): Promise<GatewayApiResult<{ bot: BotItem }>>;
  deleteBot(botId: string): Promise<GatewayApiResult<{ ok: boolean }>>;
  prewarmBot(botId: string): Promise<GatewayApiResult<{ ok?: boolean }>>;
  interruptBot(botId: string): Promise<GatewayApiResult<{ ok?: boolean; interrupted?: boolean }>>;
  markRead(botId: string): Promise<GatewayApiResult<{ ok: boolean }>>;

  listMessages(
    botId: string,
    limit?: number,
  ): Promise<
    GatewayApiResult<{
      messages: BotMessage[];
      activity?: BotActivityState | null;
      botSeq?: number;
    }>
  >;
  sendMessage(
    botId: string,
    content: string,
    clientMsgId: string,
    commandId?: string,
  ): Promise<GatewayApiResult<{ message?: BotMessage; bot?: BotItem }>>;
  uploadAttachment(
    botId: string,
    params: UploadAttachmentParams,
  ): Promise<GatewayApiResult<{ ok: boolean; message?: BotMessage }>>;

  listUserApprovals?(): Promise<GatewayApiResult<{ approvals: BotApproval[] }>>;
  resolveApproval(
    botId: string,
    approvalId: string,
    params: {
      decision: "approved" | "rejected";
      scope?: ApprovalScope;
      note?: string;
      editedAction?: string;
    },
  ): Promise<GatewayApiResult<{ approval: BotApproval }>>;
  resolvePrompt(
    botId: string,
    promptId: string,
    params: {
      status: "answered" | "dismissed";
      selectedKey?: string;
      selectedLabel?: string;
      customText?: string;
    },
  ): Promise<GatewayApiResult<{ prompt: BotPromptCard }>>;

  listRoutines(botId: string): Promise<GatewayApiResult<{ routines: BotRoutine[] }>>;
  pauseRoutine(
    botId: string,
    routineId: string,
  ): Promise<GatewayApiResult<{ routine: BotRoutine }>>;
  resumeRoutine(
    botId: string,
    routineId: string,
  ): Promise<GatewayApiResult<{ routine: BotRoutine }>>;
  runRoutineNow(botId: string, routineId: string): Promise<GatewayApiResult<{ ok?: boolean }>>;
  deleteRoutine(botId: string, routineId: string): Promise<GatewayApiResult<{ ok?: boolean }>>;

  getBotToolOps(botId: string, provider?: string): Promise<GatewayApiResult<BotToolOpsSummary>>;
  checkBotAsyncWatchNow(
    botId: string,
    watchId: string,
  ): Promise<
    GatewayApiResult<{
      foundActivity: boolean;
      message: string;
      watch?: BotAsyncWatch;
    }>
  >;
  stopBotAsyncWatch(
    botId: string,
    watchId: string,
  ): Promise<GatewayApiResult<{ ok: boolean; watch?: BotAsyncWatch }>>;

  getLibrary(botId: string): Promise<GatewayApiResult<BotLibraryData>>;
  deleteMemory(botId: string, memoryId: string): Promise<GatewayApiResult<{ ok?: boolean }>>;
  getArtifact(
    botId: string,
    artifactId: string,
  ): Promise<GatewayApiResult<{ artifact: BotArtifact }>>;

  getComputer(botId: string): Promise<GatewayApiResult<BotComputerData>>;
  wakeComputer(botId: string): Promise<GatewayApiResult<{ bot: BotItem }>>;
  sleepComputer(botId: string): Promise<GatewayApiResult<{ bot: BotItem }>>;

  listOAuthConnectors(verify?: boolean): Promise<GatewayApiResult<OAuthConnectorCatalogResponse>>;
  getOAuthConnector(
    provider: string,
    verify?: boolean,
  ): Promise<GatewayApiResult<OAuthCLIConnectorState>>;
  startOAuthConnector(
    provider: string,
    expectedAuthEpoch?: number,
  ): Promise<GatewayApiResult<OAuthCLIConnectorState>>;
  connectOAuthConnectorWithToken(
    provider: string,
    token: string,
    expectedAuthEpoch?: number,
  ): Promise<GatewayApiResult<OAuthCLIConnectorState>>;
  updateOAuthConnectorScopes(
    provider: string,
    scopes: string[],
    expectedAuthEpoch?: number,
  ): Promise<GatewayApiResult<OAuthCLIConnectorState>>;
  disconnectOAuthConnector(
    provider: string,
    expectedAuthEpoch?: number,
  ): Promise<GatewayApiResult<OAuthCLIConnectorState>>;

  listUserDevices(): Promise<GatewayApiResult<{ devices: UserDevice[] }>>;
  startAppPairing(): Promise<GatewayApiResult<DevicePairingAppInit>>;
  lookupDevicePairing(code: string): Promise<GatewayApiResult<{ pairing: DevicePairingPreview }>>;
  confirmDevicePairing(
    code: string,
    deviceName?: string,
  ): Promise<GatewayApiResult<{ status: string; pairing?: { deviceName?: string } }>>;
  renameDevice(deviceId: string, name: string): Promise<GatewayApiResult<{ device: UserDevice }>>;
  revokeDevice(deviceId: string): Promise<GatewayApiResult<{ ok: boolean }>>;
  listBotDevices(botId: string): Promise<GatewayApiResult<{ devices: BotDeviceGrantView[] }>>;
  grantBotDevice(
    botId: string,
    deviceId: string,
    sandboxMode: DeviceSandboxMode,
    defaultProject?: string,
  ): Promise<GatewayApiResult<{ ok?: boolean }>>;
  revokeBotDevice(botId: string, deviceId: string): Promise<GatewayApiResult<{ ok?: boolean }>>;
  listBotDeviceJobs(botId: string): Promise<GatewayApiResult<{ jobs: DeviceCodexJob[] }>>;
  stopBotDeviceJob(
    botId: string,
    jobId: string,
  ): Promise<GatewayApiResult<{ job: DeviceCodexJob }>>;

  onEvent(listener: (event: BotEventNotification) => void): () => void;
}

type BotsHostClient = Pick<HostClient, "workbench" | "writable"> & {
  subscribeBotEvents(listener: (event: unknown) => void): () => void;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cleanParams(value: Record<string, unknown>): JsonObject {
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) out[key] = item;
  }
  return out as JsonObject;
}

function parseStreamPhase(raw: unknown): BotStreamPhase {
  if (raw === "connecting" || raw === "connected" || raw === "error" || raw === "disconnected") {
    return raw;
  }
  return "disconnected";
}

function parseStreamState(raw: unknown): BotStreamState {
  if (!isRecord(raw)) return { phase: "disconnected", error: "" };
  return {
    phase: parseStreamPhase(raw.phase),
    error: typeof raw.error === "string" ? raw.error : "",
  };
}

function parseUser(raw: unknown): BotUser | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.username !== "string") {
    return null;
  }
  return {
    id: raw.id,
    username: raw.username,
    displayName: typeof raw.displayName === "string" ? raw.displayName : raw.username,
    avatarColor: typeof raw.avatarColor === "string" ? raw.avatarColor : "#FF6B1A",
    status: typeof raw.status === "string" ? raw.status : "active",
    quietHoursStart: typeof raw.quietHoursStart === "string" ? raw.quietHoursStart : undefined,
    quietHoursEnd: typeof raw.quietHoursEnd === "string" ? raw.quietHoursEnd : undefined,
    timezone: typeof raw.timezone === "string" ? raw.timezone : undefined,
    createdAt: typeof raw.createdAt === "number" ? raw.createdAt : undefined,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : undefined,
  };
}

function parseUrlSource(raw: unknown): BotGatewayUrlSource {
  if (raw === "saved" || raw === "env" || raw === "default" || raw === "unconfigured") return raw;
  return "unconfigured";
}

function parseGatewayStatus(raw: unknown): BotGatewayStatus {
  if (!isRecord(raw)) {
    return {
      gatewayUrl: "",
      gatewayUrlSource: "unconfigured",
      hasApiToken: false,
      signedIn: false,
      user: null,
      streamState: { phase: "disconnected", error: "" },
    };
  }
  return {
    gatewayUrl: typeof raw.gatewayUrl === "string" ? raw.gatewayUrl : "",
    gatewayUrlSource: parseUrlSource(raw.gatewayUrlSource),
    hasApiToken: raw.hasApiToken === true,
    signedIn: raw.signedIn === true,
    user: parseUser(raw.user),
    streamState: parseStreamState(raw.streamState),
    ...(typeof raw.authEpoch === "number" ? { authEpoch: raw.authEpoch } : {}),
  };
}

function parseProbeResult(raw: unknown): BotProbeResult {
  if (!isRecord(raw)) {
    return {
      ok: false,
      status: 0,
      latencyMs: 0,
      version: "",
      arenaEnabled: false,
      modelEnabled: false,
      mcpEnabled: false,
      pushEnabled: false,
      keepAliveMode: "",
      message: "探测响应格式异常",
    };
  }
  return {
    ok: raw.ok === true,
    status: typeof raw.status === "number" ? raw.status : 0,
    latencyMs: typeof raw.latencyMs === "number" ? raw.latencyMs : 0,
    version: typeof raw.version === "string" ? raw.version : "",
    arenaEnabled: raw.arenaEnabled === true,
    modelEnabled: raw.modelEnabled === true,
    mcpEnabled: raw.mcpEnabled === true,
    pushEnabled: raw.pushEnabled === true,
    keepAliveMode: typeof raw.keepAliveMode === "string" ? raw.keepAliveMode : "",
    message: typeof raw.message === "string" ? raw.message : "",
  };
}

function withUnknownFlag(unknown: boolean) {
  return unknown ? { submissionUnknown: true as const } : {};
}

function unwrapCommandEnvelope(raw: unknown): {
  receipt: Record<string, unknown>;
  unknown: boolean;
} {
  if (!isRecord(raw)) throw new Error("Invalid bots.command response");
  const receipt = isRecord(raw.receipt) ? raw.receipt : raw;
  const unknown = raw.admissionState === "unknown" || raw.submissionUnknown === true;
  return { receipt, unknown };
}

function parseProxyResponse<T>(raw: unknown, unknown = false): GatewayApiResult<T> {
  if (!isRecord(raw)) {
    return {
      ok: false,
      status: 0,
      data: null,
      error: "服务返回格式异常",
      ...withUnknownFlag(unknown),
    };
  }
  const ok = raw.ok === true;
  const status = typeof raw.status === "number" ? raw.status : 0;
  const error = typeof raw.error === "string" ? raw.error : ok ? "" : `HTTP ${status}`;
  const code = typeof raw.code === "string" ? raw.code : undefined;
  const body = "body" in raw ? raw.body : null;
  return {
    ok,
    status,
    data: ok ? (body as T) : null,
    error,
    code,
    ...withUnknownFlag(unknown),
  };
}

function parseBotEventNotification(raw: unknown): BotEventNotification | null {
  if (!isRecord(raw) || typeof raw.kind !== "string") return null;
  switch (raw.kind) {
    case "gatewayEvent": {
      if (!isRecord(raw.event) || typeof raw.event.type !== "string") return null;
      return {
        kind: "gatewayEvent",
        event: {
          type: raw.event.type,
          botId: typeof raw.event.botId === "string" ? raw.event.botId : undefined,
          botSeq: typeof raw.event.botSeq === "number" ? raw.event.botSeq : undefined,
          payload: raw.event.payload,
        },
      };
    }
    case "streamStateChanged":
      return {
        kind: "streamStateChanged",
        state: parseStreamState(raw.state),
      };
    case "authChanged":
      return {
        kind: "authChanged",
        signedIn: raw.signedIn === true,
        user: parseUser(raw.user),
        reason: typeof raw.reason === "string" ? raw.reason : undefined,
        ...(typeof raw.authEpoch === "number" ? { authEpoch: raw.authEpoch } : {}),
      };
    case "configChanged":
      return {
        kind: "configChanged",
        status: parseGatewayStatus(raw.status),
      };
    default:
      return null;
  }
}

export function createHostBots(client: BotsHostClient): {
  bots: BotServices;
  dispose: () => void;
} {
  const listeners = new Set<(event: BotEventNotification) => void>();
  let disposed = false;

  const offEvents = client.subscribeBotEvents((raw) => {
    if (disposed || !isRecord(raw) || raw.event !== "bots.event") return;
    const parsed = parseBotEventNotification(raw.notification);
    if (!parsed) return;
    for (const listener of listeners) listener(parsed);
  });

  const readOp = (params: Record<string, unknown>) =>
    client.workbench("bots.read", cleanParams(params));

  const commandOp = async (
    params: Record<string, unknown>,
    commandId: string = crypto.randomUUID(),
  ) => {
    try {
      const raw = await client.workbench("bots.command", cleanParams(params), commandId);
      return unwrapCommandEnvelope(raw);
    } catch (cause) {
      // 本机 Host RPC 通道超时或断链时，写入可能已抵达 Host/Gateway，按未知结果上抛而不吞掉原操作语义。
      const msg = cause instanceof Error ? cause.message : String(cause); // raw-error-ok: 传输层异常封装为结构化 receipt，展示侧格式化
      return {
        receipt: {
          ok: false,
          status: 0,
          body: null,
          error: msg || "本地服务通信中断，提交结果待核对",
          code: "host_transport_error",
        },
        unknown: true,
      };
    }
  };

  const getApi = async <T>(path: string): Promise<GatewayApiResult<T>> => {
    const raw = await readOp({ operation: "request", path });
    return parseProxyResponse<T>(raw, false);
  };

  const mutateApi = async <T>(
    method: "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
    commandId?: string,
    expectedAuthEpoch?: number,
  ): Promise<GatewayApiResult<T>> => {
    const { receipt, unknown } = await commandOp(
      {
        operation: "request",
        method,
        path,
        ...(body !== undefined ? { body } : {}),
        ...(typeof expectedAuthEpoch === "number" ? { expectedAuthEpoch } : {}),
      },
      commandId,
    );
    return parseProxyResponse<T>(receipt, unknown);
  };

  const authAction = async (
    operation: "login" | "register",
    params: AuthCredentialsParams,
  ): Promise<AuthActionResult> => {
    const { receipt, unknown } = await commandOp({
      operation,
      username: params.username.trim(),
      password: params.password,
      ...(operation === "register" && params.displayName !== undefined
        ? { displayName: params.displayName.trim() }
        : {}),
      clientType: params.clientType ?? "desktop",
      deviceName: params.deviceName ?? "AReaL GUI",
      ...(params.timezone ? { timezone: params.timezone } : {}),
    });
    const ok = receipt.ok === true;
    const status = typeof receipt.status === "number" ? receipt.status : 0;
    const code = typeof receipt.code === "string" ? receipt.code : undefined;
    const error = typeof receipt.error === "string" ? receipt.error : undefined;
    const user = parseUser(receipt.user) ?? undefined;
    const gatewayStatus = isRecord(receipt.gatewayStatus)
      ? parseGatewayStatus(receipt.gatewayStatus)
      : undefined;
    return {
      ok,
      status,
      user,
      claimed: receipt.claimed === true,
      unclaimed: code === "account_unclaimed",
      code,
      error,
      gatewayStatus,
      ...withUnknownFlag(unknown),
    };
  };

  const enc = encodeURIComponent;

  const bots: BotServices = {
    available: () => client.writable("bots.read") && client.writable("bots.command"),
    status: async () => parseGatewayStatus(await readOp({ operation: "status" })),
    probe: async (params) =>
      parseProbeResult(
        await readOp({
          operation: "probe",
          ...(params?.gatewayUrl ? { gatewayUrl: params.gatewayUrl } : {}),
          ...(params?.apiToken ? { apiToken: params.apiToken } : {}),
        }),
      ),
    configureGateway: async (params) => {
      const { receipt } = await commandOp({ operation: "configureGateway", ...params });
      return { status: parseGatewayStatus(receipt.status) };
    },
    checkUsername: async (username) => {
      const trimmed = username.trim();
      if (!trimmed) return null;
      const res = await getApi<UsernameCheckResult>(`/api/v1/auth/check?username=${enc(trimmed)}`);
      return res.ok ? res.data : null;
    },
    login: (params) => authAction("login", params),
    register: (params) => authAction("register", params),
    logout: async () => {
      const { receipt } = await commandOp({ operation: "logout" });
      return {
        ok: receipt.ok === true,
        status: isRecord(receipt.status) ? parseGatewayStatus(receipt.status) : undefined,
      };
    },
    reconnectStream: async () => {
      const { receipt } = await commandOp({ operation: "reconnectStream" });
      return {
        ok: receipt.ok === true,
        streamState: isRecord(receipt.streamState)
          ? parseStreamState(receipt.streamState)
          : undefined,
      };
    },
    getMe: () => getApi("/api/v1/me"),
    updateMe: (patch) => mutateApi("PATCH", "/api/v1/me", patch),

    listBots: () => getApi("/api/v1/bots"),
    createBot: (params) => mutateApi("POST", "/api/v1/bots", params),
    updateBot: (botId, patch) => mutateApi("PATCH", `/api/v1/bots/${enc(botId)}`, patch),
    deleteBot: (botId) => mutateApi("DELETE", `/api/v1/bots/${enc(botId)}`),
    prewarmBot: (botId) => mutateApi("POST", `/api/v1/bots/${enc(botId)}/prewarm`, {}),
    interruptBot: (botId) => mutateApi("POST", `/api/v1/bots/${enc(botId)}/interrupt`, {}),
    markRead: (botId) => mutateApi("POST", `/api/v1/bots/${enc(botId)}/read`, {}),

    listMessages: (botId, limit = 80) =>
      getApi(`/api/v1/bots/${enc(botId)}/messages?limit=${limit}`),
    sendMessage: (botId, content, clientMsgId, commandId) =>
      mutateApi(
        "POST",
        `/api/v1/bots/${enc(botId)}/messages`,
        {
          content,
          clientMsgId,
          channel: "areal_gui",
        },
        commandId,
      ),
    uploadAttachment: (botId, params) =>
      mutateApi("POST", `/api/v1/bots/${enc(botId)}/attachments`, params),

    listUserApprovals: () => getApi("/api/v1/approvals?status=pending"),
    resolveApproval: (botId, approvalId, params) =>
      mutateApi("POST", `/api/v1/bots/${enc(botId)}/approvals/${enc(approvalId)}`, {
        decision: params.decision,
        scope: params.scope ?? "once",
        note: params.note ?? "",
        ...(params.decision === "approved" && params.editedAction?.trim()
          ? { editedAction: params.editedAction.trim() }
          : {}),
      }),
    resolvePrompt: (botId, promptId, params) =>
      mutateApi("POST", `/api/v1/bots/${enc(botId)}/prompts/${enc(promptId)}`, {
        status: params.status,
        selectedKey: params.selectedKey ?? "",
        selectedLabel: params.selectedLabel ?? "",
        customText: params.customText ?? "",
      }),

    listRoutines: (botId) => getApi(`/api/v1/bots/${enc(botId)}/routines`),
    pauseRoutine: (botId, routineId) =>
      mutateApi("POST", `/api/v1/bots/${enc(botId)}/routines/${enc(routineId)}/pause`, {}),
    resumeRoutine: (botId, routineId) =>
      mutateApi("POST", `/api/v1/bots/${enc(botId)}/routines/${enc(routineId)}/resume`, {}),
    runRoutineNow: (botId, routineId) =>
      mutateApi("POST", `/api/v1/bots/${enc(botId)}/routines/${enc(routineId)}/run`, {}),
    deleteRoutine: (botId, routineId) =>
      mutateApi("DELETE", `/api/v1/bots/${enc(botId)}/routines/${enc(routineId)}`),

    getBotToolOps: (botId, provider) =>
      getApi(
        provider
          ? `/api/v1/bots/${enc(botId)}/tool-ops?provider=${enc(provider)}`
          : `/api/v1/bots/${enc(botId)}/tool-ops`,
      ),
    checkBotAsyncWatchNow: (botId, watchId) =>
      mutateApi("POST", `/api/v1/bots/${enc(botId)}/tool-ops/watches/${enc(watchId)}/check`, {}),
    stopBotAsyncWatch: (botId, watchId) =>
      mutateApi("DELETE", `/api/v1/bots/${enc(botId)}/tool-ops/watches/${enc(watchId)}`),

    getLibrary: (botId) => getApi(`/api/v1/bots/${enc(botId)}/library`),
    deleteMemory: (botId, memoryId) =>
      mutateApi("DELETE", `/api/v1/bots/${enc(botId)}/memories/${enc(memoryId)}`),
    getArtifact: (botId, artifactId) =>
      getApi(`/api/v1/bots/${enc(botId)}/artifacts/${enc(artifactId)}`),

    getComputer: (botId) => getApi(`/api/v1/bots/${enc(botId)}/computer`),
    wakeComputer: (botId) => mutateApi("POST", `/api/v1/bots/${enc(botId)}/computer/wake`, {}),
    sleepComputer: (botId) => mutateApi("POST", `/api/v1/bots/${enc(botId)}/computer/sleep`, {}),

    listOAuthConnectors: (verify = false) =>
      getApi(verify ? "/api/v1/oauth-connectors?verify=1" : "/api/v1/oauth-connectors"),
    getOAuthConnector: (provider, verify = false) =>
      getApi(
        verify
          ? `/api/v1/oauth-connectors/${enc(provider)}?verify=1`
          : `/api/v1/oauth-connectors/${enc(provider)}`,
      ),
    startOAuthConnector: (provider, expectedAuthEpoch) =>
      mutateApi(
        "POST",
        `/api/v1/oauth-connectors/${enc(provider)}/connect`,
        {},
        undefined,
        expectedAuthEpoch,
      ),
    connectOAuthConnectorWithToken: (provider, token, expectedAuthEpoch) =>
      mutateApi(
        "POST",
        `/api/v1/oauth-connectors/${enc(provider)}/connect`,
        { token },
        undefined,
        expectedAuthEpoch,
      ),
    updateOAuthConnectorScopes: (provider, scopes, expectedAuthEpoch) =>
      mutateApi(
        "PATCH",
        `/api/v1/oauth-connectors/${enc(provider)}/scopes`,
        { scopes },
        undefined,
        expectedAuthEpoch,
      ),
    disconnectOAuthConnector: (provider, expectedAuthEpoch) =>
      mutateApi(
        "DELETE",
        `/api/v1/oauth-connectors/${enc(provider)}`,
        undefined,
        undefined,
        expectedAuthEpoch,
      ),

    listUserDevices: () => getApi("/api/v1/devices"),
    startAppPairing: () => mutateApi("POST", "/api/v1/devices/pair/app-init", {}),
    lookupDevicePairing: (code) => getApi(`/api/v1/devices/pair/lookup?code=${enc(code.trim())}`),
    confirmDevicePairing: (code, deviceName = "") =>
      mutateApi("POST", "/api/v1/devices/pair/confirm", {
        code: code.trim(),
        deviceName: deviceName.trim(),
      }),
    renameDevice: (deviceId, name) =>
      mutateApi("PATCH", `/api/v1/devices/${enc(deviceId)}`, { name: name.trim() }),
    revokeDevice: (deviceId) => mutateApi("DELETE", `/api/v1/devices/${enc(deviceId)}`),
    listBotDevices: (botId) => getApi(`/api/v1/bots/${enc(botId)}/devices`),
    grantBotDevice: (botId, deviceId, sandboxMode, defaultProject = "") =>
      mutateApi("PUT", `/api/v1/bots/${enc(botId)}/devices/${enc(deviceId)}`, {
        sandboxMode,
        defaultProject,
      }),
    revokeBotDevice: (botId, deviceId) =>
      mutateApi("DELETE", `/api/v1/bots/${enc(botId)}/devices/${enc(deviceId)}`),
    listBotDeviceJobs: (botId) => getApi(`/api/v1/bots/${enc(botId)}/device-jobs`),
    stopBotDeviceJob: (botId, jobId) =>
      mutateApi("POST", `/api/v1/bots/${enc(botId)}/device-jobs/${enc(jobId)}/stop`, {}),

    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return {
    bots,
    dispose() {
      disposed = true;
      offEvents();
      listeners.clear();
    },
  };
}

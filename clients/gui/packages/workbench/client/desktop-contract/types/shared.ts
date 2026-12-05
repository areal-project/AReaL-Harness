/** The consumed part of protocol::desktop::EffectiveConfig; extensions stay unknown. */
export type Configuration = Record<string, unknown> & {
  revision?: number;
  model?: { providerId: string; modelId: string; [key: string]: unknown } | null;
  options?: ClientOptions & { automaticSessionName?: boolean | null };
  defaultModelRevision?: string | null;
  modelName?: string | null;
  provider?: (Record<string, unknown> & { endpoint?: string }) | null;
  parameters?: import("@areal/workbench/desktop-contract/provider").ModelParameters;
};

export type Inspection = Record<string, unknown> & {
  configuration: Configuration & { revision: number };
  activeTurnId?: string | null;
  modelName?: string | null;
  resolvedParameters?: import("@areal/workbench/desktop-contract/provider").ModelParameters | null;
};

/** Consumed identities from Core thread/turn admission receipts; payload extensions stay opaque. */
export type Admission = Record<string, unknown> & {
  thread?: import("../../core-model-contract.js").CoreThread;
  turn?: import("../../core-model-contract.js").CoreTurn | null;
  threadId?: string;
  turnId?: string;
  requestId?: string;
  queueItemId?: string | null;
  queueRevision?: number;
  configRevision?: number;
  accepted?: boolean;
  cleanupConfirmed?: boolean;
};

export type SubmissionOutcome = Record<string, unknown> & {
  method?: string;
  status?: string;
  operationId?: string;
  operation?: import("../../../../runtime-client/core.js").OperationRef;
  remote?: RemoteAssociation;
  accepted?: boolean;
  threadId?: string;
  turnId?: string;
  taskId?: string;
  parentThreadId?: string;
  sourceThreadId?: string;
  workgroupId?: string;
  draftThreadId?: string;
  taskDraftMessage?: string;
  taskDraftError?: string;
  message?: string;
  cleanupConfirmed?: boolean;
  admissionState?: string;
};

export type RemoteAssociation = Record<string, unknown> & {
  method: string;
  capability: string;
  semanticDigest: string;
  target: Record<string, unknown>;
};

export type ReceiptError = Record<string, unknown> & { message?: string; data?: unknown };

export type ReceiptResponse = Record<string, unknown> & {
  result?: unknown;
  error?: ReceiptError | null;
};

export type Receipt = Record<string, unknown> & {
  requestId?: string;
  method?: string;
  threadId?: string | null;
  taskId?: string | null;
  status?: string | null;
  state?: string | null;
  operation?: import("../../../../runtime-client/core.js").OperationRef;
  response?: ReceiptResponse | null;
  error?: ReceiptError | null;
};

export type CreationAdmissionResult =
  import("../../../../runtime-client/capabilities.js").CreationAdmission & {
    status: "admitted" | "unconfirmed" | "notAdmitted";
    requestId: string;
    method: "areal/thread/start";
  };

export type LifecycleKind = "stopProject" | "updateProject" | "interruptTurn";

export type LifecycleMode = "ifIdle" | "cancel";

export type TargetPhase =
  | "notAttempted"
  | "acceptedPending"
  | "blocked"
  | "admissionUnconfirmed"
  | "settlementIncomplete"
  | "completed";

export type LifecycleIdentity = { projectId: string; serviceId: string; generation: string };

export type LifecycleTarget = LifecycleIdentity & {
  requestId?: string;
  phase: TargetPhase;
  hostReceipt?: unknown;
  error?: unknown;
  scheduleActivationSuppressed?: boolean;
};

export type LifecycleReceipt = {
  version: 1;
  requestId: string;
  desktopGeneration: string;
  kind: LifecycleKind;
  mode: LifecycleMode;
  targets: LifecycleTarget[];
  phase: Exclude<TargetPhase, "notAttempted"> | "partial";
  desktopExit: "notRequested" | "requested";
  threadId?: string;
  turnId?: string;
  message?: string;
  logicalProjectId?: string;
  harnessHome?: string;
  desktopError?: unknown;
};

export type LifecycleViewTarget = { projectId: string; phase: string; message?: string };

export type LifecycleViewOperation = {
  requestId: string;
  kind: LifecycleKind | "stopHost" | "originalRequest";
  phase: string;
  targets: LifecycleViewTarget[];
  threadId?: string;
  turnId?: string;
  desktopExit?: "notRequested" | "requested";
  message?: string;
};

export type RecoveryView = {
  canRecover: boolean;
  message: string;
  requestId?: string;
  projects: Array<{ projectId: string; root: string; state: string; message: string }>;
};

export type LifecycleProjection = {
  supported: boolean;
  operations: LifecycleViewOperation[];
  phase?: string;
  message?: string;
  error?: string;
  requestId?: string;
  kind?: LifecycleKind | "stopHost" | "originalRequest";
  desktopExit?: "notRequested" | "requested";
  targets?: LifecycleViewTarget[];
  recovery?: RecoveryView;
};

export type AgentProfile = {
  id: string;
  revision: string;
  displayName: string;
  instructions: string;
  skills: Array<{ id: string; revision: string }>;
  toolAllowlist: string[] | null;
  model: import("@areal/workbench/desktop-contract/provider").ModelRef | null;
  requiredModalities: string[];
  readOnly: boolean;
  approvalTools: string[];
  allowThreadProcesses: boolean;
  allowConnectionProcesses?: boolean;
  workflow: { id: string; revision: string } | null;
  allowPluginSkills?: boolean;
};

export type ServiceThread = import("../../core-model-contract.js").CoreThread & {
  executionCore?: { instanceId: string | null; [key: string]: unknown } | null;
};

export type ProjectCapabilities = {
  binary: string;
  apiVersion: string | null;
  runtimeEpoch: string | null;
  runtimeAvailable: boolean | null;
  features: Record<string, boolean> | null;
  instanceId: string | null;
  serviceGeneration?: string | null;
  connectionGeneration: number;
};

export type DesktopConnection = {
  state: "connecting" | "ready" | "unavailable";
  message?: string;
  recovery?: "check" | "reconnect";
  prerequisite?: {
    kind: "macos-command-line-tools";
    reason: "developer-tools-unavailable" | "python-unavailable";
    title: string;
    detail: string;
    installLabel: string;
    retryLabel: string;
    requestedMessage: string;
  };
};

export type ServiceProject = {
  id: string;
  root: string;
  state: null | {
    threads: Record<string, ServiceThread>;
    connected?: boolean;
    error?: string | null;
    queues?: Record<string, Queue>;
    interactions?: Record<string, import("../../core-model-contract.js").CoreInteractions>;
    [key: string]: unknown;
  };
  logicalProjectId?: string;
  worktreeRequestId?: string;
  worktreeResources?: string;
  projectless?: boolean;
  projectlessRequestId?: string;
  hasTaskHistory?: boolean;
  backend?: "areal";
  core?: ProjectCapabilities;
  pending?: Array<PendingSubmission & { awaitingResponse: boolean }>;
  outcomes?: Record<string, SubmissionOutcome>;
  models?: import("@areal/workbench/desktop-contract/provider").ModelCatalogEntry[];
  profiles?: AgentProfile[];
  lastAcceptedModel?: import("@areal/workbench/desktop-contract/provider").AcceptedModel | null;
  defaultProfile?: { id: string; revision: string } | null;
  configurations?: Record<string, Configuration | undefined>;
  summaries?: import("../../core-model-contract.js").CoreThread[];
  summariesLoaded?: boolean;
  observationErrors?: Record<
    string,
    {
      message: string;
      retryable: boolean;
      code: unknown;
      threadId?: string;
      projectId?: string;
      connectionGeneration?: number;
      [key: string]: unknown;
    }
  >;
  refreshErrors?: Record<
    string,
    {
      id: string;
      projectId: string;
      message: string;
      refreshPending: boolean;
      threadId?: string;
      [key: string]: unknown;
    }
  >;
  error?: string | null;
  desktopCapabilities?: { currentCommands: boolean };
  [key: string]: unknown;
};

export type DesktopSnapshot = {
  projects: ServiceProject[];
  subscription?: import("@areal/workbench/desktop-contract/provider").ChatGPTStatus;
  library: import("@areal/workbench/desktop-contract/library-media").LibraryState;
  projectless?: { directory: string };
  power?: { enabled: boolean; active: boolean; error: string | null } | null;
  menuBar?: { supported: boolean; active: boolean; error: string | null } | null;
  revision?: number;
  desktopCapabilities?: { currentCommands: boolean };
  verifiedDesktopHost?: { hostId: string; generation: string };
  serviceSummary?: { state: "running" | "stopped" | "unknown"; busy: boolean };
  connection?: DesktopConnection;
  backendUpdate?: {
    state: "applying" | "pending" | "failed";
    kind?: "busy" | "unresolved";
    hostManaged?: boolean;
    targetDigest?: string;
    message?: string;
  };
  lifecycle?: LifecycleProjection;
  [key: string]: unknown;
};

export type ClientOptions = {
  permissionPreset?: "ask" | "autoReview" | "fullAccess" | null;
  interactionMode?: "interactive" | "asynchronous" | "headless";
  readOnly?: boolean;
  systemPrompt?: string | null;
  appendInstructions?: string;
  toolAllowlist?: string[] | null;
  approvalTools?: string[];
  preapprovedTools?: string[];
  maxModelRounds?: number | null;
};

export type Queue = Omit<import("../../core-model-contract.js").CoreQueue, "items" | "revision"> & {
  revision: number;
  paused: boolean;
  pauseReason: string | null;
  items: Array<{
    id: string;
    status: string;
    input: unknown[];
    configuration: Configuration;
    submittedBy: string;
    turnId: string | null;
  }>;
};

export type SubmissionParams = Record<string, unknown> & {
  creationAdmission?: import("../../../../runtime-client/capabilities.js").CreationAdmission;
  requestId?: string;
  threadId?: string;
  taskId?: string;
  sourceThreadId?: string;
  parentThreadId?: string;
  turnId?: string;
  expectedTurnId?: string;
  expectedRevision?: number;
  previousItems?: unknown[];
  input?: unknown[];
};

export type PendingSubmission = Record<string, unknown> & {
  method: string;
  params: SubmissionParams;
  operation?: import("../../../../runtime-client/core.js").OperationRef;
  operationId?: string;
  remote?: RemoteAssociation;
};

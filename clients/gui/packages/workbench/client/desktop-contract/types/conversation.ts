export type ProjectRequest = { projectId: string };

export type ReconcileRequest = ProjectRequest & { requestId?: string; executionProjectId?: string };

export type ThreadRequest = ProjectRequest & { threadId: string };

export type ResourceRef = { id: string; revision: string };

export type ClientOptions = import("../shared.js").ClientOptions;

export type Attachment = {
  type: "image" | "audio" | "file";
  url: string;
  name?: string;
  mimeType?: string;
  _meta?: Record<string, unknown>;
};

export type MessageContent =
  | { type: "text"; text: string; _meta?: Record<string, unknown> }
  | {
      type: "resource_link";
      uri: string;
      name: string;
      mimeType?: string;
      _meta?: Record<string, unknown>;
    }
  | {
      type: "resource";
      resource: { uri: string; text?: string; blob?: string; mimeType?: string };
      _meta?: Record<string, unknown>;
    };

export type PluginCommandRef = {
  pluginId: string;
  componentId: string;
  installedDigest: string;
  arguments: string;
};

export type Message = {
  command?: PluginCommandRef;
  text?: string;
  attachments?: Attachment[];
  mcpContent?: MessageContent[];
  conversationQuotes?: Array<{ text: string }>;
  contextParts?: ContextPart[];
};

export type ReviewComment = {
  id: string;
  path: string;
  root: string;
  scope: string;
  ref: string;
  token: string;
  head: string;
  base: string;
  side: "additions" | "deletions";
  start: number;
  end: number;
  snippet: string;
  body: string;
};

export type ContextPart = { type: "reviewComment"; comment: ReviewComment };

export type WorktreeSpec = {
  sourceRoot?: string;
  ref?: string;
  worktreeRoot?: string;
  branch?: string;
  branchPrefix?: string;
  environmentId?: string;
  environmentRevision?: number;
  mode?: "source" | "worktree";
};

export type CreateFirstMessage = {
  text: string;
  conversationQuotes?: Array<{ text: string }>;
  mcpContent?: MessageContent[];
  contextParts?: ContextPart[];
  model?: import("@areal/workbench/desktop-contract/provider").ModelRef | null;
  parameters?: {
    reasoningEffort:
      | "default"
      | "none"
      | "minimal"
      | "low"
      | "medium"
      | "high"
      | "xhigh"
      | "max"
      | "ultra";
  };
  options?: { permissionPreset: "ask" | "autoReview" | "fullAccess" };
};

export type CreateRequest = ProjectRequest & {
  requestId?: string;
  browserEnabled?: boolean;
  options?: ClientOptions;
  model?: import("@areal/workbench/desktop-contract/provider").ModelRef | null;
  parameters?: import("@areal/workbench/desktop-contract/provider").ModelParameters;
  profile?: ResourceRef;
  worktree?: WorktreeSpec;
  firstMessage?: CreateFirstMessage;
};

export type ConfigureRequest = ThreadRequest & {
  requestId?: string;
  expectedRevision?: number;
  model?: import("@areal/workbench/desktop-contract/provider").ModelRef | null;
  profile?: ResourceRef;
  options?: ClientOptions;
  parameters?: import("@areal/workbench/desktop-contract/provider").ModelParameters;
  selectedSkills?: ResourceRef[];
};

export type ForkRequest = ProjectRequest & {
  sourceThreadId: string;
  requestId?: string;
  workspaceMode: "sharedCurrent";
  anchor: { turnId: string; boundary: "before" | "after" };
  target?: {
    agentProfile?: ResourceRef | null;
    model?: import("@areal/workbench/desktop-contract/provider").ModelRef | null;
    parameters?: import("@areal/workbench/desktop-contract/provider").ModelParameters | null;
  };
};

export type SideSelection =
  | {
      kind: "itemRange";
      turnId: string;
      itemId: string;
      startUtf8: number;
      endUtf8: number;
      textSha256: string;
    }
  | {
      kind: "userQuote";
      text: string;
      claimedTurnId?: string | null;
      claimedItemId?: string | null;
    };

export type SideAnchor = { kind: string; turnId?: string | null; boundary?: string | null };

export type SideRequest = ProjectRequest &
  (
    | {
        operation: "start";
        sourceThreadId: string;
        requestId?: string;
        text: string;
        workspaceAccess?: "none" | "readOnly";
        model?: import("@areal/workbench/desktop-contract/provider").ModelRef;
        resetModel?: boolean;
        anchor?: SideAnchor;
        selection?: SideSelection;
        parameters?: import("@areal/workbench/desktop-contract/provider").ModelParameters;
        contextParts?: ContextPart[];
      }
    | {
        operation: "create";
        sourceThreadId: string;
        requestId: string;
        firstInput?: { text: string };
      }
    | { operation: "close"; threadId: string; requestId: string }
    | {
        operation: "recover";
        requestId: string;
        sourceThreadId?: string;
        threadId?: string;
        method?: "areal/side/start" | "areal/side/create" | "areal/side/close";
      }
    | {
        operation: "send";
        threadId: string;
        text: string;
        requestId?: string;
        contextParts?: ContextPart[];
      }
    | {
        operation: "context";
        threadId: string;
        cursor?: string;
        evidenceRef?: string;
        maxBytes?: number;
      }
    | { operation: "list"; sourceThreadId: string; includeArchived?: boolean; cursor?: string }
  );

export type HistoryAnchor = { turnId: string; itemId: string };

export type AnchorResult = { supported: true; revision: number; viewGeneration: string } & (
  | { kind: "ready" | "missing" | "cancelled" }
  | { kind: "limited"; reason: "scanBudget" | "cacheBudget" | "deferred" | "unavailable" }
);

export type HistoryRequest = ThreadRequest & { viewId: string } & (
    | { operation: "acquire" }
    | {
        operation: "loadOlder";
        pageId?: string;
        viewIntentEpoch?: number;
        reason?: "user" | "disjoint";
      }
    | { operation: "release" }
    | { operation: "loadItem"; itemId: string }
    | {
        operation: "retain";
        revision: number;
        anchor: HistoryAnchor | null;
        viewIntentEpoch?: number;
      }
    | {
        operation: "ensureAnchor";
        revision: number;
        anchor: HistoryAnchor;
        viewIntentEpoch?: number;
      }
  );

export type QueueRequest = ThreadRequest &
  (
    | { requestId?: never; operation?: never }
    | {
        requestId: string;
        operation: "update" | "remove" | "reorder" | "pause" | "resume" | "steer";
      }
  );

export type QueueEditRequest = ThreadRequest & { expectedRevision: number; requestId?: string } & (
    | ({
        operation: "update";
        queueItemId: string;
        retainedInput?: Array<Record<string, unknown>>;
      } & Message)
    | { operation: "remove"; queueItemId: string }
    | { operation: "steer"; queueItemId: string; expectedTurnId: string }
    | { operation: "reorder"; queueItemIds: string[] }
    | { operation: "pause" | "resume" }
  );

export type RespondRequest = ThreadRequest &
  (
    | {
        requestId: string;
        decision: "deny" | "allowOnce" | "allowSession" | "allowProject";
        answers?: never;
      }
    | { requestId: string; answers: Record<string, string>; decision?: never }
  );

export type Requests = {
  connect: ProjectRequest & { resumeScheduling?: boolean; threadId?: string };
  list: ProjectRequest;
  open: ThreadRequest;
  history: HistoryRequest;
  create: CreateRequest;
  prepareCreator: ProjectRequest & { profile?: ResourceRef };
  fork: ForkRequest;
  side: SideRequest;
  prediction: ThreadRequest & { sourceTurnId: string; operation: "request" | "cancel" };
  send: (ThreadRequest | (ProjectRequest & { creationCommandId: string; threadId?: undefined })) &
    Message & { requestId?: string; creationCommandId?: string };
  editMessage: ThreadRequest &
    Message & {
      expectedTurnId: string;
      itemId: string;
      text: string;
      expectedConfigRevision: number;
      requestId: string;
    };
  continue: ThreadRequest & {
    expectedTurnId: string;
    expectedConfigRevision?: number;
    requestId?: string;
  };
  stop: ThreadRequest & { turnId: string; requestId: string };
  respond: RespondRequest;
  reconcile: ReconcileRequest;
  configure: ConfigureRequest;
  queue: QueueRequest;
  queueEdit: QueueEditRequest;
  steer: ThreadRequest & Message & { expectedTurnId: string; requestId?: string };
  dismissRecovery: ProjectRequest & { requestId: string };
};

export type Name = keyof Requests;

export type Request<N extends Name> = Requests[N];

export type Created = {
  threadId: string;
  requestId: string;
  commandId?: string;
  operationId?: string;
  turnId?: string;
  queueItemId?: string;
  configRevision?: number;
};

export type TurnAdmission =
  | {
      turn: import("../../core-model-contract.js").CoreTurn & { status: string };
      requestId?: string;
      threadId?: string;
    }
  | {
      queueRevision: number;
      configRevision: number;
      queueItemId: string | null;
      requestId?: string;
      threadId?: string;
    };

export type Prediction =
  | { status: "pending" | "unavailable"; sourceTurnId: string; configurationRevision: number }
  | { status: "ready"; sourceTurnId: string; configurationRevision: number; text: string };

export type SubmissionRead =
  | { confirmed: false; state: string }
  | {
      confirmed: true;
      accepted: true;
      status: string;
      operation?: import("../../../../runtime-client/core.js").OperationRef;
      error?: { message: string; code?: string | number; [key: string]: unknown };
      message?: string;
      result?: unknown;
    };

export type QueueSteer = {
  queueRevision: number;
  queueItemId: string;
  turnId: string;
  itemId: string;
};

export type SideContext = {
  snapshotId: string;
  evidence: Array<{
    evidenceRef: string;
    sourceTurnId: string;
    sourceItemId: string;
    sourceTurnStatus: string;
    text: string;
    range: { startUtf8: number; endUtf8: number; totalBytes: number };
  }>;
  nextCursor: string | null;
  complete: boolean;
};

export type HistoryResponse<P> = P extends { operation: "release" }
  ? { released: true }
  :
      | { supported: false; message: string }
      | (P extends { operation: "acquire" }
          ? { supported: true; complete: boolean }
          : P extends { operation: "retain" }
            ? { supported: true; retained: boolean; revision: number; viewGeneration: string }
            : P extends { operation: "ensureAnchor" }
              ? AnchorResult
              : P extends { operation: "loadItem" }
                ? { loaded: true; itemId: string }
                :
                    | import("@areal/workbench/desktop-contract/conversation-history").HistoryPage
                    | { data: []; complete: true; nextCursor: null });

export type SideResponse<P> = P extends { operation: "start" }
  ? Created & { requestId: string; turnId?: string }
  : P extends { operation: "create" }
    ? Created & { requestId: string; turnId?: string }
    : P extends { operation: "close" }
      ? { threadId: string; requestId: string; accepted: boolean; cleanupConfirmed: boolean }
      : P extends { operation: "recover" }
        ?
            | { confirmed: false }
            | {
                confirmed: true;
                requestId: string;
                threadId?: string;
                turnId?: string;
                accepted?: boolean;
                cleanupConfirmed?: boolean;
                status?: "failed";
                message?: string;
              }
        : P extends { operation: "context" }
          ? SideContext
          : P extends { operation: "list" }
            ? {
                data: import("@areal/workbench/desktop-contract/conversation-history").HistorySummary[];
                nextCursor?: string | null;
              }
            : TurnAdmission;

export type PrepareCreatorResponse = {
  projectId: string;
  profile: ResourceRef;
  skill: ResourceRef & { name: string; description: string };
  provenance: { upstream: string; revision: string; contentDigest: string };
};

export type Response<N extends Name, P = Requests[N]> = N extends
  | "connect"
  | "list"
  | "open"
  | "configure"
  | "respond"
  | "steer"
  | "dismissRecovery"
  ? import("../shared.js").DesktopSnapshot
  : N extends "history"
    ? HistoryResponse<P>
    : N extends "create"
      ? Created
      : N extends "fork"
        ? Created & { requestId: string }
        : N extends "prepareCreator"
          ? PrepareCreatorResponse
          : N extends "side"
            ? SideResponse<P>
            : N extends "prediction"
              ? Prediction | null
              : N extends "send"
                ? TurnAdmission | { threadId: string; turnId?: string }
                : N extends "continue" | "editMessage"
                  ? TurnAdmission
                  : N extends "stop"
                    ? import("../desktop-control.js").LifecycleResult
                    : N extends "reconcile"
                      ? { outcomes: Record<string, import("../shared.js").SubmissionOutcome> }
                      : N extends "queue"
                        ? P extends { requestId: string }
                          ? SubmissionRead
                          : import("../shared.js").Queue
                        : N extends "queueEdit"
                          ? P extends { operation: "steer" }
                            ? QueueSteer
                            : import("../shared.js").Queue
                          : never;

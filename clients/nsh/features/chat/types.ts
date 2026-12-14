/**
 * `features/chat` 的公共领域契约：
 * - `SessionCapabilities` 只描述界面“展示哪些操作及禁用原因”，绝不替代 Host 授权。
 * - `ChatHostAdapter` 由 `app-shell` 注入具体传输实现，Feature 自身零传输依赖。
 */
export type SessionCapabilities = {
  canApprove?: boolean;
  canInterrupt?: boolean;
  canManage?: boolean;
  canSend: boolean;
  sendDisabledReason?: string;
  canLoadHistory: boolean;
  canCheckReceipt: boolean;
};

export type TimelineItem = {
  content?: { type: string; text?: string; name?: string }[];
  preview?: string;
  id: string;
  type: string;
  text: string;
};

export type TimelineTurn = {
  id: string;
  status: string;
  items: TimelineItem[];
};

export type ReadingSnapshot = {
  threadId: string;
  freshness: "idle" | "fresh" | "stale";
  turns: TimelineTurn[];
  generation?: number;
  historyComplete?: boolean;
  desktop?: Desktop;
  receipt?: ReceiptCheckResult;
  pendingUnknownCount: number;
  canSend: boolean;
};

export type OpenSessionResult = {
  identity: {
    connectionId: string;
    gatewayGeneration: string;
    subscriptionId: string;
    projectId: string;
    serviceGeneration: string;
    threadId: string;
    sequence: number;
  };
  writable?: boolean;
  access: { kind: "live" } | { kind: "persisted"; snapshotId: string };
  snapshot: Record<string, unknown>;
};

export type SendTurnRequest = {
  connectionId: string;
  subscriptionId: string;
  requestId: string;
  projectId: string;
  threadId: string;
  text: string;
  attachments?: Attachment[];
  expectedTurnId?: string;
  expectedConfigRevision?: number;
  serviceGeneration?: string;
  gatewayGeneration?: string;
};

export type ReceiptCheckResult =
  | { outcome: "accepted"; turnId?: string; queueItemId?: string }
  | { outcome: "rejected"; code: string; message: string; noMutation: boolean }
  | { outcome: "stillUnknown" };

export type ChatHostAdapter = {
  actions?(identity: OpenSessionResult["identity"]): SessionActions;
  openThread(projectId: string, threadId: string): Promise<OpenSessionResult>;
  sendTurn(request: SendTurnRequest): Promise<ReceiptCheckResult>;
  checkCommandReceipt(
    requestId: string,
    projectId: string,
    threadId: string,
  ): Promise<ReceiptCheckResult>;
  onDisconnect?(listener: () => void): () => void;
  onSessionEvent(listener: (eventJson: string) => void): () => void;
};

export type ShellFrame = {
  connectionId: string;
  gatewayGeneration: string;
  subscriptionId: string;
  sequence: number;
  snapshot?: Record<string, unknown>;
  delta?: Record<string, unknown>;
};

export type ShellHostAdapter = ChatHostAdapter & {
  httpOrigin?(): string | null;
  request?<T>(method: string, params?: Record<string, unknown>): Promise<T>;
  command?<T>(method: string, params?: Record<string, unknown>): Promise<T>;
  authority?():
    | { hostId: string; principal: string; capabilities: SessionCapabilities }
    | undefined;
  subscribeShell(listener: (frame: ShellFrame) => void): Promise<void>;
  close(): void;
};

/** 跨 Thread 切换与客户端重启持久化的提交账本与草稿存储契约（具体存储后端由 app-shell 注入）。 */
export type ThreadPersistenceStore = {
  loadLedger(projectId: string, threadId: string): Promise<string | null> | string | null;
  saveLedger(projectId: string, threadId: string, ledgerJson: string): Promise<void> | void;
  loadDraft(
    projectId: string,
    threadId: string,
  ):
    | Promise<{ text: string; revision: number; attachments?: Attachment[] } | null>
    | { text: string; revision: number; attachments?: Attachment[] }
    | null;
  saveDraft(
    projectId: string,
    threadId: string,
    draft: { text: string; revision: number; attachments?: Attachment[] },
  ): Promise<void> | void;
};

export type Attachment = { type: "image" | "file"; name: string; url: string; mimeType: string };
export type Upload = Omit<Attachment, "url"> & { sizeBytes: number; chunks: string[] };
export type Model = { providerId: string; modelId: string };
export type Permission = "ask" | "autoReview" | "fullAccess";
export type Configuration = {
  revision: number;
  model?: Model;
  readOnly?: boolean;
  options?: { permissionPreset?: Permission };
};
export type Interaction = {
  requestId: string;
  turnId: string;
  status: string;
  kind: string;
  tool?: string;
  argumentsDigest?: string;
  questions?: { id: string; question: string }[];
};
export type Desktop = { configuration?: Configuration; interactions?: Interaction[] };
export type HistoryPage = {
  snapshotId?: string;
  turns: TimelineTurn[];
  nextCursor?: string | null;
  complete: boolean;
};
export type Target = { turnId: string; interactionId: string };
export type Review = Target & {
  argumentsDigest: string;
  reviewToken: string;
  body: { questions?: { id: string; question: string }[]; [key: string]: unknown };
};
export type SessionActions = {
  history(cursor: string): Promise<HistoryPage>;
  interrupt(expectedTurnId: string): Promise<void>;
  review(target: Target): Promise<Review>;
  respond(review: Review, answer: "allowOnce" | "deny" | Record<string, string>): Promise<void>;
  upload(file: Upload): Promise<Attachment>;
  models(): Promise<Model[]>;
  configure(
    expectedRevision: number,
    values: { model: Model } | { options: { permissionPreset: Permission } },
  ): Promise<void>;
};

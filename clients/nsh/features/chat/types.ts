/**
 * `features/chat` 的公共领域契约：
 * - `SessionCapabilities` 只描述界面“展示哪些操作及禁用原因”，绝不替代 Host 授权。
 * - `ChatHostAdapter` 由 `app-shell` 注入具体传输实现，Feature 自身零传输依赖。
 */
export type SessionCapabilities = {
  canSend: boolean;
  sendDisabledReason?: string;
  canLoadHistory: boolean;
  canCheckReceipt: boolean;
};

export type TimelineItem = {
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
  pendingUnknownCount: number;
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
  access: { kind: "live" } | { kind: "persisted"; snapshotId: string };
  snapshot: Record<string, unknown>;
};

export type SendTurnRequest = {
  requestId: string;
  projectId: string;
  threadId: string;
  text: string;
};

export type ReceiptCheckResult =
  | { outcome: "accepted"; turnId?: string }
  | { outcome: "rejected"; code: string; message: string; noMutation: boolean }
  | { outcome: "stillUnknown" };

export type ChatHostAdapter = {
  openThread(projectId: string, threadId: string): Promise<OpenSessionResult>;
  sendTurn(request: SendTurnRequest): Promise<{ turnId?: string }>;
  checkCommandReceipt(
    requestId: string,
    projectId: string,
    threadId: string,
  ): Promise<ReceiptCheckResult>;
  onSessionEvent(listener: (eventJson: string) => void): () => void;
};

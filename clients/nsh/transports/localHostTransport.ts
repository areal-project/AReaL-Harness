import type {
  ChatHostAdapter,
  OpenSessionResult,
  ReceiptCheckResult,
  SendTurnRequest,
} from "../features/chat/types";

type HostRpcEnvelope = {
  version: 1;
  id: string;
  method: string;
  params: Record<string, unknown>;
};

/**
 * 普通 Host WebSocket 协议客户端（Stage 0 Canary 边界）：
 * - 仅走标准 `{version, id, method, params}` 协议帧；
 * - 严禁调用 `frontend.subscribe` 或伪造 Electron 原生前端 `source`，避免与现有 Electron 壳发生 `COMMAND_CONFLICT`。
 */
export function createOrdinaryHostWsAdapter(config: {
  wsUrl: string;
  ticket: string;
}): ChatHostAdapter {
  let reqSeq = 0;
  let socket: WebSocket | null = null;
  const listeners = new Set<(eventJson: string) => void>();
  const pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (reason: unknown) => void }
  >();

  const ensureSocket = (): Promise<WebSocket> =>
    new Promise((resolve, reject) => {
      if (socket && socket.readyState === WebSocket.OPEN) {
        resolve(socket);
        return;
      }
      // 凭据通过首个认证帧或受控子协议传递，不把 ticket 拼进 URL 查询参数。
      const ws = new WebSocket(config.wsUrl);
      ws.onopen = () => {
        socket = ws;
        ws.send(
          JSON.stringify({
            version: 1,
            id: `auth-${++reqSeq}`,
            method: "hello",
            params: {
              ticket: config.ticket,
              clientKind: "nsh-experimental-protocol",
              capabilities: ["conversationTextAppendV1"],
            },
          }),
        );
        resolve(ws);
      };
      ws.onmessage = (event) => {
        const raw = typeof event.data === "string" ? event.data : "";
        if (!raw) return;
        try {
          const msg = JSON.parse(raw) as { id?: string; result?: unknown; error?: { message?: string }; event?: string };
          if (msg.id && pending.has(msg.id)) {
            const waiter = pending.get(msg.id)!;
            pending.delete(msg.id);
            if (msg.error) waiter.reject(new Error(msg.error.message ?? "HOST_RPC_ERROR"));
            else waiter.resolve(msg.result);
            return;
          }
          if (msg.event === "session.updated" || msg.event === "session.invalidated") {
            for (const listener of listeners) listener(raw);
          }
        } catch {
          // 忽略无法解析的非协议帧。
        }
      };
      ws.onerror = () => reject(new Error("host_websocket_error"));
      ws.onclose = () => {
        socket = null;
        for (const [, waiter] of pending) waiter.reject(new Error("transport_closed"));
        pending.clear();
      };
    });

  const rpc = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    const ws = await ensureSocket();
    const id = `nsh-${++reqSeq}`;
    const envelope: HostRpcEnvelope = { version: 1, id, method, params };
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: (v) => resolve(v as T), reject });
      ws.send(JSON.stringify(envelope));
    });
  };

  return {
    openThread(projectId, threadId) {
      return rpc<OpenSessionResult>("conversation.open", {
        projectId,
        threadId,
        view: "conversation",
      });
    },
    sendTurn(request: SendTurnRequest) {
      return rpc<{ turnId?: string }>("conversation.submit", {
        commandId: request.requestId,
        projectId: request.projectId,
        threadId: request.threadId,
        text: request.text,
      });
    },
    checkCommandReceipt(requestId, projectId, threadId) {
      return rpc<ReceiptCheckResult>("command.receipt", {
        commandId: requestId,
        projectId,
        threadId,
      });
    },
    onSessionEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

/** 离线演示与 headless `nsh test` 使用的确定性本地适配器，可精准注入流式增量与响应丢失。 */
export function createDeterministicTestAdapter(options?: {
  dropFirstSend?: boolean;
}): ChatHostAdapter & {
  emitEvent(event: Record<string, unknown>): void;
  sendCount(): number;
} {
  const listeners = new Set<(eventJson: string) => void>();
  let sends = 0;
  let droppedOnce = false;

  return {
    async openThread(projectId, threadId) {
      return {
        identity: {
          connectionId: "conn-stage0",
          gatewayGeneration: "gw-1",
          subscriptionId: "sub-stage0",
          projectId,
          serviceGeneration: "svc-1",
          threadId,
          sequence: 1,
        },
        access: { kind: "live" },
        snapshot: {
          thread: {
            id: threadId,
            updatedAt: 1,
            turns: [
              {
                id: "turn-0",
                status: "completed",
                items: [
                  { id: "item-0", type: "agentMessage", text: "Stage 0 Host history loaded" },
                ],
              },
            ],
          },
          history: { view: "own", complete: true },
        },
      };
    },
    async sendTurn() {
      sends += 1;
      if (options?.dropFirstSend && !droppedOnce) {
        droppedOnce = true;
        throw new Error("socket_eof_after_admission");
      }
      return { turnId: `turn-${sends}` };
    },
    async checkCommandReceipt() {
      return { outcome: "accepted", turnId: "turn-recovered" };
    },
    onSessionEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    emitEvent(event) {
      const payload = JSON.stringify(event);
      for (const listener of listeners) listener(payload);
    },
    sendCount() {
      return sends;
    },
  };
}

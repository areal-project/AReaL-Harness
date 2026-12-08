import { connect } from "websocket";
import type {
  OpenSessionResult,
  ReceiptCheckResult,
  ShellFrame,
  ShellHostAdapter,
} from "../features/chat/types";

export type LocalTicket = {
  origin: string;
  websocketUrl: string;
  hostId: string;
  generation: string;
  ticket: string;
};
type Socket = Pick<Awaited<ReturnType<typeof connect>>, "write" | "read" | "close">;
type OpenSocket = (...args: Parameters<typeof connect>) => Promise<Socket>;
type Fields = Record<string, unknown>;
type OpenResult = OpenSessionResult["identity"] & {
  snapshot: OpenSessionResult["snapshot"];
  access?: OpenSessionResult["access"];
};
type CommandResult = {
  commandId: string;
  method?: string;
  target?: { threadId?: string };
  admissionState: string;
  submissionUnknown: boolean;
  turnId?: string;
  error?: { code: string; message?: string };
};

function receipt(value: CommandResult, commandId: string, threadId: string): ReceiptCheckResult {
  if (
    value.commandId !== commandId ||
    value.method !== "session.send" ||
    value.target?.threadId !== threadId
  )
    return { outcome: "stillUnknown" };
  if (value.admissionState === "accepted") return { outcome: "accepted", turnId: value.turnId };
  if (value.admissionState === "rejected" && !value.submissionUnknown) {
    const code = value.error?.code ?? "REJECTED";
    return { outcome: "rejected", code, message: value.error?.message ?? code, noMutation: true };
  }
  return { outcome: "stillUnknown" };
}

/** 每个连接独立持有等待队列；重连只重新协商和订阅，不重放请求。 */
export function createOrdinaryHostWsAdapter(
  bootstrap: () => LocalTicket,
  openSocket: OpenSocket = connect,
): ShellHostAdapter {
  const listeners = new Set<(event: string) => void>();
  const disconnectListeners = new Set<() => void>();
  let shellListener: ((frame: ShellFrame) => void) | undefined;
  let current: ReturnType<typeof start> | undefined;
  let socket: Socket | undefined;
  let closed = false;
  let hostId: string | undefined;

  async function start() {
    const ticket = bootstrap();
    if (
      !/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(ticket.origin) ||
      ticket.websocketUrl !== `ws${ticket.origin.slice(4)}/host/socket` ||
      !ticket.hostId ||
      !ticket.generation ||
      !/^[a-f0-9]{64}$/.test(ticket.ticket) ||
      (hostId && ticket.hostId !== hostId)
    )
      throw Error("Invalid local Host ticket");
    const ws = await openSocket(ticket.websocketUrl, { headers: { Origin: ticket.origin } });
    if (closed) {
      await ws.close();
      throw Error("Host connection closed");
    }
    socket = ws;
    let sequence = 0;
    const pending = new Map<
      string,
      { resolve(value: unknown): void; reject(reason: Error): void }
    >();
    function rpc<T>(method: string, params: Fields, extra: Fields = {}): Promise<T> {
      const id = String(++sequence);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(Error(`Host timeout (${method})`));
        }, 30000);
        const done = () => {
          clearTimeout(timer);
          pending.delete(id);
        };
        pending.set(id, {
          resolve(value) {
            done();
            resolve(value as T);
          },
          reject(e) {
            done();
            reject(e);
          },
        });
        void ws.write(JSON.stringify({ version: 1, id, method, params, ...extra })).catch(() => {
          pending.get(id)?.reject(Error("Host write failed"));
        });
      });
    }
    async function receive() {
      try {
        for (;;) {
          const raw = await ws.read();
          if (typeof raw !== "string") break;
          const frame = JSON.parse(raw);
          if (frame.version !== 1) break;
          if (frame.id) {
            const waiter = pending.get(frame.id);
            if (frame.error)
              waiter?.reject(
                Object.assign(Error(frame.error.code), {
                  code: frame.error.code,
                  commandId: frame.error.commandId,
                  submissionUnknown: frame.error.submissionUnknown,
                }),
              );
            else waiter?.resolve(frame.result);
          } else if (frame.params?.event === frame.method) {
            const event = frame.params;
            if (frame.method === "shell.updated") shellListener?.(event);
            if (frame.method === "shell.invalidated") break;
            if (frame.method === "session.updated" || frame.method === "session.invalidated") {
              const { event: name, patch, view, error, ...identity } = event;
              const json = JSON.stringify({ event: name, patch, view, error, identity });
              for (const listener of listeners) listener(json);
            }
          }
        }
      } finally {
        for (const waiter of pending.values()) waiter.reject(Error("Host disconnected"));
        if (socket === ws) {
          current = undefined;
          socket = undefined;
          for (const notify of disconnectListeners) notify();
        }
        await ws.close().catch(() => {});
      }
    }
    void receive().catch(() => {});
    try {
      const capabilities = [
        "gui-read-v1",
        "gui-write-v1",
        "sessionOpenAutoV1",
        "conversationTextAppendV1",
      ];
      const hello = await rpc<{
        hostId: string;
        generation: string;
        gatewayGeneration: string;
        connectionId: string;
        methods: string[];
        negotiatedCapabilities: string[];
        writeMethods?: string[];
      }>("hello", {
        ticket: ticket.ticket,
        expectedGeneration: ticket.generation,
        protocolVersions: [1],
        capabilities,
      });
      if (
        hello.hostId !== ticket.hostId ||
        hello.generation !== ticket.generation ||
        hello.gatewayGeneration !== ticket.generation ||
        !hello.connectionId ||
        !["session.open", "shell.subscribe"].every(method => hello.methods.includes(method)) ||
        !["gui-read-v1", "sessionOpenAutoV1", "conversationTextAppendV1"].every((cap) =>
          hello.negotiatedCapabilities?.includes(cap),
        )
      )
        throw Error("Host grant or capabilities unavailable");
      hostId = hello.hostId;
      shellListener?.(await rpc<ShellFrame>("shell.subscribe", {}));
      const writable =
        hello.negotiatedCapabilities.includes("gui-write-v1") &&
        ["session.send", "command.read"].every((method) => hello.writeMethods?.includes(method));
      return { rpc, generation: hello.generation, connectionId: hello.connectionId, writable };
    } catch (error) {
      await ws.close().catch(() => {});
      throw error;
    }
  }
  function ready() {
    if (closed) throw Error("Host connection closed");
    if (!current) {
      const connecting = start();
      current = connecting;
      void connecting.catch(() => {
        if (current === connecting) current = undefined;
      });
    }
    return current;
  }
  return {
    async subscribeShell(listener) {
      shellListener = listener;
      await ready();
    },
    async openThread(projectId, threadId) {
      const { rpc, writable, generation, connectionId } = await ready();
      const { snapshot, access, ...identity } = await rpc<OpenResult>(
        "session.open",
        { threadId, view: "conversation", mode: "auto" },
        { context: { projectId } },
      );
      if (identity.connectionId !== connectionId || identity.gatewayGeneration !== generation ||
          identity.projectId !== projectId || identity.threadId !== threadId) throw Error("Foreign session snapshot");
      return { snapshot, writable, access: access ?? { kind: "live" }, identity };
    },
    async sendTurn({
      requestId,
      projectId,
      threadId,
      text,
      expectedConfigRevision,
      serviceGeneration,
      gatewayGeneration,
    }) {
      const { rpc, generation, writable } = await ready();
      if (
        !writable ||
        !Number.isSafeInteger(expectedConfigRevision) ||
        !serviceGeneration ||
        generation !== gatewayGeneration
      )
        return {
          outcome: "rejected",
          code: "RESYNC_REQUIRED",
          message: "Reopen the conversation",
          noMutation: true,
        };
      const context = { projectId, gatewayGeneration, serviceGeneration, grantRevision: 0 };
      try {
        return receipt(
          await rpc<CommandResult>(
            "session.send",
            { threadId, text, expectedConfigRevision },
            { commandId: requestId, context },
          ),
          requestId,
          threadId,
        );
      } catch (error) {
        const failure = error as { code?: string; submissionUnknown?: boolean; commandId?: string };
        if (failure.code && failure.commandId === requestId && failure.submissionUnknown === false)
          return {
            outcome: "rejected",
            code: failure.code,
            message: failure.code,
            noMutation: true,
          };
        throw error;
      }
    },
    async checkCommandReceipt(requestId, projectId, threadId) {
      const { rpc } = await ready();
      return receipt(
        await rpc<CommandResult>(
          "command.read",
          { commandId: requestId },
          { context: { projectId } },
        ),
        requestId,
        threadId,
      );
    },
    onDisconnect(listener) {
      disconnectListeners.add(listener);
      return () => {
        disconnectListeners.delete(listener);
      };
    },
    onSessionEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close() {
      closed = true;
      listeners.clear();
      disconnectListeners.clear();
      void socket?.close().catch(() => {});
    },
  };
}

/** 离线演示与 headless `nsh test` 使用的确定性本地适配器，可精准注入流式增量与响应丢失。 */
export function createDeterministicTestAdapter(options?: {
  dropFirstSend?: boolean;
}): ShellHostAdapter & {
  emitEvent(event: Record<string, unknown>): void;
  sendCount(): number;
} {
  const listeners = new Set<(eventJson: string) => void>();
  let sends = 0;
  let droppedOnce = false;

  return {
    async subscribeShell(listener) {
      listener({
        connectionId: "conn-demo",
        gatewayGeneration: "gw-1",
        subscriptionId: "shell",
        sequence: 0,
        snapshot: {
          projects: [
            {
              projectId: "proj-stage0",
              summaries: {
                items: [
                  { id: "thread-stage0" },
                  { id: "thread-stage0-alt", name: "Secondary Thread" },
                ],
              },
            },
          ],
          navigation: [],
        },
      });
    },
    close() {
      listeners.clear();
    },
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
      return { outcome: "accepted", turnId: `turn-${sends}` };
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

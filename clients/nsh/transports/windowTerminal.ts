import type {
  LocalWebTicketResult,
  NativeTerminalsSettleResult,
  LoopbackHelloResult,
} from "../../gui/packages/client/generated/host-protocol";
import type { connect } from "websocket";
import { hostRpcError, preDispatchError } from "./hostRpcError";

type Socket = Pick<Awaited<ReturnType<typeof connect>>, "write" | "read" | "close">;
type Fields = Record<string, unknown>;
type Parent = {
  hostId: string;
  generation: string;
  websocketUrl: string;
  current(): boolean;
  localCall<T>(method: string, params: Fields): Promise<T>;
};
export type TerminalWindow = ReturnType<typeof terminalWindow>;

// 一个终端面板独占一个窗口身份。断线后换票保留身份，只有查询可以重发。
export function terminalWindow(
  projectId: string,
  parent: Parent,
  openSocket: (...args: Parameters<typeof connect>) => Promise<Socket>,
) {
  const key = { projectId, clientInstanceId: crypto.randomUUID(), windowEpoch: 1 };
  const origin = "areal-nsh://app";
  let ws: Socket | undefined;
  let closed = false;
  let reserved = false;
  let queue = Promise.resolve();
  function serial<T>(f: () => Promise<T>) {
    const pending = queue.then(f);
    queue = pending.then(
      () => {},
      () => {},
    );
    return pending;
  }
  async function disconnect() {
    const active = ws;
    ws = undefined;
    await active?.close();
  }
  async function exchange<T>(
    socket: Socket,
    method: string,
    params: Fields,
    commandId?: string,
  ): Promise<T> {
    const id = crypto.randomUUID();
    await socket.write(JSON.stringify({ id, version: 1, method, params, commandId }));
    for (;;) {
      const raw = await socket.read();
      if (typeof raw !== "string" || !parent.current()) throw Error("Terminal disconnected");
      const frame = JSON.parse(raw);
      if (frame.version === 1 && frame.method && !frame.id) continue;
      if (frame.version !== 1 || frame.id !== id) throw Error("Foreign terminal receipt");
      if (frame.error) throw hostRpcError(method, frame.error);
      return frame.result;
    }
  }
  async function bind() {
    if (ws) return ws;
    const t = await parent.localCall<LocalWebTicketResult>("web.ticket", key);
    reserved = true;
    if (
      !parent.current() ||
      t.hostId !== parent.hostId ||
      t.generation !== parent.generation ||
      t.websocketUrl !== parent.websocketUrl ||
      t.origin !== origin ||
      !t.ticket
    )
      throw preDispatchError("Foreign window ticket");
    ws = await openSocket(t.websocketUrl, { headers: { Origin: origin } });
    const hello = await exchange<LoopbackHelloResult>(ws, "hello", {
      ticket: t.ticket,
      expectedGeneration: parent.generation,
      protocolVersions: [1],
      capabilities: ["gui-read-v1", "gui-write-v1"],
    });
    if (
      hello.hostId !== parent.hostId ||
      hello.generation !== parent.generation ||
      !hello.scopes.includes("manage") ||
      !hello.writeMethods?.includes("manage.command")
    )
      throw preDispatchError("Terminal access denied");
    return ws;
  }
  function check(params: Fields) {
    if (
      closed ||
      !parent.current() ||
      params.projectId !== projectId ||
      params.guiOwned !== true ||
      "sourceId" in params
    )
      throw preDispatchError("Invalid terminal owner");
  }
  async function read<T>(params: Fields): Promise<T> {
    check(params);
    try {
      return await exchange<T>(await bind(), "manage.read", params);
    } catch (error) {
      if ((error as { rpcError?: boolean }).rpcError) throw error;
      await disconnect();
      check(params);
      return exchange<T>(await bind(), "manage.read", params);
    }
  }
  return {
    reconnect: () =>
      serial(async () => {
        if (closed) throw Error("Closed terminal");
        await disconnect();
        await bind();
      }),
    read: <T = Fields>(params: Fields) => serial(() => read<T>(params)),
    write: (params: Fields) =>
      serial(async () => {
        check(params);
        const commandId = params.requestId;
        if (typeof commandId !== "string" || !commandId)
          throw preDispatchError("Missing terminal request ID");
        const socket = await bind();
        try {
          const result = await exchange<{
            commandId: string;
            receipt: Fields;
            admissionState: string;
            submissionUnknown: boolean;
          }>(socket, "manage.command", params, commandId);
          if (
            result.commandId !== commandId ||
            result.admissionState !== "accepted" ||
            result.submissionUnknown !== false ||
            !result.receipt
          )
            throw Error("Unknown terminal submission");
          return result.receipt;
        } catch (error) {
          if ((error as { rpcError?: boolean }).rpcError) throw error;
          await disconnect();
          if (params.operation === "processStart") {
            const proof = await read<{ confirmed: boolean; result?: Fields }>({
              projectId,
              threadId: params.threadId,
              requestId: commandId,
              guiOwned: true,
              operation: "processSubmission",
            });
            if (proof.confirmed && proof.result?.id) return proof.result;
          }
          throw error;
        }
      }),
    settle: () =>
      serial(async () => {
        if (closed) throw preDispatchError("Window already settled");
        closed = true;
        try {
          if (!reserved) return;
          const proof = await parent.localCall<NativeTerminalsSettleResult>(
            "terminals.settle",
            key,
          );
          if (
            proof.clientInstanceId !== key.clientInstanceId ||
            proof.windowEpoch !== key.windowEpoch ||
            !proof.cleanupConfirmed
          )
            throw Error("Terminal cleanup unconfirmed");
          return proof;
        } finally {
          await disconnect();
        }
      }),
  };
}

import type {
  LocalWebTicketResult,
  NativeTerminalsSettleResult,
  LoopbackHelloResult,
} from "../../client-ts/generated/host-protocol";
import type { connect } from "websocket";
import { hostRpcError, preDispatchError, settledReceiptError } from "../shared/hostRpcError";

type Socket = Pick<Awaited<ReturnType<typeof connect>>, "write" | "read" | "close">;
type Fields = Record<string, unknown>;
type Parent = {
  hostId: string;
  generation: string;
  websocketUrl: string;
  current(): boolean;
  localCall<T>(method: string, params: Fields): Promise<T>;
};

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
  let settled: NativeTerminalsSettleResult | undefined;
  let abortExchange: (() => void) | undefined;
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
  function disconnect() {
    abortExchange?.();
    const active = ws;
    ws = undefined;
    void active?.close().catch(() => {});
  }
  async function exchange<T>(
    socket: Socket,
    method: string,
    params: Fields,
    commandId?: string,
  ): Promise<T> {
    const id = crypto.randomUUID();
    if (closed) throw preDispatchError("Closed terminal");
    // 单次请求共用期限，事件帧不能无限推迟回执。退出无需等底层 read 响应 close。
    const aborted = new Promise<never>((_, reject) => {
      abortExchange = () => reject(Error("Terminal disconnected"));
    });
    // 为 Host 的 20 秒项目启动期限留出回执传输时间。
    const timer = setTimeout(() => abortExchange?.(), 25_000);
    try {
      await Promise.race([
        socket.write(JSON.stringify({ id, version: 1, method, params, commandId })),
        aborted,
      ]);
      for (;;) {
        const raw = await Promise.race([socket.read(), aborted]);
        if (closed || typeof raw !== "string" || !parent.current()) throw Error("Terminal disconnected");
        const frame = JSON.parse(raw);
        if (frame.version === 1 && frame.method && !frame.id) continue;
        if (frame.version !== 1 || frame.id !== id) throw Error("Foreign terminal receipt");
        if (frame.error) throw hostRpcError(method, frame.error);
        return frame.result;
      }
    } finally {
      clearTimeout(timer);
      abortExchange = undefined;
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
    if (closed) throw preDispatchError("Closed terminal");
    const candidate = await openSocket(t.websocketUrl, { headers: { Origin: origin } });
    try {
      const hello = await exchange<LoopbackHelloResult>(candidate, "hello", {
        ticket: t.ticket,
        expectedGeneration: parent.generation,
        protocolVersions: [1],
        capabilities: ["gui-read-v1", "gui-write-v1"],
      });
      if (
        closed || !parent.current() ||
        hello.hostId !== parent.hostId ||
        hello.generation !== parent.generation ||
        !hello.scopes.includes("manage") ||
        !hello.writeMethods?.includes("manage.command")
      )
        throw preDispatchError("Terminal access denied");
      ws = candidate;
      return ws;
    } catch (error) {
      void candidate.close().catch(() => {});
      throw error;
    }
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
  async function read<T>(params: Fields, retry = true): Promise<T> {
    check(params);
    try {
      return await exchange<T>(await bind(), "manage.read", params);
    } catch (error) {
      if ((error as { rpcError?: boolean }).rpcError) throw error;
      disconnect();
      if (!retry || closed) throw error;
      return read<T>(params, false);
    }
  }
  return {
    reconnect: () =>
      serial(async () => {
        if (closed) throw Error("Closed terminal");
        disconnect();
        await bind();
      }),
    read: <T = Fields>(params: Fields) => serial(() => read<T>(params)),
    write: (params: Fields) =>
      serial(async () => {
        check(params);
        const commandId = params.requestId;
        if (typeof commandId !== "string" || !commandId)
          throw preDispatchError("Missing terminal request ID");
        // 拿票和握手均早于 manage.command，失败时没有可查询的启动回执。
        const socket = await bind().catch(error => {
          if (error?.notDispatched === true) throw error;
          throw preDispatchError("Terminal connection unavailable");
        });
        try {
          const result = await exchange<{
            commandId: string;
            receipt: Fields;
            admissionState: string;
            submissionUnknown: boolean;
            code?: string;
            reason?: string;
            message?: string;
          }>(socket, "manage.command", params, commandId);
          if (
            result.commandId === commandId &&
            result.admissionState === "rejected" &&
            result.submissionUnknown === false
          ) {
            throw hostRpcError("manage.command", result);
          }
          if (
            result.commandId !== commandId ||
            result.admissionState !== "accepted" ||
            result.submissionUnknown !== false ||
            !result.receipt
          )
            throw Error("Unknown terminal submission");
          return result.receipt;
        } catch (error) {
          // 窗口通道仅凭显式 false 释放启动锁，不能把已拒绝的请求误作断线。
          if (params.operation === "processStart" && error instanceof Error && "rpcError" in error) {
            if ("commandId" in error && error.commandId !== undefined && error.commandId !== commandId)
              throw Object.assign(error, { submissionUnknown: true });
            if (settledReceiptError(error, commandId)) throw Object.assign(error, { submissionUnknown: false });
          }
          if ((error as { rpcError?: boolean }).rpcError) throw error;
          disconnect();
          if (!closed && params.operation === "processStart") {
            const proof = await read<{
              confirmed: boolean;
              admissionState?: string;
              rejected?: boolean;
              error?: Fields | string | null;
              result?: Fields | null;
            }>({
              projectId,
              threadId: params.threadId,
              requestId: commandId,
              guiOwned: true,
              operation: "processSubmission",
            });
            if (proof.confirmed && proof.result?.id) return proof.result;
            const confirmedRejected =
              proof.confirmed &&
              proof.result?.closed !== false &&
              (proof.admissionState === "rejected" ||
                proof.rejected === true ||
                (proof.error !== undefined && proof.error !== null) ||
                proof.result === null);
            if (confirmedRejected) {
              const errorCode =
                typeof proof.error === "object" && proof.error && typeof proof.error.code === "string"
                  ? proof.error.code
                  : "COMMAND_FAILED";
              throw hostRpcError("manage.command", {
                code: errorCode,
                commandId,
                submissionUnknown: false,
              });
            }
          }
          throw error;
        }
      }),
    async settle() {
      // Stop all socket traffic permanently. Only parent-side settlement may be retried.
      if (!closed) {
        closed = true;
        disconnect();
      }
      return serial(async () => {
        if (settled || !reserved) return settled;
        if (!parent.current()) throw preDispatchError("Terminal disconnected");
        const proof = await parent.localCall<NativeTerminalsSettleResult>(
          "terminals.settle",
          key,
        );
        if (
          proof.clientInstanceId !== key.clientInstanceId ||
          proof.windowEpoch !== key.windowEpoch ||
          proof.cleanupConfirmed !== true
        )
          throw Error("Terminal cleanup unconfirmed");
        settled = proof;
        return proof;
      });
    },
  };
}

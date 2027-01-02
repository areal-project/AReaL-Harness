import type { ShellHostAdapter } from "../chat/types";
import { isNotDispatchedError, settledReceiptError } from "../../shared/hostRpcError";
import { registerAppTerminalDrain } from "../../shared/terminalDrain";
import { settledStartRejectionCode } from "./session";

// UI 的字节水位与 Core 的不透明游标分开保存。一次面板只允许启动一次。
export function windowChannel(
  host: ShellHostAdapter,
  alias?: { projectId: string; sourceId: string },
  onError: (error: unknown) => void = console.error,
) {
  const connection = host.connectionIdentity?.()?.connectionId;
  if (!connection || !host.workbenchRead || !host.workbenchWrite)
    throw Error("Terminal unavailable");
  const current = () => connection === host.connectionIdentity?.()?.connectionId;
  let window: ReturnType<NonNullable<ShellHostAdapter["openTerminalWindow"]>> | undefined;
  const read = <T = Record<string, unknown>>(
    _method: "manage.read",
    params: Record<string, unknown>,
  ) => (window ? window.read<T>(params) : host.workbenchRead!<T>(_method, params));
  const write = async (
    _method: "manage.command",
    params: Record<string, unknown>,
    options: { commandId: string; expectedConnectionId: string },
  ) =>
    window
      ? { receipt: await window.write(params) }
      : host.workbenchWrite!(_method, params, options);
  let closed = false;
  let started = false;
  let historyOnly = false;
  let settled = false;
  let draining: Promise<void> | undefined;
  let id: string | undefined;
  let after: string | undefined;
  let seq = 0;
  let byteCursor = 0;
  let scope: Record<string, unknown> | undefined;
  let unregisterDrain: (() => void) | null = null;
  const terminate = async () => {
    unregisterDrain?.();
    unregisterDrain = null;
    if (!id || !scope || !current()) throw Error("Terminal disconnected");
    const process = id;
    id = undefined;
    const commandId = crypto.randomUUID();
    const result = await write(
      "manage.command",
      {
        ...scope,
        operation: "processTerminate",
        id: process,
        requestId: commandId,
      },
      { commandId, expectedConnectionId: connection },
    );
    return result.receipt;
  };
  const settle = async () => {
    const proof = await window?.settle();
    if (proof && proof.cleanupConfirmed !== true) throw Error("Terminal cleanup unconfirmed");
    settled = true;
  };
  const drain = async () => {
    closed = true;
    unregisterDrain?.();
    unregisterDrain = null;
    try {
      if (id) await terminate();
    } finally {
      await settle();
    }
  };
  const close = () => draining ??= drain();
  unregisterDrain = registerAppTerminalDrain(close);
  return {
    async close() {
      try {
        await close();
      } catch (error) {
        if (!started || !window || settled) return onError(error);
        // The parent may have been replaced, or the last settle reply lost after sealing.
        // Neither permits replay. Only closed history can release the request lock.
        return async () => {
          if (!current()) return;
          try {
            await settle();
          } catch (failure) {
            const code = (failure as { code?: string })?.code ??
              (failure instanceof Error ? failure.message : failure);
            if (!current() || isNotDispatchedError(failure) || code === "FORBIDDEN" || code === "RESYNC_REQUIRED")
              return;
            throw failure;
          }
        };
      }
    },
    async call(op: string, raw: string): Promise<string> {
      if (closed || !current()) throw Error("Terminal disconnected");
      const p = JSON.parse(raw);
      if (historyOnly && op !== "processSubmission") throw Error("Read-only terminal history");
      if (host.authority?.()?.nativeDesktop && !window) {
        if (!host.openTerminalWindow) throw Error("Missing terminal window");
        historyOnly = op === "processSubmission";
        window = host.openTerminalWindow(p.projectId);
      }
      const target = {
        projectId: p.projectId,
        ...(!window && alias),
        threadId: p.threadId,
        guiOwned: true,
      };
      if (op === "processSubmission") {
        const proof = await read("manage.read", {
          ...target,
          operation: op,
          requestId: p.requestId,
        });
        if (!current()) throw Error("Terminal disconnected");
        return JSON.stringify(proof);
      }
      if (op === "processStart") {
        if (started) throw Error("Already started");
        started = true;
        scope = target;
        try {
          const result = await write(
            "manage.command",
            {
              ...scope,
              operation: op,
              requestId: p.requestId,
              terminal: true,
              tty: true,
            },
            { commandId: p.requestId, expectedConnectionId: connection },
          );
          if (typeof result.receipt?.id !== "string" || !result.receipt.id)
            throw Error("Missing receipt");
          id = result.receipt.id;
          if (closed) {
            // 原生窗口通过 settle 回收。共享连接仍在使用时，只终止迟到回执中的进程。
            if (!window && current()) await terminate().catch(onError);
            throw Error("Terminal closed during start");
          }
          return JSON.stringify({ leaseId: id, streamGeneration: connection });
        } catch (err) {
          const failure = err as {
            notDispatched?: boolean;
            submissionUnknown?: boolean;
            method?: string;
            commandId?: string;
            code?: string;
            reason?: string;
          };
          if (failure.notDispatched) return JSON.stringify({ startRejected: "NOT_SENT" });
          const fromStartCommand =
            failure.method === undefined || failure.method === "manage.command";
          const matchingCommand =
            failure.commandId === undefined || failure.commandId === p.requestId;
          const definiteRejection =
            fromStartCommand &&
            matchingCommand &&
            ((failure.submissionUnknown === false && failure.code !== "SUBMISSION_UNKNOWN") ||
              settledReceiptError(err, p.requestId));
          if (definiteRejection && failure.code === "COMMAND_FAILED" &&
              failure.reason === "connectionProcessesDisabled") {
            return JSON.stringify({
              startRejected: failure.code, code: failure.code, stage: "processStart",
              hostSubcode: "CONNECTION_PROCESSES_DISABLED", enteredPossibleDispatchZone: true,
            });
          }
          if (definiteRejection)
            return JSON.stringify({ startRejected: settledStartRejectionCode(failure.code) });
          throw err;
        }
      }
      if (!scope || !id || p.leaseId !== id || p.streamGeneration !== connection)
        throw Error("Invalid terminal");
      if (op === "processTerminate") return JSON.stringify(await terminate());
      if (op === "processSubscribe") return JSON.stringify({ accepted: false });
      if (op === "processRead") {
        if (p.seq !== seq || p.byteCursor !== byteCursor) throw Error("Invalid terminal cursor");
        const page = await read<{
          chunks: { dataBase64: string }[];
          nextCursor: string;
          gap: boolean;
          truncated: boolean;
          closed: boolean;
        }>("manage.read", {
          ...scope,
          operation: "processOutput",
          id,
          after,
          maxBytes: 32768,
          waitMs: 500,
        });
        if (closed || !current() || !id) throw Error("Terminal disconnected");
        const bytes = page.chunks.map((chunk) => atob(chunk.dataBase64)).join("");
        after = page.nextCursor;
        byteCursor += bytes.length;
        let exitCode: number | null = null;
        if (page.closed) {
          const info = await read<{ runtime?: { exitCode?: number } }>("manage.read", {
            ...scope,
            operation: "process",
            id,
          });
          exitCode = info?.runtime?.exitCode ?? null;
        }
        return JSON.stringify({
          seq: ++seq,
          streamGeneration: connection,
          byteCursor,
          dataBase64: btoa(bytes),
          gap: page.gap,
          truncated: page.truncated,
          closed: page.closed,
          exitCode,
        });
      }
      if (op !== "processResize" && op !== "processWrite")
        throw Error("Unknown terminal operation");
      const input =
        op === "processResize" ? { cols: p.cols, rows: p.rows } : { dataBase64: p.dataBase64 };
      const commandId = crypto.randomUUID();
      const result = await write(
        "manage.command",
        {
          ...scope,
          operation: op,
          id,
          ...input,
          requestId: commandId,
        },
        { commandId, expectedConnectionId: connection },
      );
      return JSON.stringify(result.receipt);
    },
  };
}

import { UiMessageError } from "../i18n/uiMessage.js";
import type { ITheme, IWindowsPty } from "@xterm/xterm";
import { currentErrorText, currentTranslate } from "../errors/currentErrorText.js";
import { rawText } from "../errors/errorCopy.js";
import type { Action, CommandParams } from "../services.js";
type TerminalPresentation = {
  fontFamily?: string;
  fontSize?: number;
  theme?: ITheme;
  fontFamilySource?: "custom" | "system" | "fallback";
  windowsPty?: IWindowsPty;
};
interface Disposable {
  dispose(): void;
}
export const terminalAttemptKey = (owner: string, clientId: string) =>
  `areal-gui:terminal-create:${owner}:${clientId}`;

export interface TerminalServices {
  terminalService: {
    create(params: {
      cols: number;
      rows: number;
      cwd?: string;
      lifetime?: "turn" | "thread";
      clientId?: string;
    }): Promise<{ id: string; shell: string } & TerminalPresentation>;
    hasPartialOutput(id: string): boolean;
    recover(clientId: string): Promise<boolean>;
    hasAttempt(clientId: string): boolean;
    creationFailure(clientId: string): { message: string; unknown: boolean } | undefined;
    forget(clientId: string): void;
    resize(params: { id: string; cols: number; rows: number }): Promise<unknown>;
    write(params: { id: string; data: string }): Promise<unknown>;
    dispose(params: { id: string }): Promise<unknown>;
    onDynamicData(id: string): (fn: (data: string) => void) => Disposable;
    onDynamicExit(id: string): (fn: (code: number | null) => void) => Disposable;
  };
}
const encode = (data: string) =>
  btoa(Array.from(new TextEncoder().encode(data), (b) => String.fromCharCode(b)).join(""));
export function createTerminalServices(
  action: Action,
  projectId: string,
  threadId: string,
  onError: (message: string) => void,
  storage?: Pick<Storage, "getItem" | "setItem" | "removeItem">,
): TerminalServices {
  type Process = {
    after?: string;
    closed: boolean;
    data: Set<(text: string) => void>;
    exit: Set<(code: number | null) => void>;
    chain: Promise<unknown>;
    buffer: string;
    timer?: ReturnType<typeof setTimeout>;
    decoder: TextDecoder;
    failed?: Error;
    controls: number;
    lastCols?: number;
    lastRows?: number;
    cleanupDone?: boolean;
    partialOutput?: boolean;
  };
  const processes = new Map<string, Process>();
  // A tab generation owns one create attempt. Unknown attempts are retained;
  // only an explicit receipt lookup can reconnect them, never another start.
  type Attempt = {
    requestId: string;
    state: "pending" | "confirmed" | "rejected";
    inFlight?: boolean;
    message?: string;
    result?: {
      id: string;
      shell: string;
      closed?: boolean;
      controls?: number;
    } & TerminalPresentation;
  };
  const creations = new Map<string, Attempt>();
  const attemptKey = (clientId: string) => terminalAttemptKey(`${projectId}:${threadId}`, clientId);
  const saveAttempt = (clientId: string, attempt: Attempt) => {
    // Only the request identity and UI acknowledgement are durable here.
    // Process identity/liveness and consumed controls are re-read from Core.
    storage?.setItem(
      attemptKey(clientId),
      JSON.stringify({
        requestId: attempt.requestId,
        state: attempt.state,
      }),
    );
    creations.set(clientId, attempt);
  };
  const unknown = (error: Error, requestId?: string) =>
    Object.assign(error, { submissionUnknown: true, requestId });
  const readAttempt = (clientId: string): Attempt | undefined => {
    if (creations.has(clientId)) return creations.get(clientId);
    try {
      const raw = storage?.getItem(attemptKey(clientId));
      if (!raw) return;
      const value = JSON.parse(raw);
      if (
        !value ||
        typeof value.requestId !== "string" ||
        !/^[0-9a-f-]{36}$/.test(value.requestId) ||
        !["pending", "confirmed", "rejected"].includes(value.state)
      )
        throw new Error("invalid terminal record");
      const attempt: Attempt = {
        requestId: value.requestId,
        state: value.state,
      };
      creations.set(clientId, attempt);
      return attempt;
    } catch {
      throw unknown(new UiMessageError({ id: "errors.terminalRecord" }));
    }
  };
  let mutations: Promise<unknown> = Promise.resolve();
  const api = <P extends CommandParams<"manage">>(params: P) => {
    const request = () => action("manage", { ...params, guiOwned: true });
    // 读取与交互式 TTY 流控制各自已有独立顺序保证，不与其他终端创建/关闭串行。
    if (
      params.operation === "processOutput" ||
      params.operation === "process" ||
      params.operation === "processWrite" ||
      params.operation === "processResize"
    )
      return request();
    const result = mutations.then(request);
    mutations = result.catch(() => {});
    return result;
  };
  const recover = async (clientId: string) => {
    const attempt = readAttempt(clientId);
    if (!attempt) throw new UiMessageError({ id: "errors.terminalNoIdentity" });
    const receipt = await api({
      projectId,
      threadId,
      operation: "processSubmission",
      requestId: attempt.requestId,
      guiOwned: true,
    });
    if (!receipt.confirmed) return false;
    saveAttempt(clientId, { ...attempt, state: "confirmed", result: receipt.result });
    return true;
  };
  const fail = (p: Process, error: unknown) => {
    p.failed = error instanceof Error ? error : new Error(rawText(error));
    onError(currentErrorText(p.failed));
  };
  const publishExit = async (id: string, p: Process) => {
    // Output closure is not an exit code. Ask Core for the actual outcome;
    // unavailable/old handles must never be presented as successful exit 0.
    let code: number | null = null;
    try {
      const result = await api({ projectId, threadId, operation: "process", id });
      code = result.runtime?.exitCode ?? null;
    } catch (error) {
      onError(currentErrorText(error));
    }
    p.exit.forEach((fn) => fn(code));
  };
  // Core 对交互式 TTY 的 write/resize 不再受 256 条非交互日志上限限制，仍留出 Runtime 4096 操作余量。
  const control = (
    id: string,
    p: Process,
    values: Extract<CommandParams<"manage">, { operation: "processWrite" | "processResize" }>,
  ) => {
    p.chain = p.chain
      .then(async () => {
        if (p.failed || p.closed) return;
        if (p.controls >= 3500) {
          p.closed = true;
          clearTimeout(p.timer);
          p.buffer = "";
          try {
            await api({ projectId, threadId, operation: "processTerminate", id });
            p.cleanupDone = true;
          } catch (error) {
            fail(p, error);
            return;
          }
          const message = "当前 Core 终端控制次数已接近上限，终端已关闭。请点击重开终端继续。";
          p.data.forEach((fn) => fn("\r\n[" + message + "]\r\n"));
          await publishExit(id, p);
          onError(message);
          return;
        }
        p.controls++;
        await api(values);
      })
      .catch((error) => fail(p, error));
    return p.chain;
  };
  const flush = (id: string, p: Process) => {
    clearTimeout(p.timer);
    p.timer = undefined;
    if (!p.buffer || p.failed || p.closed) return p.chain;
    const data = p.buffer;
    p.buffer = "";
    return control(id, p, {
      projectId,
      threadId,
      id,
      operation: "processWrite",
      dataBase64: encode(data),
    });
  };
  const poll = async (id: string, p: Process) => {
    while (!p.closed) {
      try {
        const result = await api({
          projectId,
          threadId,
          operation: "processOutput",
          id,
          after: p.after,
          maxBytes: 65536,
          waitMs: 1000,
        });
        if (p.closed) return;
        if ((result.gap || result.truncated) && !p.partialOutput) {
          p.partialOutput = true;
          p.data.forEach((fn) => fn("\r\n[终端输出存在缺口或截断]\r\n"));
        }
        for (const chunk of result.chunks ?? []) {
          const text = p.decoder.decode(
            Uint8Array.from(atob(chunk.dataBase64), (c) => c.charCodeAt(0)),
            { stream: true },
          );
          p.data.forEach((fn) => fn(text));
        }
        p.after = result.nextCursor ?? p.after;
        if (result.closed) {
          p.closed = true;
          p.data.forEach((fn) => fn(p.decoder.decode()));
          await publishExit(id, p);
          return;
        }
        if (!result.chunks?.length) await new Promise((r) => setTimeout(r, 100));
      } catch (e) {
        fail(p, e);
        p.closed = true;
        return;
      }
    }
  };
  return {
    terminalService: {
      async create({ cols, rows, lifetime = "thread", clientId = crypto.randomUUID() }) {
        let previous = readAttempt(clientId);
        if (previous?.state === "rejected")
          throw new UiMessageError({ id: "errors.terminalRejected" });
        if (previous?.state === "pending")
          throw unknown(new UiMessageError({ id: "errors.terminalPending" }), previous.requestId);
        if (previous && !previous.result) {
          const requestId = previous.requestId;
          try {
            if (!(await recover(clientId)))
              throw new UiMessageError({ id: "errors.terminalNotFound" });
            previous = readAttempt(clientId);
          } catch (error) {
            throw unknown(
              error instanceof UiMessageError ? error : new Error(currentErrorText(error)),
              requestId,
            );
          }
        }
        const attempt: Attempt = previous ?? { requestId: crypto.randomUUID(), state: "pending" };
        // Persist before dispatch. A reload between dispatch and reply
        // must never turn an uncertain creation into a fresh request.
        if (!previous) {
          attempt.inFlight = true;
          saveAttempt(clientId, attempt);
        }
        let result;
        try {
          result =
            attempt.result ??
            (await api({
              projectId,
              threadId,
              operation: "processStart",
              requestId: attempt.requestId,
              terminal: true,
              lifetime,
              guiOwned: true,
              tty: true,
              cols,
              rows,
            }));
        } catch (error) {
          attempt.inFlight = false;
          if (!(error as { submissionUnknown?: boolean }).submissionUnknown)
            saveAttempt(clientId, {
              ...attempt,
              state: "rejected",
              message: currentErrorText(error),
            });
          throw error;
        }
        try {
          saveAttempt(clientId, { ...attempt, state: "confirmed", inFlight: false, result });
        } catch {
          throw unknown(new UiMessageError({ id: "errors.terminalSave" }), attempt.requestId);
        }
        const p: Process = {
          closed: "closed" in result && result.closed === true,
          cleanupDone: "closed" in result && result.closed === true,
          data: new Set(),
          exit: new Set(),
          chain: Promise.resolve(),
          controls: "controls" in result ? (result.controls ?? 0) : 0,
          lastCols: cols,
          lastRows: rows,
          buffer: "",
          decoder: new TextDecoder(),
        };
        processes.set(result.id, p);
        setTimeout(() => {
          if (p.closed) void publishExit(result.id, p);
          else void poll(result.id, p);
        }, 0);
        return {
          id: result.id,
          shell: result.shell,
          fontFamily: result.fontFamily,
          fontSize: result.fontSize,
          theme: result.theme,
          fontFamilySource: result.fontFamilySource,
        };
      },
      hasPartialOutput: (id) => processes.get(id)?.partialOutput === true,
      recover,
      hasAttempt(clientId) {
        return creations.has(clientId) || storage?.getItem(attemptKey(clientId)) != null;
      },
      creationFailure(clientId) {
        try {
          const attempt = readAttempt(clientId);
          if (attempt?.state === "pending" && !attempt.inFlight)
            return { message: currentTranslate("errors.terminalPending"), unknown: true };
          if (attempt?.state === "rejected")
            return {
              message: attempt.message || currentTranslate("errors.terminalRejected"),
              unknown: false,
            };
        } catch (error) {
          return { message: currentErrorText(error), unknown: true };
        }
      },
      forget(clientId) {
        storage?.removeItem(attemptKey(clientId));
        creations.delete(clientId);
      },
      async resize({ id, cols, rows }) {
        const p = processes.get(id);
        if (!p || (p.lastCols === cols && p.lastRows === rows)) return;
        p.lastCols = cols;
        p.lastRows = rows;
        return control(id, p, { projectId, threadId, id, operation: "processResize", cols, rows });
      },
      async write({ id, data }) {
        const p = processes.get(id);
        if (!p || p.closed || p.failed) return;
        p.buffer += data;
        if (!p.timer) p.timer = setTimeout(() => void flush(id, p), 35);
      },
      async dispose({ id }) {
        const p = processes.get(id);
        if (!p) return;
        clearTimeout(p.timer);
        p.closed = true;
        await p.chain;
        if (p.cleanupDone) {
          processes.delete(id);
          return;
        }
        try {
          const result = await api({ projectId, threadId, operation: "processTerminate", id });
          processes.delete(id);
          return result;
        } catch (e) {
          onError(currentErrorText(e));
          throw e;
        }
      },
      onDynamicData: (id) => (fn) => {
        const p = processes.get(id);
        p?.data.add(fn);
        return {
          dispose: () => {
            p?.data.delete(fn);
          },
        };
      },
      onDynamicExit: (id) => (fn) => {
        const p = processes.get(id);
        p?.exit.add(fn);
        return {
          dispose: () => {
            p?.exit.delete(fn);
          },
        };
      },
    },
  };
}

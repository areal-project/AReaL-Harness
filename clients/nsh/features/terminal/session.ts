import { settledReceiptError } from "../../shared/hostRpcError";

type Target = { projectId: string; threadId: string };
type Request = Target & { requestId: string };
type RetrySettlement = () => Promise<void>;
export type Channel = {
  call(operation: string, params: string): Promise<string>;
  close(): void | Promise<void | RetrySettlement>;
};

// A pane can unmount while its original parent is still settling the window.
// Keep only the settlement capability, never a socket for resuming input or start.
const terminalOwners = new Map<string, { requestId: string; retry?: RetrySettlement }>();
type Store = {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
  removeItem(key: string): Promise<void>;
};
type Lease = { leaseId: string; streamGeneration: string };
type Cursor = { seq: number; byteCursor: number };
type Page = Cursor & {
  streamGeneration: string;
  dataBase64: string;
  gap: boolean;
  truncated: boolean;
  closed: boolean;
  exitCode: number | null;
};
type Input = { dataBase64: string } | { cols: number; rows: number };

export class Output {
  private decoder = new TextDecoder("utf-8");
  private truncated = false;
  private afterGap = false;
  cursor: Cursor = { seq: 0, byteCursor: 0 };
  constructor(
    private generation: string,
    private write: (s: string) => void,
  ) {}
  accept(page: Page) {
    const bytes = Uint8Array.from(atob(page.dataBase64), (c) => c.charCodeAt(0));
    if (
      page.streamGeneration !== this.generation ||
      page.seq !== this.cursor.seq + 1 ||
      bytes.length > 44 * 1024 ||
      !Number.isSafeInteger(page.byteCursor) ||
      page.byteCursor < this.cursor.byteCursor + bytes.length ||
      (page.gap !== true && page.byteCursor !== this.cursor.byteCursor + bytes.length)
    )
      throw Error("Invalid terminal cursor");
    if (page.gap) {
      this.write("\r\n[Output gap]\r\n");
      this.decoder = new TextDecoder("utf-8");
      this.afterGap = true;
    }
    if (page.truncated && !this.truncated) this.write("\r\n[Output truncated]\r\n");
    this.truncated = page.truncated;
    // 缺口可能截断了一个码点。跳过孤立的续字节，水位仍涵盖整页。
    let begin = 0;
    if (this.afterGap) {
      while (begin < bytes.length && (bytes[begin] & 0xc0) === 0x80) begin++;
      this.afterGap = begin === bytes.length;
    }
    this.write(this.decoder.decode(bytes.subarray(begin), { stream: true }));
    this.cursor = { seq: page.seq, byteCursor: page.byteCursor };
    if (page.closed) this.flush();
  }
  private flushed = false;
  flush() {
    if (this.flushed) return;
    this.flushed = true;
    this.write(this.decoder.decode());
  }
}

export class InputQueue {
  private tail = Promise.resolve();
  private timer?: ReturnType<typeof setTimeout>;
  private size?: { cols: number; rows: number };
  private stopped = false;
  private writeFenced = false;
  private writeEpoch = 0;
  constructor(
    private send: (value: Input) => Promise<void>,
    private failed: (error: unknown, value: Input) => void,
    private succeeded?: (value: Input) => void,
  ) {}
  get isWriteFenced() {
    return this.writeFenced;
  }
  private enqueue(value: Input) {
    const isWrite = "dataBase64" in value;
    const epoch = this.writeEpoch;
    this.tail = this.tail
      .then(async () => {
        if (this.stopped) return;
        if (isWrite && (this.writeFenced || epoch !== this.writeEpoch)) return;
        await this.send(value);
        if (!this.stopped) this.succeeded?.(value);
      })
      .catch((error) => {
        if (this.stopped) return;
        if (isWrite) {
          // 写入失败后立即丢弃同代剩余片段并阻断后续写入，防止半截命令或分片粘贴被单独执行。
          this.writeFenced = true;
          this.writeEpoch += 1;
        }
        this.failed(error, value);
      });
  }
  private flush() {
    clearTimeout(this.timer);
    if (this.size) this.enqueue(this.size);
    this.size = undefined;
  }
  resize(size: { cols: number; rows: number }) {
    if (this.stopped || !size.cols || !size.rows) return;
    this.size = size;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 50);
  }
  write(data: string) {
    if (this.stopped || this.writeFenced) return;
    this.flush();
    const bytes = new TextEncoder().encode(data);
    for (let i = 0; i < bytes.length; i += 8192)
      this.enqueue({ dataBase64: btoa(String.fromCharCode(...bytes.subarray(i, i + 8192))) });
  }
  resumeWrites() {
    if (this.stopped) return;
    this.writeFenced = false;
  }
  close() {
    this.stopped = true;
    this.writeFenced = false;
    this.writeEpoch += 1;
    clearTimeout(this.timer);
    this.size = undefined;
  }
}

// 面板关闭和重开可能交叠，按线程串行化存储的比较与写入，不在锁内等待 Host。
const updates = new Map<string, Promise<void>>();
async function update<T>(key: string, work: () => Promise<T>) {
  const result = (updates.get(key) ?? Promise.resolve()).then(work);
  const barrier = result.then(
    () => {},
    () => {},
  );
  updates.set(key, barrier);
  try {
    return await result;
  } finally {
    if (updates.get(key) === barrier) updates.delete(key);
  }
}

function clearRequest(store: Store, key: string, requestId: string) {
  return update(key, async () => {
    const current = await store.getItem(key);
    if (current !== requestId) return current === null;
    await store.removeItem(key);
    if (terminalOwners.get(key)?.requestId === requestId) terminalOwners.delete(key);
    return true;
  });
}

export async function reconcile(
  store: Store,
  key: string,
  target: Target,
  connect: () => Channel,
  signal?: AbortSignal,
  terminated?: string,
  onLive?: () => void,
  onPending?: () => void,
) {
  const requestId = await update(key, () => store.getItem(key));
  if (signal?.aborted) return false;
  if (requestId === null) return true;
  if (terminated && requestId !== terminated) return false;
  if (!terminated) onPending?.();
  const owner = terminalOwners.get(key);
  if (owner?.requestId === requestId) {
    if (!owner.retry) return false;
    await owner.retry();
    if (terminalOwners.get(key) === owner) terminalOwners.delete(key);
    const pending = await update(key, () => store.getItem(key));
    if (signal?.aborted || pending !== requestId) return false;
  }
  const channel = connect();
  let cancel!: () => void;
  const cancelled = new Promise<null>((resolve) => (cancel = () => resolve(null)));
  signal?.addEventListener("abort", cancel);
  // 释放租约后 Core 异步回收。复用只读连接，等待上限也包含在途查询。
  const deadline = terminated ? setTimeout(cancel, 2000) : undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const params = JSON.stringify({ ...target, requestId });
    for (const wait of terminated ? [0, 50, 100, 200, 400, 800] : [0]) {
      if (wait) {
        const delay = new Promise<boolean>(
          (resolve) => (timer = setTimeout(() => resolve(true), wait)),
        );
        if (!(await Promise.race([delay, cancelled]))) break;
      }
      if (signal?.aborted) break;
      const raw = await Promise.race([channel.call("processSubmission", params), cancelled]);
      if (raw === null || signal?.aborted) break;
      const receipt = JSON.parse(raw);
      if (receipt.confirmed === true && receipt.result?.closed === false) onLive?.();
      const confirmedClosed =
        receipt.confirmed === true &&
        receipt.result?.closed === true &&
        receipt.result.cleanupConfirmed !== false;
      const confirmedNoProcess =
        receipt.confirmed === true &&
        receipt.result?.closed !== false &&
        !receipt.result?.id &&
        (receipt.admissionState === "rejected" ||
          receipt.rejected === true ||
          (receipt.error !== undefined && receipt.error !== null) ||
          receipt.result === null);
      if (confirmedClosed || confirmedNoProcess)
        return await clearRequest(store, key, requestId);
    }
    return false;
  } finally {
    clearTimeout(timer);
    clearTimeout(deadline);
    signal?.removeEventListener("abort", cancel);
    channel.close();
  }
}

export class StartRejected extends Error {
  constructor(
    readonly code: string,
    readonly stage = "processStart",
    detail = code,
    readonly enteredPossibleDispatchZone = false,
    readonly hostSubcode?: string,
  ) {
    const summary = rejectedCodes.get(code) ?? "Terminal start rejected";
    const diagnosis = diagnoses.get(detail);
    super(`${summary}${diagnosis ? " · " + diagnosis : ""} (${stage}/${detail})`);
  }
}

const rejectedCodes = new Map([
  ["NOT_SENT", "Terminal was not started"],
  ["FORBIDDEN", "Terminal access denied"],
  ["INVALID_PARAMS", "Invalid terminal request"],
  ["CORE_INCOMPATIBLE", "Incompatible Core"],
  ["CAPACITY_EXCEEDED", "Terminal limit reached"],
  ["RESOURCE_UNAVAILABLE", "Terminal service unavailable"],
  ["COMMAND_FAILED", "Could not start terminal"],
  ["SUBMISSION_UNKNOWN", "Terminal result needs reconciliation"],
]);

const unavailableStartCodes = new Set([
  "RESOURCE_UNAVAILABLE",
  "RESYNC_REQUIRED",
  "CORE_EXPLICITLY_STOPPED",
  "CORE_CONNECTION_TIMEOUT",
]);

export function settledStartRejectionCode(code?: string): string {
  if (!code || code === "SUBMISSION_UNKNOWN") return "COMMAND_FAILED";
  if (rejectedCodes.has(code)) return code;
  if (unavailableStartCodes.has(code)) return "RESOURCE_UNAVAILABLE";
  return "COMMAND_FAILED";
}

const diagnoses = new Map([
  ["SOCKET_UNAVAILABLE", "Cannot connect to the local Host"],
  ["HELLO_FAILED", "The Host handshake failed"],
  ["IDENTITY_MISMATCH", "The Host changed during connection"],
  ["LOCAL_TERMINAL_UNAVAILABLE", "This Host lacks terminal support"],
  ["ATTACH_FAILED", "Could not attach to the workspace"],
  ["INVALID_TERMINAL_ARGS", "The terminal settings are invalid"],
  ["NO_EXECUTABLE_LOGIN_SHELL", "No executable login shell is available"],
  ["CORE_REJECTED_NO_MUTATION", "Core declined the start without creating a process"],
  ["CONNECTION_PROCESSES_DISABLED", "This conversation’s profile does not allow terminal sessions."],
  ["THREAD_NOT_WRITABLE", "This thread is read-only"],
  ["WORKBENCH_SOURCE_MISMATCH", "The active workspace changed"],
  ["TRANSPORT_LOST_AFTER_DISPATCH", "The connection closed before the result was confirmed"],
]);
const beforeStart = new Map([
  ["SOCKET_UNAVAILABLE", "connect"],
  ["HELLO_FAILED", "hello"],
  ["IDENTITY_MISMATCH", "hello"],
  ["LOCAL_TERMINAL_UNAVAILABLE", "capability"],
  ["ATTACH_FAILED", "attach"],
]);

const startSubcodes = new Map([
  ["INVALID_TERMINAL_ARGS", "INVALID_PARAMS"],
  ["NO_EXECUTABLE_LOGIN_SHELL", "COMMAND_FAILED"],
  ["CORE_REJECTED_NO_MUTATION", "COMMAND_FAILED"],
  ["CONNECTION_PROCESSES_DISABLED", "COMMAND_FAILED"],
  ["THREAD_NOT_WRITABLE", "FORBIDDEN"],
  ["WORKBENCH_SOURCE_MISMATCH", "FORBIDDEN"],
  ["TRANSPORT_LOST_AFTER_DISPATCH", "SUBMISSION_UNKNOWN"],
]);

function rejection(value: Record<string, unknown>): StartRejected {
  const { startRejected, stage, code, hostSubcode, enteredPossibleDispatchZone: entered } = value;
  const keys = Object.keys(value);
  const unknown = () => new StartRejected("SUBMISSION_UNKNOWN", "processStart", undefined, true);
  if (typeof startRejected !== "string" || !rejectedCodes.has(startRejected)) return unknown();
  if (keys.length === 1)
    return new StartRejected(startRejected, undefined, undefined, startRejected !== "NOT_SENT");
  if (typeof stage !== "string" || typeof code !== "string") return unknown();
  if (keys.length === 3 && startRejected === "NOT_SENT" && beforeStart.get(code) === stage)
    return new StartRejected(startRejected, stage, code, false, code);
  if (
    typeof entered !== "boolean" ||
    code !== startRejected ||
    entered !== (code !== "NOT_SENT") ||
    keys.length !== (hostSubcode === undefined ? 4 : 5)
  ) return unknown();
  if (entered ? !["processStart", "attach"].includes(stage) : ![...beforeStart.values()].includes(stage))
    return unknown();
  if (hostSubcode !== undefined && (
    typeof hostSubcode !== "string" ||
    (entered ? startSubcodes.get(hostSubcode) !== code : beforeStart.get(hostSubcode) !== stage)
  )) return unknown();
  return new StartRejected(code, stage, hostSubcode ?? code, entered, hostSubcode);
}

export class Session {
  private lease?: Lease;
  private request?: Request;
  private channel?: Channel;
  private output?: Output;
  private stopped = false;
  private stopping?: Promise<void>;
  get requestId() { return this.request?.requestId; }
  private poll?: ReturnType<typeof setTimeout>;
  readonly input = new InputQueue(
    async (value) => {
      await this.rpc("dataBase64" in value ? "processWrite" : "processResize", value);
    },
    (error, value) => {
      const operation = "dataBase64" in value ? "processWrite" : "processResize";
      const detail = error instanceof Error ? error.message : String(error);
      this.onInputError?.(operation, detail);
    },
    (value) => {
      const operation = "dataBase64" in value ? "processWrite" : "processResize";
      this.onInputSuccess?.(operation);
    },
  );
  constructor(
    private store: Store,
    private key: string,
    private target: Target,
    private connect: () => Channel,
    private write: (s: string) => void,
    private ended: (terminated?: string, settlementPending?: boolean) => void,
    private onPageMeta?: (meta: {
      exitCode: number | null;
      truncated: boolean;
      gap: boolean;
      closed: boolean;
    }) => void,
    private onInputError?: (operation: "processWrite" | "processResize", detail: string) => void,
    private onInputSuccess?: (operation: "processWrite" | "processResize") => void,
  ) {}
  private async rpc(operation: string, fields: object) {
    if (!this.channel) throw Error("Disconnected");
    return JSON.parse(
      await this.channel.call(
        operation,
        JSON.stringify({ ...this.request, ...this.lease, ...fields }),
      ),
    );
  }
  async start(visible = () => true) {
    if (this.request || this.stopped) throw Error("Already used");
    const requestId = crypto.randomUUID();
    this.request = { ...this.target, requestId };
    await update(this.key, async () => {
      if ((await this.store.getItem(this.key)) !== null || this.stopped)
        throw Error("Pending terminal");
      await this.store.setItem(this.key, requestId);
    });
    if (this.stopped || !visible()) {
      await clearRequest(this.store, this.key, requestId);
      return false;
    }
    try {
      this.channel = this.connect();
    } catch {
      await clearRequest(this.store, this.key, requestId);
      throw new StartRejected("NOT_SENT", "connect", "SOCKET_UNAVAILABLE");
    }
    terminalOwners.set(this.key, { requestId });
    const lease: Partial<Lease> & Record<string, unknown> = await this.rpc("processStart", {
      terminal: true,
      tty: true,
    }).catch((error) => {
      if (error instanceof StartRejected) {
        return { startRejected: error.code };
      }
      const failure = error as {
        notDispatched?: boolean;
        submissionUnknown?: boolean;
        method?: string;
        commandId?: string;
        code?: string;
      } | undefined;
      if (failure?.notDispatched === true) {
        return { startRejected: "NOT_SENT" };
      }
      const fromStartCommand =
        failure?.method === undefined || failure.method === "manage.command";
      const matchingCommand =
        failure?.commandId === undefined || failure.commandId === requestId;
      if (
        fromStartCommand &&
        matchingCommand &&
        ((failure?.submissionUnknown === false && failure.code !== "SUBMISSION_UNKNOWN") ||
          settledReceiptError(error, requestId))
      ) {
        return { startRejected: settledStartRejectionCode(failure?.code) };
      }
      return { startRejected: "SUBMISSION_UNKNOWN" };
    });
    if (lease?.startRejected !== undefined) {
      const error = rejection(lease);
      if (error.code !== "SUBMISSION_UNKNOWN") await clearRequest(this.store, this.key, requestId);
      throw error;
    }
    if (this.stopped) return;
    if (!lease?.leaseId || !lease.streamGeneration)
      throw new StartRejected("SUBMISSION_UNKNOWN", "processStart", undefined, true);
    this.lease = { leaseId: lease.leaseId, streamGeneration: lease.streamGeneration };
    this.output = new Output(lease.streamGeneration, this.write);
    void this.read();
  }
  private async read() {
    const output = this.output!;
    try {
      let push = false;
      while (!this.stopped) {
        const page: Page = await this.rpc(push ? "nextOutput" : "processRead", output.cursor);
        if (this.stopped) return;
        output.accept(page);
        this.onPageMeta?.({
          exitCode: page.exitCode,
          truncated: page.truncated,
          gap: page.gap,
          closed: page.closed,
        });
        if (page.closed) {
          this.write("\r\n[Exit code " + (page.exitCode ?? "unknown") + "]\r\n");
          this.stop();
          return;
        }
        if (push) {
          const ack = await this.rpc("processAck", output.cursor);
          if (ack.accepted !== true) throw Error("Unconfirmed terminal ACK");
        } else if (page.seq === 1) {
          // 只有原生桥明确未协商推送时才能继续拉取。订阅应答丢失后不可猜测水位。
          const reply = await this.rpc("processSubscribe", output.cursor);
          if (typeof reply.accepted !== "boolean") throw Error("Unconfirmed subscription");
          push = reply.accepted;
        }
        if (!push && !this.stopped) {
          this.poll = setTimeout(() => void this.read(), page.dataBase64 ? 0 : 30);
          return;
        }
      }
    } catch {
      this.stop();
    }
  }
  stop() {
    if (this.stopping) return this.stopping;
    this.stopped = true;
    clearTimeout(this.poll);
    this.input.close();
    this.output?.flush();
    const finish = async () => {
      const requestId = this.requestId;
      const retry = await this.channel?.close();
      const owner = terminalOwners.get(this.key);
      if (owner && owner.requestId === requestId) {
        if (retry) owner.retry = retry;
        else terminalOwners.delete(this.key);
      }
      this.ended(this.lease ? requestId : undefined, Boolean(owner?.requestId === requestId && retry));
    };
    // 即使终止响应丢失，仍须释放窗口并用原启动请求查询清理回执。
    this.stopping = this.lease ? this.rpc("processTerminate", {}).then(finish, finish) : finish();
    return this.stopping;
  }
}

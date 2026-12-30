import type { NativeMutationReceipt } from "../../client-ts/generated/host-protocol";
import { preDispatchError, settledReceiptError } from "../shared/hostRpcError";

type Fields = Record<string, unknown>;
type Rpc = <T>(method: string, params: Fields) => Promise<T>;

// 本机方法的代际和命令号都在 params 中。普通网关方法仍使用外层 commandId。
export function nativeGateway(generation: string, methods: string[], rpc: Rpc) {
  function read<T>(method: string, params: Fields = {}) {
    if (!methods.includes(method) || "sourceId" in params || "profile" in params)
      throw preDispatchError(`Native method unavailable: ${method}`);
    return rpc<T>(method, { ...params, expectedGeneration: generation });
  }
  async function write(method: string, params: Fields, commandId: string) {
    const receipt = await read<NativeMutationReceipt>(method, { ...params, commandId }).catch(
      async (error) => {
        if (error?.notDispatched) throw error;
        if (error?.rpcError === true && error.submissionUnknown === false &&
            (error.commandId === undefined || error.commandId === commandId))
          throw Object.assign(error, { commandId });
        let original: NativeMutationReceipt | null;
        try {
          original = await read<NativeMutationReceipt | null>("native.receipt", { commandId });
        } catch (failure) {
          if (settledReceiptError(failure, commandId))
            throw Object.assign(failure, { commandId, submissionUnknown: false });
          // 回执查询本地失败也不能证明原写入没有派发。
          throw Object.assign(Error("UNKNOWN"), { commandId, submissionUnknown: true });
        }
        if (!original) throw Object.assign(Error("UNKNOWN"), { commandId, submissionUnknown: true });
        return original;
      },
    );
    if (
      receipt.commandId !== commandId ||
      receipt.method !== method ||
      receipt.admissionState !== "accepted" ||
      receipt.submissionUnknown !== false ||
      !receipt.receipt
    )
      throw Object.assign(Error("UNKNOWN"), { commandId, submissionUnknown: true });
    return receipt.receipt;
  }
  async function resources(request: Fields, commandId?: string) {
    const { requestId, ...params } = request;
    if (params.operation === "status") {
      const { operation, ...args } = params;
      return read("resources.status", args);
    }
    if (["hooksSave", "skillToggle", "skillSave"].includes(String(params.operation))) {
      return write(
        "resources.command",
        params,
        commandId ?? (typeof requestId === "string" ? requestId : crypto.randomUUID()),
      );
    }
    return read("resources.command", params);
  }
  return { read, write, resources };
}

export type ShellSettings = {
  generation: string;
  revision: number;
  hardwareAcceleration: boolean;
  networkSettings: Record<string, unknown>;
  sourceId: string;
  resync?: boolean;
};
export type HostNotice = {
  id?: string;
  kind?: "completion" | "approval" | "question" | "recovery" | string;
  projectId?: string;
  threadId?: string;
  taskId?: string;
  runId?: string | null;
  questionId?: string;
  title?: string;
  body?: string;
  silent?: boolean;
};

export function desktopEvents(
  initial: ShellSettings,
  read: () => Promise<ShellSettings>,
  publish: (snapshot: ShellSettings) => void,
  notice: (notice: HostNotice) => void,
) {
  let revision = initial.revision;
  publish(initial);
  return async (
    events: Array<{ method: string; params: ShellSettings & { notice?: HostNotice } }>,
  ) => {
    for (const { method, params } of events) {
      if (method !== "resync" && params.generation !== initial.generation) continue;
      if (method === "host.notice") {
        const raw = params.notice;
        if (raw && (typeof raw.body === "string" || typeof raw.title === "string")) {
          const payload: HostNotice = {};
          if (typeof raw.id === "string") payload.id = raw.id;
          if (typeof raw.kind === "string") payload.kind = raw.kind;
          if (typeof raw.projectId === "string") payload.projectId = raw.projectId;
          if (typeof raw.threadId === "string") payload.threadId = raw.threadId;
          if (typeof raw.taskId === "string") payload.taskId = raw.taskId;
          if (typeof raw.runId === "string" || raw.runId === null) payload.runId = raw.runId;
          if (typeof raw.questionId === "string") payload.questionId = raw.questionId;
          if (typeof raw.title === "string") payload.title = raw.title;
          if (typeof raw.body === "string") payload.body = raw.body;
          if (typeof raw.silent === "boolean") payload.silent = raw.silent;
          notice(payload);
        }
        continue;
      }
      if (
        method !== "resync" &&
        (method !== "host.shellSettings.changed" || params.revision <= revision)
      )
        continue;
      const next =
        method === "resync" || params.resync || params.revision !== revision + 1
          ? await read()
          : params;
      if (
        next.generation !== initial.generation ||
        next.revision < revision ||
        !Number.isSafeInteger(next.revision)
      )
        throw Error("Stale shell settings");
      revision = next.revision;
      publish(next);
    }
  };
}

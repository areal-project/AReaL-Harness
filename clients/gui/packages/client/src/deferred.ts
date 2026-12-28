import { isHostUuid } from "./host-uuid.js";
import { record } from "./bootstrap.js";
import type { ReadTransport } from "./index.js";
import type {
  RemoteCommandCancelParams as Target,
  RemoteCommandCancelResult,
  RemoteCommandResult,
  RemoteDeferredReceipt,
  RemoteSessionSendDeferredParams,
} from "./protocol.js";

const counter = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const binding = (value: unknown) =>
  typeof value === "string" && value.length > 0 && new TextEncoder().encode(value).length <= 128;
export function deferredReceipt(
  value: unknown,
  id: string,
  target?: Target,
): RemoteDeferredReceipt | undefined {
  if (
    !record(value) ||
    !isHostUuid(id) ||
    !binding(value.threadId) ||
    !binding(value.executionProjectId) ||
    value.commandId !== id ||
    (target &&
      (value.threadId !== target.threadId ||
        value.executionProjectId !== target.executionProjectId)) ||
    !counter(value.receiptSequence) ||
    !counter(value.storedAtMs) ||
    ("cancelRequested" in value && typeof value.cancelRequested !== "boolean")
  )
    return;
  const phase = value.preparationPhase;
  const fields = [
    "commandId",
    "threadId",
    "executionProjectId",
    "receiptSequence",
    "storedAtMs",
    "preparationPhase",
    "cancelRequested",
  ];
  if (phase === "accepted" && binding(value.turnId)) fields.push("turnId");
  else if (phase === "accepted" && binding(value.queueItemId)) fields.push("queueItemId");
  else if (
    phase === "rejected" &&
    record(value.error) &&
    typeof value.error.code === "string" &&
    typeof value.error.message === "string"
  )
    fields.push("error");
  else if (
    typeof phase !== "string" ||
    !["stored", "preparing", "dispatching", "unknown", "cancelled"].includes(phase)
  )
    return;
  if (Object.keys(value).some((key) => !fields.includes(key))) return;
  return value as RemoteDeferredReceipt;
}

function receipt(value: unknown, id: string, target: Target) {
  const parsed = deferredReceipt(value, id, target);
  if (!parsed) throw new Error("Invalid deferred receipt");
  return parsed;
}

export type DeferredCommands = ReturnType<typeof deferredCommands>;
export function deferredCommands(
  hostId: string,
  write: NonNullable<ReadTransport["write"]>,
  subscribe: (listener: (value: unknown) => void) => () => void,
  submissionFlag: (result: unknown) => unknown,
  originalConnection: () => boolean,
) {
  return {
    hostId,
    originalConnection,
    async send(projectId: string, id: string, params: RemoteSessionSendDeferredParams) {
      return receipt(await write("session.sendDeferred", params, { projectId }, id), id, params);
    },
    async read(projectId: string, id: string, target: Target) {
      const value = await write("command.read", { commandId: id }, { projectId });
      if (
        record(value) &&
        isHostUuid(id) &&
        value.commandId === id &&
        !("preparationPhase" in value) &&
        (value.admissionState === "notFound" || value.admissionState === "unknown") &&
        typeof submissionFlag(value) === "boolean" &&
        (value.threadId === undefined || value.threadId === target.threadId)
      )
        return value as RemoteCommandResult;
      return receipt(value, id, target);
    },
    async cancel(projectId: string, id: string, target: Target) {
      const value = await write("command.cancel", target, { projectId }, id);
      if (
        !record(value) ||
        value.commandId !== id ||
        !counter(value.receiptSequence) ||
        Object.keys(value).length !== 3 ||
        typeof value.outcome !== "string" ||
        !["cancelled", "cancelRequested", "accepted", "rejected", "unknown"].includes(value.outcome)
      )
        throw new Error("Invalid cancellation receipt");
      return value as RemoteCommandCancelResult;
    },
    watch(id: string, target: Target, listener: (result: RemoteDeferredReceipt) => void) {
      return subscribe((value) => {
        // 无效推送不影响连接，仍由原命令的主动查询核对。
        const parsed = deferredReceipt(value, id, target);
        if (parsed) listener(parsed);
      });
    },
  };
}

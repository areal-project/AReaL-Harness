import type {
  RemoteDeferredReceipt,
  RemoteCommandResult,
  RemoteCommandCancelParams,
  RemoteCommandCancelResult,
  RemoteSessionSendDeferredParams,
} from "../../client-ts/generated/host-protocol";
import type { DeferredCommands } from "../features/chat/types";
import { LOWERCASE_UUID_PATTERN } from "../shared/commandIdentity";
import { isPlainRecord as record, preDispatchError } from "../shared/hostRpcError";

type Target = RemoteCommandCancelParams;
type Fields = Record<string, unknown>;
const only = (v: Fields, keys: string[]) => Object.keys(v).every((k) => keys.includes(k));
const counter = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const bytes = (s: string) => new TextEncoder().encode(s).length;
const binding = (v: unknown) => typeof v === "string" && !!v.trim() && bytes(v) <= 128;
const uuid = (id: unknown): id is string =>
  typeof id === "string" &&
  LOWERCASE_UUID_PATTERN.test(id) &&
  id !== "00000000-0000-0000-0000-000000000000";
const oneOf = (v: unknown, choices: string[]) => typeof v === "string" && choices.includes(v);
const strings = (v: Fields, keys: string[]) =>
  keys.every((k) => !(k in v) || typeof v[k] === "string");
const optional = (v: Fields, key: string, check: (value: unknown) => boolean) =>
  !(key in v) || check(v[key]);
const bool = (v: unknown) => typeof v === "boolean";
const targetKeys = ["executionProjectId", "threadId"];
export const notSent = () =>
  Object.assign(preDispatchError("Deferred send unavailable"), {
    submissionUnknown: false,
    code: "LOCAL_NOT_SENT",
  });

export function canDefer(hello: {
  negotiatedCapabilities?: readonly string[];
  writeMethods?: readonly string[];
}) {
  return (
    ["gui-read-v1", "gui-write-v1", "deferredSendV1"].every((cap) =>
      hello.negotiatedCapabilities?.includes(cap),
    ) &&
    ["session.sendDeferred", "command.read", "command.cancel"].every((method) =>
      hello.writeMethods?.includes(method),
    )
  );
}
function errorShape(v: unknown) {
  const fields = ["code", "message", "detail", "diagnosticId", "stage", "commandId"];
  return (
    record(v) &&
    only(v, [...fields, "retryable", "submissionUnknown", "coreCode", "coreError"]) &&
    typeof v.code === "string" &&
    typeof v.message === "string" &&
    strings(v, fields) &&
    optional(v, "retryable", bool) &&
    optional(v, "submissionUnknown", bool) &&
    optional(v, "coreCode", Number.isInteger) &&
    optional(v, "coreError", record)
  );
}
function attachment(v: unknown) {
  return (
    record(v) &&
    only(v, ["type", "url", "name", "mimeType"]) &&
    oneOf(v.type, ["image", "audio", "file"]) &&
    typeof v.url === "string" &&
    v.url.length <= 256 &&
    /^areal:[/][/]blob[/][A-Za-z0-9_-]+$/.test(v.url) &&
    optional(v, "name", (x) => typeof x === "string" && [...x].length <= 255) &&
    optional(v, "mimeType", (x) => typeof x === "string" && /^[ -~]{1,128}$/.test(x))
  );
}
function validSend(v: RemoteSessionSendDeferredParams) {
  return (
    only(v, [
      ...targetKeys,
      "draftRevision",
      "expectedConfigRevision",
      "text",
      "model",
      "parameters",
      "options",
      "attachments",
    ]) &&
    counter(v.draftRevision) &&
    (counter(v.expectedConfigRevision) ||
      (!("expectedConfigRevision" in v) && !v.model && !v.parameters && !v.options)) &&
    typeof v.text === "string" &&
    bytes(v.text) <= 65536 &&
    optional(v, "attachments", (a) => Array.isArray(a) && a.length <= 16 && a.every(attachment)) &&
    (v.text.trim() || v.attachments?.length) &&
    optional(
      v,
      "model",
      (m) =>
        record(m) &&
        only(m, ["providerId", "modelId"]) &&
        binding(m.providerId) &&
        binding(m.modelId),
    ) &&
    optional(
      v,
      "parameters",
      (p) =>
        record(p) &&
        only(p, ["reasoningEffort"]) &&
        oneOf(p.reasoningEffort, [
          "default",
          "none",
          "minimal",
          "low",
          "medium",
          "high",
          "xhigh",
          "max",
          "ultra",
        ]),
    ) &&
    optional(
      v,
      "options",
      (o) =>
        record(o) &&
        only(o, ["permissionPreset"]) &&
        oneOf(o.permissionPreset, ["ask", "autoReview", "fullAccess"]),
    )
  );
}
export function parseReceipt(v: unknown): RemoteDeferredReceipt | undefined {
  if (
    !record(v) ||
    !uuid(v.commandId) ||
    !binding(v.threadId) ||
    !binding(v.executionProjectId) ||
    !counter(v.receiptSequence) ||
    !counter(v.storedAtMs) ||
    !optional(v, "cancelRequested", bool)
  )
    return;
  const fields = [
    ...targetKeys,
    "commandId",
    "receiptSequence",
    "storedAtMs",
    "preparationPhase",
    "cancelRequested",
  ];
  if (v.preparationPhase === "accepted" && binding(v.turnId)) fields.push("turnId");
  else if (v.preparationPhase === "accepted" && binding(v.queueItemId)) fields.push("queueItemId");
  else if (
    v.preparationPhase === "rejected" &&
    errorShape(v.error) &&
    record(v.error) &&
    optional(v.error, "commandId", (id) => id === v.commandId)
  )
    fields.push("error");
  else if (
    !oneOf(v.preparationPhase, ["stored", "preparing", "dispatching", "cancelled", "unknown"])
  )
    return;
  if (only(v, fields)) return v as RemoteDeferredReceipt;
}
const matches = (r: RemoteDeferredReceipt, id: string, t: Target) =>
  r.commandId === id && r.threadId === t.threadId && r.executionProjectId === t.executionProjectId;
function receipt(raw: unknown, id: string, target: Target) {
  const r = parseReceipt(raw);
  if (!r || !matches(r, id, target)) throw Error("Invalid deferred receipt");
  return r;
}
function commandMetadata(v: unknown) {
  return (
    record(v) &&
    strings(v, ["queueItemId", "goalId", "taskId", "runId", "messageId"]) &&
    ["queueRevision", "revision", "channelSequence", "configRevision"].every((key) =>
      optional(v, key, counter),
    ) &&
    optional(v, "accepted", bool) &&
    optional(v, "registered", bool)
  );
}
function sessionCapabilities(v: unknown) {
  const flags = [
    "history",
    "resume",
    "receiptLookup",
    "cancel",
    "approval",
    "tools",
    "attachments",
    "watch",
    "browser",
    "terminal",
    "tasks",
    "modelParams",
  ];
  if (
    !record(v) ||
    !only(v, ["backendId", "capabilitiesRevision", "capabilities", "degradedReason"]) ||
    !binding(v.backendId) ||
    !binding(v.capabilitiesRevision) ||
    !strings(v, ["degradedReason"])
  )
    return false;
  const values = v.capabilities;
  return record(values) && only(values, flags) && flags.every((key) => bool(values[key]));
}
function admission(v: unknown, id: string, t: Target, projectId: string): v is RemoteCommandResult {
  const stringsOnly = ["nativeRequestId", "threadId", "turnId", "serviceGeneration"];
  return (
    record(v) &&
    v.commandId === id &&
    oneOf(v.admissionState, ["notFound", "unknown"]) &&
    bool(v.submissionUnknown) &&
    only(v, [
      ...stringsOnly,
      "commandId",
      "admissionState",
      "submissionUnknown",
      "method",
      "target",
      "operationId",
      "configRevision",
      "receipt",
      "error",
      "observedState",
      "browserResult",
      "sessionCapabilities",
    ]) &&
    strings(v, stringsOnly) &&
    optional(v, "threadId", (x) => x === t.threadId) &&
    optional(v, "configRevision", counter) &&
    optional(
      v,
      "error",
      (x) => errorShape(x) && record(x) && optional(x, "commandId", (idValue) => idValue === id),
    ) &&
    ["method", "operationId"].every((k) => v[k] === null || strings(v, [k])) &&
    optional(
      v,
      "target",
      (x) =>
        x === null ||
        (record(x) &&
          strings(x, [
            "turnId",
            "expectedTurnId",
            "interactionId",
            "operation",
            "taskId",
            "runId",
            "questionId",
            "expectedRunId",
            "serviceGeneration",
          ]) &&
          optional(x, "expectedRevision", counter) &&
          optional(x, "expectedConfigRevision", counter) &&
          optional(x, "projectId", (s) => s === projectId || s === t.executionProjectId) &&
          optional(x, "threadId", (s) => s === t.threadId) &&
          optional(x, "executionProjectId", (s) => s === t.executionProjectId)),
    ) &&
    optional(
      v,
      "observedState",
      (x) => record(x) && typeof x.source === "string" && x.provesCommandAdmission === false,
    ) &&
    optional(v, "receipt", commandMetadata) &&
    optional(v, "sessionCapabilities", sessionCapabilities) &&
    optional(v, "browserResult", record)
  );
}
function identity(project: string, id: string, t: Target) {
  if (
    !binding(project) ||
    !uuid(id) ||
    !record(t) ||
    !binding(t.threadId) ||
    !binding(t.executionProjectId)
  )
    throw notSent();
}
export function deferredCommands(
  connectionId: string,
  rpc: (method: string, params: Fields, extra: Fields) => Promise<unknown>,
  current: () => boolean,
) {
  const listeners = new Set<(r: RemoteDeferredReceipt) => void>();
  // Loopback has four recovery slots per connection. A remount may restore many
  // commands at once. Leave a slot for interactive cancellation and other controls.
  const waiting: (() => void)[] = [];
  let reading = 0;
  const commands: DeferredCommands = {
    connectionId,
    async send(projectId, id, params) {
      identity(projectId, id, params);
      if (!current() || !validSend(params)) throw notSent();
      return receipt(
        await rpc("session.sendDeferred", params, { commandId: id, context: { projectId } }),
        id,
        params,
      );
    },
    async read(projectId, id, target) {
      identity(projectId, id, target);
      if (!current()) throw notSent();
      if (reading < 3) reading++;
      else await new Promise<void>(resume => waiting.push(resume));
      try {
        if (!current()) throw notSent();
        const value = await rpc("command.read", { commandId: id }, { context: { projectId } });
        return admission(value, id, target, projectId) ? value : receipt(value, id, target);
      } finally {
        const resume = waiting.shift();
        if (resume) resume();
        else reading--;
      }
    },
    async cancel(projectId, id, target) {
      identity(projectId, id, target);
      if (!current() || !only(target, targetKeys)) throw notSent();
      const v = await rpc("command.cancel", target, { commandId: id, context: { projectId } });
      if (
        !record(v) ||
        !only(v, ["commandId", "outcome", "receiptSequence"]) ||
        v.commandId !== id ||
        !counter(v.receiptSequence) ||
        !oneOf(v.outcome, ["accepted", "cancelRequested", "cancelled", "rejected", "unknown"])
      )
        throw Error("Invalid cancellation receipt");
      return v as RemoteCommandCancelResult;
    },
    watch(id, target, listener) {
      const receive = (r: RemoteDeferredReceipt) => {
        if (matches(r, id, target)) listener(r);
      };
      listeners.add(receive);
      return () => listeners.delete(receive);
    },
  };
  return {
    commands,
    update(event: unknown) {
      if (!record(event) || event.event !== "command.updated" || !only(event, ["event", "receipt"]))
        return;
      const result = parseReceipt(event.receipt);
      if (!result) return;
      for (const listener of [...listeners]) {
        try {
          listener(result);
        } catch {
          // 观察者失败不代表回执无效，其余观察者仍须收到这一帧。
          continue;
        }
      }
    },
  };
}

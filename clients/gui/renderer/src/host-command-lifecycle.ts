import type { HostClient, HostCommandResult, JsonObject } from "@areal/client";
import type { RecoveryOperation } from "./recoveryPresentation.js";

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function taskDraftTimeZone(configuration: unknown) {
  if (!object(configuration) || !object(configuration.options)) return;
  const instructions = configuration.options.appendInstructions;
  if (typeof instructions !== "string") return;
  const [kind, zone] = instructions.split("\n", 2);
  if (kind === "AREAL_TASK_DRAFT_V1" && zone?.startsWith("Time zone: "))
    return zone.slice("Time zone: ".length);
}

export function closedSidePublisher(
  client: HostClient,
  outcomes: Map<string, Record<string, JsonObject>>,
  target: (entry: { projectId: string; threadId: string }) => { hostProjectId: string } | undefined,
  publish: () => void,
) {
  return (closed: { projectId: string; threadId: string; requestId: string }[]) => {
    const connection = client.snapshot();
    if (connection.connection !== "ready") return;
    for (const entry of closed) {
      const project = target(entry);
      if (!project) continue;
      const key = JSON.stringify([connection.identity.hostId, project.hostProjectId]);
      outcomes.set(key, {
        ...outcomes.get(key),
        [entry.requestId]: {
          method: "areal/side/close",
          threadId: entry.threadId,
          accepted: true,
          cleanupConfirmed: true,
        },
      });
    }
    publish();
  };
}

export function settleHostCommand(result: HostCommandResult, operation?: RecoveryOperation) {
  if (result.admissionState === "accepted" || result.admissionState === "pending") return;
  const rejected = result.admissionState === "rejected";
  const error = "error" in result ? result.error : undefined;
  const code =
    rejected &&
    error &&
    typeof error === "object" &&
    !Array.isArray(error) &&
    "code" in error &&
    typeof error.code === "string"
      ? error.code
      : undefined;
  const detail =
    error && typeof error === "object" && !Array.isArray(error)
      ? (error as Record<string, unknown>)
      : undefined;
  const message =
    typeof detail?.message === "string" && detail.message ? detail.message : "Host 拒绝了该操作";
  const outcome = rejected
    ? { kind: "rejected" }
    : operation
      ? { kind: "unconfirmed", operation }
      : undefined;
  throw Object.assign(
    new Error(rejected ? message : "操作结果尚未确认。正在核对原请求，不会自动重发。"),
    {
      commandId: result.commandId,
      requestId: result.commandId,
      submissionUnknown: !rejected,
      ...(code ? { code } : {}),
      ...(typeof detail?.reason === "string" ? { reason: detail.reason } : {}),
      outcome,
    },
  );
}
export function admitHostCommand(
  result: HostCommandResult,
  operation?: RecoveryOperation,
): JsonObject {
  if (result.admissionState === "accepted") return result;
  settleHostCommand(
    result.admissionState === "pending" ? { ...result, admissionState: "unknown" } : result,
    operation,
  );
  throw new Error("Invalid Host admission result");
}
export function hostCommandOutcome(result: unknown, requestId: string): JsonObject {
  if (!object(result)) throw new Error("Invalid Host command result");
  if (result.commandId !== requestId) throw new Error("Host command identity changed");
  if (
    typeof result.admissionState !== "string" ||
    !["accepted", "rejected", "pending", "unknown", "notFound"].includes(result.admissionState)
  )
    throw new Error("Invalid Host admission state");
  const accepted = result.admissionState === "accepted";
  const rejected = result.admissionState === "rejected";
  const rejectedDetail = rejected && object(result.error) ? result.error : undefined;
  const rejectedMessage =
    typeof rejectedDetail?.message === "string" && rejectedDetail.message
      ? rejectedDetail.message
      : undefined;
  const threadId =
    typeof result.threadId === "string"
      ? result.threadId
      : object(result.target) && typeof result.target.threadId === "string"
        ? result.target.threadId
        : undefined;
  const method =
    result.method === "session.send"
      ? "turn/start"
      : result.method === "session.control" &&
          object(result.target) &&
          result.target.operation === "steer"
        ? "turn/steer"
        : undefined;
  return {
    admissionState: result.admissionState,
    ...(accepted || rejected ? { accepted, status: accepted ? "completed" : "failed" } : {}),
    ...(rejectedMessage ? { message: rejectedMessage } : {}),
    ...(threadId ? { threadId } : {}),
    ...(typeof result.turnId === "string" ? { turnId: result.turnId } : {}),
    ...(method && threadId
      ? {
          operation: {
            method,
            requestId,
            target: { kind: "thread", threadId },
          },
        }
      : {}),
  };
}

export function createHostCommandLifecycle(
  client: HostClient,
  target: Parameters<typeof closedSidePublisher>[2],
  publish: () => void,
) {
  const commandOutcomes = new Map<string, Record<string, JsonObject>>();
  const commandOwners = new Map<string, string>();

  function admitTracked(
    hostId: string,
    hostProjectId: string,
    result: HostCommandResult,
    operation: RecoveryOperation,
  ) {
    // 未决命令可能在切换工作树或重连后才核对，保留提交时的 Host 和执行项目。
    if (result.admissionState === "unknown" || result.admissionState === "pending") {
      commandOwners.set(JSON.stringify([hostId, operation.requestId]), hostProjectId);
    }
    return admitHostCommand(result, operation);
  }

  async function reconcile(
    project: { id: string; configurations: Record<string, unknown> },
    requestId: string,
    fallbackOwner: string,
  ) {
    const connection = client.snapshot();
    if (connection.connection !== "ready") throw new Error("Host unavailable");
    const gatewayOwner = commandOwners.get(JSON.stringify([connection.identity.hostId, requestId]));
    const owner = gatewayOwner ?? fallbackOwner;
    const result = await client.commandStatus(owner, requestId);
    if (client.snapshot() !== connection) throw new Error("Host command read cancelled");
    let outcome = hostCommandOutcome(result, requestId);
    const draftThreads = Object.entries(project.configurations)
      .filter(([, configuration]) => taskDraftTimeZone(configuration))
      .map(([id]) => id);
    if (
      outcome.admissionState === "notFound" &&
      draftThreads.length &&
      client.writable("tasks.read")
    ) {
      const draft = await client.workbench("tasks.read", {
        operation: "receipt",
        projectId: project.id,
        requestId,
      });
      if (client.snapshot() !== connection) throw new Error("Host command read cancelled");
      if (
        object(draft) &&
        draft.requestId === requestId &&
        draft.submissionUnknown === false &&
        object(draft.receipt) &&
        typeof draft.receipt.threadId === "string" &&
        draftThreads.includes(draft.receipt.threadId) &&
        typeof draft.receipt.turnId === "string"
      ) {
        outcome = hostCommandOutcome(
          {
            ...draft.receipt,
            method: "session.send",
            commandId: requestId,
            admissionState: "accepted",
          },
          requestId,
        );
      }
    }
    if (
      outcome.admissionState === "notFound" &&
      !gatewayOwner &&
      client.writable("desktop.command")
    ) {
      // 配置等原生提交由 Host 工作台日志保存，按同一编号核对原回执。
      const native = await client.workbench("desktop.command", {
        command: "reconcile",
        request: { projectId: project.id, requestId },
      });
      if (client.snapshot() !== connection) throw new Error("Host command read cancelled");
      const original =
        object(native) && object(native.outcomes) ? native.outcomes[requestId] : undefined;
      if (
        object(original) &&
        object(original.operation) &&
        original.operation.requestId === requestId
      )
        outcome = JSON.parse(JSON.stringify(original));
    }
    const key = JSON.stringify([connection.identity.hostId, owner]);
    commandOutcomes.set(key, { ...commandOutcomes.get(key), [requestId]: outcome });
    publish();
    return { outcomes: { [requestId]: outcome } };
  }

  return {
    admitTracked,
    reconcile,
    closedSide: closedSidePublisher(client, commandOutcomes, target, publish),
    outcomes: commandOutcomes as ReadonlyMap<string, Record<string, JsonObject>>,
  };
}

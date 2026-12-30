import type { HostClient, HostCommandResult, JsonObject } from "@areal/client";
import type { RecoveryOperation } from "./recoveryPresentation.js";

import {
  commandDecision,
  commandOutcome,
  closedSideOutcome,
  pendingOwnerKey,
  chooseReceiptOwner,
  shouldReadDraft,
  shouldReadNative,
  draftReceiptMatches as matchesDraft,
  nativeReceiptMatches,
  taskDraftTimeZone,
} from "@areal/client";
export { taskDraftTimeZone };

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
        [entry.requestId]: closedSideOutcome(entry.threadId),
      });
    }
    publish();
  };
}

// 恢复通知和工作台回执的字段归桌面适配器，纯核只判定协议状态。
export function desktopDecision(result: HostCommandResult, mode: "settle" | "admit") {
  const decision = commandDecision(result, mode);
  if (decision.kind === "continue") return decision;
  const status = { submissionUnknown: decision.kind === "unknown" };
  return decision.kind === "unknown"
    ? ({ ...decision, ...status, kind: "unconfirmed" } as const)
    : { ...decision, ...status };
}
export function draftReceiptMatches(
  draft: unknown,
  requestId: string,
  threads: readonly string[],
): draft is { receipt: { threadId: string; turnId: string } } {
  const confirmed = (draft as JsonObject | null)?.submissionUnknown === false;
  return matchesDraft(draft, confirmed, requestId, threads);
}

function checkAdmission(
  result: HostCommandResult,
  mode: "settle" | "admit",
  operation?: RecoveryOperation,
) {
  const decision = desktopDecision(result, mode);
  if (decision.kind === "continue") return;
  const { kind, requestId, ...details } = decision;
  const rejected = kind === "rejected";
  const message = rejected
    ? (decision.message ?? "Host 拒绝了该操作")
    : "操作结果尚未确认。正在核对原请求，不会自动重发。";
  throw Object.assign(new Error(message), {
    commandId: requestId,
    requestId,
    ...details,
    ...(typeof result.clientCode === "string" ? { clientCode: result.clientCode } : {}),
    ...(typeof result.transportError === "string" ? { transportError: result.transportError } : {}),
    outcome: rejected ? { kind } : operation ? { kind, operation } : undefined,
  });
}
export function settleHostCommand(result: HostCommandResult, operation?: RecoveryOperation) {
  checkAdmission(result, "settle", operation);
}
export function admitHostCommand(
  result: HostCommandResult,
  operation?: RecoveryOperation,
): JsonObject {
  checkAdmission(result, "admit", operation);
  return result;
}
export function hostCommandOutcome(result: unknown, requestId: string): JsonObject {
  const decision = commandOutcome(result, requestId);
  if ("outcome" in decision) return decision.outcome;
  throw new Error(
    {
      invalidResult: "Invalid Host command result",
      identityChanged: "Host command identity changed",
      invalidState: "Invalid Host admission state",
    }[decision.errorCode],
  );
}

function confirmed(outcome: JsonObject) {
  return (
    typeof outcome.accepted === "boolean" ||
    outcome.status === "completed" ||
    outcome.status === "failed"
  );
}

export function createHostCommandLifecycle(
  client: HostClient,
  target: Parameters<typeof closedSidePublisher>[2],
  publish: () => void,
) {
  const commandOutcomes = new Map<string, Record<string, JsonObject>>();
  const commandOwners = new Map<string, { projectId: string; creationConnectionId?: string }>();

  function admitTracked(
    hostId: string,
    hostProjectId: string,
    result: HostCommandResult,
    operation: RecoveryOperation,
    creationConnectionId?: string,
  ) {
    // 未决命令可能在切换工作树或重连后才核对，保留提交时的 Host 和执行项目。
    if (
      operation.requestId &&
      (result.admissionState === "unknown" || result.admissionState === "pending")
    ) {
      commandOwners.set(pendingOwnerKey(hostId, operation.requestId), {
        projectId: hostProjectId,
        creationConnectionId,
      });
    }
    return admitHostCommand(result, operation);
  }

  async function reconcile(
    project: { id: string; configurations: Record<string, unknown> },
    requestId: string,
    fallbackOwner: string,
    logicalOwner?: string,
  ) {
    const connection = client.snapshot();
    if (connection.connection !== "ready") throw new Error("Host unavailable");
    const { hostId } = connection.identity;
    const checkConnection = () => {
      if (client.snapshot() !== connection) throw new Error("Host command read cancelled");
    };
    const original = commandOwners.get(pendingOwnerKey(hostId, requestId));
    const gatewayOwner = original?.projectId;
    let owner = chooseReceiptOwner(gatewayOwner, logicalOwner ?? fallbackOwner);
    const read = async () => {
      const result = await client.commandStatus(owner, requestId);
      checkConnection();
      const outcome = hostCommandOutcome(result, requestId);
      if (
        typeof outcome.executionProjectId === "string" &&
        (owner !== logicalOwner ||
          typeof outcome.threadId !== "string" ||
          target({ projectId: project.id, threadId: outcome.threadId })?.hostProjectId !==
            outcome.executionProjectId)
      )
        throw new Error("Host command identity changed");
      return outcome;
    };
    let outcome = await read();
    // 同连接的查询可越过仍在排队的建会命令。换连接前，日志缺失不能证明建会未执行。
    if (
      outcome.admissionState === "notFound" &&
      original?.creationConnectionId &&
      original.creationConnectionId === connection.identity.connectionId
    )
      outcome = { admissionState: "unknown" };
    // 重载后没有内存中的归属记录。待发送按逻辑项目查询，普通命令仍按执行项目找回。
    if (!gatewayOwner && owner !== fallbackOwner && outcome.admissionState === "notFound") {
      owner = fallbackOwner;
      outcome = await read();
    }
    const request = { projectId: project.id, requestId };
    const draftThreads = Object.entries(project.configurations).flatMap(([id, configuration]) =>
      taskDraftTimeZone(configuration) ? [id] : [],
    );
    if (shouldReadDraft(outcome.admissionState, draftThreads, client.writable("tasks.read"))) {
      const draft = await client.workbench("tasks.read", {
        operation: "receipt",
        ...request,
      });
      checkConnection();
      if (draftReceiptMatches(draft, requestId, draftThreads)) {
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
      shouldReadNative(outcome.admissionState, gatewayOwner, client.writable("desktop.command"))
    ) {
      // 配置等原生提交由 Host 工作台日志保存，按同一编号核对原回执。
      const native = await client.workbench("desktop.command", {
        command: "reconcile",
        request,
      });
      checkConnection();
      const original = nativeReceiptMatches(native, requestId);
      if (original) outcome = JSON.parse(JSON.stringify(original));
    }
    const key = JSON.stringify([hostId, owner]);
    // 同一连接上的并发核对也会乱序。最后一次读取未确认时，调用方和订阅者都保留已有回执。
    const records = commandOutcomes.get(key);
    const previous = records?.[requestId];
    if (previous && confirmed(previous) && !confirmed(outcome)) outcome = previous;
    else {
      commandOutcomes.set(key, { ...records, [requestId]: outcome });
      publish();
    }
    return { outcomes: { [requestId]: outcome } };
  }

  return {
    admitTracked,
    reconcile,
    closedSide: closedSidePublisher(client, commandOutcomes, target, publish),
    outcomes: commandOutcomes as ReadonlyMap<string, Record<string, JsonObject>>,
  };
}

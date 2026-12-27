import { isPlainRecord, preDispatchError } from "../../shared/hostRpcError";
import { requireLowerUuid, requireNonEmptyId } from "../../shared/commandIdentity";
import {
  getWatchableChildId,
  onCreateResolved,
  type SideOwner,
  type SideSlot,
} from "../../../client-ts/src/side-chat-session/side-chat-session.ts";
import type { SidePolicyKind, SideRecoverResult, SideStartResult } from "../chat/types";

// 直接回执和恢复回执共用同一晋升条件。缺少关联身份或仍是占位符时保留原账本。
export function resolveExecutableCreate(
  owner: SideOwner,
  slot: SideSlot | undefined,
  receipt: SideStartResult | SideRecoverResult | undefined,
) {
  if (!slot || !receipt?.requestId || ("confirmed" in receipt && receipt.confirmed !== true)) return;
  const failed = "confirmed" in receipt && (receipt.status === "failed" || receipt.accepted === false);
  const [next] = onCreateResolved(
    [slot],
    owner,
    receipt.requestId,
    failed
      ? { kind: "failed", error: receipt.message ?? "" }
      : { kind: "success", childId: typeof receipt.threadId === "string" ? receipt.threadId : "" },
  ).state;
  if (next === slot) return;
  if (next?.status === "failed") return { kind: "failed" } as const;
  const childId = next && getWatchableChildId(next);
  if (childId) return { kind: "watching", childId } as const;
}

export type SideAllowlistValidationOptions = {
  sideExecutableV2: boolean;
  canManage: boolean;
  canSubmit: boolean;
  /** 目标旁聊线程已通过 session.watch 确认的策略；对 `send` 必须已知，未知禁止发送。 */
  targetPolicy?: SidePolicyKind;
};

const SIDE_OPS = new Set(["list", "context", "start", "send", "recover", "create", "close"]);

/**
 * 薄传输层旁聊能力门禁与路由（`side` / `reconcile`）：
 * - 仅校验操作白名单、能力/权限门禁、幂等 UUID 及 `recover(areal/turn/start) -> reconcile` 路由；
 * - 业务字段长度、模式与语义校验完全交由 Host 权威裁决。
 */
export function validateSideDesktopCommand(
  params: unknown,
  options: SideAllowlistValidationOptions,
): {
  command: "side" | "reconcile";
  sourceId?: string;
  request: Record<string, unknown>;
} {
  if (!options.canManage) throw preDispatchError("Side chat requires manage permission");
  if (!isPlainRecord(params) || !isPlainRecord(params.request)) {
    throw preDispatchError("Invalid desktop.command/side params");
  }
  const projectId = requireNonEmptyId(params.projectId, "projectId");
  const sourceId =
    params.sourceId !== undefined ? requireNonEmptyId(params.sourceId, "sourceId") : undefined;
  const req = params.request;
  const op = req.operation;
  if (typeof op !== "string" || !SIDE_OPS.has(op)) {
    throw preDispatchError(`Unsupported desktop.command/side operation: ${String(op)}`);
  }
  if (op === "start" || op === "send" || op === "create") {
    if (!options.canSubmit) throw preDispatchError("Side chat submission requires submit permission");
    requireLowerUuid(req.requestId, "requestId");
  }
  if (op === "send") {
    if (!options.targetPolicy) {
      throw preDispatchError("Side thread policy unconfirmed; watch thread before sending");
    }
    if (options.targetPolicy === "sideExecutableV2" && !options.sideExecutableV2) {
      throw preDispatchError("Executable side-chat unavailable (sideExecutableV2 disabled)");
    }
  }
  if (op === "create" || op === "close") {
    if (!options.sideExecutableV2) {
      throw preDispatchError("Executable side-chat unavailable (sideExecutableV2 disabled)");
    }
    requireLowerUuid(req.requestId, "requestId");
  }
  if (op === "recover") {
    const reqProjectId = requireNonEmptyId(req.projectId ?? projectId, "request.projectId");
    const reqId = requireLowerUuid(req.requestId, "requestId");
    if (req.method === "areal/turn/start") {
      requireNonEmptyId(req.threadId, "threadId");
      return {
        command: "reconcile",
        ...(sourceId ? { sourceId } : {}),
        request: { projectId: reqProjectId, requestId: reqId },
      };
    }
    if (
      (req.method === "areal/side/create" || req.method === "areal/side/close") &&
      !options.sideExecutableV2
    ) {
      throw preDispatchError("Executable side-chat unavailable (sideExecutableV2 disabled)");
    }
  }
  return {
    command: "side",
    ...(sourceId ? { sourceId } : {}),
    request: { ...req, projectId: requireNonEmptyId(req.projectId ?? projectId, "request.projectId") },
  };
}

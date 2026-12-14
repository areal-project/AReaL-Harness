import { useEffect, useState } from "react";
import type { BotEventNotification, BotGatewayStatus, BotServices } from "../host-bots.js";

export type RailAmbientStatus = "none" | "working" | "attention" | "failed" | "unread";

type OwnershipIdentity = {
  key: string;
  gatewayUrl: string;
  userId: string;
  authEpoch: number;
  serviceGeneration: string;
};

function isConfiguredSignedIn(status: BotGatewayStatus | null | undefined): boolean {
  return Boolean(
    status &&
    status.gatewayUrlSource !== "unconfigured" &&
    status.signedIn === true &&
    typeof status.user?.id === "string" &&
    status.user.id.length > 0,
  );
}

function buildOwnershipKey(
  gatewayUrl: string,
  userId: string,
  authEpoch: number | undefined,
  serviceGeneration: string,
): string {
  return `${gatewayUrl}::${userId}::${authEpoch ?? 0}::${serviceGeneration}`;
}

/**
 * 左侧应用栏 Bots 入口环境状态点：
 * - 仅订阅 `BotServices.onEvent`（绝不直接调用内部 `subscribeBotEvents`）；
 * - 仅在已明确配置网关且已登录、且存在可选 `listUserApprovals` 时拉取待审批列表，
 *   未配置或配置未知时保持 `"none"` 且零 HTTP 请求；
 * - 异步结果按 `(gatewayUrl, userId, authEpoch, serviceGeneration)` 与事件序号双向校验，
 *   登出、切换账号、服务代际变化或卸载时立即清空并丢弃迟到响应。
 */
export function useBotsRailStatus({
  bots,
  enabled,
  serviceGeneration = "",
}: {
  bots: BotServices | undefined;
  enabled: boolean;
  serviceGeneration?: string;
}): RailAmbientStatus {
  const [status, setStatus] = useState<RailAmbientStatus>("none");

  useEffect(() => {
    if (!enabled || !bots) {
      setStatus("none");
      return;
    }

    let disposed = false;
    let eventSeq = 0;
    let ownership: OwnershipIdentity | null = null;
    let knownGatewayUrl = "";
    let knownGatewayUrlSource: BotGatewayStatus["gatewayUrlSource"] | undefined;
    const pendingApprovalIds = new Set<string>();
    let hasGenericPendingApproval = false;
    const activeBotIds = new Set<string>();

    const recompute = () => {
      if (disposed) return;
      if (!ownership) {
        setStatus("none");
        return;
      }
      if (pendingApprovalIds.size > 0 || hasGenericPendingApproval) {
        setStatus("attention");
      } else if (activeBotIds.size > 0) {
        setStatus("working");
      } else {
        setStatus("none");
      }
    };

    const clearState = () => {
      pendingApprovalIds.clear();
      hasGenericPendingApproval = false;
      activeBotIds.clear();
      recompute();
    };

    const fetchPendingApprovals = (target: OwnershipIdentity) => {
      const listApprovals = bots.listUserApprovals;
      if (typeof listApprovals !== "function") return;
      const startSeq = eventSeq;
      let pending: ReturnType<NonNullable<BotServices["listUserApprovals"]>>;
      try {
        pending = listApprovals();
      } catch {
        return;
      }
      void Promise.resolve(pending)
        .then((result) => {
          // 归属身份变更、已卸载、或请求发起后已有更新的实时事件到达时丢弃迟到列表结果。
          if (disposed || ownership?.key !== target.key || startSeq < eventSeq) return;
          if (!result?.ok || !result.data) return;
          pendingApprovalIds.clear();
          hasGenericPendingApproval = false;
          for (const approval of result.data.approvals ?? []) {
            if (approval?.id && (!approval.status || approval.status === "pending")) {
              pendingApprovalIds.add(approval.id);
            }
          }
          recompute();
        })
        .catch(() => {});
    };

    const applyGatewayStatus = (nextStatus: BotGatewayStatus | null | undefined) => {
      if (disposed) return;
      if (nextStatus) {
        knownGatewayUrl = nextStatus.gatewayUrl;
        knownGatewayUrlSource = nextStatus.gatewayUrlSource;
      }
      if (!isConfiguredSignedIn(nextStatus)) {
        eventSeq += 1;
        ownership = null;
        clearState();
        return;
      }
      const userId = nextStatus!.user!.id;
      const authEpoch = nextStatus!.authEpoch ?? 0;
      const nextKey = buildOwnershipKey(
        nextStatus!.gatewayUrl,
        userId,
        authEpoch,
        serviceGeneration,
      );
      if (ownership?.key === nextKey) return;
      eventSeq += 1;
      ownership = {
        key: nextKey,
        gatewayUrl: nextStatus!.gatewayUrl,
        userId,
        authEpoch,
        serviceGeneration,
      };
      clearState();
      fetchPendingApprovals(ownership);
    };

    const unsubscribe = bots.onEvent((ev: BotEventNotification) => {
      if (disposed) return;
      switch (ev.kind) {
        case "configChanged": {
          applyGatewayStatus(ev.status);
          return;
        }
        case "authChanged": {
          if (!ev.signedIn || !ev.user?.id) {
            eventSeq += 1;
            ownership = null;
            clearState();
            return;
          }
          // 仅在网关已知已配置时建立归属并发起审批拉取；配置未知/未配置时不发 HTTP 请求。
          if (!knownGatewayUrlSource || knownGatewayUrlSource === "unconfigured") {
            return;
          }
          const authEpoch = ev.authEpoch ?? ownership?.authEpoch ?? 0;
          const nextKey = buildOwnershipKey(
            knownGatewayUrl,
            ev.user.id,
            authEpoch,
            serviceGeneration,
          );
          if (ownership?.key === nextKey) return;
          eventSeq += 1;
          ownership = {
            key: nextKey,
            gatewayUrl: knownGatewayUrl,
            userId: ev.user.id,
            authEpoch,
            serviceGeneration,
          };
          clearState();
          fetchPendingApprovals(ownership);
          return;
        }
        case "streamStateChanged": {
          if (ev.state.phase === "disconnected") {
            if (activeBotIds.size > 0) {
              eventSeq += 1;
              activeBotIds.clear();
              recompute();
            }
          } else if (ev.state.phase === "connected" && ownership) {
            fetchPendingApprovals(ownership);
          }
          return;
        }
        case "gatewayEvent": {
          if (!ownership) return;
          const frame = ev.event;
          switch (frame.type) {
            case "approval.created": {
              eventSeq += 1;
              const payload = frame.payload as { id?: string; status?: string } | undefined;
              if (payload?.id) {
                if (!payload.status || payload.status === "pending") {
                  pendingApprovalIds.add(payload.id);
                }
              } else {
                hasGenericPendingApproval = true;
              }
              recompute();
              return;
            }
            case "approval.resolved": {
              eventSeq += 1;
              const payload = frame.payload as { id?: string } | undefined;
              if (payload?.id) pendingApprovalIds.delete(payload.id);
              hasGenericPendingApproval = false;
              recompute();
              return;
            }
            case "bot.activity": {
              const botId = frame.botId;
              if (!botId) return;
              const active = Boolean((frame.payload as { active?: boolean } | undefined)?.active);
              eventSeq += 1;
              if (active) activeBotIds.add(botId);
              else activeBotIds.delete(botId);
              recompute();
              return;
            }
            case "bot.deleted": {
              const payload = frame.payload as { id?: string } | undefined;
              const targetId = payload?.id || frame.botId;
              if (!targetId || !activeBotIds.has(targetId)) return;
              eventSeq += 1;
              activeBotIds.delete(targetId);
              recompute();
              return;
            }
            default:
              return;
          }
        }
      }
    });

    if (
      typeof bots.available === "function" &&
      bots.available() &&
      typeof bots.status === "function"
    ) {
      void Promise.resolve()
        .then(() => bots.status())
        .then((initialStatus) => {
          if (disposed || ownership) return;
          applyGatewayStatus(initialStatus);
        })
        .catch(() => {
          // 网关配置未知时保持静默，不发起 HTTP 请求。
        });
    }

    return () => {
      disposed = true;
      eventSeq += 1;
      ownership = null;
      unsubscribe();
      pendingApprovalIds.clear();
      hasGenericPendingApproval = false;
      activeBotIds.clear();
      setStatus("none");
    };
  }, [bots, enabled, serviceGeneration]);

  return status;
}

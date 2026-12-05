import { ConfirmDialog } from "@areal/ui";
import { useEffect, useRef, useState } from "react";
import { Button } from "./components/ui/button.js";
import { FeedbackNotice } from "./FeedbackNotice.js";
import { dismissToast, toast, type ToastTone } from "./components/ui/toast.js";
import { useI18n, type MessageId } from "./i18n/IntlProvider.js";
import type { Snapshot } from "./services.js";

export type BackendStatusAction = "update" | "check" | "reconnect" | "recover" | "status";

export type BackendStatusProps = {
  connection: Snapshot["connection"];
  update: Snapshot["backendUpdate"];
  lifecycle?: Snapshot["lifecycle"];
  summary?: Snapshot["serviceSummary"];
  currentCommands?: boolean;
  pending: boolean;
  error: string;
  detail?: string;
  onAction: (action: BackendStatusAction, requestId?: string) => void;
};

export function OfflineHandoffRecoverDialog({
  open,
  requestId,
  pending,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  requestId?: string;
  pending: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (requestId?: string) => void;
}) {
  const { t } = useI18n();
  const confirmedRequestRef = useRef<string | undefined>(requestId);
  useEffect(() => {
    if (open) {
      // 若待恢复记录在弹窗打开期间发生变化，立即关闭弹窗并要求重新确认，绝不把 A 改绑到 B。
      if (confirmedRequestRef.current !== requestId) {
        onOpenChange(false);
      }
    } else {
      confirmedRequestRef.current = requestId;
    }
  }, [open, requestId, onOpenChange]);
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      tone="warning"
      title={t("startup.recoverConfirmTitle")}
      description={t("startup.recoverConfirmDescription")}
      impact={t("startup.recoverConfirmImpact")}
      confirmLabel={t("startup.recoverConfirmAction")}
      cancelLabel={t("startup.recoverConfirmCancel")}
      pending={pending}
      pendingLabel={t("startup.recoverConfirmPending")}
      onConfirm={() => {
        const target = confirmedRequestRef.current ?? requestId;
        onOpenChange(false);
        onConfirm(target);
      }}
    />
  );
}

function backendPresentation({
  connection,
  update,
  lifecycle,
  summary,
  currentCommands,
  error,
  detail,
}: BackendStatusProps) {
  let message: Extract<MessageId, `backend.${string}`>;
  let diagnostic: string | undefined;
  let tone: ToastTone = "warning";
  let action: BackendStatusAction | undefined;
  if (lifecycle?.error) {
    message = "backend.operationFailed";
    diagnostic = error || lifecycle.error;
    tone = "error";
    action = "check";
  } else if (lifecycle?.recovery) {
    message = "backend.operationUnconfirmed";
    diagnostic = error || lifecycle.recovery.message;
    action = "check";
  } else if (
    lifecycle?.phase &&
    ["acceptedPending", "admissionUnconfirmed", "partial", "settlementIncomplete"].includes(
      lifecycle.phase,
    )
  ) {
    message =
      lifecycle.phase === "acceptedPending"
        ? "backend.operationPending"
        : "backend.operationUnconfirmed";
    diagnostic = error || lifecycle.message;
    action = "check";
  } else if (connection?.recovery === "check") {
    message = "backend.operationUnconfirmed";
    diagnostic = error || connection.message || detail;
    action = "check";
  } else if (update?.state === "applying") {
    message = "backend.updating";
    tone = "info";
    action = "update";
  } else if (connection?.state === "connecting") {
    message = "backend.reconnecting";
    diagnostic = error || connection.message || detail;
    tone = "info";
  } else if (connection?.state === "unavailable") {
    message = "backend.unavailable";
    diagnostic = error || connection.message || detail;
    action = "reconnect";
  } else if (connection?.state === "ready" && update?.state === "failed") {
    message = "backend.updateFailed";
    diagnostic = error || update.message;
    tone = "error";
    action = "update";
  } else if (connection?.state === "ready" && update?.state === "pending") {
    if (update.kind === "unresolved") {
      // 未决交接不能误导用户“任务继续运行”或直接盲目重发更新，必须先检查原状态。
      message = "backend.operationUnconfirmed";
      diagnostic = error || update.message;
      tone = "warning";
      action = "check";
    } else {
      message =
        update.hostManaged === true && update.kind === "busy"
          ? "backend.updateAutomatic"
          : "backend.updatePending";
      diagnostic = error || update.message;
      tone = "info";
      action = "update";
    }
  } else if (connection?.state === "ready" && currentCommands === false) {
    message = "backend.updateRequired";
    diagnostic = error;
    action = "update";
  } else if (connection?.state === "ready") {
    return null;
  } else {
    message = summary?.state === "stopped" ? "backend.stopped" : "backend.checkState";
    diagnostic = error || detail;
    action = "status";
  }
  const notify = [
    "backend.operationFailed",
    "backend.operationUnconfirmed",
    "backend.unavailable",
    "backend.updateFailed",
  ].includes(message);
  return { message, diagnostic, tone, action, notify };
}

export function BackendStatusNotice(props: BackendStatusProps) {
  const { t } = useI18n();
  const presentation = backendPresentation(props);
  const message = presentation?.message;
  const tone = presentation?.tone;
  const key = presentation?.notify
    ? `${props.lifecycle?.recovery?.requestId ?? props.lifecycle?.requestId ?? ""}:${presentation.message}`
    : "";
  const onAction = useRef(props.onAction);
  onAction.current = props.onAction;
  useEffect(() => {
    if (!key || !message || !tone) return;
    const announce = () => {
      toast(t(message), tone, {
        key: `backend:${key}`,
        actions: (
          <>
            {presentation.action === "reconnect" && (
              <Button variant="ghost" size="sm" onClick={() => onAction.current("reconnect")}>
                {t("backend.reconnect")}
              </Button>
            )}
            {presentation.action === "update" && (
              <Button variant="ghost" size="sm" onClick={() => onAction.current("update")}>
                {t("backend.update")}
              </Button>
            )}
            {presentation.action === "check" && (
              <Button variant="ghost" size="sm" onClick={() => onAction.current("check")}>
                {t("backend.check")}
              </Button>
            )}
            <Button variant="ghost" size="sm" onClick={() => onAction.current("status")}>
              {t("recovery.details")}
            </Button>
          </>
        ),
      });
    };
    if (message === "backend.unavailable") {
      // 短暂断线交给现有连接所有者恢复，仅持续不可用时打断用户。
      const timer = window.setTimeout(announce, 8000);
      return () => {
        window.clearTimeout(timer);
        dismissToast(`backend:${key}`);
      };
    }
    announce();
    return () => dismissToast(`backend:${key}`);
  }, [key, message, tone, presentation?.action, t]);
  return null;
}

export function BackendServiceStatus(props: BackendStatusProps & { updateSettings?: boolean }) {
  const { t } = useI18n();
  const [recoverConfirmOpen, setRecoverConfirmOpen] = useState(false);
  const canRecoverOffline = props.lifecycle?.recovery?.canRecover === true;
  useEffect(() => {
    if (!canRecoverOffline) setRecoverConfirmOpen(false);
  }, [canRecoverOffline]);
  const presentation = backendPresentation(props);
  if (
    !presentation ||
    (props.updateSettings &&
      (props.connection?.state !== "ready" || (!props.update && presentation.action !== "update")))
  )
    return null;
  const { message, diagnostic, tone, action } = presentation;
  const { lifecycle, pending, update, onAction } = props;
  const applying = action === "update" && (pending || update?.state === "applying");
  // 后台设置页的操作状态和控件属于页面内容，不能随操作通知消失。
  return (
    <div data-testid="backend-service-status">
      <FeedbackNotice
        transient={false}
        tone={tone}
        message={t(applying ? "backend.updating" : message)}
        detail={props.updateSettings ? props.error : diagnostic}
        actions={
          <>
            {!props.updateSettings && lifecycle?.recovery && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending}
                onClick={() =>
                  canRecoverOffline ? setRecoverConfirmOpen(true) : onAction("recover")
                }
              >
                {t("backend.recover")}
              </Button>
            )}
            {props.updateSettings && action !== "update" ? (
              <Button variant="outline" size="sm" onClick={() => onAction("status")}>
                {t("recovery.details")}
              </Button>
            ) : (
              action &&
              action !== "status" && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={pending || update?.state === "applying"}
                  onClick={() => onAction(action)}
                >
                  {t(
                    applying
                      ? "backend.updatingAction"
                      : action === "update"
                        ? "backend.update"
                        : action === "check"
                          ? "backend.check"
                          : "backend.reconnect",
                  )}
                </Button>
              )
            )}
          </>
        }
      />
      {!props.updateSettings && canRecoverOffline && (
        <OfflineHandoffRecoverDialog
          open={recoverConfirmOpen}
          requestId={lifecycle?.recovery?.requestId}
          pending={pending}
          onOpenChange={setRecoverConfirmOpen}
          onConfirm={(requestId) => onAction("recover", requestId)}
        />
      )}
    </div>
  );
}

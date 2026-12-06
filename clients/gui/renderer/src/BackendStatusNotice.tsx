import { useEffect, useRef } from "react";
import { Button } from "./components/ui/button.js";
import { FeedbackNotice } from "./FeedbackNotice.js";
import { dismissToast, toast, type ToastTone } from "./components/ui/toast.js";
import { useI18n, type MessageId } from "./i18n/IntlProvider.js";
import type { Snapshot } from "./services.js";

export type BackendStatusAction = "check" | "reconnect" | "status";

export type BackendStatusProps = {
  connection: Snapshot["connection"];
  lifecycle?: Snapshot["lifecycle"];
  summary?: Snapshot["serviceSummary"];
  currentCommands?: boolean;
  pending: boolean;
  error: string;
  detail?: string;
  onAction: (action: BackendStatusAction) => void;
};

function backendPresentation({
  connection,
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
  } else if (connection?.state === "connecting") {
    message = "backend.reconnecting";
    diagnostic = error || connection.message || detail;
    tone = "info";
  } else if (connection?.state === "unavailable") {
    message = "backend.unavailable";
    diagnostic = error || connection.message || detail;
    action = "reconnect";
  } else if (connection?.state === "ready" && currentCommands === false) {
    message = "backend.updateRequired";
    diagnostic = error;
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
  ].includes(message);
  return { message, diagnostic, tone, action, notify };
}

export function BackendStatusNotice(props: BackendStatusProps) {
  const { t } = useI18n();
  const presentation = backendPresentation(props);
  const message = presentation?.message;
  const tone = presentation?.tone;
  const key = presentation?.notify
    ? `${props.lifecycle?.requestId ?? ""}:${presentation.message}`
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

export function BackendServiceStatus(props: BackendStatusProps) {
  const { t } = useI18n();
  const presentation = backendPresentation(props);
  if (!presentation) return null;
  const { action, message, diagnostic, tone } = presentation;
  return (
    <div data-testid="backend-service-status">
      <FeedbackNotice
        transient={false}
        tone={tone}
        message={t(message)}
        detail={diagnostic}
        actions={
          action &&
          action !== "status" && (
            <Button
              variant="outline"
              size="sm"
              disabled={props.pending}
              onClick={() => props.onAction(action)}
            >
              {t(action === "check" ? "backend.check" : "backend.reconnect")}
            </Button>
          )
        }
      />
    </div>
  );
}

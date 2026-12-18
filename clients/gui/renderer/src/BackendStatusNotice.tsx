import { Button } from "@areal/ui-web";
import { useEffect, useRef } from "react";
import { FeedbackNotice } from "./FeedbackNotice.js";
import { dismissToast, toast, type ToastTone } from "./state/toastBus.js";
import { useI18n, type MessageId } from "./i18n/IntlProvider.js";
import { Disclosure } from "@areal/ui-web";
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

type Blocker = NonNullable<NonNullable<Snapshot["lifecycle"]>["blocker"]>;

export function blockerReason(blocker: Blocker) {
  if (blocker.reason === "workspaceMissing") return "backend.missingDirectory";
  if (blocker.state === "completed" || blocker.state === "blocked") return "backend.actionSettled";
  if (blocker.reason === "preparing") return "backend.preparing";
  return "backend.unknownAction";
}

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
  const blocker = lifecycle?.blocker;
  if (blocker) {
    message = blocker.projectName ? "backend.quitBlocked" : "backend.quitBlockedUnnamed";
    diagnostic = [
      lifecycle.requestId,
      blocker.projectId,
      blocker.method,
      blocker.blockerRequestId,
      blocker.generation,
      blocker.stage,
      blocker.state,
      blocker.reason,
      error,
    ]
      .filter(Boolean)
      .join("\n");
    tone = "error";
    if (blocker.state !== "completed" && blocker.state !== "blocked") action = "check";
  } else if (lifecycle?.error) {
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
  const notify =
    !!blocker ||
    ["backend.operationFailed", "backend.operationUnconfirmed", "backend.unavailable"].includes(
      message,
    );
  return { message, diagnostic, tone, action, notify };
}

export function BackendStatusNotice(props: BackendStatusProps & { initialReleased: boolean }) {
  const { t } = useI18n();
  const presentation = props.initialReleased ? backendPresentation(props) : null;
  const blocker = props.lifecycle?.blocker;
  const message = presentation && t(presentation.message, { project: blocker?.projectName });
  const action = !blocker ? presentation?.action : undefined;
  const tone = presentation?.tone;
  const key = presentation?.notify
    ? `${props.lifecycle?.requestId ?? ""}:${blocker?.blockerRequestId ?? presentation.message}`
    : "";
  const onAction = useRef(props.onAction);
  onAction.current = props.onAction;
  useEffect(() => {
    if (!key || !message || !tone) return;
    const announce = () => {
      toast(message, tone, {
        requestId: props.lifecycle?.requestId,
        key: `backend:${key}`,
        actions: (
          <>
            {action === "reconnect" && (
              <Button variant="ghost" size="sm" onClick={() => onAction.current("reconnect")}>
                {t("backend.reconnect")}
              </Button>
            )}
            {action === "check" && (
              <Button variant="ghost" size="sm" onClick={() => onAction.current("check")}>
                {t("backend.check")}
              </Button>
            )}
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                dismissToast(`backend:${key}`);
                onAction.current("status");
              }}
            >
              {t("recovery.details")}
            </Button>
          </>
        ),
      });
    };
    if (presentation.message === "backend.unavailable") {
      // 短暂断线交给现有连接所有者恢复，仅持续不可用时打断用户。
      const timer = window.setTimeout(announce, 8000);
      return () => {
        window.clearTimeout(timer);
        dismissToast(`backend:${key}`);
      };
    }
    announce();
    return () => dismissToast(`backend:${key}`);
  }, [key, message, tone, presentation?.message, action, props.lifecycle?.requestId, t]);
  return null;
}

export function BackendServiceStatus(props: BackendStatusProps) {
  const { t } = useI18n();
  const presentation = backendPresentation(props);
  if (!presentation) return null;
  const { action, message, diagnostic, tone } = presentation;
  const blocker = props.lifecycle?.blocker;
  return (
    <div data-testid="backend-service-status">
      <FeedbackNotice
        layout="stacked"
        busy={props.pending}
        tone={tone}
        message={
          blocker
            ? [t(message, { project: blocker.projectName }), t(blockerReason(blocker))].join(" ")
            : t(message)
        }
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
              {t(
                action === "check"
                  ? blocker?.reason === "preparing"
                    ? "backend.recheck"
                    : "backend.check"
                  : "backend.reconnect",
              )}
            </Button>
          )
        }
      />
      {blocker?.workspace && (
        <Disclosure variant="text-action" title={t("backend.inspectWorkspace")}>
          {blocker.hidden && <p>{t("backend.hiddenWorkspace")}</p>}
          <code className="break-all select-text">{blocker.workspace}</code>
        </Disclosure>
      )}
    </div>
  );
}

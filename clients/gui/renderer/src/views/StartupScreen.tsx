import { HostPrerequisiteGuide } from "../HostPrerequisiteGuide.js";
import { useEffect, useState, type ReactNode } from "react";
import startupIcon from "../../../app/assets/icon-1024.png";
import { useI18n } from "../i18n/IntlProvider.js";
import { Button } from "../components/ui/button.js";
import { Spinner } from "../components/ui/spinner.js";
import { SettingsDisclosure } from "../settings/SettingsDisclosure.js";
import { useIsQuitting } from "../QuitProgressDialog.js";
import {
  buildMinimalRedactedSummary,
  buildPrefilledGithubIssueUrl,
} from "../resilience/feedbackLinks.js";
import { preloadWorkbenchSettings } from "./LazyWorkbenchSettings.js";
import { OfflineHandoffRecoverDialog, type BackendStatusAction } from "../BackendStatusNotice.js";
import type { PlatformServices, Snapshot } from "../services.js";
import type { RecoveryFailure } from "../recoveryPresentation.js";

type StartupScreenState = {
  connection: Snapshot["connection"];
  lifecycle: Snapshot["lifecycle"];
  lifecycleBlocked: boolean;
  delayed: boolean;
  restoration: { failed: boolean; refreshing: boolean; error: string; failure?: RecoveryFailure };
  backend: { pending: boolean; error: string };
};

export function StartupScreen({
  services,
  state,
  settingsPage,
  onCloseSettings,
  onSettings,
  onRetry,
  onBackendAction,
  onQuit,
}: {
  services: PlatformServices;
  state: StartupScreenState;
  settingsPage?: ReactNode;
  onCloseSettings: () => void;
  onSettings: () => void;
  onRetry: () => void;
  onBackendAction: (kind: BackendStatusAction, requestId?: string) => void;
  onQuit: () => void;
}) {
  const { t } = useI18n();
  const appQuitting = useIsQuitting();
  // 只有已确认的失败或待核对恢复态才展示恢复操作；普通连接等待仍属于 loading。
  const failed =
    state.restoration.failed ||
    state.connection?.state === "unavailable" ||
    !!state.lifecycle?.error;
  const actionable = failed || !!state.lifecycle?.recovery || state.lifecycleBlocked;
  const delayed = state.delayed && !actionable;
  const busy =
    state.backend.pending ||
    state.restoration.refreshing ||
    state.connection?.state === "connecting";
  const reconnect =
    (state.connection?.state === "unavailable" &&
      state.connection.recovery !== "check" &&
      !state.lifecycleBlocked) ||
    delayed;
  const details =
    state.backend.error ||
    state.restoration.failure?.message || // raw-error-ok: 只进详情
    state.restoration.error ||
    state.lifecycle?.error ||
    state.lifecycle?.recovery?.message ||
    state.lifecycle?.message ||
    state.connection?.message;
  const [slowHint, setSlowHint] = useState(false);
  const [copiedDiagnostic, setCopiedDiagnostic] = useState(false);
  const [recoverConfirmOpen, setRecoverConfirmOpen] = useState(false);
  const [quitRequested, setQuitRequested] = useState(false);
  const quitting = appQuitting || quitRequested;
  const canRecoverOffline = state.lifecycle?.recovery?.canRecover === true;
  const copyStartupSummary = () => {
    const summary = buildMinimalRedactedSummary({
      surface: "startup",
      reasons: [
        ...(state.connection?.state ? [`connection:${state.connection.state}`] : []),
        ...(state.restoration.failed ? ["restorationFailed"] : []),
      ],
    });
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(summary).then(
        () => setCopiedDiagnostic(true),
        () => {},
      );
    }
  };
  const openStartupFeedback = () => {
    const url = buildPrefilledGithubIssueUrl({
      surface: "startup",
      reasons: [
        ...(state.connection?.state ? [`connection:${state.connection.state}`] : []),
        ...(state.restoration.failed ? ["restorationFailed"] : []),
      ],
    });
    if (services.openExternal) {
      void services.openExternal(url).catch(() => {});
    } else if (typeof window !== "undefined") {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  };
  useEffect(() => {
    preloadWorkbenchSettings();
  }, []);
  useEffect(() => {
    setSlowHint(false);
    if (failed) return;
    const timer = window.setTimeout(() => setSlowHint(true), 3000);
    return () => window.clearTimeout(timer);
  }, [failed]);
  useEffect(() => {
    if (!canRecoverOffline) setRecoverConfirmOpen(false);
  }, [canRecoverOffline]);
  useEffect(() => {
    if (state.backend.error) setQuitRequested(false);
  }, [state.backend.error]);
  const showRecoveryActions = actionable || delayed || slowHint;
  const showQuitAction =
    services.capabilities?.native !== false && (actionable || delayed || slowHint);
  const hasRetryView = failed && state.restoration.failed;
  const hasBackendAction = (actionable || delayed) && services.capabilities?.native !== false;
  const showDiagnosticsDisclosure = actionable || delayed;
  const requestQuit = () => {
    setQuitRequested(true);
    onQuit();
  };
  return (
    <div className="startup-screen" data-testid="startup-loading">
      <div className="startup-drag-region" aria-hidden="true" />
      {settingsPage !== undefined ? (
        <div className="startup-settings">
          <Button variant="ghost" size="sm" onClick={onCloseSettings}>
            {t("startup.back")}
          </Button>
          {settingsPage}
        </div>
      ) : (
        <div
          className="startup-content"
          data-state={quitting ? "quitting" : actionable ? "error" : "loading"}
        >
          <img src={startupIcon} alt="AReaL Harness" width={48} height={48} />
          <h1 className="startup-brand">AReaL Harness</h1>
          {quitting ? (
            <div className="startup-quitting" role="status">
              <Spinner className="size-4 shrink-0" />
              <p className="startup-status">{t("startup.quitting")}</p>
            </div>
          ) : state.connection?.prerequisite ? (
            <HostPrerequisiteGuide
              prerequisite={state.connection.prerequisite}
              services={services}
              pending={busy}
              onRetry={() => onBackendAction("reconnect")}
            />
          ) : (
            <>
              {!actionable && (
                <div className="startup-progress" aria-hidden="true">
                  <span className="startup-progress-bar" />
                </div>
              )}
              <p
                className={actionable ? "startup-status startup-status-error" : "startup-status"}
                role={actionable ? "alert" : "status"}
              >
                {t(actionable ? "startup.failed" : delayed ? "startup.delayed" : "startup.loading")}
              </p>
              {showRecoveryActions && (
                <div className="startup-recovery">
                  {actionable && canRecoverOffline && (
                    <p className="startup-hint">{t("startup.recoverHint")}</p>
                  )}
                  {(hasRetryView || hasBackendAction) && (
                    <div className="startup-actions">
                      {hasRetryView && (
                        <Button variant="default" size="sm" disabled={busy} onClick={onRetry}>
                          {t("recovery.retryView")}
                        </Button>
                      )}
                      {hasBackendAction && (
                        <>
                          {canRecoverOffline && (
                            <Button
                              variant={hasRetryView ? "outline" : "default"}
                              size="sm"
                              disabled={busy}
                              onClick={() => setRecoverConfirmOpen(true)}
                            >
                              {t("startup.recover")}
                            </Button>
                          )}
                          <Button
                            variant={
                              delayed || hasRetryView || canRecoverOffline ? "outline" : "default"
                            }
                            size="sm"
                            disabled={delayed ? state.backend.pending : busy}
                            onClick={() => onBackendAction(reconnect ? "reconnect" : "check")}
                          >
                            {t(reconnect ? "startup.reconnect" : "startup.check")}
                          </Button>
                          {state.lifecycle?.recovery && !canRecoverOffline && (
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={busy}
                              onClick={() => onBackendAction("recover")}
                            >
                              {t("startup.recover")}
                            </Button>
                          )}
                        </>
                      )}
                    </div>
                  )}
                  <div className="startup-quiet-links">
                    <Button variant="ghost" size="sm" onClick={onSettings}>
                      {t(actionable ? "recovery.checkSettings" : "startup.openSettings")}
                    </Button>
                    {showQuitAction && (
                      <>
                        <span className="startup-quiet-sep" aria-hidden="true">
                          ·
                        </span>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={state.backend.pending}
                          onClick={requestQuit}
                        >
                          {t("startup.quit")}
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              )}
              {showDiagnosticsDisclosure && (
                <SettingsDisclosure
                  title={t(actionable && details ? "recovery.details" : "startup.diagnostics")}
                >
                  <div className="startup-diag-actions">
                    <Button variant="secondary" size="sm" onClick={copyStartupSummary}>
                      {t(copiedDiagnostic ? "bugReport.copiedSummary" : "bugReport.copySummary")}
                    </Button>
                    <Button variant="ghost" size="sm" onClick={openStartupFeedback}>
                      {t("bugReport.recallAction")}
                    </Button>
                  </div>
                  {details ? <pre>{details}</pre> : null}
                </SettingsDisclosure>
              )}
              {canRecoverOffline && (
                <OfflineHandoffRecoverDialog
                  open={recoverConfirmOpen}
                  requestId={state.lifecycle?.recovery?.requestId}
                  pending={busy}
                  onOpenChange={setRecoverConfirmOpen}
                  onConfirm={(requestId) => onBackendAction("recover", requestId)}
                />
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

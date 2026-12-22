import { noticeText, safeDiagnostic } from "../errors/errorCopy.js";
import { StartupSurface } from "@areal/harness-ui/compositions";
import { ArchiveIcon, ShieldCheckIcon } from "lucide-react";
import { Button, Spinner } from "@areal/ui-web";
import { HostPrerequisiteGuide } from "../HostPrerequisiteGuide.js";
import { useEffect, useState, type ReactNode } from "react";
import startupIcon from "../../../app/assets/icon-1024.png";
import { useI18n } from "../i18n/IntlProvider.js";
import { Disclosure } from "@areal/ui-web";
import { useIsQuitting } from "../QuitProgressDialog.js";
import {
  buildMinimalRedactedSummary,
  buildPrefilledGithubIssueUrl,
} from "../resilience/feedbackLinks.js";
import { preloadWorkbenchSettings } from "./LazyWorkbenchSettings.js";
import type { BackendStatusAction } from "../BackendStatusNotice.js";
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
  onBackendAction: (kind: BackendStatusAction) => void;
  onQuit: () => void | Promise<void>;
}) {
  const { t } = useI18n();
  const appQuitting = useIsQuitting();
  const [archiving, setArchiving] = useState(false);
  const [archiveError, setArchiveError] = useState("");
  const archive =
    state.connection?.state === "unavailable" &&
    state.connection.recovery === "archiveGuiData" &&
    !state.lifecycleBlocked
      ? services.archiveGuiData
      : undefined;
  const recovering = !!archive || archiving;
  const startFresh = async () => {
    if (!archive || archiving) return;
    setArchiving(true);
    setArchiveError("");
    try {
      await archive();
    } catch (error) {
      setArchiveError(error instanceof Error ? error.message : t("startup.archiveFailed")); // raw-error-ok: 仅供折叠诊断
    } finally {
      setArchiving(false);
    }
  };
  // 只有已确认的失败或待核对恢复态才展示恢复操作；普通连接等待仍属于 loading。
  const failed =
    recovering ||
    !!state.backend.error ||
    state.restoration.failed ||
    state.connection?.state === "unavailable" ||
    !!state.lifecycle?.error;
  const actionable = failed || state.lifecycleBlocked;
  const delayed = state.delayed && !actionable;
  const busy =
    archiving ||
    state.backend.pending ||
    state.restoration.refreshing ||
    state.connection?.state === "connecting";
  const reconnect =
    (state.connection?.state === "unavailable" &&
      state.connection.recovery !== "check" &&
      !state.lifecycleBlocked) ||
    delayed;
  const details =
    (archive && archiveError) ||
    state.backend.error ||
    state.restoration.failure?.message || // raw-error-ok: 只进详情
    state.restoration.error ||
    state.lifecycle?.error ||
    state.lifecycle?.message ||
    state.connection?.message;
  const [slowHint, setSlowHint] = useState(false);
  const [copiedDiagnostic, setCopiedDiagnostic] = useState(false);
  const [quitRequested, setQuitRequested] = useState(false);
  const quitting = appQuitting || quitRequested;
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
    void Promise.resolve(onQuit()).finally(() => setQuitRequested(false));
  };
  const diagnostics = showDiagnosticsDisclosure && (
    <Disclosure
      variant="text-action"
      title={t(!recovering && actionable && details ? "recovery.details" : "startup.diagnostics")}
    >
      <div className="startup-diag-actions">
        <Button variant="secondary" size="sm" onClick={copyStartupSummary}>
          {t(copiedDiagnostic ? "bugReport.copiedSummary" : "bugReport.copySummary")}
        </Button>
        <Button variant="ghost" size="sm" onClick={openStartupFeedback}>
          {t("bugReport.recallAction")}
        </Button>
      </div>
      {details ? (
        <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all">
          {safeDiagnostic(details) ?? t("errors.redacted")}
        </pre>
      ) : null}
    </Disclosure>
  );
  if (recovering && !quitting && settingsPage === undefined) {
    return (
      <StartupSurface>
        <section
          className="max-h-screen min-w-0 w-full max-w-xl overflow-y-auto p-section text-ui-base text-foreground"
          aria-labelledby="startup-recovery-title"
        >
          <header className="flex items-center gap-inline text-ui-sm font-medium text-foreground-subtle">
            <img src={startupIcon} alt="" className="size-8" />
            AReaL Harness
          </header>
          <h1 id="startup-recovery-title" className="mt-field text-page-title font-semibold">
            {t("startup.olderData")}
          </h1>
          <p className="mt-inline text-foreground-subtle">{t("startup.backupDetails")}</p>
          <div className="my-section grid gap-field rounded-panel bg-surface p-panel">
            <div className="flex items-start gap-3">
              <ArchiveIcon aria-hidden className="mt-0.5 size-5 shrink-0 text-foreground-subtle" />
              <div className="min-w-0">
                <h2 className="font-medium">{t("startup.chatsAndSettings")}</h2>
                <p className="mt-1 text-ui-sm text-foreground-subtle">
                  {t("startup.backupLocation")}
                </p>
              </div>
            </div>
            <div className="flex items-start gap-3">
              <ShieldCheckIcon
                aria-hidden
                className="mt-0.5 size-5 shrink-0 text-foreground-subtle"
              />
              <div className="min-w-0">
                <h2 className="font-medium">{t("startup.unchanged")}</h2>
                <p className="mt-1 text-ui-sm text-foreground-subtle">
                  {t("startup.repositories")}
                </p>
              </div>
            </div>
          </div>
          {archiveError && (
            <p className="mb-field text-ui-sm text-status-error" role="alert">
              {t("startup.archiveFailed")}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-inline">
            <Button
              variant="default"
              size="lg"
              disabled={busy}
              aria-busy={archiving}
              onClick={startFresh}
            >
              {archiving && <Spinner className="size-4 shrink-0" />}
              {t(archiving ? "startup.archiving" : "startup.archive")}
            </Button>
            <Button
              variant="outline"
              size="lg"
              disabled={busy}
              onClick={() => {
                setArchiveError("");
                onBackendAction("reconnect");
              }}
            >
              {t("startup.reconnect")}
            </Button>
          </div>
          <footer className="mt-section flex items-start justify-between gap-inline border-t border-border-subtle pt-inline">
            <div className="min-w-0 flex-1">{diagnostics}</div>
            <Button
              variant="ghost-subtle"
              size="sm"
              disabled={archiving || quitting}
              onClick={requestQuit}
            >
              {t("startup.quit")}
            </Button>
          </footer>
        </section>
      </StartupSurface>
    );
  }
  return (
    <StartupSurface>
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
              {(actionable || delayed) && (
                <p
                  className={actionable ? "startup-status startup-status-error" : "startup-status"}
                  role={actionable ? "alert" : "status"}
                >
                  {t(actionable ? "startup.failed" : "startup.delayed")}
                </p>
              )}
              {actionable &&
                state.connection?.state === "unavailable" &&
                state.connection.message && (
                  <p className="startup-status">{noticeText(t, state.connection.message)}</p>
                )}
              {showRecoveryActions && (
                <div className="startup-recovery">
                  {(hasRetryView || hasBackendAction) && (
                    <div className="startup-actions">
                      {hasRetryView && (
                        <Button variant="default" size="sm" disabled={busy} onClick={onRetry}>
                          {t("recovery.retryView")}
                        </Button>
                      )}
                      {hasBackendAction && (
                        <>
                          <Button
                            variant={delayed || hasRetryView ? "outline" : "default"}
                            size="sm"
                            disabled={delayed ? state.backend.pending : busy}
                            onClick={() => onBackendAction(reconnect ? "reconnect" : "check")}
                          >
                            {t(reconnect ? "startup.reconnect" : "startup.check")}
                          </Button>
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
                        <Button variant="ghost" size="sm" disabled={quitting} onClick={requestQuit}>
                          {t("startup.quit")}
                        </Button>
                      </>
                    )}
                  </div>
                </div>
              )}
              {diagnostics}
            </>
          )}
        </div>
      )}
    </StartupSurface>
  );
}

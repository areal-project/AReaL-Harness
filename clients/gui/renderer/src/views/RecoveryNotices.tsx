import { observeResize } from "@areal/ui/observe-resize";
import { useLayoutEffect, useId } from "react";
import { Button } from "../components/ui/button.js";
import { diagnosticDetail } from "../errors/errorCopy.js";
import { FeedbackNotice } from "../FeedbackNotice.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { useIsQuitting } from "../QuitProgressDialog.js";
import { isTechnicalErrorMessage, recoverySettings } from "../recoveryPresentation.js";
import { useRecoveryNotices } from "../state/useRecoveryNotices.js";
import { useSessionNavigation } from "../state/useSessionNavigation.js";
import { useStartupRecovery } from "../state/useStartupRecovery.js";
import { useWorkbenchSurfaces } from "../state/useWorkbenchSurfaces.js";
type RecoveryNoticesProps = {
  recovery: ReturnType<typeof useRecoveryNotices>;
  startup: ReturnType<typeof useStartupRecovery>;
  session: ReturnType<typeof useSessionNavigation>;
  surfaces: ReturnType<typeof useWorkbenchSurfaces>;
};
export function RecoveryNotices({ recovery, startup, session, surfaces }: RecoveryNoticesProps) {
  const { operationNotices, dismissedNotices, dismissNotice } = recovery;
  const { restorationError, restorationFailed, restorationNoticeId, viewFailure } = startup;
  const { setSettingsTab, setSettingsOpen } = surfaces;
  const { resourceAction, retryRestoration } = session;
  const { t } = useI18n();
  const isQuitting = useIsQuitting();
  const bannerId = useId();
  const showBanner =
    !isQuitting &&
    restorationFailed &&
    !!session.thread &&
    !dismissedNotices.has(restorationNoticeId);
  useLayoutEffect(() => {
    if (!showBanner) return;
    const banner = document.getElementById(bannerId);
    if (!banner) return;
    // 横幅会随窗口宽度、语言和详情展开而换行；浮层跟随实际下沿，不占用对话布局。
    const style = document.documentElement.style;
    const measure = () =>
      style.setProperty("--recovery-banner-bottom", `${banner.getBoundingClientRect().bottom}px`);
    const stopObserving = observeResize(banner, measure, { flush: "none" });
    measure();
    window.addEventListener("resize", measure);
    return () => {
      window.removeEventListener("resize", measure);
      stopObserving();
      style.removeProperty("--recovery-banner-bottom");
    };
  }, [bannerId, showBanner]);
  if (isQuitting) return null;
  const lifecycle = startup.startupLifecycle;
  const notices = operationNotices.filter(
    (notice) =>
      !notice.requestId ||
      !lifecycle?.blocker ||
      (notice.requestId !== lifecycle.requestId &&
        notice.requestId !== lifecycle.blocker.blockerRequestId),
  );
  return (
    <>
      {notices.map((notice) => (
        <FeedbackNotice
          key={notice.id}
          tone={notice.kind === "unconfirmed" ? "warning" : "error"}
          transient
          message={
            notice.kind === "unconfirmed"
              ? t(
                  /turn\/(start|enqueue|submit)$/.test(notice.operation?.method ?? "")
                    ? "recovery.sendUnresolved"
                    : "recovery.operationUnresolved",
                )
              : isTechnicalErrorMessage(notice.message)
                ? t("recovery.operationFailed")
                : notice.message
          }
          requestId={notice.requestId}
          onDismiss={() => dismissNotice(notice.id)}
          detail={
            notice.requestId || notice.detail || isTechnicalErrorMessage(notice.message) ? (
              <>
                {notice.requestId && <div>{t("recovery.requestId", { id: notice.requestId })}</div>}
                {(notice.detail || isTechnicalErrorMessage(notice.message)) && (
                  <pre>{notice.detail || notice.message}</pre>
                )}
              </>
            ) : undefined
          }
          actions={
            <>
              {notice.settings && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setSettingsTab(notice.settings!);
                    setSettingsOpen(true);
                  }}
                >
                  {t(
                    notice.settings === "providers"
                      ? "recovery.checkModelSettings"
                      : notice.settings === "Cloud"
                        ? "cloud.openSettings"
                        : "recovery.checkSessionSettings",
                  )}
                </Button>
              )}
              {notice.kind === "unconfirmed" && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    const target = { projectId: notice.projectId };
                    void resourceAction("reconcile", {
                      ...target,
                      requestId: notice.requestId,
                    }).catch(() => {});
                    void resourceAction("reconcile", target).catch(() => {});
                  }}
                >
                  {t("recovery.checkOriginal")}
                </Button>
              )}
            </>
          }
        />
      ))}
      {/* 对话区读不出来时原位已有说明和重试；只有对话仍显示旧内容时才提醒。 */}
      {showBanner && (
        <FeedbackNotice
          id={bannerId}
          tone="error"
          message={restorationError}
          detail={
            viewFailure && diagnosticDetail(viewFailure) !== restorationError
              ? diagnosticDetail(viewFailure)
              : undefined
          }
          onDismiss={() => dismissNotice(restorationNoticeId)}
          actions={
            <>
              {viewFailure && recoverySettings(viewFailure) && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setSettingsTab(recoverySettings(viewFailure)!);
                    setSettingsOpen(true);
                  }}
                >
                  {recoverySettings(viewFailure) === "Cloud"
                    ? t("cloud.openSettings")
                    : t("recovery.checkSettings")}
                </Button>
              )}
              <Button variant="ghost" size="sm" onClick={() => void retryRestoration()}>
                {startup.isCloudSession ? t("cloud.reconnect") : t("recovery.retryView")}
              </Button>
              {(session.project?.scheduling?.suppressed === true ||
                viewFailure?.activationReason === "explicitlyStopped") && (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void retryRestoration({ resumeScheduling: true })}
                >
                  {t("recovery.reconnectProject")}
                </Button>
              )}
            </>
          }
        />
      )}
    </>
  );
}

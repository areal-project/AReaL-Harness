import type { PluginSession } from "./usePluginSession.js";
import { useI18n } from "../../i18n/IntlProvider.js";
import { PluginConnectionPanel } from "../PluginConnectionPanel.js";
import { Button } from "../../components/ui/button.js";
import { PluginInstallReview } from "../PluginInstallReview.js";
import { PluginOverview } from "../PluginOverview.js";
import { failureText } from "../usePluginSubmission.js";
import type { PluginDetail } from "../pluginTypes.js";
import type { PluginOperations } from "./usePluginOperations.js";
import type { PluginCatalogView } from "./usePluginCatalog.js";
import type { PluginDetailPresentation } from "./pluginDetailPresentation.js";
import type { PluginCenterProps } from "../PluginCenter.js";
import { pluginInterface } from "./pluginMetadata.js";

export function PluginDetailStatus({
  session,
  operations,
  catalogView,
  presentation,
  options,
  detail,
}: {
  session: Pick<PluginSession, "host" | "reads" | "writes" | "controls" | "operationState">;
  operations: PluginOperations;
  catalogView: PluginCatalogView;
  presentation: PluginDetailPresentation;
  options: Pick<PluginCenterProps, "onChooseProject">;
  detail: PluginDetail;
}) {
  const { host, reads, writes, controls, operationState } = session;
  const { project, projectId, connected, api, connectProject } = host;
  const { loading, refresh, readDetail } = reads;
  const { activity } = writes;
  const {
    authPending,
    onAuthActivity,
    preview,
    setPreview,
    installReview,
    setInstallReview,
    installReviewPanel,
    setDetailsOpen,
    submissionDetails,
    setSubmissionDetails,
    onConnectionFacts,
    connectionLoading,
    setConnectionReadKey,
    connectionError,
  } = controls;
  const { busy, disabled, scope, setScope } = operationState;
  const {
    mutate,
    recoverable,
    projectPendingEntries,
    recoverSubmission,
    recoveryButton,
    previewCurrent,
    pendingKind,
    pendingMessage,
    displayedError,
    checkingSource,
    resolvingSource,
    sourceError,
    sourceMessage,
    install,
    configureComponent,
  } = operations;
  const { catalogRevision, marketFor } = catalogView;
  const { managing, detailSnapshot, detailContent, connectionManagement, detailPresentation } =
    presentation;
  const { onChooseProject } = options;
  const { t } = useI18n();
  return (
    <>
      {pendingKind !== "unknown" && pendingKind !== "active" && !installReview && (
        <PluginOverview
          presentation={detailPresentation!}
          disabled={
            busy ||
            loading ||
            ((detailPresentation?.nextAction === "install" ||
              detailPresentation?.nextAction === "enable") &&
              disabled)
          }
          onNext={() => {
            const next = detailPresentation?.nextAction;
            if (next === "connectProject") {
              void connectProject();
              return;
            }
            if (next === "chooseProject") {
              onChooseProject();
              return;
            }
            if (next === "refresh") {
              void refresh();
              return;
            }
            if (next === "install") {
              setInstallReview(true);
              void mutate({
                operation: "pluginResolve",
                id: detail.id,
                expectedRevision: catalogRevision(),
              });
              return;
            }
            if (next === "enable") {
              void mutate({
                operation: "pluginConfigure",
                id: detail.id,
                enabled: true,
                scope: "project",
                expectedRevision: catalogRevision(),
              });
              return;
            }
            if (next === "queryOriginal") {
              void recoverSubmission();
              return;
            }
            if (next === "configure" && detail.userConfiguration?.missingRequired.length) {
              document
                .querySelector<HTMLElement>("[data-plugin-configuration]")
                ?.scrollIntoView({ block: "nearest" });
              return;
            }
            if (next === "connections" || next === "configure")
              document
                .querySelector<HTMLElement>("[data-plugin-connections]")
                ?.scrollIntoView({ block: "nearest" });
            else {
              setDetailsOpen(true);
              document
                .querySelector<HTMLElement>("[data-plugin-components]")
                ?.scrollIntoView({ block: "nearest" });
            }
          }}
        />
      )}
      {pendingKind === "unknown" ? (
        <section
          className="plugin-status-panel"
          aria-label={t("settings.pluginCenter.pluginSubmissionStatus")}
        >
          <h2>
            {recoverable?.mutation === "pluginConnection"
              ? t("settings.pluginCenter.connectionResultUnconfirmed")
              : t("settings.pluginCenter.operationResultUnconfirmed")}
          </h2>
          <p className="plugin-status-description">
            {projectPendingEntries.length
              ? pendingMessage
              : t("settings.pluginCenter.thePreviousOperationIsNotConfirmedComplete")}
          </p>
          <div className="plugin-service-row">
            <div>
              <strong>{detailContent?.displayName || detailContent?.name || detail.id}</strong>
              <p>{t("settings.pluginCenter.resultUnconfirmed")}</p>
            </div>
            <div className="plugin-service-actions">
              {recoveryButton}
              <Button
                variant="outline"
                aria-expanded={submissionDetails}
                aria-controls="plugin-submission-details"
                onClick={() => setSubmissionDetails((value) => !value)}
              >
                {submissionDetails
                  ? t("settings.pluginCenter.hideThisSubmission")
                  : t("settings.pluginCenter.viewThisSubmission")}
              </Button>
            </div>
          </div>
          <p className="plugin-status-note">
            {t("settings.pluginCenter.checkTheResultBeforeResubmittingOrChanging")}
          </p>
          {submissionDetails && (
            <div id="plugin-submission-details">
              <p>{pendingMessage}</p>
              <pre>{failureText(displayedError, t) || recoverable?.requestId}</pre>
            </div>
          )}
        </section>
      ) : pendingKind === "active" && activity?.mutation !== "pluginAuth" ? (
        <section
          className="plugin-status-panel"
          aria-label={t("settings.pluginCenter.pluginOperationProgress")}
          aria-busy="true"
        >
          <h2>
            {checkingSource
              ? t("settings.pluginCenter.checkingTheOriginalSourceResolution")
              : resolvingSource
                ? t("settings.pluginCenter.resolvingSource")
                : activity?.kind === "check"
                  ? t("settings.pluginCenter.checkingOriginalSubmission")
                  : activity?.mutation === "pluginConnection"
                    ? t("settings.pluginCenter.updatingConnection")
                    : t("settings.pluginCenter.processing")}
          </h2>
          <p className="plugin-status-description">
            {t("settings.pluginCenter.pleaseWaitTheSubmissionWillNotBe")}
          </p>
        </section>
      ) : installReview || (!detail.installed && preview?.id === detail.id) ? (
        <PluginInstallReview
          detail={detail}
          preview={preview}
          previewCurrent={previewCurrent}
          sourceLabel={
            marketFor(detail)?.sourceUrl ||
            pluginInterface(detail.catalogSource).url ||
            detail.source
          }
          sourceError={sourceError}
          sourceMessage={sourceMessage}
          scope={scope}
          setScope={setScope}
          project={project}
          disabled={disabled}
          busy={busy}
          panelRef={installReviewPanel}
          onInstall={install}
          onResolve={() =>
            void mutate({
              operation: "pluginResolve",
              id: detail.id,
              expectedRevision: catalogRevision(),
            })
          }
          onCancel={() => {
            setInstallReview(false);
            setPreview(null);
          }}
        />
      ) : connected && managing && detail.installed && connectionManagement ? (
        <PluginConnectionPanel
          projectId={projectId}
          key={`${projectId}:${detail.id}:${detail.installedDigest}`}
          detail={{ ...detail, ...detailContent }}
          snapshot={detailSnapshot}
          loading={connectionLoading}
          error={connectionError}
          disabled={disabled || authPending}
          command={api}
          mutate={mutate}
          onRefresh={() => {
            setConnectionReadKey((value) => value + 1);
            void refresh();
            void readDetail(detail.id);
          }}
          summaryPlacement="components"
          onFacts={onConnectionFacts}
          onAuthActivity={onAuthActivity}
          onComponentChange={(id, enabled) => configureComponent("mcpServer", id, enabled)}
        />
      ) : null}
    </>
  );
}

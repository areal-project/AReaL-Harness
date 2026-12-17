import { FeedbackNotice, DelayedVisible, EmptyState, Spinner, Button } from "@areal/ui-web";
import { feedbackProps } from "../../i18n/IntlProvider.js";
import type { PluginSession } from "./usePluginSession.js";
import { useI18n, formatUiMessage } from "../../i18n/IntlProvider.js";
import { PluginHookSettings } from "../PluginHookSettings.js";
import { useState, useRef } from "react";
import { PluginOverview } from "../PluginOverview.js";
import { PluginDetailHeader, detailAction } from "./PluginDetailHeader.js";
import type { CenterSkill } from "../PluginSkillsPage.js";
import { supportBlocked } from "../PluginComponentSupport.js";

import { PluginConfiguration, PluginDevelopmentSource } from "../PluginConfiguration.js";
import { PluginTemplateActions } from "../PluginTemplateActions.js";
import type { PluginOperations } from "./usePluginOperations.js";
import type { PluginCatalogView } from "./usePluginCatalog.js";
import type { PluginDrafts } from "./usePluginDrafts.js";
import type { PluginDetailPresentation } from "./pluginDetailPresentation.js";
import type { PluginCenterProps } from "../PluginCenter.js";

import { PluginDetailStatus } from "./PluginDetailStatus.js";
import { PluginPackageInfo } from "./PluginPackageInfo.js";
import { PluginManagement } from "./PluginManagement.js";
import { PluginTechnicalDetails } from "./PluginTechnicalDetails.js";

export function PluginDetailPage({
  session,
  operations,
  catalogView,
  drafts,
  presentation,
  options,
  openSkill,
  isDetail,
}: {
  session: Pick<
    PluginSession,
    "navigation" | "host" | "reads" | "writes" | "controls" | "operationState"
  >;
  operations: PluginOperations;
  catalogView: PluginCatalogView;
  drafts: PluginDrafts;
  presentation: PluginDetailPresentation;
  options: Pick<
    PluginCenterProps,
    | "thread"
    | "onOpenThread"
    | "apps"
    | "active"
    | "onChooseProject"
    | "onStartDraft"
    | "onRunCommand"
  >;
  openSkill: (skill: CenterSkill) => void;
  isDetail: boolean;
}) {
  const { navigation, host, reads, controls, operationState } = session;
  const { route, selected } = navigation;
  const { projectId, connected, api } = host;
  const { catalog, components, componentError, detail, detailLoading, detailError, readDetail } =
    reads;
  const { disabled, busy } = operationState;
  const { mutate, pendingKind, recoverable, projectRecovery, operationMessage, displayedError } =
    operations;
  const { detailContent, hostReady, detailPresentation } = presentation;
  const { active: panelActive, apps, onStartDraft, onRunCommand } = options;
  const { t } = useI18n();
  const page = useRef<HTMLElement>(null);
  const declarations = useRef<HTMLDetailsElement>(null);
  const [connectionReview, setConnectionReview] = useState(false);
  const [hookReview, setHookReview] = useState(false);
  if (!selected) return null;
  const reviewing =
    controls.installReview || (!detail?.installed && controls.preview?.id === selected);
  const missing = !!detail?.userConfiguration?.missingRequired.length;
  const configuration = detail?.installed && (
    <PluginConfiguration
      key="configuration"
      detail={detail}
      mutate={mutate}
      disabled={disabled}
      active={panelActive}
    />
  );
  const canTry =
    !!detail?.installed &&
    !!detail.installedDigest &&
    !!detailContent &&
    detail.enabled &&
    hostReady &&
    !supportBlocked(detail.installedComponentSupport, detail.installedDigest);
  const action =
    pendingKind === "unknown"
      ? recoverable
        ? "recover"
        : null
      : pendingKind === "active" || reviewing || !detailPresentation || projectRecovery
        ? null
        : detailAction(detailPresentation, canTry);
  const primaryInline = pendingKind === "none" && !reviewing && !projectRecovery;
  const showDeclarations = () => {
    const section = declarations.current;
    if (!section) return;
    section.open = true;
    section.querySelector("summary")?.focus({ preventScroll: true });
    section.scrollIntoView({ block: "start" });
  };
  const focusPanel = (selector: string) => {
    const panel = page.current?.querySelector<HTMLElement>(selector);
    if (!panel) return showDeclarations();
    panel.focus({ preventScroll: true });
    panel.scrollIntoView({ block: "start" });
  };
  const showConnections = () => focusPanel("[data-plugin-connections]");
  const unavailable =
    typeof detailError === "object" &&
    detailError.id === "settings.pluginCenter.pluginNotInSnapshot";
  const { readiness, readinessError } = reads;
  const readinessMessage =
    detail?.installed && detail.enabled && connected && !hostReady
      ? readinessError
        ? formatUiMessage(t, readinessError)
        : readiness?.pluginId === detail.id && readiness.installedDigest === detail.installedDigest
          ? drafts.readinessReason(readiness)
          : t("settings.pluginCenter.checkingHostToolDeployment")
      : "";
  const error =
    detailError || (pendingKind !== "unknown" && displayedError ? displayedError.message : ""); // raw-error-ok: failure() 已呈现
  return (
    <article
      ref={page}
      data-testid="plugin-detail-page"
      className="plugin-detail-page"
      hidden={route.kind !== "plugin" || !panelActive}
    >
      <PluginDetailHeader
        session={session}
        operations={operations}
        presentation={presentation}
        catalogView={catalogView}
        action={action}
        secondary={primaryInline && (connectionReview || hookReview || controls.authPending)}
        onTry={() => {
          if (detail && canTry && !drafts.draftBusy)
            void drafts.startPluginDraft(
              detail,
              t("settings.pluginCenter.pleaseUseValueToHelpMeComplete", {
                value0: detailContent?.displayName || detailContent?.name || detail.id,
              }),
            );
        }}
        onChooseProject={options.onChooseProject}
        onDeclarations={showDeclarations}
        onConfiguration={
          missing ? () => focusPanel("[data-plugin-configuration]") : showConnections
        }
        onConnections={showConnections}
        draftBusy={drafts.draftBusy}
      />
      <DelayedVisible active={detailLoading && !detail}>
        <Spinner label={t("settings.pluginCenter.loadingPluginDetails")} />
      </DelayedVisible>
      {unavailable ? (
        <EmptyState
          size="compact"
          title={t("settings.pluginCenter.missingDetails")}
          description={t("settings.pluginCenter.pluginNotInSnapshot")}
          action={
            <Button variant="outline" onClick={navigation.closeDetail}>
              {t("settings.pluginCenter.backToPluginList")}
            </Button>
          }
        />
      ) : (
        error && (
          <FeedbackNotice
            tone="error"
            message={formatUiMessage(t, error)}
            actions={
              detailError && (
                <Button variant="outline" onClick={() => void readDetail(selected)}>
                  {t("settings.pluginCenter.retryLoadingDetails")}
                </Button>
              )
            }
          />
        )
      )}
      {isDetail && projectRecovery}
      {detail && (
        <div
          className="plugin-detail-body"
          key={JSON.stringify([projectId, detail.id, detail.installedDigest])}
        >
          <PluginDetailStatus
            session={session}
            operations={operations}
            catalogView={catalogView}
            presentation={presentation}
            detail={detail}
            primary={primaryInline && !hookReview}
            onReviewChange={setConnectionReview}
          />
          {operationMessage && pendingKind !== "unknown" && !busy && (
            <FeedbackNotice layout="stacked" {...feedbackProps(t, undefined, operationMessage)} />
          )}
          {missing && configuration}
          {connected && detail.installed && detail.installedDigest && (
            <PluginHookSettings
              projectId={projectId}
              id={detail.id}
              installedDigest={detail.installedDigest}
              disabled={disabled || detailLoading}
              api={api}
              primary={primaryInline}
              onReviewChange={setHookReview}
              onConfigure={async (parameters) => {
                await mutate({ operation: "pluginHooksConfigure", ...parameters });
              }}
              refreshKey={catalog?.revision}
            />
          )}
          {!error && pendingKind === "none" && !reviewing && !missing && detailPresentation && (
            <PluginOverview
              presentation={detailPresentation}
              readiness={readinessMessage}
              onDeclarations={showDeclarations}
              onConnections={showConnections}
              showAction={action === "try"}
              unsupported={
                !!presentation.detailSupport?.components.some((row) => row.status !== "supported")
              }
            />
          )}
          <PluginPackageInfo
            session={session}
            drafts={drafts}
            presentation={presentation}
            detail={detail}
            canTry={canTry && !disabled && !drafts.draftBusy && !detailLoading}
            openSkill={openSkill}
            onToggle={(id, enabled) => operations.configureComponent("skill", id, enabled)}
          />
          {!missing && configuration}
          {detail.installed && (
            <>
              <FeedbackNotice layout="stacked" {...feedbackProps(t, componentError, undefined)} />
              <PluginTemplateActions
                detail={detail}
                components={components}
                disabled={disabled}
                onRunCommand={onRunCommand}
                onStartDraft={onStartDraft}
              />
              {components?.developmentError && (
                <FeedbackNotice
                  layout="stacked"
                  {...feedbackProps(t, components.developmentError, undefined)}
                />
              )}
              {connected && apps?.(detail.id)}
            </>
          )}
          <PluginManagement
            session={session}
            operations={operations}
            catalogView={catalogView}
            presentation={presentation}
            options={options}
            declarationRef={declarations}
            detail={detail}
          />
          <PluginTechnicalDetails
            session={session}
            operations={operations}
            catalogView={catalogView}
            presentation={presentation}
            detail={detail}
          />
          {detail.installed && (
            <PluginDevelopmentSource detail={detail} mutate={mutate} disabled={disabled} />
          )}
        </div>
      )}
    </article>
  );
}

import type { PluginSession } from "./usePluginSession.js";
import { DelayedVisible } from "@areal/ui";
import { useI18n } from "../../i18n/IntlProvider.js";
import { PluginHookSettings } from "../PluginHookSettings.js";
import { MoreHorizontal, Package } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../../components/ui/dropdown-menu.js";
import type { CenterSkill } from "../PluginSkillsPage.js";
import { supportBlocked } from "../PluginComponentSupport.js";
import { Button } from "../../components/ui/button.js";
import { Feedback } from "../common.js";
import { PluginConfiguration } from "../PluginConfiguration.js";
import { PluginTemplateActions } from "../PluginTemplateActions.js";
import type { PluginOperations } from "./usePluginOperations.js";
import type { PluginCatalogView } from "./usePluginCatalog.js";
import type { PluginDrafts } from "./usePluginDrafts.js";
import type { PluginDetailPresentation } from "./pluginDetailPresentation.js";
import type { PluginCenterProps } from "../PluginCenter.js";
import { officialMarket } from "./pluginMetadata.js";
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
  const { preview, installReview, setInstallReview } = controls;
  const { disabled } = operationState;
  const { mutate, projectRecovery, pendingKind, displayedError } = operations;
  const { catalogRevision, marketFor } = catalogView;
  const { draftBusy, startPluginDraft } = drafts;
  const { managing, detailContent, detailInterface, hostReady } = presentation;
  const { thread, apps, active: panelActive, onStartDraft, onRunCommand } = options;
  const { t } = useI18n();
  if (!selected) return null;
  return (
    <article
      data-testid="plugin-detail-page"
      className="plugin-detail-page"
      hidden={route.kind !== "plugin" || !panelActive}
    >
      <header className="plugin-detail-header">
        <span className="plugin-resource-icon">
          <Package size={30} />
        </span>
        <div>
          <h1>{detailContent?.displayName || detailContent?.name || selected}</h1>
          {detailInterface.developerName && <p>{detailInterface.developerName}</p>}
          {detail && marketFor(detail) && (
            <p className="plugin-source-label">
              {t("settings.pluginCenter.sourceName", {
                name: officialMarket(marketFor(detail)?.sourceUrl)
                  ? t("settings.pluginCenter.openaiPluginMarketplace")
                  : marketFor(detail)?.name,
              })}
            </p>
          )}
        </div>
        <div className="plugin-detail-actions">
          {detail && !detail.installed && !installReview && preview?.id !== detail.id && (
            <Button
              disabled={disabled || detailLoading}
              onClick={() => {
                setInstallReview(true);
                void mutate({
                  operation: "pluginResolve",
                  id: detail.id,
                  expectedRevision: catalogRevision(),
                });
              }}
            >
              {t("settings.pluginCenter.installPlugin")}
            </Button>
          )}
          {detail?.installed && (
            <>
              {managing ? (
                <Button
                  variant="outline"
                  disabled={disabled}
                  onClick={() =>
                    void mutate({
                      operation: "pluginUninstall",
                      id: detail.id,
                      expectedRevision: detail.revision,
                    })
                  }
                >
                  {t("settings.pluginCenter.uninstallPlugin")}
                </Button>
              ) : null}
              <Button
                disabled={
                  disabled ||
                  draftBusy ||
                  !detailContent ||
                  !detail.enabled ||
                  !hostReady ||
                  supportBlocked(detail.installedComponentSupport, detail.installedDigest)
                }
                onClick={() =>
                  void startPluginDraft(
                    detail,
                    t("settings.pluginCenter.pleaseUseValueToHelpMeComplete", {
                      value0: detailContent?.displayName || detailContent?.name || detail.id,
                    }),
                  )
                }
              >
                {t("settings.pluginCenter.tryPlugin")}
              </Button>
            </>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t("settings.pluginCenter.morePluginActions")}
                >
                  <MoreHorizontal size={18} />
                </Button>
              }
            />
            <DropdownMenuContent align="end">
              <DropdownMenuItem
                onClick={() => void navigator.clipboard.writeText(detail?.id || selected)}
              >
                {t("settings.pluginCenter.copyPluginID")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </header>
      <DelayedVisible active={detailLoading && !detail}>
        <p role="status">{t("settings.pluginCenter.loadingPluginDetails")}</p>
      </DelayedVisible>
      <Feedback
        error={
          detailError ||
          (pendingKind !== "unknown"
            ? displayedError?.message // raw-error-ok: failure() 已呈现
            : "")
        }
      />
      {isDetail && projectRecovery}
      {detailError && (
        <Button variant="outline" onClick={() => void readDetail(selected)}>
          {t("settings.pluginCenter.retryLoadingDetails")}
        </Button>
      )}
      {detail && (
        <div className="plugin-detail-body">
          <PluginDetailStatus
            session={session}
            operations={operations}
            catalogView={catalogView}
            presentation={presentation}
            options={options}
            detail={detail}
          />
          <PluginPackageInfo
            session={session}
            drafts={drafts}
            presentation={presentation}
            detail={detail}
          />
          <PluginManagement
            session={session}
            operations={operations}
            catalogView={catalogView}
            drafts={drafts}
            presentation={presentation}
            options={options}
            openSkill={openSkill}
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
            <>
              <Feedback error={componentError} />
              <PluginConfiguration
                key={`${projectId ?? "user"}:${detail.id}:${detail.installedDigest}`}
                detail={detail}
                mutate={mutate}
                disabled={disabled}
                active={panelActive}
              />
              <PluginTemplateActions
                key={`${detail.id}:${detail.installedDigest}`}
                detail={detail}
                components={components}
                disabled={disabled}
                onRunCommand={onRunCommand}
                onStartDraft={onStartDraft}
              />
              {components?.developmentError && <Feedback error={components.developmentError} />}
            </>
          )}
          {connected && managing && detail.installed && detail.installedDigest && (
            <PluginHookSettings
              projectId={projectId}
              id={detail.id}
              installedDigest={detail.installedDigest}
              disabled={disabled || detailLoading}
              api={api}
              onConfigure={async (parameters) => {
                await mutate({ operation: "pluginHooksConfigure", ...parameters });
              }}
              refreshKey={catalog?.revision}
            />
          )}
          {connected && managing && detail.installed && apps?.(detail.id)}
          {managing && detail.installed && detail.installedOnboardingSkill && (
            <section className="plugin-detail-resources">
              <h3>{t("settings.pluginCenter.pluginSettings")}</h3>
              <p>{t("settings.pluginCenter.runTheSetupSkillInARegular")}</p>
              <Button
                disabled={
                  disabled ||
                  !detail.enabled ||
                  !hostReady ||
                  supportBlocked(detail.installedComponentSupport, detail.installedDigest)
                }
                onClick={() =>
                  void mutate({
                    operation: "pluginSetup",
                    id: detail.id,
                    ...(thread?.id ? { threadId: thread.id } : {}),
                  })
                }
              >
                {t("settings.pluginCenter.runSetup")}
              </Button>
            </section>
          )}
        </div>
      )}
    </article>
  );
}

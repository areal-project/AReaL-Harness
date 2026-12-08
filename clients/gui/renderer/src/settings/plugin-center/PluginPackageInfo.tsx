import type { PluginSession } from "./usePluginSession.js";
import { useI18n } from "../../i18n/IntlProvider.js";
import { supportBlocked } from "../PluginComponentSupport.js";
import { Button } from "../../components/ui/button.js";
import { Feedback } from "../common.js";
import type { Data } from "../../services.js";
import { pluginMcpStateLabel } from "../pluginResources.js";
import type { PluginDetail } from "../pluginTypes.js";
import type { PluginDrafts } from "./usePluginDrafts.js";
import type { PluginDetailPresentation } from "./pluginDetailPresentation.js";

export function PluginPackageInfo({
  session,
  drafts,
  presentation,
  detail,
}: {
  session: Pick<PluginSession, "controls" | "operationState">;
  drafts: PluginDrafts;
  presentation: PluginDetailPresentation;
  detail: PluginDetail;
}) {
  const { controls, operationState } = session;
  const { metadataCopy, copyMetadataLink, connectionLoading, connectionError } = controls;
  const { disabled } = operationState;
  const { draftBusy, startPluginDraft } = drafts;
  const {
    managing,
    detailSnapshot,
    detailContent,
    detailInterface,
    detailSkills,
    hostReady,
    declaredMcp,
  } = presentation;
  const { t } = useI18n();
  if (managing) return null;
  return (
    <>
      {(detailInterface.longDescription || detailContent?.description) && (
        <p className="plugin-long-description">
          {detailInterface.longDescription || detailContent?.description}
        </p>
      )}
      {Array.isArray(detailInterface.defaultPrompt) && detailInterface.defaultPrompt.length > 0 && (
        <section className="plugin-detail-resources">
          <h2>{t("settings.pluginCenter.usageExamples")}</h2>
          <div className="plugin-usage-examples">
            {detailInterface.defaultPrompt.map((text: string) => (
              <Button
                key={text}
                variant="outline"
                disabled={
                  !detail.installed ||
                  disabled ||
                  !detail.enabled ||
                  draftBusy ||
                  !hostReady ||
                  supportBlocked(detail.installedComponentSupport, detail.installedDigest)
                }
                onClick={() => void startPluginDraft(detail, text)}
              >
                {text}
              </Button>
            ))}
          </div>
        </section>
      )}
      {detailSkills.length > 0 && (
        <section aria-label="Skills" className="plugin-detail-resources">
          <h2>Skills</h2>
          <ul className="plugin-component-list">
            {detailSkills.map((skill) => (
              <li key={skill.id}>
                <strong>{skill.name}</strong>
                <p>{skill.description}</p>
                {detail.installed &&
                  detail.componentChoices?.disabledSkills?.includes(skill.id) && (
                    <p>{t("settings.pluginCenter.componentOffInProject")}</p>
                  )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {declaredMcp && (
        <section
          className="plugin-detail-resources"
          aria-label={t("settings.pluginCenter.mcpConnections")}
        >
          <h2>{t("settings.pluginCenter.mcpConnections")}</h2>
          {detail.installed && detailSnapshot ? (
            <>
              {detailSnapshot.servers.map((server: Data) => (
                <div className="plugin-content-connection" key={server.serverId}>
                  <strong>{server.config?.title || server.serverId}</strong>
                  <p>{pluginMcpStateLabel(server.state, t)}</p>
                  {["required", "optional", "none"].includes(server.authentication) && (
                    <p>
                      {t(
                        server.authentication === "required"
                          ? "settings.pluginCenter.declaredAuthenticationRequired"
                          : server.authentication === "optional"
                            ? "settings.pluginCenter.declaredAuthenticationOptional"
                            : "settings.pluginCenter.declaredNoAuthentication",
                      )}
                    </p>
                  )}
                </div>
              ))}
              {!detailSnapshot.servers.length && (
                <p>{t("settings.pluginCenter.mcpDeclarationNeedsReview")}</p>
              )}
            </>
          ) : detail.installed ? (
            <>
              <Feedback error={connectionError} />
              <p>
                {t(
                  connectionLoading
                    ? "settings.pluginConnectionPanel.loadingConnectionStatus"
                    : "settings.pluginCenter.mcpDeclarationNeedsReview",
                )}
              </p>
            </>
          ) : (
            <p>{t("settings.pluginCenter.mcpDeclaredInstallToReview")}</p>
          )}
          <p className="plugin-status-note">{t("settings.pluginCenter.installDoesNotConnect")}</p>
        </section>
      )}
      {(detailInterface.developerName ||
        detailInterface.category ||
        detailContent?.version ||
        detailInterface.websiteUrl ||
        detailInterface.privacyPolicyUrl ||
        detailInterface.termsOfServiceUrl) && (
        <section className="plugin-detail-resources">
          <h2>{t("settings.pluginCenter.pluginInformation")}</h2>
          <dl className="plugin-metadata">
            {detailInterface.developerName && (
              <>
                <dt>{t("settings.pluginCenter.developer")}</dt>
                <dd>{detailInterface.developerName}</dd>
              </>
            )}
            {detailInterface.category && (
              <>
                <dt>{t("settings.pluginCenter.category")}</dt>
                <dd>{detailInterface.category}</dd>
              </>
            )}
            {detailContent?.version && (
              <>
                <dt>{t("settings.pluginCenter.packageVersion")}</dt>
                <dd>{detailContent?.version}</dd>
              </>
            )}
            {detailInterface.websiteUrl && (
              <>
                <dt>{t("settings.pluginCenter.website")}</dt>
                <dd className="plugin-metadata-link">
                  <span>{detailInterface.websiteUrl}</span>
                  <Button
                    variant="link"
                    aria-label={t("settings.pluginCenter.copyMetadataLink", {
                      name: t("settings.pluginCenter.website"),
                    })}
                    onClick={() =>
                      void copyMetadataLink(
                        detailInterface.websiteUrl,
                        t("settings.pluginCenter.website"),
                      )
                    }
                  >
                    {t("settings.pluginCenter.copyLink")}
                  </Button>
                </dd>
              </>
            )}
            {detailInterface.privacyPolicyUrl && (
              <>
                <dt>{t("settings.pluginCenter.privacyPolicy")}</dt>
                <dd className="plugin-metadata-link">
                  <span>{detailInterface.privacyPolicyUrl}</span>
                  <Button
                    variant="link"
                    aria-label={t("settings.pluginCenter.copyMetadataLink", {
                      name: t("settings.pluginCenter.privacyPolicy"),
                    })}
                    onClick={() =>
                      void copyMetadataLink(
                        detailInterface.privacyPolicyUrl,
                        t("settings.pluginCenter.privacyPolicy"),
                      )
                    }
                  >
                    {t("settings.pluginCenter.copyLink")}
                  </Button>
                </dd>
              </>
            )}
            {detailInterface.termsOfServiceUrl && (
              <>
                <dt>{t("settings.pluginCenter.termsOfService")}</dt>
                <dd className="plugin-metadata-link">
                  <span>{detailInterface.termsOfServiceUrl}</span>
                  <Button
                    variant="link"
                    aria-label={t("settings.pluginCenter.copyMetadataLink", {
                      name: t("settings.pluginCenter.termsOfService"),
                    })}
                    onClick={() =>
                      void copyMetadataLink(
                        detailInterface.termsOfServiceUrl,
                        t("settings.pluginCenter.termsOfService"),
                      )
                    }
                  >
                    {t("settings.pluginCenter.copyLink")}
                  </Button>
                </dd>
              </>
            )}
          </dl>
          {metadataCopy && (
            <Feedback
              error={
                metadataCopy.kind === "failed"
                  ? t("settings.pluginCenter.metadataLinkCopyFailed", {
                      name: metadataCopy.name,
                    })
                  : ""
              }
              message={
                metadataCopy.kind === "copied"
                  ? t("settings.pluginCenter.metadataLinkCopied", {
                      name: metadataCopy.name,
                    })
                  : ""
              }
            />
          )}
        </section>
      )}
    </>
  );
}

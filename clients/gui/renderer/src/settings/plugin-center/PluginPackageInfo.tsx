import { FeedbackNotice, Button, Switch } from "@areal/ui-web";
import { feedbackProps } from "../../i18n/IntlProvider.js";
import { ArrowUpRight, Command } from "lucide-react";
import type { PluginSession } from "./usePluginSession.js";
import { useI18n } from "../../i18n/IntlProvider.js";
import { supportBlocked } from "../PluginComponentSupport.js";

import type { CenterSkill } from "../PluginSkillsPage.js";
import type { PluginDetail } from "../pluginTypes.js";
import type { PluginDrafts } from "./usePluginDrafts.js";
import type { PluginDetailPresentation } from "./pluginDetailPresentation.js";

export function PluginPackageInfo({
  session,
  drafts,
  presentation,
  detail,
  openSkill,
  canTry,
  onToggle,
}: {
  session: Pick<PluginSession, "host" | "operationState" | "reads">;
  drafts: PluginDrafts;
  presentation: PluginDetailPresentation;
  detail: PluginDetail;
  openSkill: (skill: CenterSkill) => void;
  canTry: boolean;
  onToggle: (id: string, enabled: boolean) => void;
}) {
  const { t } = useI18n();
  const { detailContent, detailInterface, detailSkills, declaredMcp } = presentation;
  const { projectId } = session.host;
  const prompts = detailInterface.defaultPrompt.filter((text) => text.trim());
  const name = detailContent?.displayName || detailContent?.name || detail.id;
  const blocked = supportBlocked(detail.installedComponentSupport, detail.installedDigest);
  return (
    <>
      {!!prompts.length && (
        <div
          className="plugin-usage-examples"
          role="group"
          aria-label={t("settings.pluginCenter.usageExamples")}
        >
          {prompts.map((text, index) => (
            <Button
              key={index}
              variant="surface"
              size="auto"
              align="start"
              disabled={!canTry}
              onClick={() => void drafts.startPluginDraft(detail, text)}
            >
              <span className="plugin-prompt-text">{text}</span>
              <ArrowUpRight aria-hidden />
            </Button>
          ))}
        </div>
      )}
      {detailInterface.longDescription &&
        detailInterface.longDescription !== detailContent?.description && (
          <p className="plugin-long-description">{detailInterface.longDescription}</p>
        )}
      {!!detailSkills.length && (
        <section
          aria-label={detail.installed ? t("settings.pluginCenter.installedSkills") : "Skills"}
          className="plugin-skills-list"
        >
          <div className="plugin-section-heading">
            <h2>
              Skills <span className="plugin-skill-count">{detailSkills.length}</span>
            </h2>
            <span>
              {t(
                detail.installed
                  ? "settings.pluginCenter.scopeHint"
                  : "settings.pluginCenter.skillPreview",
              )}
            </span>
          </div>
          {detailSkills.map((skill) => {
            const requested = !detail.componentChoices?.disabledSkills?.includes(skill.id);
            const enabled = detail.enabled && requested && !blocked;
            return (
              <div className="plugin-skill-entry" key={skill.id}>
                <span className="plugin-skill-glyph">
                  <Command aria-hidden size={16} />
                </span>
                <div className="plugin-service-info">
                  {detail.installed && enabled ? (
                    <Button
                      variant="inline-link"
                      size="none"
                      align="start"
                      wrap
                      onClick={() =>
                        openSkill({
                          ...skill,
                          key: `${detail.id}:${skill.id}`,
                          sourceLabel: {
                            id: "settings.pluginCenter.pluginsValue",
                            values: { value0: name },
                          },
                          scope: "plugin",
                          pluginId: detail.id,
                          projectId,
                          enabled,
                        })
                      }
                    >
                      {skill.name}
                    </Button>
                  ) : (
                    <strong>{skill.name}</strong>
                  )}
                  <p>{skill.description}</p>
                  {detail.installed && !enabled && (
                    <p>
                      {t(
                        !requested
                          ? "settings.pluginCenter.componentOffInProject"
                          : !detail.enabled
                            ? "settings.pluginCenter.disabledInCurrentProject"
                            : "operations.blockedSnapshot",
                      )}
                    </p>
                  )}
                </div>
                {detail.installed && (
                  <Switch
                    checked={requested}
                    disabled={session.operationState.disabled || session.reads.detailLoading}
                    aria-label={t("settings.pluginCenter.enableSkillInProject", {
                      name: skill.name,
                    })}
                    onCheckedChange={(enabled) => onToggle(skill.id, enabled)}
                  />
                )}
              </div>
            );
          })}
        </section>
      )}
      {!detail.installed && declaredMcp && (
        <section
          className="plugin-detail-resources"
          aria-label={t("settings.pluginCenter.mcpConnections")}
        >
          <h2>{t("settings.pluginCenter.mcpConnections")}</h2>
          <p>{t("settings.pluginCenter.mcpDeclaredInstallToReview")}</p>
          <p className="plugin-status-note">{t("settings.pluginCenter.installDoesNotConnect")}</p>
        </section>
      )}
    </>
  );
}

export function PluginMetadata({
  session,
  presentation,
}: {
  session: Pick<PluginSession, "controls">;
  presentation: PluginDetailPresentation;
}) {
  const { t } = useI18n();
  const { detailInterface } = presentation;
  const { metadataCopy, copyMetadataLink } = session.controls;
  return (
    <>
      {(detailInterface.developerName ||
        detailInterface.category ||
        detailInterface.websiteUrl ||
        detailInterface.privacyPolicyUrl ||
        detailInterface.termsOfServiceUrl) && (
        <>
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
            <FeedbackNotice
              layout="stacked"
              {...feedbackProps(
                t,
                metadataCopy.kind === "failed"
                  ? t("settings.pluginCenter.metadataLinkCopyFailed", {
                      name: metadataCopy.name,
                    })
                  : "",
                metadataCopy.kind === "copied"
                  ? t("settings.pluginCenter.metadataLinkCopied", {
                      name: metadataCopy.name,
                    })
                  : "",
              )}
            />
          )}
        </>
      )}
    </>
  );
}

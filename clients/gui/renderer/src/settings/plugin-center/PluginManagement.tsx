import type { PluginSession } from "./usePluginSession.js";
import { SettingsGroupCard, SettingsRow } from "@areal/ui/compositions";
import { useI18n, formatUiMessage } from "../../i18n/IntlProvider.js";
import { Switch } from "../../components/ui/switch.js";
import type { CenterSkill } from "../PluginSkillsPage.js";
import { PluginComponentSupport, supportBlocked } from "../PluginComponentSupport.js";
import { Button } from "../../components/ui/button.js";
import { Feedback } from "../common.js";
import { ResourceScope } from "../ScopedSkillsSettings.js";
import type { PluginDetail } from "../pluginTypes.js";
import type { PluginOperations } from "./usePluginOperations.js";
import type { PluginCatalogView } from "./usePluginCatalog.js";
import type { PluginDrafts } from "./usePluginDrafts.js";
import type { PluginDetailPresentation } from "./pluginDetailPresentation.js";
import type { PluginCenterProps } from "../PluginCenter.js";

export function PluginManagement({
  session,
  operations,
  catalogView,
  drafts,
  presentation,
  options,
  openSkill,
  detail,
}: {
  session: Pick<PluginSession, "host" | "reads" | "controls" | "operationState">;
  operations: PluginOperations;
  catalogView: PluginCatalogView;
  drafts: PluginDrafts;
  presentation: PluginDetailPresentation;
  options: Pick<PluginCenterProps, "onOpenThread">;
  openSkill: (skill: CenterSkill) => void;
  detail: PluginDetail;
}) {
  const { host, reads, controls, operationState } = session;
  const { project, projectId } = host;
  const { detailLoading, readiness, readinessError } = reads;
  const { authPending, setInstallReview, scopeOpen, setScopeOpen } = controls;
  const { busy, disabled, scope, setScope, setupThreadId } = operationState;
  const { mutate, pendingKind, operationMessage, configureComponent } = operations;
  const { catalogRevision } = catalogView;
  const { readinessReason } = drafts;
  const {
    managing,
    detailContent,
    candidateDigest,
    catalogChanged,
    detailDigest,
    detailSupport,
    componentWarning,
  } = presentation;
  const { onOpenThread } = options;
  const { t } = useI18n();
  return (
    <>
      {detail.installed && detail.enabled && (
        <p className="plugin-host-readiness" role="status">
          {readinessError
            ? formatUiMessage(t, readinessError)
            : readiness?.pluginId === detail.id &&
                readiness.installedDigest === detail.installedDigest
              ? !readiness.available
                ? readinessReason(readiness)
                : readiness.requiredTools.length
                  ? t("settings.pluginCenter.hostToolDeploymentReady")
                  : null
              : t("settings.pluginCenter.checkingHostToolDeployment")}
        </p>
      )}
      {componentWarning && (
        <PluginComponentSupport
          report={detailSupport}
          digest={detailDigest}
          installed={detail.installed}
        />
      )}
      {managing && catalogChanged && (
        <PluginComponentSupport
          report={detail.componentSupport}
          digest={candidateDigest}
          installed={false}
        />
      )}
      {operationMessage && pendingKind !== "unknown" && !busy && (
        <Feedback message={operationMessage} />
      )}
      {setupThreadId && onOpenThread && (
        <Button onClick={() => onOpenThread(projectId, setupThreadId)}>
          {t("settings.pluginCenter.openSetupConversation")}
        </Button>
      )}
      {managing && detail.installed && (detail.installedSkills ?? []).length > 0 && (
        <section
          aria-label={t("settings.pluginCenter.installedSkills")}
          className="plugin-detail-resources"
        >
          <h2>Skills</h2>
          <p className="plugin-status-note">
            {t("settings.pluginCenter.componentChoiceExplanation")}
          </p>
          <SettingsGroupCard>
            {(detail.installedSkills ?? []).map((skill) => {
              const requested = !detail.componentChoices?.disabledSkills?.includes(skill.id);
              return (
                <SettingsRow
                  key={skill.id}
                  label={
                    <Button
                      type="button"
                      variant="inline-link"
                      size="none"
                      align="start"
                      disabled={
                        !detail.enabled ||
                        !requested ||
                        supportBlocked(detail.installedComponentSupport, detail.installedDigest)
                      }
                      onClick={() =>
                        openSkill({
                          ...skill,
                          key: `${detail.id}:${skill.id}`,
                          sourceLabel: {
                            id: "settings.pluginCenter.pluginsValue",
                            values: {
                              value0:
                                detailContent?.displayName || detailContent?.name || detail.id,
                            },
                          },
                          scope: "plugin",
                          pluginId: detail.id,
                          projectId,
                          enabled:
                            detail.enabled &&
                            requested &&
                            !supportBlocked(
                              detail.installedComponentSupport,
                              detail.installedDigest,
                            ),
                        })
                      }
                    >
                      {skill.name}
                    </Button>
                  }
                  description={
                    <>
                      <p>{skill.description}</p>
                      <p>
                        {t(
                          !requested
                            ? "settings.pluginCenter.componentOffInProject"
                            : !detail.enabled ||
                                supportBlocked(
                                  detail.installedComponentSupport,
                                  detail.installedDigest,
                                )
                              ? "settings.pluginCenter.componentOnRestricted"
                              : "settings.pluginCenter.skillChoiceOn",
                        )}
                      </p>
                    </>
                  }
                  control={
                    <Switch
                      checked={requested}
                      disabled={disabled || detailLoading}
                      aria-label={t("settings.pluginCenter.enableSkillInProject", {
                        name: skill.name,
                      })}
                      onCheckedChange={(enabled) => configureComponent("skill", skill.id, enabled)}
                    />
                  }
                />
              );
            })}
          </SettingsGroupCard>
        </section>
      )}
      {managing && detail.installed && (
        <div className="plugin-detail-setting-row" id="plugin-management">
          <div>
            <h3>{t("settings.pluginCenter.enabledStatus")}</h3>
            <p>
              {t("settings.pluginCenter.projectEnabledState", {
                enabled: String(detail.enabled),
              })}
            </p>
            {detail.installedVersion && (
              <p>
                {t("settings.pluginCenter.installedVersionNumber", {
                  version: detail.installedVersion,
                })}
              </p>
            )}
          </div>
          <Button
            variant="outline"
            disabled={disabled || authPending}
            aria-expanded={scopeOpen}
            aria-controls="plugin-scope-settings"
            onClick={() => setScopeOpen((value) => !value)}
          >
            {scopeOpen
              ? t("settings.pluginCenter.hideEnabledScope")
              : t("settings.pluginCenter.manageEnabledScope")}
          </Button>
        </div>
      )}
      {managing && detail.installed && scopeOpen && (
        <div id="plugin-scope-settings" className="plugin-scope-settings">
          <div className="plugin-scope-field">
            <span>{t("settings.pluginCenter.changeScope")}</span>
            <ResourceScope
              value={scope}
              onChange={(value) => {
                if (value === "user" || value === "project") setScope(value);
              }}
              project={project}
              disabled={disabled}
            />
          </div>
          <p>{t("settings.pluginCenter.projectConfigurationCanOverrideUserConfigurationThe")}</p>
          <div className="plugin-service-actions">
            <Button
              variant="outline"
              disabled={disabled}
              onClick={() =>
                void mutate({
                  operation: "pluginConfigure",
                  id: detail.id,
                  scope,
                  enabled: true,
                  expectedRevision: catalogRevision(),
                })
              }
            >
              {t("settings.pluginCenter.enableForScope", { scope })}
            </Button>
            <Button
              variant="outline"
              disabled={disabled}
              onClick={() =>
                void mutate({
                  operation: "pluginConfigure",
                  id: detail.id,
                  scope,
                  enabled: false,
                  expectedRevision: catalogRevision(),
                })
              }
            >
              {t("settings.pluginCenter.disableForScope", { scope })}
            </Button>
          </div>
        </div>
      )}
      {managing && catalogChanged && (
        <div className="plugin-detail-setting-row">
          <div>
            <h3>{t("settings.pluginCenter.catalogContentsChanged")}</h3>
            <p>{t("settings.pluginCenter.currentExecutionAndSettingsStillUseThe")}</p>
          </div>
          <Button
            variant="outline"
            disabled={disabled}
            onClick={() => {
              setInstallReview(true);
              void mutate({
                operation: "pluginResolve",
                id: detail.id,
                expectedRevision: catalogRevision(),
              });
            }}
          >
            {t("settings.pluginCenter.reviewNewSnapshot")}
          </Button>
        </div>
      )}
    </>
  );
}

import { Button } from "@areal/ui-web";
import type { PluginSession } from "./usePluginSession.js";
import { Disclosure } from "@areal/ui-web";
import { useI18n } from "../../i18n/IntlProvider.js";

import { PluginComponentSupport, supportBlocked } from "../PluginComponentSupport.js";
import { ResourceScope } from "../ScopedSkillsSettings.js";
import type { PluginDetail } from "../pluginTypes.js";
import type { PluginOperations } from "./usePluginOperations.js";
import type { PluginCatalogView } from "./usePluginCatalog.js";
import type { PluginDetailPresentation } from "./pluginDetailPresentation.js";
import type { PluginCenterProps } from "../PluginCenter.js";

export function PluginManagement({
  session,
  operations,
  catalogView,
  presentation,
  options,
  declarationRef,
  detail,
}: {
  session: Pick<PluginSession, "host" | "reads" | "controls" | "operationState">;
  operations: PluginOperations;
  catalogView: PluginCatalogView;
  presentation: PluginDetailPresentation;
  options: Pick<PluginCenterProps, "onOpenThread" | "thread">;
  declarationRef: React.Ref<HTMLDetailsElement>;
  detail: PluginDetail;
}) {
  const { host, controls, operationState } = session;
  const { project, projectId } = host;
  const { setInstallReview } = controls;
  const { disabled, scope, setScope, setupThreadId } = operationState;
  const { mutate } = operations;
  const { catalogRevision } = catalogView;
  const { managing, catalogChanged, candidateDigest, detailDigest, detailSupport, hostReady } =
    presentation;
  const { thread, onOpenThread } = options;
  const { t } = useI18n();
  return (
    <>
      {detail.installed && (detail.installedOnboardingSkill || (setupThreadId && onOpenThread)) && (
        <div className="plugin-detail-setting-row">
          <div>
            <h3>{t("settings.pluginCenter.pluginSettings")}</h3>
            <p>{t("settings.pluginCenter.runTheSetupSkillInARegular")}</p>
          </div>
          <div className="plugin-service-actions">
            {detail.installedOnboardingSkill && (
              <Button
                variant="outline"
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
            )}
            {setupThreadId && onOpenThread && (
              <Button variant="link" onClick={() => onOpenThread(projectId, setupThreadId)}>
                {t("settings.pluginCenter.openSetupConversation")}
              </Button>
            )}
          </div>
        </div>
      )}
      {detail.installed && (
        <div className="plugin-detail-fold">
          <Disclosure
            variant="text-action"

            title={t("settings.pluginCenter.scopeOverrides")}
          >
            <p>
              {t("settings.pluginCenter.projectEnabledState", { enabled: String(detail.enabled) })}
            </p>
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
              <p>
                {t("settings.pluginCenter.projectConfigurationCanOverrideUserConfigurationThe")}
              </p>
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
          </Disclosure>
        </div>
      )}
      <div className="plugin-detail-fold">
        <Disclosure
          variant="text-action"

          ref={declarationRef}
          title={t("settings.pluginCenter.declarations")}
        >
          <PluginComponentSupport
            report={detailSupport}
            digest={detailDigest}
            installed={detail.installed}
          />
          {catalogChanged && (
            <PluginComponentSupport
              report={detail.componentSupport}
              digest={candidateDigest}
              installed={false}
            />
          )}
        </Disclosure>
      </div>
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

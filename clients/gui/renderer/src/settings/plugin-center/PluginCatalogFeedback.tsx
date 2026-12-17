import { FeedbackNotice, DelayedVisible, Button } from "@areal/ui-web";
import { feedbackProps } from "../../i18n/IntlProvider.js";
import type { PluginSession } from "./usePluginSession.js";
import { useI18n, formatUiMessage } from "../../i18n/IntlProvider.js";
import { Disclosure } from "@areal/ui-web";
import { PluginHookSettings } from "../PluginHookSettings.js";

import type { PluginOperations } from "./usePluginOperations.js";
import type { PluginCenterProps } from "../PluginCenter.js";

export function PluginCatalogFeedback({
  session,
  operations,
  options,
  isDetail,
}: {
  session: Pick<PluginSession, "navigation" | "host" | "reads" | "form" | "operationState">;
  operations: PluginOperations;
  options: Pick<PluginCenterProps, "project" | "onOpenThread" | "surface" | "onChooseProject">;
  isDetail: boolean;
}) {
  const { navigation, host, reads, form, operationState } = session;
  const { listRoute } = navigation;
  const { ownerId, project, projectId, connected, api, connectProject, connectingProject } = host;
  const { catalog, supported, loading, readError, optionalReadErrors, hookSources } = reads;
  const { adding } = form;
  const { disabled, setupThreadId } = operationState;
  const {
    mutate,
    projectRecovery,
    recoveryButton,
    pendingKind,
    pendingMessage,
    operationError,
    operationMessage,
  } = operations;
  const { project: selectedProject, onOpenThread, surface, onChooseProject } = options;
  const { t } = useI18n();
  return (
    <>
      {projectId !== selectedProject?.id && (
        <FeedbackNotice
          layout="stacked"
          {...feedbackProps(
            t,
            undefined,
            t("settings.pluginCenter.preservingTheOriginalSubmissionForProjectValue", {
              value0: project?.name || project?.root || ownerId,
            }),
          )}
        />
      )}
      {(!project || !connected) && (pendingKind === "unknown" || pendingKind === "active") && (
        <Button
          variant="outline"
          disabled={connectingProject}
          onClick={() => {
            if (projectId) void connectProject();
            else onChooseProject();
          }}
        >
          {t(
            projectId
              ? "settings.pluginCenter.connectProjectBackend"
              : "settings.pluginCenter.chooseProjectToInstall",
          )}
        </Button>
      )}
      {supported === false && (
        <FeedbackNotice
          layout="stacked"
          {...feedbackProps(
            t,
            t("settings.pluginCenter.thisCoreDoesNotSupportThePlugin"),
            undefined,
          )}
        />
      )}
      {!isDetail && (
        <FeedbackNotice layout="stacked" {...feedbackProps(t, operationError, operationMessage)} />
      )}
      <FeedbackNotice layout="stacked" {...feedbackProps(t, readError, undefined)} />
      {loading && catalog ? (
        <FeedbackNotice
          layout="stacked"
          {...feedbackProps(t, undefined, t("settings.pluginCenter.refreshingCatalog"))}
        />
      ) : (
        <DelayedVisible active={loading && !catalog}>
          <FeedbackNotice
            layout="stacked"
            {...feedbackProps(t, undefined, t("settings.pluginCenter.loadingCatalog"))}
          />
        </DelayedVisible>
      )}
      <FeedbackNotice
        layout="stacked"
        {...feedbackProps(
          t,
          optionalReadErrors.connections
            ? t("settings.pluginCenter.connectionsUnavailable", {
                error: formatUiMessage(t, optionalReadErrors.connections),
              })
            : "",
          undefined,
        )}
      />
      <FeedbackNotice
        layout="stacked"
        {...feedbackProps(
          t,
          optionalReadErrors.hooks
            ? t("settings.pluginCenter.hooksUnavailable", {
                error: formatUiMessage(t, optionalReadErrors.hooks),
              })
            : "",
          undefined,
        )}
      />
      {surface === "settings" &&
        !isDetail &&
        listRoute.kind === "installed" &&
        listRoute.tab === "plugins" &&
        hookSources.length > 0 && (
          <Disclosure
            variant="text-action"
            title={<> {t("settings.pluginCenter.advancedStandaloneHooks")}</>}
          >
            {hookSources.map((source) => (
              <div className="settings-section" key={source.id}>
                <Disclosure
                  variant="text-action"

                  title={
                    <>
                      {" "}
                      {source.id === "__hooks_user__"
                        ? t("settings.pluginCenter.userHooks")
                        : t("settings.pluginCenter.projectHooks")}{" "}
                      ·{" "}
                      {source.enabled
                        ? t("settings.pluginCenter.globalToggleEnabled")
                        : t("settings.pluginCenter.globalToggleDisabled")}{" "}
                    </>
                  }
                >
                  <p className="text-ui-sm break-all">{source.origin}</p>
                  <PluginHookSettings
                    projectId={projectId}
                    id={source.id}
                    installedDigest={source.digest}
                    disabled={disabled}
                    api={api}
                    refreshKey={catalog?.revision}
                    onConfigure={async (params) => {
                      await mutate({ operation: "pluginHooksConfigure", ...params });
                    }}
                  />
                </Disclosure>
              </div>
            ))}
          </Disclosure>
        )}
      {!isDetail && !adding && recoveryButton}
      {!isDetail && setupThreadId && onOpenThread && (
        <Button variant="link" onClick={() => onOpenThread(projectId, setupThreadId)}>
          {t("settings.pluginCenter.openSetupConversation")}
        </Button>
      )}
      {!isDetail && (
        <FeedbackNotice layout="stacked" {...feedbackProps(t, undefined, pendingMessage)} />
      )}
      {!isDetail && projectRecovery}
      {!!catalog?.errors.length && (
        <div role="status">
          {catalog.errors.map((text, index) => (
            <p key={index}>{text}</p>
          ))}
        </div>
      )}
    </>
  );
}

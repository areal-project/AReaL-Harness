import { Button, FeedbackNotice } from "@areal/ui-web";
import type { PluginPresentation } from "./pluginPresentation.js";
import { useI18n, type MessageId } from "../i18n/IntlProvider.js";

export const pluginStateMessages: Record<PluginPresentation["state"], MessageId> = {
  unknown: "settings.pluginCenter.operationResultUnconfirmed",
  working: "settings.pluginCenter.processing",
  notInstalled: "settings.pluginCenter.notInstalled",
  disabled: "settings.pluginCenter.disabledInCurrentProject",
  blocked: "operations.blockedSnapshot",
  notObserved: "settings.pluginCenter.runtimeNotObservedTitle",
  configure: "settings.pluginConnectionPanel.connectionConfigurationRequired",
  partial: "settings.pluginCenter.partiallyAvailable",
  authenticate: "settings.pluginConnectionPanel.authenticationRequired",
  authenticationPending: "settings.pluginConnectionPanel.waitingForAuthentication",
  reviewMcp: "settings.pluginConnectionPanel.waitingToConnect",
  available: "settings.pluginCenter.declaredComponentsAvailable",
};

export function PluginOverview({
  presentation,
  readiness,
  onDeclarations,
  onConnections,
  showAction,
  unsupported,
}: {
  presentation: PluginPresentation;
  readiness: string;
  onDeclarations: () => void;
  onConnections: () => void;
  showAction: boolean;
  unsupported: boolean;
}) {
  const { t } = useI18n();
  const { state, nextAction, skillsAvailable } = presentation;
  const connections = nextAction === "connections" && !unsupported;
  const message =
    readiness ||
    (state === "notObserved"
      ? t(
          nextAction === "refresh"
            ? "operations.unverifiedSupport"
            : "settings.pluginCenter.runtimeNotObserved",
        )
      : state === "partial" && unsupported && skillsAvailable
        ? t("settings.pluginCenter.partialSkills")
        : state === "partial" || state === "blocked"
          ? t(pluginStateMessages[state])
          : "");
  if (!message) return null;
  return (
    <FeedbackNotice
      tone={state === "blocked" ? "error" : "warning"}
      message={message}
      actions={
        showAction &&
        (connections || unsupported || nextAction === "components") && (
          <Button
            variant="outline"
            size="sm"
            onClick={connections ? onConnections : onDeclarations}
          >
            {t(
              connections
                ? "settings.pluginCenter.viewConnections"
                : "settings.pluginCenter.viewDeclarations",
            )}
          </Button>
        )
      }
    />
  );
}

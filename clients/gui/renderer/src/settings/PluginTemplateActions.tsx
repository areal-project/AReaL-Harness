import { FeedbackNotice, Button, Input } from "@areal/ui-web";
import { feedbackProps } from "../i18n/IntlProvider.js";
import { useState } from "react";
import { currentErrorText } from "../errors/currentErrorText.js";
import type { ManagementResponseMap } from "../services.js";
import type { PluginCommandRef } from "../services.js";
import type { PluginDetail } from "./pluginTypes.js";
import type { ResourceDraftSeed } from "./PluginSkillsPage.js";
import { UiMessageError, formatUiMessage, useI18n } from "../i18n/IntlProvider.js";
import { Disclosure } from "@areal/ui-web";

export function PluginTemplateActions({
  detail,
  components,
  disabled,
  onRunCommand,
  onStartDraft,
}: {
  detail: PluginDetail;
  components: ManagementResponseMap["pluginComponents"] | null;
  disabled: boolean;
  onRunCommand?: (command: PluginCommandRef) => Promise<void>;
  onStartDraft: (seed: ResourceDraftSeed) => Promise<void>;
}) {
  const { t } = useI18n();
  const [argumentsByCommand, setArguments] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const invoke = async (operation: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await operation();
    } catch (cause) {
      setError(
        cause instanceof UiMessageError
          ? formatUiMessage(t, cause.descriptor)
          : cause instanceof Error
            ? currentErrorText(cause)
            : t("settings.pluginCenter.pluginOperationFailed"),
      );
    } finally {
      setBusy(false);
    }
  };
  if (
    !components ||
    !(components.commands.length || components.agents.length || components.agentDiagnostics.length)
  )
    return null;
  return (
    <>
      <FeedbackNotice layout="stacked" {...feedbackProps(t, error, undefined)} />
      {components.commands.length > 0 && (
        <div className="plugin-detail-fold">
          <Disclosure
            variant="text-action"

            title={t("settings.pluginCenter.commandsTitle")}
          >
            <p>{t("settings.pluginCenter.commandSubmissionBoundary")}</p>
            {!onRunCommand && <p>{t("settings.pluginCenter.selectTaskForCommand")}</p>}
            <ul className="plugin-component-list">
              {components.commands.map((command) => (
                <li key={command.componentId}>
                  <form
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (!onRunCommand) return;
                      void invoke(() =>
                        onRunCommand({
                          pluginId: detail.id,
                          componentId: command.componentId,
                          installedDigest: command.installedDigest,
                          arguments: argumentsByCommand[command.componentId] ?? "",
                        }),
                      );
                    }}
                  >
                    <strong>{command.name}</strong>
                    <p>{command.description}</p>
                    <label>
                      {t("settings.pluginCenter.commandArguments")}
                      <Input
                        value={argumentsByCommand[command.componentId] ?? ""}
                        placeholder={command.argumentHint ?? undefined}
                        disabled={disabled || busy}
                        onChange={(event) => {
                          const value = event.target.value;
                          setArguments((previous) => ({
                            ...previous,
                            [command.componentId]: value,
                          }));
                        }}
                      />
                    </label>
                    <Button
                      variant="outline"
                      type="submit"
                      disabled={
                        disabled ||
                        busy ||
                        !detail.enabled ||
                        !onRunCommand ||
                        command.installedDigest !== detail.installedDigest
                      }
                    >
                      {t("settings.pluginCenter.submitCommandToTask")}
                    </Button>
                  </form>
                </li>
              ))}
            </ul>
          </Disclosure>
        </div>
      )}
      {components.agents.length > 0 && (
        <div className="plugin-detail-fold">
          <Disclosure
            variant="text-action"

            title={t("settings.pluginCenter.agentsTitle")}
          >
            <p>{t("settings.pluginCenter.agentProfileBoundary")}</p>
            <ul className="plugin-component-list">
              {components.agents.map((agent) => (
                <li key={agent.componentId}>
                  <strong>{agent.name}</strong>
                  <p>{agent.description}</p>
                  <Button
                    variant="outline"
                    disabled={disabled || busy || !detail.enabled}
                    onClick={() =>
                      void invoke(() =>
                        onStartDraft({
                          text: t("settings.pluginCenter.agentDraftPrompt", { name: agent.name }),
                          profile: agent.profile,
                        }),
                      )
                    }
                  >
                    {t("settings.pluginCenter.useAgentProfile")}
                  </Button>
                </li>
              ))}
            </ul>
          </Disclosure>
        </div>
      )}
      {!!components.agentDiagnostics.length && (
        <FeedbackNotice
          layout="stacked"
          {...feedbackProps(t, components.agentDiagnostics.join("\n"), undefined)}
        />
      )}
    </>
  );
}

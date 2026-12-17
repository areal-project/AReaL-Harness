import { FeedbackNotice, ActionButton, Input } from "@areal/ui-web";
import { SettingsGroupCard, SettingsRow, SettingsSection } from "@areal/harness-ui/compositions";
import { feedbackProps } from "../i18n/IntlProvider.js";
import { readLibraryRequest } from "../services.js";
import { currentErrorText } from "../errors/currentErrorText.js";
import { useEffect, useRef, useState } from "react";
import {
  useI18n,
  UiMessageError,
  formatUiMessage,
  type MessageId,
  type UiMessage,
} from "../i18n/IntlProvider.js";

import type { Action, Data, PlatformServices, Snapshot } from "../services.js";
import { SettingsSwitch } from "./SettingsPageParts.js";

type SettingsProps = {
  settings: Data;
  action?: Action;
  connected: boolean;
  networkPolicy?: Snapshot["networkPolicy"];
  retryNetworkPolicy?: PlatformServices["retryNetworkPolicy"];
};

function SavedSetting({
  settings,
  action,
  connected,
  setting,
  label,
  description,
  placeholder,
  toggle = false,
  proxyMode = false,
}: SettingsProps & {
  setting: string;
  label: MessageId;
  description: MessageId;
  placeholder?: string;
  toggle?: boolean;
  proxyMode?: boolean;
}) {
  const { t } = useI18n();
  const value = toggle ? settings[setting] !== false : String(settings[setting] ?? "");
  const [draft, setDraft] = useState(String(value));
  const [editingProxy, setEditingProxy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | UiMessage>("");
  const [saved, setSaved] = useState(false);
  const saving = useRef(false);
  useEffect(() => {
    setDraft(proxyMode && value === "direct" ? "" : String(value));
    setEditingProxy(false);
  }, [value, proxyMode]);
  const disabled = !connected || !action || busy;
  const mode = value === "direct" ? "direct" : value ? "custom" : "system";
  const showInput = !toggle && (!proxyMode || editingProxy || mode === "custom");
  const saveDraft = () => {
    if (!proxyMode || (draft.trim() && draft.trim() !== "direct")) void save(draft.trim());
  };
  const save = async (next: string | boolean) => {
    if (!connected || !action || saving.current) return;
    saving.current = true;
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      await action(
        "library",
        readLibraryRequest({ operation: "settings", key: setting, value: next }),
      );
      if (typeof next === "string") setDraft(next);
      setSaved(true);
    } catch (cause) {
      setError(
        cause instanceof UiMessageError
          ? cause.descriptor
          : cause instanceof Error
            ? currentErrorText(cause)
            : { id: "settings.desktop.saveFailed" },
      );
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };
  return (
    <SettingsRow
      label={t(label)}
      description={t(description)}
      control={
        toggle ? (
          <SettingsSwitch
            aria-label={t(label)}
            checked={value === true}
            disabled={disabled}
            onCheckedChange={(next) => void save(next)}
          />
        ) : showInput ? (
          <ActionButton
            disabled={
              disabled ||
              draft === value ||
              (proxyMode && (!draft.trim() || draft.trim() === "direct"))
            }
            onClick={saveDraft}
          >
            {t("settings.desktop.save")}
          </ActionButton>
        ) : undefined
      }
      detail={
        <>
          {proxyMode && (
            <div className="flex flex-wrap gap-2" role="group" aria-label={t(label)}>
              {(["system", "direct", "custom"] as const).map((option) => (
                <ActionButton
                  key={option}
                  disabled={disabled}
                  variant={(editingProxy ? "custom" : mode) === option ? "default" : "outline"}
                  aria-pressed={(editingProxy ? "custom" : mode) === option}
                  onClick={() => {
                    if (option === "custom") {
                      setEditingProxy(true);
                      return;
                    }
                    setEditingProxy(false);
                    if (mode !== option) void save(option === "direct" ? "direct" : "");
                  }}
                >
                  {t(`settings.desktop.proxyMode.${option}`)}
                </ActionButton>
              ))}
            </div>
          )}
          {showInput && (
            <Input
              aria-label={t(label)}
              value={draft}
              placeholder={placeholder}
              disabled={disabled}
              spellCheck={false}
              onChange={(event) => {
                setDraft(event.target.value);
                setSaved(false);
                setError("");
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  saveDraft();
                }
              }}
            />
          )}
          {error && (
            <p role="alert" className="ui-feedback">
              {formatUiMessage(t, error)}
            </p>
          )}
          <FeedbackNotice
            layout="stacked"
            {...feedbackProps(t, undefined, saved ? t("settings.desktop.saved") : undefined)}
          />
        </>
      }
    />
  );
}

export function DesktopEnvironmentSettings(props: SettingsProps) {
  const { t } = useI18n();
  const [retryingPolicy, setRetryingPolicy] = useState(false);
  const [retryFeedback, setRetryFeedback] = useState<MessageId | "">("");
  const retryPolicy = async () => {
    if (!props.retryNetworkPolicy || retryingPolicy) return;
    setRetryingPolicy(true);
    setRetryFeedback("");
    try {
      const result = (await props.retryNetworkPolicy()) as { ok?: boolean } | undefined;
      if (result && result.ok === false) {
        setRetryFeedback("settings.desktop.networkRetryStillBlocked");
      }
    } catch {
      setRetryFeedback("settings.desktop.networkRetryFailed");
    } finally {
      setRetryingPolicy(false);
    }
  };
  const degradedReason: MessageId =
    props.networkPolicy?.code === "ca_cert_invalid"
      ? "settings.desktop.networkBlockedCaCertInvalid"
      : props.networkPolicy?.code === "config_unreadable"
        ? "settings.desktop.networkBlockedConfigUnreadable"
        : "settings.desktop.networkBlockedDefault";
  return (
    <>
      <SettingsSection title={t("settings.desktop.terminal")}>
        <SettingsGroupCard>
          <SavedSetting
            {...props}
            setting="terminalInheritSystemProfile"
            label="settings.desktop.inheritTerminal"
            description="settings.desktop.inheritTerminalDescription"
            toggle
          />
          <SavedSetting
            {...props}
            setting="terminalFontFamily"
            label="settings.desktop.terminalFont"
            description="settings.desktop.terminalFontDescription"
            placeholder={t("settings.desktop.terminalFontPlaceholder")}
          />
        </SettingsGroupCard>
      </SettingsSection>
      <SettingsSection title={t("settings.desktop.network")}>
        <SettingsGroupCard>
          {props.networkPolicy?.blocked && (
            <SettingsRow
              label={t("settings.desktop.networkBlockedLabel")}
              description={t(degradedReason)}
              control={
                props.retryNetworkPolicy ? (
                  <ActionButton
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={retryingPolicy}
                    onClick={() => void retryPolicy()}
                  >
                    {retryingPolicy
                      ? t("settings.desktop.networkRetrying")
                      : t("settings.desktop.networkRetryAction")}
                  </ActionButton>
                ) : null
              }
              detail={
                retryFeedback ? (
                  <p role="alert" className="ui-feedback">
                    {t(retryFeedback)}
                  </p>
                ) : undefined
              }
            />
          )}
          <SavedSetting
            {...props}
            setting="httpProxy"
            proxyMode
            label="settings.desktop.proxy"
            description="settings.desktop.proxyDescription"
            placeholder={t("settings.desktop.proxyPlaceholder")}
          />
          <SavedSetting
            {...props}
            setting="httpProxyNoProxy"
            label="settings.desktop.noProxy"
            description="settings.desktop.noProxyDescription"
            placeholder={t("settings.desktop.noProxyPlaceholder")}
          />
          <SavedSetting
            {...props}
            setting="httpProxyCaCertPath"
            label="settings.desktop.ca"
            description="settings.desktop.caDescription"
            placeholder={t("settings.desktop.caPlaceholder")}
          />
        </SettingsGroupCard>
      </SettingsSection>
      <SettingsSection title={t("settings.desktop.graphics")}>
        <SettingsGroupCard>
          <SavedSetting
            {...props}
            setting="hardwareAcceleration"
            label="settings.desktop.hardwareAcceleration"
            description="settings.desktop.hardwareAccelerationDescription"
            toggle
          />
        </SettingsGroupCard>
      </SettingsSection>
    </>
  );
}

import { UiProvider } from "@areal/ui-web";
import { useCallback, useLayoutEffect, type ReactNode } from "react";
import { IntlProvider, useIntl } from "react-intl";
import { useApplicationPreferences } from "../settings/applicationPreferences.js";
import { catalogs } from "./messages.js";

export type { AppLocale, MessageId } from "./messages.js";
export type { MessageValues, Translate, UiMessage } from "./uiMessage.js";
import type { Translate, UiMessage } from "./uiMessage.js";

export function ApplicationIntlProvider({ children }: { children: ReactNode }) {
  const { locale } = useApplicationPreferences();
  useLayoutEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);
  return (
    <IntlProvider locale={locale} defaultLocale="zh-CN" messages={catalogs[locale]}>
      <LocalizedControls>{children}</LocalizedControls>
    </IntlProvider>
  );
}

export function useI18n() {
  const intl = useIntl();
  const { locale } = useApplicationPreferences();
  const t: Translate = useCallback((id, values) => intl.formatMessage({ id }, values), [intl]);
  return { intl, locale, t };
}

export const useZCodeIntl = useI18n;

export { UiMessageError } from "./uiMessage.js";

export function formatUiMessage(
  t: Translate,
  value: string | UiMessage | null | undefined,
): string {
  return typeof value === "string" ? value : value ? t(value.id, value.values) : "";
}

function LocalizedControls({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  return (
    <UiProvider
      labels={{
        dialog: { close: t("common.closeDialog"), action: t("common.close") },
        sheet: { close: t("common.close") },
        spinner: { loading: t("common.loading") },
        command: { title: t("ui.commands"), description: t("ui.findCommand") },
        feedbackNotice: {
          dismiss: t("recovery.dismiss"),
          details: t("recovery.details"),
          copy: t("recovery.copy"),
          copied: t("recovery.copied"),
          manualCopy: t("recovery.manualCopy"),
        },
        disclosure: {
          expand: t("settings.settingsDisclosure.expand"),
          collapse: t("settings.settingsDisclosure.collapse"),
        },
        copyButton: {
          copy: t("ui.copy"),
          copied: t("recovery.copied"),
          failed: t("content.copyFailed"),
        },
      }}
    >
      {children}
    </UiProvider>
  );
}
export function feedbackProps(
  t: Translate,
  error?: string | UiMessage,
  message?: string | UiMessage,
) {
  const failure = formatUiMessage(t, error);
  return {
    tone: failure ? "error" : "info",
    message: failure || formatUiMessage(t, message),
  } as const;
}

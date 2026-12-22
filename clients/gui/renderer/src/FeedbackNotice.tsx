import {
  FeedbackNotice as View,
  Button,
  CopyButton,
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "@areal/ui-web";
import { useEffect, useId, useMemo, useRef, type ComponentProps } from "react";
import { useI18n } from "./i18n/IntlProvider.js";
import { safeDiagnostic, technicalCode, noticeText } from "./errors/errorCopy.js";
import { dismissToast, toast } from "./state/toastBus.js";

export function FeedbackNotice({
  transient = false,
  requestId,
  ...props
}: ComponentProps<typeof View> & { transient?: boolean; requestId?: string }) {
  const { t } = useI18n();
  const instance = useId();
  const message = noticeText(t, props.message);
  const original = props.detail ?? (technicalCode(props.message) ? props.message : undefined);
  const detail =
    typeof original === "string" ? (safeDiagnostic(original) ?? t("errors.redacted")) : original;
  const copy = useMemo(
    () =>
      typeof detail === "string" && (transient || !props.layout) ? (
        <CopyButton
          text={detail}
          labels={{
            copy: t("recovery.copy"),
            copied: t("recovery.copied"),
            failed: t("recovery.manualCopy"),
          }}
        />
      ) : null,
    [detail, transient, props.layout, t],
  );
  const key = requestId
    ? `request:${requestId}:${props.tone}`
    : `${props.id ?? instance}:${props.tone}:${message}`;
  const dismiss = useRef(props.onDismiss);
  dismiss.current = props.onDismiss;
  useEffect(() => {
    if (!transient || !message) return;
    toast(message, props.tone, {
      key,
      requestId: requestId,
      actions: detail ? (
        <>
          {props.actions}
          <Popover>
            <PopoverTrigger render={<Button type="button" variant="ghost" size="sm" />}>
              {t("recovery.details")}
            </PopoverTrigger>
            <PopoverContent align="end">
              <PopoverTitle>{t("recovery.details")}</PopoverTitle>
              <div className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words">
                {detail}
                {copy}
              </div>
            </PopoverContent>
          </Popover>
        </>
      ) : (
        props.actions
      ),
      onDismiss: () => dismiss.current?.(),
    });
  }, [transient, key, message, props.tone, props.actions, detail, copy, t]);
  useEffect(
    () => () => {
      if (transient) dismissToast(key);
    },
    [transient, key],
  );
  if (transient) return null;
  return (
    <View
      data-recovery-request-id={requestId}
      dismissLabel={t("recovery.dismiss")}
      detailsLabel={t(props.layout ? "recovery.noticeDetails" : "recovery.details")}
      copyLabel={t("recovery.copy")}
      copiedLabel={t("recovery.copied")}
      manualCopyLabel={t("recovery.manualCopy")}
      expandLabel={t("settings.settingsDisclosure.expand")}
      collapseLabel={t("settings.settingsDisclosure.collapse")}
      {...props}
      message={message}
      detail={
        copy ? (
          <>
            <span>{detail}</span>
            {copy}
          </>
        ) : (
          detail
        )
      }
    />
  );
}

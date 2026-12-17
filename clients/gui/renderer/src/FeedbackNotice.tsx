import {
  FeedbackNotice as View,
  Button,
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "@areal/ui-web";
import { useEffect, useId, useRef, type ComponentProps } from "react";
import { useI18n } from "./i18n/IntlProvider.js";
import { dismissToast, toast } from "./state/toastBus.js";

export function FeedbackNotice({
  transient = false,
  requestId,
  ...props
}: ComponentProps<typeof View> & { transient?: boolean; requestId?: string }) {
  const { t } = useI18n();
  const instance = useId();
  const key = requestId
    ? `request:${requestId}:${props.tone}`
    : `${props.id ?? instance}:${props.tone}:${props.message}`;
  const dismiss = useRef(props.onDismiss);
  dismiss.current = props.onDismiss;
  useEffect(() => {
    if (!transient || !props.message) return;
    toast(props.message, props.tone, {
      key,
      requestId: requestId,
      actions: props.detail ? (
        <>
          {props.actions}
          <Popover>
            <PopoverTrigger render={<Button type="button" variant="ghost" size="sm" />}>
              {t("recovery.details")}
            </PopoverTrigger>
            <PopoverContent align="end">
              <PopoverTitle>{t("recovery.details")}</PopoverTitle>
              <div className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words">
                {props.detail}
              </div>
            </PopoverContent>
          </Popover>
        </>
      ) : (
        props.actions
      ),
      onDismiss: () => dismiss.current?.(),
    });
  }, [transient, key, props.message, props.tone, props.actions, props.detail, t]);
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
    />
  );
}

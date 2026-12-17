import type { ComponentProps } from "react";
import { Disclosure as View } from "@areal/ui-web";
import { useI18n } from "../i18n/IntlProvider.js";
export function SettingsDisclosure(
  props: Omit<Extract<ComponentProps<typeof View>, { variant: "text-action" }>, "variant">,
) {
  const { t } = useI18n();
  return (
    <View
      variant="text-action"
      expandLabel={t("settings.settingsDisclosure.expand")}
      collapseLabel={t("settings.settingsDisclosure.collapse")}
      {...props}
    />
  );
}

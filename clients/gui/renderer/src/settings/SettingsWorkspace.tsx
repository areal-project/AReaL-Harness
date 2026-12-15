import { Dialog } from "@base-ui/react/dialog";
import type { ComponentProps, ReactNode } from "react";
import { SettingsNavigation as View } from "@areal/ui/compositions";
import { useI18n } from "../i18n/IntlProvider.js";
import { useNavigationBusy } from "./UnsavedChanges.js";
import { NavBackIcon, NavForwardIcon } from "../navigationIcons.js";
import "./SettingsWorkspace.css";
import "@areal/ui/workbench.css";
export type { SettingsNavigationGroup } from "@areal/ui/compositions";
export { SettingsPage } from "@areal/ui/compositions";
export function SettingsNavigation(
  props: Omit<
    ComponentProps<typeof View>,
    "labels" | "locale" | "navigationBusy" | "backIcon" | "forwardIcon"
  >,
) {
  const { t, locale } = useI18n();
  const navigationBusy = useNavigationBusy();
  return (
    <View
      {...props}
      locale={locale}
      navigationBusy={navigationBusy}
      backIcon={<NavBackIcon size={16} />}
      forwardIcon={<NavForwardIcon size={16} />}
      labels={{
        back: t("settings.settingsWorkspace.backToApp"),
        forward: t("settings.settingsWorkspace.forward"),
        title: t("settings.settingsWorkspace.settings"),
        search: t("settings.settingsWorkspace.searchSettings"),
        searchPlaceholder: t("settings.settingsWorkspace.search"),
        clear: t("settings.settingsWorkspace.clearSettingsSearch"),
        navigation: t("settings.settingsWorkspace.settingsNavigation"),
        empty: t("settings.settingsWorkspace.noMatchingSettings"),
      }}
    />
  );
}

export function SettingsModal({ children, onClose }: { children: ReactNode; onClose(): void }) {
  const { t } = useI18n();
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Viewport className="settings-modal-overlay" data-settings-modal="true">
          <Dialog.Popup
            className="settings-modal-dialog"
            aria-label={t("settings.title")}
            aria-modal="true"
            finalFocus={false}
          >
            {children}
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

import React, { lazy, Suspense } from "react";
import type { ComponentProps } from "react";
import { NavigationSidebar } from "../app-shell/WorkbenchShell.js";
import { useI18n } from "../i18n/IntlProvider.js";
import type { BotsWorkspace as BotsWorkspaceComponent } from "./BotsWorkspace.js";

const loadBotsWorkspace = () => import("./BotsWorkspace.js");

export function preloadBotsWorkspace() {
  void loadBotsWorkspace();
}

const LazyBots = lazy(async () => {
  const mod = await loadBotsWorkspace();
  return { default: mod.BotsWorkspace };
});

export function LazyBotsWorkspace(props: ComponentProps<typeof BotsWorkspaceComponent>) {
  const { t } = useI18n();
  return (
    <Suspense
      fallback={
        <div className="bots-workspace-root" hidden={!props.active} aria-busy="true">
          <NavigationSidebar
            chrome={props.chrome ?? null}
            rail={props.rail}
            width={props.sidebarWidth}
            onWidthChange={props.onSidebarWidthChange}
            aria-label={t("bots.navigation.label")}
            className="bot-sidebar"
            footer={<div className="bot-sidebar-footer" />}
          >
            <div className="bot-sidebar-body">
              <div className="sidebar-workspace-header" />
            </div>
          </NavigationSidebar>
          <main className="bots-main" />
        </div>
      }
    >
      <LazyBots {...props} />
    </Suspense>
  );
}

import React, { lazy, Suspense } from "react";
import type { ComponentProps } from "react";
import { NavigationSidebar } from "../app-shell/WorkbenchShell.js";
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
  return (
    <Suspense
      fallback={
        <div className="bots-workspace-root" hidden={!props.active} aria-busy="true">
          <NavigationSidebar
            chrome={props.chrome ?? null}
            rail={props.rail}
            width={props.sidebarWidth}
            onWidthChange={props.onSidebarWidthChange}
            aria-label="Bots"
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

import { DelayedVisible, Spinner } from "@areal/ui-web";
import React, { lazy, Suspense } from "react";
import type { ComponentProps } from "react";
import { useI18n } from "../i18n/IntlProvider.js";
import type { BotsWorkspace as BotsWorkspaceComponent } from "./BotsWorkspace.js";
import { ErrorBoundary } from "../resilience/ErrorBoundary.js";
import { recordRendererError } from "../resilience/rendererErrorBuffer.js";

const loadBotsWorkspace = () => import("./BotsWorkspace.js");

export function preloadBotsWorkspace() {
  void loadBotsWorkspace().catch((cause) => {
    recordRendererError({ source: "bootstrap", scope: "preload.bots", cause });
  });
}

const LazyBots = lazy(async () => {
  const mod = await loadBotsWorkspace();
  return { default: mod.BotsWorkspace };
});

export function LazyBotsWorkspace(props: ComponentProps<typeof BotsWorkspaceComponent>) {
  const { t } = useI18n();
  return (
    <ErrorBoundary level="panel" scope="bots.lazy" resetKey={props.active}>
      <Suspense
        fallback={
          <div className="bots-workspace-root" hidden={!props.active} aria-busy="true">
            <main className="bots-main">
              <header className="bot-header workspace-header">
                <div className="bot-header-identity">
                  {props.chrome && <div className="bot-workspace-chrome">{props.chrome}</div>}
                  <span className="bot-header-name">{t("bots.title")}</span>
                </div>
              </header>
              <div className="bots-center-empty">
                <DelayedVisible active>
                  <Spinner />
                </DelayedVisible>
              </div>
            </main>
          </div>
        }
      >
        <LazyBots {...props} />
      </Suspense>
    </ErrorBoundary>
  );
}

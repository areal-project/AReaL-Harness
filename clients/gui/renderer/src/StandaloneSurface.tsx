import { Button } from "@areal/ui-web";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { AppProviders } from "./app-shell/WorkbenchProviders.js";
import { LazyBotsWorkspace } from "./bots/LazyBotsWorkspace.js";
import { notifyDesktopPresentReady } from "./desktop-services.js";
import { useI18n } from "./i18n/IntlProvider.js";
import { call, type Action, type PlatformServices, type Snapshot } from "./services.js";
import type { ScopedRoute } from "./browser-host-bootstrap.js";

const ScopedSettingsSurface = React.lazy(() => import("./ScopedSettingsSurface.js"));
const ScopedTasks = React.lazy(() => import("./ScopedTasks.js"));
const ScopedSurfaceBridge = React.lazy(() => import("./ScopedSurfaceBridge.js"));
const StandaloneTrajectory = React.lazy(() => import("./StandaloneTrajectory.js"));

type ScopedOpenSourceHint =
  | {
      type: "hint:openSource";
      sourceSurface: "tasks";
      kind: "taskRun";
      sourceProjectId: string;
      taskId: string;
      runId?: string;
      routeEpoch: number;
    }
  | {
      type: "hint:openSource";
      sourceSurface: "bots";
      kind: "botWatch";
      botId: string;
      watchId: string;
      routeEpoch: number;
    };

function isNonEmptyHintId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 256;
}

export function StandaloneSurface({
  services,
  route,
  scoped,
  onExit,
}: {
  services: PlatformServices;
  scoped?: boolean;
  route: ScopedRoute;
  onExit: () => void;
}) {
  const { t } = useI18n();
  const botDrafts = useRef(new Map<string, string>());
  const [snapshot, setSnapshot] = useState<Snapshot>();
  useEffect(() => {
    if (scoped && snapshot?.connection?.state === "ready") {
      window.dispatchEvent(new Event("areal-scoped-connected"));
    }
  }, [scoped, snapshot?.connection?.state]);

  // 限域槽位路由纪元由原生外壳注入。
  const routeEpochRef = useRef<number | null>(null);

  const emitOpenTaskHint = useCallback(
    (sourceProjectId: string, taskId: string, runId?: string) => {
      if (!scoped || route.kind !== "tasks") return;
      const routeEpoch = routeEpochRef.current;
      if (routeEpoch === null) return;
      if (!isNonEmptyHintId(sourceProjectId) || !isNonEmptyHintId(taskId)) return;
      if (runId !== undefined && !isNonEmptyHintId(runId)) return;
      const payload: ScopedOpenSourceHint = {
        type: "hint:openSource",
        sourceSurface: "tasks",
        kind: "taskRun",
        sourceProjectId,
        taskId,
        ...(runId !== undefined ? { runId } : {}),
        routeEpoch,
      };
      window.nsh?.postMessage(JSON.stringify(payload));
    },
    [route.kind, scoped],
  );

  const emitOpenBotWatchHint = useCallback(
    (botId: string, watchId: string) => {
      if (!scoped || route.kind !== "bots") return;
      const routeEpoch = routeEpochRef.current;
      if (routeEpoch === null) return;
      if (!isNonEmptyHintId(botId) || !isNonEmptyHintId(watchId)) return;
      const payload: ScopedOpenSourceHint = {
        type: "hint:openSource",
        sourceSurface: "bots",
        kind: "botWatch",
        botId,
        watchId,
        routeEpoch,
      };
      window.nsh?.postMessage(JSON.stringify(payload));
    },
    [route.kind, scoped],
  );

  useEffect(() => {
    if (!scoped) return;
    let initial = true;
    void services.snapshot().then((next) => {
      if (initial) setSnapshot(next);
    });
    const unsubscribe = services.onState((next) => {
      initial = false;
      setSnapshot(next);
    });
    return () => {
      initial = false;
      unsubscribe();
    };
  }, [services, scoped]);
  const action = useCallback<Action>((name, params) => call(services, name, params), [services]);

  useEffect(() => {
    // 独立子界面挂载后同样显式解除桌面首屏隐藏门禁，避免独立窗口停留在隐藏态。
    notifyDesktopPresentReady();
  }, []);

  return (
    <AppProviders services={services}>
      {scoped && route.kind !== "settings" && (
        <ScopedSurfaceBridge kind={route.kind} routeEpochRef={routeEpochRef} />
      )}
      {route.kind === "settings" ? (
        <ScopedSettingsSurface
          services={services}
          snapshot={snapshot}
          scoped={scoped}
          onExit={onExit}
        />
      ) : scoped && snapshot?.connection?.state !== "ready" ? (
        <output aria-live="polite">{t("workspace.connecting")}</output>
      ) : route.kind === "tasks" ? (
        <ScopedTasks
          snapshot={snapshot}
          action={action}
          scoped={scoped === true}
          onOpenTask={scoped ? emitOpenTaskHint : undefined}
        />
      ) : route.kind === "bots" ? (
        <div className="h-screen w-screen overflow-hidden">
          <LazyBotsWorkspace
            service={services.bots}
            drafts={botDrafts.current}
            chrome={
              <Button variant="ghost" size="sm" onClick={onExit}>
                {t("common.close")}
              </Button>
            }
            active={true}
            onOpenExternal={services.openExternal}
            onOpenSourceWatch={scoped ? emitOpenBotWatchHint : undefined}
          />
        </div>
      ) : (
        <StandaloneTrajectory
          services={services}
          route={route}
          scoped={scoped}
          snapshot={snapshot}
          action={action}
          onExit={onExit}
        />
      )}
    </AppProviders>
  );
}

export default StandaloneSurface;

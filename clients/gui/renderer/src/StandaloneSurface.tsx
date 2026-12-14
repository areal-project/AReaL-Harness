import React, { useCallback, useEffect, useRef, useState } from "react";
import { EmptyState } from "@areal/ui";
import { AppProviders } from "./app-shell/WorkbenchProviders.js";
import { LazyBotsWorkspace } from "./bots/LazyBotsWorkspace.js";
import { Button } from "./components/ui/button.js";
import { notifyDesktopPresentReady } from "./desktop-services.js";
import { useI18n } from "./i18n/IntlProvider.js";
import { ErrorBoundary } from "./resilience/ErrorBoundary.js";
import { call, type Action, type Data, type PlatformServices, type Snapshot } from "./services.js";
import type { StandaloneSurfaceRoute } from "./standaloneSurfaceRoute.js";

const LazyModelTrajectoryPane = React.lazy(async () => ({
  default: (await import("./ModelTrajectoryPane.js")).ModelTrajectoryPane,
}));

// 独立页持有自己的会话选择。普通 open 只在读取快照期间观察，随后即释放。
export function retainTrajectory(
  reads: Pick<NonNullable<PlatformServices["reads"]>, "selectSession"> | undefined,
  target: { projectId: string; threadId: string },
  failed: () => void,
  action: Action,
) {
  let active = true;
  const opening = reads ? reads.selectSession({ ...target, mode: "auto" }) : action("open", target);
  void opening.catch(() => {
    if (active) failed();
  });
  return () => {
    active = false;
    void reads?.selectSession(null).catch(() => {});
  };
}

function StandaloneTrajectorySurface({
  services,
  projectId,
  threadId,
  onExit,
}: {
  services: PlatformServices;
  projectId: string;
  threadId: string;
  onExit: () => void;
}) {
  const { t } = useI18n();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [openAttempt, setOpenAttempt] = useState(0);
  const [openFailed, setOpenFailed] = useState(false);

  useEffect(() => {
    // 推送可能比首次读取先到，避免旧快照覆盖已经打开的会话。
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
  }, [services]);

  const action = useCallback<Action>((name, params) => call(services, name, params), [services]);

  const project = snapshot?.projects.find((item) => item.id === projectId);
  const projectReady = Boolean(project);

  // 冷启动时等待项目列表到达后再触发 open，避免因 shell 尚未就绪导致永久停留在加载态。
  useEffect(() => {
    if (!projectId || !threadId || !projectReady) return;
    setOpenFailed(false);
    return retainTrajectory(
      services.reads,
      { projectId, threadId },
      () => setOpenFailed(true),
      action,
    );
  }, [action, services.reads, projectId, threadId, projectReady, openAttempt]);

  if (!projectId || !threadId) {
    return (
      <div className="flex min-h-screen items-center justify-center p-6">
        <EmptyState
          title={t("common.tasks.select")}
          action={<Button onClick={onExit}>{t("common.close")}</Button>}
        />
      </div>
    );
  }

  const thread = project?.state?.threads?.[threadId] as Data | undefined;
  if (!thread) {
    return (
      <div className="flex min-h-screen flex-col items-center justify-center gap-3 p-6">
        <p role="status" className="text-ui-base text-foreground-subtle">
          {openFailed ? t("common.tasks.select") : t("common.loading")}
        </p>
        <div className="flex items-center gap-2">
          {openFailed && (
            <Button onClick={() => setOpenAttempt((value) => value + 1)}>
              {t("recovery.retryView")}
            </Button>
          )}
          <Button variant="ghost" onClick={onExit}>
            {t("common.close")}
          </Button>
        </div>
      </div>
    );
  }

  const sessionKey = `${projectId}:${threadId}`;
  const title =
    [thread.title, thread.name].find(
      (value): value is string => typeof value === "string" && value.length > 0,
    ) ?? threadId;
  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-background">
      <ErrorBoundary level="panel" scope="standalone.trajectory" resetKey={sessionKey}>
        <React.Suspense
          fallback={
            <p role="status" className="p-4 text-ui-base text-foreground-subtle">
              {t("common.loading")}
            </p>
          }
        >
          <LazyModelTrajectoryPane
            key={sessionKey}
            thread={thread}
            title={title}
            projectId={projectId}
            action={action}
            refresh={() => action("open", { projectId, threadId })}
            onClose={onExit}
          />
        </React.Suspense>
      </ErrorBoundary>
    </div>
  );
}

export function StandaloneSurface({
  services,
  route,
  onExit,
}: {
  services: PlatformServices;
  route: StandaloneSurfaceRoute;
  onExit: () => void;
}) {
  const { t } = useI18n();
  const [sidebarWidth, setSidebarWidth] = useState(264);
  const botDrafts = useRef(new Map<string, string>());

  useEffect(() => {
    // 独立子界面挂载后同样显式解除桌面首屏隐藏门禁，避免独立窗口停留在隐藏态。
    notifyDesktopPresentReady();
  }, []);

  return (
    <AppProviders services={services}>
      {route.kind === "bots" ? (
        <div className="h-screen w-screen overflow-hidden">
          <LazyBotsWorkspace
            service={services.bots}
            drafts={botDrafts.current}
            rail={
              <div className="flex flex-col items-center p-2">
                <Button variant="ghost" size="sm" onClick={onExit}>
                  {t("common.close")}
                </Button>
              </div>
            }
            sidebarWidth={sidebarWidth}
            onSidebarWidthChange={setSidebarWidth}
            active={true}
            onOpenExternal={services.openExternal}
          />
        </div>
      ) : (
        <StandaloneTrajectorySurface
          services={services}
          projectId={route.projectId}
          threadId={route.threadId}
          onExit={onExit}
        />
      )}
    </AppProviders>
  );
}

export default StandaloneSurface;

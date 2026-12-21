import { EmptyState, Button } from "@areal/ui-web";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { AppProviders } from "./app-shell/WorkbenchProviders.js";
import { LazyBotsWorkspace } from "./bots/LazyBotsWorkspace.js";
import { notifyDesktopPresentReady } from "./desktop-services.js";
import { useI18n } from "./i18n/IntlProvider.js";
import { ErrorBoundary } from "./resilience/ErrorBoundary.js";
import {
  call,
  outcomeUnknown,
  type Action,
  type CommandName,
  type CommandParams,
  type CommandResponse,
  type Data,
  type PlatformServices,
  type Snapshot,
} from "./services.js";
import type { ScopedRoute } from "./browser-host-bootstrap.js";
import { GeneralSettings } from "./settings/DisplaySettings.js";
import {
  ScopedSettingsWorkspace,
  type PendingUnknownEntry,
  type ReconcileBanner,
  type ScopedWriteDomain,
} from "./settings/ScopedSettingsWorkspace.js";
import { SettingsPage } from "./settings/SettingsWorkspace.js";
import { activeScheduledTask, ScheduledTaskRow } from "./ScheduledTasks.js";
import {
  describeSchedule,
  scheduledTaskName,
  scheduledTaskState,
  scheduledTaskStateLabel,
} from "./scheduleText.js";
import { SettingsSection } from "@areal/harness-ui/compositions";
import { currentErrorText } from "./errors/currentErrorText.js";
import "@areal/harness-ui/task-center.css";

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
    <TrajectoryPanel sessionKey={sessionKey}>
      <LazyModelTrajectoryPane
        key={sessionKey}
        thread={thread}
        title={title}
        projectId={projectId}
        action={action}
        refresh={() => action("open", { projectId, threadId })}
        onClose={onExit}
      />
    </TrajectoryPanel>
  );
}

function TrajectoryPanel({
  sessionKey,
  children,
}: {
  sessionKey: string;
  children: React.ReactNode;
}) {
  const { t } = useI18n();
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
          {children}
        </React.Suspense>
      </ErrorBoundary>
    </div>
  );
}

const SCOPED_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SCOPED_NIL_UUID = "00000000-0000-0000-0000-000000000000";

const SCOPED_CONTROL_KEYS_BY_DOMAIN: Record<ScopedWriteDomain, ReadonlySet<string>> = {
  library: new Set([
    "preventSleep",
    "terminalFontFamily",
    "terminalInheritSystemProfile",
    "browserFullAddress",
    "browserLinkTarget",
    "browserLocalTarget",
    "busyEnter",
    "turnNotifications",
    "notificationSound",
    "permissionNotifications",
    "questionNotifications",
    "taskNotifications",
  ]),
  worktree: new Set(["branchPrefix"]),
  providers: new Set(["default"]),
  trajectory: new Set(["setEnabled", "retry"]),
};

type ScopedPendingUnknownDelivery = {
  commandId: string;
  domain: ScopedWriteDomain;
  controlKey?: string;
};

type ScopedReconcileDelivery = ScopedPendingUnknownDelivery & {
  status: "accepted" | "rejected" | "stillUnknown";
};

type ScopedAppearancePayload = {
  theme: "light" | "dark" | "system";
  uiFontSize: number;
  resolvedScheme?: "light" | "dark";
};

type ScopedReconcileWindow = Window & {
  arealApplyScopedReconcile?: (payload: ScopedReconcileDelivery) => boolean;
  arealApplyScopedPendingUnknowns?: (records: ScopedPendingUnknownDelivery[]) => boolean;
  __arealPendingScopedUnknowns?: ScopedPendingUnknownDelivery[];
  arealApplyScopedRouteEpoch?: (epoch: number) => boolean;
  __arealPendingScopedRouteEpoch?: number;
  arealApplyScopedAppearance?: (payload: ScopedAppearancePayload) => boolean;
  __arealPendingScopedAppearance?: ScopedAppearancePayload;
};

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

function isValidRouteEpoch(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonEmptyHintId(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 256;
}

function resolveScopedWriteDescriptor(
  name: string,
  params: unknown,
): { domain: ScopedWriteDomain; controlKey: string; token: string } | null {
  const obj = params && typeof params === "object" ? (params as Record<string, unknown>) : null;
  const op = obj && "operation" in obj ? String(obj.operation) : "";
  if (name === "library" && op === "settings" && typeof obj?.key === "string") {
    const key = obj.key;
    if (SCOPED_CONTROL_KEYS_BY_DOMAIN.library.has(key)) {
      return { domain: "library", controlKey: `library:${key}`, token: key };
    }
    return { domain: "library", controlKey: "library:*", token: "" };
  }
  if (name === "workspace" && op === "worktreeSettings") {
    return { domain: "worktree", controlKey: "worktree:branchPrefix", token: "branchPrefix" };
  }
  if (name === "providers" && (op === "default" || op === "defaultAndApply")) {
    return { domain: "providers", controlKey: "providers:default", token: "default" };
  }
  if (name === "trajectory" && (op === "setEnabled" || op === "retry")) {
    return { domain: "trajectory", controlKey: `trajectory:${op}`, token: op };
  }
  return null;
}

function buildReconcileHintMessage(
  commandId: string,
  domain: ScopedWriteDomain,
  controlKey: string,
): string {
  const suffix = controlKey.startsWith(`${domain}:`) ? controlKey.slice(domain.length + 1) : "";
  if (suffix && SCOPED_CONTROL_KEYS_BY_DOMAIN[domain].has(suffix)) {
    return `hint:reconcileCommand:${commandId}:${domain}:${suffix}`;
  }
  return `hint:reconcileCommand:${commandId}:${domain}`;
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
  // 限域未决锁存于外层，重连与重载均不丢失。
  const [pendingUnknowns, setPendingUnknowns] = useState<Record<string, PendingUnknownEntry>>({});
  const pendingUnknownsRef = useRef(pendingUnknowns);
  pendingUnknownsRef.current = pendingUnknowns;
  const [reconcileBanners, setReconcileBanners] = useState<
    Partial<Record<ScopedWriteDomain, ReconcileBanner>>
  >({});
  const [reconcileRefreshSeq, setReconcileRefreshSeq] = useState(0);

  const registerUnknownWrite = useCallback(
    (controlKey: string, domain: ScopedWriteDomain, commandId: string) => {
      if (pendingUnknownsRef.current[controlKey]?.commandId === commandId) return;
      const entry: PendingUnknownEntry = {
        commandId,
        domain,
        controlKey,
        checking: true,
        stillPending: false,
      };
      pendingUnknownsRef.current = { ...pendingUnknownsRef.current, [controlKey]: entry };
      setReconcileBanners((prev) => {
        if (!(domain in prev)) return prev;
        const next = { ...prev };
        delete next[domain];
        return next;
      });
      setPendingUnknowns((prev) => {
        if (prev[controlKey]?.commandId === commandId) return prev;
        return { ...prev, [controlKey]: entry };
      });
      window.nsh?.postMessage(buildReconcileHintMessage(commandId, domain, controlKey));
    },
    [],
  );

  const requestReconcile = useCallback((controlKey: string) => {
    setPendingUnknowns((prev) => {
      const entry = prev[controlKey];
      if (!entry) return prev;
      window.nsh?.postMessage(
        buildReconcileHintMessage(entry.commandId, entry.domain, entry.controlKey),
      );
      return {
        ...prev,
        [controlKey]: { ...entry, checking: true },
      };
    });
  }, []);

  useEffect(() => {
    if (!scoped || route.kind === "settings") return;
    const bridgeWindow = window as ScopedReconcileWindow;
    const applySurfaceAppearance = (payload: ScopedAppearancePayload) => {
      if (!payload || typeof payload !== "object") return false;
      if (payload.theme !== "light" && payload.theme !== "dark" && payload.theme !== "system") {
        return false;
      }
      if (
        typeof payload.uiFontSize !== "number" ||
        !Number.isInteger(payload.uiFontSize) ||
        payload.uiFontSize < 12 ||
        payload.uiFontSize > 18
      ) {
        return false;
      }
      const prefersDark =
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-color-scheme: dark)").matches;
      const dark =
        payload.theme === "dark" ||
        (payload.theme === "system" &&
          (payload.resolvedScheme === "dark" ||
            (payload.resolvedScheme !== "light" && prefersDark)));
      const root = document.documentElement;
      root.classList.toggle("dark", dark);
      root.classList.toggle("theme-areal-light", !dark);
      root.classList.toggle("theme-areal-dark", dark);
      root.style.colorScheme = dark ? "dark" : "light";
      root.style.setProperty("--ui-font-size", `${payload.uiFontSize}px`);
      return true;
    };
    bridgeWindow.arealApplyScopedAppearance = applySurfaceAppearance;
    if (bridgeWindow.__arealPendingScopedAppearance) {
      const queued = bridgeWindow.__arealPendingScopedAppearance;
      delete bridgeWindow.__arealPendingScopedAppearance;
      applySurfaceAppearance(queued);
    }
    return () => {
      if (bridgeWindow.arealApplyScopedAppearance === applySurfaceAppearance) {
        delete bridgeWindow.arealApplyScopedAppearance;
      }
    };
  }, [route.kind, scoped]);

  useEffect(() => {
    if (!scoped || (route.kind !== "tasks" && route.kind !== "bots")) return;
    const bridgeWindow = window as ScopedReconcileWindow;
    const applyRouteEpoch = (epoch: number) => {
      if (!isValidRouteEpoch(epoch)) return false;
      routeEpochRef.current = epoch;
      return true;
    };
    bridgeWindow.arealApplyScopedRouteEpoch = applyRouteEpoch;
    if (isValidRouteEpoch(bridgeWindow.__arealPendingScopedRouteEpoch)) {
      const queued = bridgeWindow.__arealPendingScopedRouteEpoch;
      delete bridgeWindow.__arealPendingScopedRouteEpoch;
      applyRouteEpoch(queued);
    }
    return () => {
      routeEpochRef.current = null;
      if (bridgeWindow.arealApplyScopedRouteEpoch === applyRouteEpoch) {
        delete bridgeWindow.arealApplyScopedRouteEpoch;
      }
    };
  }, [route.kind, scoped]);

  const emitOpenTaskHint = useCallback(
    (sourceProjectId: string, taskId: string, runId?: string) => {
      if (!scoped || route.kind !== "tasks") return;
      const routeEpoch = routeEpochRef.current;
      if (!isValidRouteEpoch(routeEpoch)) return;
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
      if (!isValidRouteEpoch(routeEpoch)) return;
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
    if (!scoped || route.kind !== "settings") return;
    const bridgeWindow = window as ScopedReconcileWindow;
    const applyPending = (records: ScopedPendingUnknownDelivery[]) => {
      if (!Array.isArray(records)) return false;
      const valid: PendingUnknownEntry[] = [];
      for (const item of records) {
        if (
          !item ||
          typeof item !== "object" ||
          typeof item.commandId !== "string" ||
          item.commandId === SCOPED_NIL_UUID ||
          !SCOPED_UUID_PATTERN.test(item.commandId)
        ) {
          continue;
        }
        if (
          item.domain !== "library" &&
          item.domain !== "worktree" &&
          item.domain !== "providers" &&
          item.domain !== "trajectory"
        ) {
          continue;
        }
        const suffix =
          typeof item.controlKey === "string" &&
          SCOPED_CONTROL_KEYS_BY_DOMAIN[item.domain].has(item.controlKey)
            ? item.controlKey
            : "*";
        valid.push({
          commandId: item.commandId,
          domain: item.domain,
          controlKey: `${item.domain}:${suffix}`,
          checking: false,
          stillPending: true,
        });
      }
      if (valid.length === 0) return false;
      setPendingUnknowns((prev) => {
        const next = { ...prev };
        for (const entry of valid) {
          if (!Object.values(next).some((row) => row.commandId === entry.commandId)) {
            next[entry.controlKey] = entry;
          }
        }
        return next;
      });
      return true;
    };
    const applyReconcile = (payload: ScopedReconcileDelivery) => {
      if (!payload || typeof payload !== "object") return false;
      if (
        typeof payload.commandId !== "string" ||
        payload.commandId === SCOPED_NIL_UUID ||
        !SCOPED_UUID_PATTERN.test(payload.commandId)
      ) {
        return false;
      }
      if (
        payload.domain !== "library" &&
        payload.domain !== "worktree" &&
        payload.domain !== "providers" &&
        payload.domain !== "trajectory"
      ) {
        return false;
      }
      if (
        payload.status !== "accepted" &&
        payload.status !== "rejected" &&
        payload.status !== "stillUnknown"
      ) {
        return false;
      }
      setPendingUnknowns((prev) => {
        const matchKey = Object.keys(prev).find((k) => prev[k].commandId === payload.commandId);
        if (!matchKey) return prev;
        if (payload.status === "stillUnknown") {
          return {
            ...prev,
            [matchKey]: { ...prev[matchKey], checking: false, stillPending: true },
          };
        }
        const next = { ...prev };
        delete next[matchKey];
        return next;
      });
      if (payload.status === "accepted") {
        setReconcileBanners((prev) => ({
          ...prev,
          [payload.domain]: { tone: "info", message: t("settings.scoped.unknownConfirmed") },
        }));
        setReconcileRefreshSeq((seq) => seq + 1);
      } else if (payload.status === "rejected") {
        setReconcileBanners((prev) => ({
          ...prev,
          [payload.domain]: { tone: "error", message: t("settings.scoped.unknownRejected") },
        }));
      }
      return true;
    };
    bridgeWindow.arealApplyScopedReconcile = applyReconcile;
    bridgeWindow.arealApplyScopedPendingUnknowns = applyPending;
    if (bridgeWindow.__arealPendingScopedUnknowns) {
      const queued = bridgeWindow.__arealPendingScopedUnknowns;
      delete bridgeWindow.__arealPendingScopedUnknowns;
      applyPending(queued);
    }
    return () => {
      if (bridgeWindow.arealApplyScopedReconcile === applyReconcile) {
        delete bridgeWindow.arealApplyScopedReconcile;
      }
      if (bridgeWindow.arealApplyScopedPendingUnknowns === applyPending) {
        delete bridgeWindow.arealApplyScopedPendingUnknowns;
      }
    };
  }, [route.kind, scoped, t]);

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
  const action = useCallback<Action>(
    async <N extends CommandName, P extends CommandParams<N>>(
      name: N,
      params: P,
    ): Promise<CommandResponse<N, P>> => {
      const writeDesc =
        scoped && route.kind === "settings" ? resolveScopedWriteDescriptor(name, params) : null;
      try {
        const value =
          scoped && route.kind === "settings" && services.workbench
            ? await (async () => {
                const routed = await services.workbench!.call(
                  name,
                  params as Record<string, unknown>,
                );
                if (routed) return routed.value;
                const result = await services.command(name, params);
                if (!result.ok) throw Object.assign(new Error(result.error.message), result.error); // raw-error-ok: 传输层解码，不上屏
                return result.value;
              })()
            : await call(services, name, params);
        if (writeDesc) window.nsh?.postMessage("hint:refresh");
        return value as CommandResponse<N, P>;
      } catch (error) {
        if (writeDesc && outcomeUnknown(error) && error && typeof error === "object") {
          const commandId = (error as { commandId?: unknown }).commandId;
          if (
            typeof commandId === "string" &&
            commandId !== SCOPED_NIL_UUID &&
            SCOPED_UUID_PATTERN.test(commandId)
          ) {
            // 即使 WS 断开已先卸载 ScopedSettingsWorkspace，外层仍捕获原 commandId 并上交受信任父壳锁定核对。
            registerUnknownWrite(writeDesc.controlKey, writeDesc.domain, commandId);
          }
        }
        throw error;
      }
    },
    [services, scoped, route.kind, registerUnknownWrite],
  );

  useEffect(() => {
    // 独立子界面挂载后同样显式解除桌面首屏隐藏门禁，避免独立窗口停留在隐藏态。
    notifyDesktopPresentReady();
  }, []);

  return (
    <AppProviders services={services}>
      {scoped && snapshot?.connection?.state !== "ready" ? (
        <output aria-live="polite">{t("workspace.connecting")}</output>
      ) : route.kind === "settings" ? (
        scoped ? (
          <ScopedSettingsWorkspace
            services={services}
            snapshot={snapshot}
            action={action}
            pendingUnknowns={pendingUnknowns}
            reconcileBanners={reconcileBanners}
            reconcileRefreshSeq={reconcileRefreshSeq}
            onUnknownWrite={registerUnknownWrite}
            onReconcile={requestReconcile}
            onExit={onExit}
          />
        ) : (
          <div className="h-screen overflow-auto">
            <SettingsPage title={t("settings.title")}>
              <GeneralSettings
                settings={snapshot?.library?.settings}
                action={action}
                connected={services.capabilities?.library === true}
              />
            </SettingsPage>
          </div>
        )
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
      ) : scoped ? (
        <ScopedTrajectory
          services={services}
          route={route}
          snapshot={snapshot}
          action={action}
          onExit={onExit}
        />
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

function ScopedTrajectory({
  services,
  route,
  snapshot,
  action,
  onExit,
}: {
  services: PlatformServices;
  route: Extract<ScopedRoute, { kind: "trajectory" }>;
  snapshot?: Snapshot;
  action: Action;
  onExit: () => void;
}) {
  const { t } = useI18n();
  const project = snapshot?.projects.find((p) => p.id === route.projectId);
  const thread = project?.summaries?.find((row: Data) => row.id === route.threadId);
  if (!thread) return <output>{t("common.tasks.select")}</output>;
  const sessionKey = `${route.projectId}:${route.threadId}`;
  return (
    <TrajectoryPanel sessionKey={sessionKey}>
      <LazyModelTrajectoryPane
        key={sessionKey}
        thread={thread}
        title={thread.name || route.threadId}
        projectId={route.projectId}
        action={action}
        refresh={() => services.snapshot()}
        onClose={onExit}
      />
    </TrajectoryPanel>
  );
}

// 独立任务窗复用目录、计划编辑器和任务控制，不请求工作台的会话、资源或创建入口。
function ScopedTasks({
  snapshot,
  action,
  scoped,
  onOpenTask,
}: {
  snapshot?: Snapshot;
  action: Action;
  scoped?: boolean;
  onOpenTask?: (sourceProjectId: string, taskId: string, runId?: string) => void;
}) {
  const { t } = useI18n();
  const [revision, refresh] = React.useReducer((n: number) => n + 1, 0);
  const [rows, setRows] = useState<Data[]>();
  const [error, setError] = useState("");
  const [selectedDetail, setSelectedDetail] = useState<{
    projectId: string;
    projectName: string;
    project: Data;
    task: Data;
    runId?: string;
  } | null>(null);
  const inspectorRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (scoped && selectedDetail) {
      inspectorRef.current?.scrollIntoView?.({ block: "nearest" });
    }
  }, [scoped, selectedDetail]);
  useEffect(() => {
    let live = true;
    window.addEventListener("areal-scheduled-tasks-changed", refresh);
    void action("tasks", { operation: "observe", limit: 1024 })
      .then((result) => {
        if (!live) return;
        setError(result.errors.length ? t("operations.schedules.readFailed") : "");
        const nextRows = result.data.filter(activeScheduledTask);
        setRows(nextRows);
        setSelectedDetail((prev) => {
          if (!prev) return null;
          const updated = nextRows.find(
            (row) => row.projectId === prev.projectId && row.id === prev.task.id,
          );
          return updated ? { ...prev, task: updated } : null;
        });
      })
      .catch((cause) => {
        if (live) setError(currentErrorText(cause));
      });
    return () => {
      live = false;
      window.removeEventListener("areal-scheduled-tasks-changed", refresh);
    };
  }, [action, revision, t]);
  const openScopedTask = (project: Data, task: Data, runId?: string) => {
    setSelectedDetail({
      projectId: String(project.id),
      projectName: String(task.projectName || project.root || project.id),
      project,
      task,
      runId,
    });
    onOpenTask?.(String(project.id), String(task.id), runId);
  };
  return (
    <div className="h-screen overflow-auto">
      <SettingsPage title={t("operations.schedules.title")}>
        {error && (
          <div role="alert">
            {error}
            <Button variant="ghost" onClick={refresh}>
              {t("operations.schedules.retry")}
            </Button>
          </div>
        )}
        {!error && !rows?.length && (
          <output>
            {t(rows ? "operations.schedules.catalogEmpty" : "operations.schedules.loading")}
          </output>
        )}
        {scoped && selectedDetail && (
          <section
            ref={inspectorRef}
            data-testid="scoped-task-inspector"
            data-selected-task-id={String(selectedDetail.task.id)}
            data-selected-run-id={selectedDetail.runId ?? ""}
            className="sticky top-0 z-10 mb-3 rounded-lg border border-border bg-card p-3 text-ui-base shadow-sm"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="font-medium text-foreground">
                  {t("settings.scoped.taskInspectorTitle")} ·{" "}
                  {scheduledTaskName(selectedDetail.task) || String(selectedDetail.task.id)}
                </div>
                <div className="mt-1 text-ui-meta text-foreground-subtle">
                  {selectedDetail.projectName} ·{" "}
                  {scheduledTaskStateLabel(
                    scheduledTaskState(selectedDetail.task, selectedDetail.project, t),
                    t,
                  )}
                  {selectedDetail.task.schedule || selectedDetail.task.scheduleV2
                    ? ` · ${describeSchedule(selectedDetail.task, t)}`
                    : ""}
                </div>
                <div className="mt-1.5 text-ui-meta text-foreground-subtle">
                  {selectedDetail.runId
                    ? t("settings.scoped.taskInspectorRun", {
                        id: selectedDetail.runId,
                      })
                    : selectedDetail.task.latestRun?.id || selectedDetail.task.activeRun?.id
                      ? t("settings.scoped.taskInspectorRunsSummary", {
                          count: Number(selectedDetail.task.runCount ?? 1),
                          id: String(
                            selectedDetail.task.activeRun?.id || selectedDetail.task.latestRun?.id,
                          ),
                        })
                      : t("settings.scoped.taskInspectorNoRunsYet")}
                </div>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => setSelectedDetail(null)}
              >
                {t("common.close")}
              </Button>
            </div>
          </section>
        )}
        {snapshot?.projects.map((project) => {
          const tasks = rows?.filter((task) => task.projectId === project.id);
          return tasks?.length ? (
            <SettingsSection key={project.id} title={tasks[0].projectName || project.root}>
              {tasks.map((task) => {
                if (!scoped) {
                  return (
                    <ScheduledTaskRow
                      key={task.id}
                      project={project}
                      action={action}
                      task={task}
                      variant="card"
                      disabled={!!error}
                    />
                  );
                }
                const recentRuns: Data[] = [];
                if (onOpenTask) {
                  const seenRunIds = new Set<string>();
                  const candidates = [
                    task.activeRun,
                    task.latestRun,
                    ...(Array.isArray(task.runs) ? (task.runs as Data[]).slice(-3).reverse() : []),
                  ];
                  for (const run of candidates) {
                    if (
                      run &&
                      typeof run === "object" &&
                      typeof run.id === "string" &&
                      run.id.trim().length > 0 &&
                      !seenRunIds.has(run.id)
                    ) {
                      seenRunIds.add(run.id);
                      recentRuns.push(run as Data);
                    }
                  }
                }
                return (
                  <div key={task.id} className="flex flex-col gap-1.5">
                    <ScheduledTaskRow
                      project={project}
                      action={action}
                      task={task}
                      variant="card"
                      disabled={!!error}
                      onOpen={
                        onOpenTask
                          ? (clickedTask) => openScopedTask(project, clickedTask)
                          : undefined
                      }
                    />
                    {recentRuns.length > 0 && (
                      <div
                        className="flex flex-wrap items-center gap-1.5 px-2 pb-1"
                        data-scoped-task-runs={task.id}
                      >
                        {recentRuns.map((run) => (
                          <Button
                            key={run.id}
                            type="button"
                            variant="ghost"
                            size="xs"
                            data-scoped-task-run={run.id}
                            onClick={() => openScopedTask(project, task, String(run.id))}
                          >
                            {t("settings.scoped.taskRunItem", {
                              id: String(run.id).slice(0, 8),
                            })}
                          </Button>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </SettingsSection>
          ) : null;
        })}
      </SettingsPage>
    </div>
  );
}

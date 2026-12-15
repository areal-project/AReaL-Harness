import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { PrepareBrowserDraft } from "../draftComposerTypes.js";
import { beginSessionLoad } from "@areal/client";
import { currentErrorText } from "../errors/currentErrorText.js";
import { getPendingMessage, subscribePendingMessages } from "../pendingMessage.js";
import {
  recoveryMessage,
  sameRestorationOwner,
  type RecoveryFailure,
  type RestorationOwner,
} from "../recoveryPresentation.js";
import { call, type Action, type PlatformServices, type Snapshot } from "../services.js";
import { conversationCatalog } from "./conversationCatalog.js";
import { markRendererStartup } from "./startupTiming.js";
import { isProjectHibernated } from "./userStates.js";
import { preloadMessageResponse } from "../components/ai-elements/message.js";
import { consumeSkipRestoredSession } from "../resilience/crashBreaker.js";
import { safeReadString, safeRemoveItem, safeWritePreference } from "../resilience/safeStorage.js";
export type InitialLocation =
  | { kind: "automatic" | "projectless" | "safeEmpty" }
  | { kind: "project"; projectId: string; threadId: string };

/**
 * 解析初始会话定位：触发安全模式时显式返回 `safeEmpty`，跳过记忆的坏会话。
 */
export function resolveInitialLocation(skipRestored: boolean): InitialLocation {
  if (skipRestored) return { kind: "safeEmpty" };
  const saved = safeReadString("areal-gui:project");
  return saved === null
    ? { kind: "automatic" }
    : saved === ""
      ? { kind: "projectless" }
      : {
          kind: "project",
          projectId: saved,
          threadId: safeReadString(`areal-gui:thread:${saved}`) ?? "",
        };
}

// 旧网页把设备授权别名写进最近项目。只在它已不在导航目录时核对登记身份。
export async function restoredCliProjectId(alias: string, projects: Snapshot["projects"]) {
  for (const project of projects) {
    if (project.id !== project.hostProjectId) continue;
    const bytes = new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`host:${project.id}`)),
    );
    const saved = Array.from(bytes.subarray(0, 12), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    if (saved === alias) return project.id as string;
  }
}

/**
 * 解析项目同步时的默认线程：处于安全模式空态（`safeEmpty`）时绝不自动重开记忆中的坏会话，
 * 直至用户显式选择会话才解除。
 */
export function resolveSynchronizedThread(
  projectId: string | undefined,
  safeEmpty: boolean,
): string {
  if (!projectId || safeEmpty) return "";
  return safeReadString(`areal-gui:thread:${projectId}`) ?? "";
}
type RestorationState = RestorationOwner & {
  pending: boolean;
  error: string;
  failureId?: string;
  failure?: RecoveryFailure;
};
type RestorationAttempt = RestorationOwner & {
  operation: "connect" | "open";
  pending: boolean;
  promise: Promise<void>;
  connectService?: boolean;
  resumeScheduling?: boolean;
  forceConnect?: boolean;
  prewarmDeferred?: "verification" | "successor";
  failure?: RecoveryFailure;
};

function isProjectCoreUnavailable(failure: unknown) {
  const error = failure as RecoveryFailure | null;
  return (
    error?.code === "CORE_UNAVAILABLE" ||
    error?.code === "CORE_CONNECTION_TIMEOUT" ||
    error?.code === "RESYNC_REQUIRED" ||
    error?.code === "scheduleHostUnavailable" ||
    error?.message === "Project Core unavailable" // raw-error-ok: 旧读客户端在本地目录缺代次时返回此错误
  );
}

function readHostOwner(reads: PlatformServices["reads"]) {
  const connection = reads?.status();
  return connection?.connection === "ready" &&
    connection.identity.hostId &&
    connection.identity.hostGeneration
    ? {
        hostGeneration: JSON.stringify([
          connection.identity.hostId,
          connection.identity.hostGeneration,
        ]),
        connectionId: connection.identity.connectionId,
      }
    : { hostGeneration: undefined, connectionId: undefined };
}

function conversationProject(project: Snapshot["projects"][number] | undefined, threadId: string) {
  const execution =
    project?.state?.threads[threadId] ??
    project?.summaries?.find((summary: { id: string }) => summary.id === threadId);
  return project && (execution?.executionRoot || execution?.worktree?.directory)
    ? {
        ...project,
        logicalRoot: project.root,
        root: execution.executionRoot ?? execution.worktree.directory,
        core: { ...project.core, ...execution.executionCore },
        scheduling:
          typeof execution.executionSchedulingSuppressed === "boolean"
            ? { ...project.scheduling, suppressed: execution.executionSchedulingSuppressed }
            : project.scheduling,
        state: {
          ...project.state,
          connected: execution.executionConnected ?? project.state?.connected,
          hostState: execution.executionHostState ?? project.state?.hostState,
        },
        error: execution.executionError ?? project.error,
      }
    : project;
}

export function useSessionNavigation(
  services: PlatformServices,
  onError: (message: string) => void,
) {
  const resourceBrowsing = useRef(false);
  const prepareBrowserDraft = useRef<PrepareBrowserDraft | null>(null);
  const [snapshot, updateSnapshot] = useState<Snapshot>({
    projects: [],
    connection: { state: "connecting" },
  });
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const [restoration, setRestoration] = useState<RestorationState>();
  const restorationAttempt = useRef<RestorationAttempt | undefined>(undefined);
  const [selectedProject, setSelectedProject] = useState<string>();
  // 初始 IPC 读回可能晚于订阅事件；只接受本 GUI 连接中更新的投影。
  const setSnapshot = useCallback(
    (next: Snapshot) =>
      updateSnapshot((previous) =>
        next.revision !== undefined &&
        previous.revision !== undefined &&
        next.revision < previous.revision
          ? previous
          : next,
      ),
    [],
  );
  const [initialLocation] = useState<InitialLocation>(() =>
    resolveInitialLocation(consumeSkipRestoredSession()),
  );
  // 安全模式下跳过自动恢复上次可能触发崩溃的会话，直至用户显式切换会话才解除。
  const safeEmptyRef = useRef(initialLocation.kind === "safeEmpty");
  const [projectId, setProjectId] = useState(
    initialLocation.kind === "project" ? initialLocation.projectId : "",
  );
  const [noProject, setNoProject] = useState(initialLocation.kind === "projectless");
  const [threadId, setThreadId] = useState(
    initialLocation.kind === "project" ? initialLocation.threadId : "",
  );
  // Window-local locations, never Core execution or a persisted recovery log.
  const [workspaceHistory, setWorkspaceHistory] = useState<{
    entries: { projectId: string; threadId: string }[];
    index: number;
  }>({ entries: [], index: -1 });
  const library = useMemo(
    () => snapshot.library ?? { projects: {}, threads: {}, projectOrder: [], settings: {} },
    [snapshot.library],
  );
  const hiddenProjects = useMemo(
    () =>
      snapshot.projects.filter((p) => !p.projectless && library.projects?.[p.id]?.hidden === true),
    [snapshot.projects, library],
  );
  const projects = useMemo(
    () =>
      snapshot.projects
        .filter((p) => !library.projects?.[p.id]?.hidden)
        .sort((a, b) => {
          const order = library.projectOrder ?? [];
          const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
          return rank(a.id) - rank(b.id);
        }),
    [snapshot.projects, library],
  );
  const readActivePendingTitle = () =>
    projectId && threadId
      ? getPendingMessage(`areal-gui:draft:${projectId}:${threadId}`)?.text
      : undefined;
  const activePendingTitle = useSyncExternalStore(
    subscribePendingMessages,
    readActivePendingTitle,
    readActivePendingTitle,
  );
  const summaries = useMemo(
    () => conversationCatalog(projects, library, { projectId, threadId }),
    [projects, library, projectId, threadId, activePendingTitle],
  );
  // 启动筛选只约束自动定位。显式打开及前进后退仍可读取隐藏项目的历史。
  const explicitSelection = useRef(false);
  const automatic = selectedProject === undefined && !explicitSelection.current;
  const canRestore = (candidate: Snapshot["projects"][number]) => {
    if (library.projects?.[candidate.id]?.hidden || !candidate.root) return false;
    const saved = safeReadString(`areal-gui:thread:${candidate.id}`) ?? "";
    const execution =
      candidate.state?.threads?.[saved] ??
      candidate.summaries?.find((row: { id: string }) => row.id === saved);
    return (
      !snapshot.unavailableWorkspaceIds?.includes(candidate.hostProjectId ?? candidate.id) &&
      !snapshot.unavailableWorkspaceIds?.includes(execution?.executionProjectId) &&
      !["unavailable", "workspaceMissing"].includes(
        execution?.executionHostState ?? candidate.state?.hostState,
      )
    );
  };
  const logicalProject = noProject
    ? undefined
    : (snapshot.projects.find((p) => p.id === projectId && (!automatic || canRestore(p))) ??
      (snapshot.connection?.state === "ready"
        ? projects.find((p) => !p.projectless && canRestore(p))
        : undefined));
  const project = conversationProject(logicalProject, threadId);
  const thread = project?.state?.threads[threadId];
  const hostOwner = readHostOwner(services.reads);
  const prewarmReady = services.reads?.canPrewarm?.() !== false;
  const restorationOwner: RestorationOwner = {
    projectId: project?.id ?? "",
    threadId,
    connectionGeneration: project?.core?.connectionGeneration ?? 0,
    ...hostOwner,
  };
  const pendingSelection = useRef<RestorationOwner | undefined>(undefined);
  const selectedRestoration = useRef(restorationOwner);
  selectedRestoration.current = pendingSelection.current ?? restorationOwner;
  const selectionReady = selectedProject === (project?.id ?? "");
  // Resource pages own their loading, validation and recovery feedback.
  const resourceAction: Action = useCallback<Action>(
    (name, params) => {
      return call(
        services,
        name,
        name === "workspace" &&
          threadId &&
          "projectId" in params &&
          params.projectId === project?.id &&
          !("threadId" in params && params.threadId) &&
          "operation" in params &&
          typeof params.operation === "string" &&
          !params.operation.startsWith("worktree")
          ? { ...params, threadId }
          : params,
      );
    },
    [services, project?.id, threadId],
  );
  useEffect(() => {
    if (
      services.reads ||
      resourceBrowsing.current ||
      !project?.id ||
      threadId ||
      snapshot.connection?.state !== "ready" ||
      isProjectHibernated(project)
    )
      return;
    void resourceAction("connect", { projectId: project.id }).catch(() => {});
  }, [project?.id, threadId, snapshot.connection?.state, resourceAction]);
  const restorationProjects = useRef(snapshot.projects);
  restorationProjects.current = snapshot.projects;
  const contextualFileOpen = useMemo<PlatformServices["fileOpen"]>(
    () =>
      services.fileOpen
        ? (request) => {
            return services.fileOpen!(
              "projectId" in request &&
                request.threadId === undefined &&
                request.projectId === project?.id &&
                threadId
                ? { ...request, threadId }
                : request,
            );
          }
        : undefined,
    [services.fileOpen, project?.id, threadId],
  );
  const recordWorkspaceLocation = useCallback(
    (next: { projectId: string; threadId: string }, replace = false) => {
      setWorkspaceHistory((history) => {
        const current =
          history.entries[history.index] ??
          (project
            ? { projectId: project.id, threadId }
            : noProject
              ? { projectId: "", threadId: "" }
              : next);
        const same = current.projectId === next.projectId && current.threadId === next.threadId;
        if (same && history.entries.length) return history;
        const entries = history.entries.length
          ? history.entries.slice(0, history.index + 1)
          : [current];
        if (replace || same) entries[entries.length - 1] = next;
        else entries.push(next);
        return { entries, index: entries.length - 1 };
      });
    },
    [project?.id, threadId, noProject],
  );
  const restoreConversation = useCallback(
    (
      owner: RestorationOwner,
      operation: "connect" | "open",
      options: {
        connectService?: boolean;
        resumeScheduling?: boolean;
        forceConnect?: boolean;
        onVisible?: () => void;
        holdPrevious?: boolean;
      } = {},
    ) => {
      const previous = restorationAttempt.current;
      if (
        sameRestorationOwner(previous, owner) &&
        previous?.operation === operation &&
        previous.pending &&
        (!options.connectService || previous.connectService) &&
        (!options.resumeScheduling || previous.resumeScheduling) &&
        (!options.forceConnect || previous.forceConnect)
      )
        return previous.promise;
      const attempt: RestorationAttempt = {
        ...owner,
        operation,
        pending: true,
        promise: Promise.resolve(),
        connectService: options.connectService,
        resumeScheduling: options.resumeScheduling,
        forceConnect: options.forceConnect,
      };
      restorationAttempt.current = attempt;
      setRestoration((previous) =>
        sameRestorationOwner(previous, owner) && previous
          ? { ...previous, pending: true }
          : { ...owner, pending: true, error: "" },
      );
      const current = () =>
        restorationAttempt.current === attempt &&
        sameRestorationOwner(selectedRestoration.current, owner) &&
        sameRestorationOwner({ ...owner, ...readHostOwner(services.reads) }, owner);
      attempt.promise = (async () => {
        markRendererStartup("restore_start", { operation });
        try {
          if (services.recoverPersistedHistory) {
            await services.recoverPersistedHistory(null);
            if (restorationAttempt.current !== attempt) return;
          }
          if (options.connectService) {
            await resourceAction("connectService", {});
            if (!current()) return;
          }
          if (services.reads && !services.recoverPersistedHistory) {
            // 停止的项目先读持久化历史；执行连接继续核验凭据，不挡住历史首屏。
            const target = conversationProject(
              restorationProjects.current.find((item) => item.id === owner.projectId),
              owner.threadId,
            );
            let persisted = false;
            let persistedRead = false;
            let connectError: unknown;
            const targetSession = owner.threadId
              ? { projectId: owner.projectId, threadId: owner.threadId }
              : null;
            const isCloudSession = Boolean(
              target?.state?.threads?.[owner.threadId ?? ""]?.cloud ??
              target?.summaries?.find((summary: { id: string }) => summary.id === owner.threadId)
                ?.cloud,
            );
            const connection = services.reads.status();
            const supportsAutoOpen =
              connection.connection === "ready" && connection.identity.sessionOpenAuto === true;
            if (isCloudSession && targetSession && supportsAutoOpen) {
              // Cloud 会话在支持 sessionOpenAutoV1 的 Host 上由 session.open(mode: "auto") 原子完成连接恢复与远端观察。
              await services.reads.selectSession({
                ...targetSession,
                mode: "auto",
                ...(options.forceConnect ? { reconnect: true } : {}),
              });
              // Cloud 原子打开期间目录可能先推入新的 connectionGeneration：按同一 Host、连接、项目与会话核对并结算恢复。
              const selected = selectedRestoration.current;
              const cloudCurrent =
                restorationAttempt.current === attempt &&
                selected.projectId === owner.projectId &&
                selected.threadId === owner.threadId &&
                selected.hostGeneration === owner.hostGeneration &&
                selected.connectionId === owner.connectionId &&
                sameRestorationOwner({ ...owner, ...readHostOwner(services.reads) }, owner);
              if (cloudCurrent) {
                markRendererStartup("restore_done", { persisted: false });
                setRestoration({ ...selected, pending: false, error: "" });
                if (services.capabilities?.mutations !== false)
                  void resourceAction("library", {
                    operation: "readThread",
                    projectId: owner.projectId,
                    threadId: owner.threadId,
                    read: true,
                  }).catch(() => {});
              }
              return;
            }
            let needsConnect =
              operation === "connect" && (!target?.state?.connected || options.forceConnect);
            let opened = false;
            let liveReadFailure: unknown;
            const canReadPersisted =
              !!targetSession &&
              connection.connection === "ready" &&
              connection.identity.persistedHistory === true;
            const reads = services.reads;
            const hold = options.holdPrevious ? { holdPrevious: true as const } : {};
            const tryLiveRead = async () => {
              try {
                await reads.selectSession(
                  targetSession
                    ? supportsAutoOpen && !options.forceConnect
                      ? { ...targetSession, ...hold, mode: "auto" }
                      : { ...targetSession, ...hold }
                    : null,
                );
                opened = true;
              } catch (error) {
                if (!isProjectCoreUnavailable(error)) throw error;
                liveReadFailure = error;
              }
            };
            if (!needsConnect && targetSession && operation === "open") {
              await tryLiveRead();
              if (!current()) return;
              if (!opened) {
                await reads.refreshProjects?.();
                if (!current()) return;
                if (!canReadPersisted) await tryLiveRead();
                if (!current()) return;
                needsConnect = !opened;
              }
            }
            if (needsConnect) {
              if (canReadPersisted) {
                try {
                  await services.reads.selectSession({
                    projectId: owner.projectId,
                    threadId: owner.threadId,
                    persisted: true,
                    ...hold,
                  });
                  persisted = true;
                  persistedRead = true;
                } catch (error) {
                  const code = (error as RecoveryFailure)?.code;
                  if (code !== "PERSISTED_HISTORY_UNAVAILABLE" && code !== "RESOURCE_BUSY")
                    throw error;
                  if (code === "RESOURCE_BUSY" && current()) {
                    // Core 可能已重新持有 Store，先核对实时读取，避免重复启动。
                    await reads.refreshProjects?.();
                    if (!current()) return;
                    await tryLiveRead();
                  }
                }
                if (!current()) return;
                // 本机桌面显示历史后继续恢复执行，避免发送入口又等待实时配置。
                // 只读网页仍停在持久化历史，不为阅读启动项目。
                if (persisted) {
                  markRendererStartup("restore_persisted_done");
                  setRestoration({ ...owner, pending: false, error: "" });
                  options.onVisible?.();
                  if (
                    services.capabilities?.native !== true ||
                    services.capabilities?.mutations === false ||
                    services.capabilities?.conversationSubmit === false
                  )
                    return;
                  if (services.reads.canPrewarm?.() === false) {
                    attempt.prewarmDeferred = "verification";
                    return;
                  }
                }
              }
            }
            if (needsConnect && (!opened || options.resumeScheduling)) {
              if (
                liveReadFailure &&
                (services.capabilities?.mutations === false ||
                  services.reads.canPrewarm?.() === false)
              )
                throw liveReadFailure;
              try {
                await resourceAction("connect", {
                  projectId: owner.projectId,
                  ...(owner.threadId ? { threadId: owner.threadId } : {}),
                  ...(options.resumeScheduling ? { resumeScheduling: true } : {}),
                });
                if (!current()) return;
                markRendererStartup("restore_connect_done");
                persisted = false;
              } catch (error) {
                const failure = error as RecoveryFailure;
                const unresolved =
                  failure?.submissionUnknown ||
                  failure?.outcome?.kind === "admitted" ||
                  failure?.outcome?.kind === "unconfirmed" ||
                  failure?.recovery?.kind === "queryOriginal";
                // 已读到历史时，Host 停止只挡住后台预启动。主动恢复与未知结果仍按原路径处理。
                if (
                  persisted &&
                  !options.resumeScheduling &&
                  failure?.code === "stopInProgress" &&
                  failure.recovery?.kind !== "needsUser" &&
                  !unresolved
                ) {
                  attempt.prewarmDeferred = "successor";
                  return;
                }
                // 持久化历史已渲染成功时，后台静默预热的瞬态 pending/blocked 不应升级为“无法加载对话”红条；
                // 共享客户端会在项目就绪后自动升级实时阅读，发送消息时仍按需激活并在输入区反馈。
                if (
                  persisted &&
                  !options.resumeScheduling &&
                  !options.forceConnect &&
                  (failure?.code === "ACTIVATION_PENDING" ||
                    failure?.code === "ACTIVATION_BLOCKED") &&
                  failure.recovery?.kind !== "needsUser" &&
                  !unresolved
                ) {
                  return;
                }
                if (
                  !canReadPersisted ||
                  options.resumeScheduling ||
                  unresolved ||
                  !["migrationBlocked", "MIGRATION_PENDING"].includes(String(failure?.code))
                )
                  throw error;
                connectError = error;
                persisted = true;
              }
              if (owner.threadId && !persisted) {
                // 启动回执与目录事件走不同通道；实时读取前从 Host 取得新的项目代次。
                await services.reads.refreshProjects?.();
                if (!current()) return;
              }
            }
            if (!opened && !(persistedRead && persisted)) {
              try {
                await services.reads.selectSession(
                  targetSession && persisted
                    ? { ...targetSession, persisted: true }
                    : targetSession,
                );
              } catch (error) {
                if (!targetSession || !persistedRead || !isProjectCoreUnavailable(error))
                  throw connectError ?? error;
                if (!current()) return;
                persisted = true;
                await services.reads.selectSession({ ...targetSession, persisted: true });
              }
            }
            if (current()) {
              markRendererStartup("restore_done", { persisted });
              setRestoration({ ...owner, pending: false, error: "" });
              if (owner.threadId && !persisted && services.capabilities?.mutations !== false)
                void resourceAction("library", {
                  operation: "readThread",
                  projectId: owner.projectId,
                  threadId: owner.threadId,
                  read: true,
                }).catch(() => {});
            }
            return;
          }
          const target = restorationProjects.current.find((item) => item.id === owner.projectId);
          const cloud = target?.state?.threads?.[owner.threadId]?.cloud;
          if (operation === "connect" && !cloud)
            await resourceAction("connect", {
              projectId: owner.projectId,
              ...(owner.threadId ? { threadId: owner.threadId } : {}),
              ...(options.resumeScheduling ? { resumeScheduling: true } : {}),
            });
          else if (owner.threadId) {
            await resourceAction("open", { projectId: owner.projectId, threadId: owner.threadId });
            if (!current()) return;
            void resourceAction("library", {
              operation: "readThread",
              projectId: owner.projectId,
              threadId: owner.threadId,
              read: true,
            }).catch(() => {});
          }
          if (current()) setRestoration({ ...owner, pending: false, error: "" });
        } catch (cause) {
          const failure = cause as RecoveryFailure;
          if (
            restorationAttempt.current === attempt &&
            services.recoverPersistedHistory &&
            owner.threadId &&
            !options.resumeScheduling &&
            !failure?.submissionUnknown &&
            failure?.outcome?.kind !== "admitted" &&
            failure?.outcome?.kind !== "unconfirmed" &&
            ["migrationBlocked", "MIGRATION_PENDING"].includes(String(failure?.code))
          ) {
            try {
              await services.recoverPersistedHistory({
                projectId: owner.projectId,
                threadId: owner.threadId,
              });
              if (current()) setRestoration({ ...owner, pending: false, error: "" });
              return;
            } catch {
              // 只读恢复失败仍展示原连接错误，原请求与未知事实不被替换。
            }
          }
          if (current()) {
            attempt.failure = failure;
            setRestoration({
              ...owner,
              pending: false,
              error: recoveryMessage(failure, "view"),
              failure,
              failureId: crypto.randomUUID(),
            });
          }
        } finally {
          attempt.pending = false;
          options.onVisible?.();
        }
      })();
      return attempt.promise;
    },
    [resourceAction, services.reads],
  );
  const subscribe = () => {
    const unsubscribe = services.onState(setSnapshot);
    void services
      .snapshot()
      .then(setSnapshot)
      .catch((e) => {
        onError(currentErrorText(e));
        updateSnapshot(
          (previous) =>
            previous.connection?.state === "ready"
              ? previous
              : { ...previous, connection: { state: "unavailable", message: e.message } }, // raw-error-ok: 连接说明只进详情
        );
      });
    return unsubscribe;
  };
  const synchronizeSelection = () => {
    if (snapshot.connection?.state !== "ready" || selectionReady) return;
    // Main 校验当前连接的目录后才允许自动激活，主动阅读不依赖此检查。
    if (automatic && services.shell && services.reads && !prewarmReady) return;
    markRendererStartup("selection_ready", {
      hasProject: !!project?.id,
      hasThread: !!safeReadString(`areal-gui:thread:${project?.id ?? ""}`),
    });
    const selectCurrent = () => {
      setSelectedProject(project?.id ?? "");
      if (!project?.id) {
        setProjectId("");
        setThreadId("");
        safeWritePreference("areal-gui:project", "");
        return;
      }
      setProjectId(project.id);
      safeWritePreference("areal-gui:project", project.id);
      setThreadId(resolveSynchronizedThread(project.id, safeEmptyRef.current));
    };
    if (
      selectedProject === undefined &&
      initialLocation.kind === "project" &&
      initialLocation.projectId === projectId &&
      /^[a-f0-9]{24}$/.test(projectId) &&
      !snapshot.projects.some((row) => row.id === projectId)
    ) {
      let active = true;
      void restoredCliProjectId(projectId, projects.filter(canRestore)).then(
        (id) => {
          if (!active) return;
          if (!id) {
            selectCurrent();
            return;
          }
          setProjectId(id);
          setSelectedProject(id);
          setThreadId(initialLocation.threadId);
          safeWritePreference(`areal-gui:thread:${id}`, initialLocation.threadId);
          safeWritePreference("areal-gui:project", id);
        },
        () => {
          if (active) selectCurrent();
        },
      );
      return () => {
        active = false;
      };
    }
    selectCurrent();
  };
  const synchronizeRestoration = () => {
    if (
      resourceBrowsing.current ||
      !selectionReady ||
      !project?.id ||
      snapshot.connection?.state !== "ready"
    )
      return;
    const previous = restorationAttempt.current;
    const owner = restorationOwner;
    const sameOwner = sameRestorationOwner(previous, owner);
    const isCloudProject =
      project.id.startsWith("cloud-session:") ||
      project.hostProjectId?.startsWith("cloud-session:") === true ||
      project.summaries?.some(
        (summary: { id: string; cloud?: unknown }) =>
          summary.id === owner.threadId && Boolean(summary.cloud),
      ) === true;
    // Cloud 原子打开进行中会伴随目录从 starting -> ready 换代；同一会话正在恢复时不再重入，避免自触发二次重连。
    if (
      isCloudProject &&
      previous?.pending &&
      previous.projectId === owner.projectId &&
      previous.threadId === owner.threadId &&
      previous.hostGeneration === owner.hostGeneration &&
      previous.connectionId === owner.connectionId
    )
      return;
    // 同一 Host 连接内的空闲休眠不主动唤醒 Core；Host 或 socket 换代后须重新建立当前 owner 的恢复结果。
    if (
      isProjectHibernated(project) &&
      previous &&
      previous.projectId === owner.projectId &&
      previous.threadId === owner.threadId &&
      previous.hostGeneration === owner.hostGeneration &&
      previous.connectionId === owner.connectionId &&
      !previous.prewarmDeferred &&
      !previous.failure &&
      (!owner.threadId || Boolean(thread))
    )
      return;
    // 只补做等候交接的预热；运行中的持久化读取仍由 Host 客户端升级。
    if (thread && "persistedHistory" in thread && thread.persistedHistory === true) {
      if (
        services.reads?.canPrewarm?.() === false ||
        !previous?.prewarmDeferred ||
        (previous.prewarmDeferred === "successor" &&
          previous.hostGeneration === owner.hostGeneration) ||
        previous.projectId !== owner.projectId ||
        previous.threadId !== owner.threadId
      )
        return;
    } else if (!project.state?.connected && sameOwner) return;
    if (project.observationErrors?.[threadId]?.connectionGeneration === owner.connectionGeneration)
      return;
    void restoreConversation(owner, project.state?.connected ? "open" : "connect");
  };
  const retryRestoration = async (options?: { resumeScheduling?: boolean }) => {
    if (!project) return;
    const isCloudSession = Boolean(
      project.state?.threads?.[threadId]?.cloud ??
      project.summaries?.find((summary: { id: string }) => summary.id === threadId)?.cloud,
    );
    const forceConnect =
      isCloudSession ||
      isProjectCoreUnavailable(restoration?.failure ?? restorationAttempt.current?.failure);
    const suppressed = project.scheduling?.suppressed === true;
    const resumeScheduling = options?.resumeScheduling === true;
    // 普通“重试加载对话”不得隐式解除用户手动停止；显式恢复调度须经明确动作触发。
    const allowConnect = isCloudSession || resumeScheduling || !suppressed;
    await restoreConversation(
      restorationOwner,
      (!project.state?.connected || forceConnect) && allowConnect ? "connect" : "open",
      {
        connectService: snapshot.connection?.state !== "ready",
        resumeScheduling,
        forceConnect: forceConnect && allowConnect,
      },
    );
  };
  const selectConversation = async (
    pid: string,
    id: string,
    options?: { waitForReady?: boolean },
  ) => {
    explicitSelection.current = true;
    beginSessionLoad(id);
    if (id) void preloadMessageResponse();
    const logicalBefore = snapshotRef.current.projects.find((item) => item.id === pid);
    const target = conversationProject(logicalBefore, id);
    const owner = {
      projectId: pid,
      threadId: id,
      connectionGeneration: target?.core?.connectionGeneration ?? 0,
      ...readHostOwner(services.reads),
    };
    pendingSelection.current = options?.waitForReady ? owner : undefined;
    selectedRestoration.current = owner;
    // 草稿首次发送切到新对话时，先等待本机 Host 完成 session 读取再切换 threadId，
    // 让草稿预览直接一步落到活跃会话，避免中间闪现空白 loading 骨架输入框。
    const expectedServiceGeneration = logicalBefore?.core?.serviceGeneration;
    if (
      options?.waitForReady &&
      services.reads &&
      services.reads.status().connection === "ready" &&
      target?.state?.connected &&
      !target.state?.threads?.[id]
    ) {
      await restoreConversation(owner, "open").catch(() => {});
      const currentHost = readHostOwner(services.reads);
      const logicalAfter = snapshotRef.current.projects.find((item) => item.id === pid);
      if (
        pendingSelection.current !== owner ||
        !sameRestorationOwner(selectedRestoration.current, owner) ||
        services.reads.status().connection !== "ready" ||
        currentHost.hostGeneration !== owner.hostGeneration ||
        currentHost.connectionId !== owner.connectionId ||
        (expectedServiceGeneration !== undefined &&
          logicalAfter?.core?.serviceGeneration !== undefined &&
          logicalAfter.core.serviceGeneration !== expectedServiceGeneration)
      )
        return;
      pendingSelection.current = undefined;
      safeEmptyRef.current = false;
      setNoProject(false);
      setProjectId(pid);
      setThreadId(id);
      safeWritePreference(`areal-gui:thread:${pid}`, id);
      return;
    }
    const isCloud = Boolean(
      target?.id?.startsWith("cloud-session:") ||
      target?.hostProjectId?.startsWith("cloud-session:") ||
      target?.state?.threads?.[id]?.cloud ||
      target?.summaries?.find((summary: { id: string }) => summary.id === id)?.cloud,
    );
    const hasWarmDisplay = Boolean(
      target?.state?.threads?.[id] ||
      (id && services.reads?.hasCachedSession?.({ projectId: pid, threadId: id })),
    );
    // 本地冷会话未命中客户端预热缓存时，先给本机 Host/SQLite 读模型留一个 60ms 原子等待窗，
    // 在绝大多数场景下直接一步提交新标题、正文与草稿归属，避免闪现空白加载占位框。
    if (
      !options?.waitForReady &&
      id &&
      !isCloud &&
      !hasWarmDisplay &&
      services.reads?.hasCachedSession &&
      services.reads.status().connection === "ready"
    ) {
      pendingSelection.current = owner;
      let resolveVisible!: () => void;
      const visible = new Promise<void>((resolve) => {
        resolveVisible = resolve;
      });
      const restoring = restoreConversation(owner, target?.state?.connected ? "open" : "connect", {
        onVisible: resolveVisible,
        holdPrevious: true,
      });
      const unsubscribeVisible =
        services.onState?.((next) => {
          const nextProject = conversationProject(
            next.projects.find((item) => item.id === pid),
            id,
          );
          if (nextProject?.state?.threads?.[id]) resolveVisible();
        }) ?? (() => {});
      let holdTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          visible,
          restoring.catch(() => {}),
          new Promise<void>((resolve) => {
            holdTimer = setTimeout(resolve, 60);
          }),
        ]);
      } finally {
        unsubscribeVisible();
        if (holdTimer !== undefined) clearTimeout(holdTimer);
      }
      if (
        pendingSelection.current !== owner ||
        !sameRestorationOwner(selectedRestoration.current, owner)
      )
        return;
      pendingSelection.current = undefined;
      safeEmptyRef.current = false;
      setNoProject(false);
      setProjectId(pid);
      setThreadId(id);
      safeWritePreference(`areal-gui:thread:${pid}`, id);
      await restoring;
      return;
    }
    pendingSelection.current = undefined;
    safeEmptyRef.current = false;
    setNoProject(false);
    setProjectId(pid);
    setThreadId(id);
    safeWritePreference(`areal-gui:thread:${pid}`, id);
    // 选择保留到下次握手；离线时不向旧 Host 发起打开或预热。
    if (services.reads && services.reads.status().connection !== "ready") return;
    await restoreConversation(owner, target?.state?.connected ? "open" : "connect");
  };
  const selectDraft = (pid: string | undefined) => {
    explicitSelection.current = true;
    pendingSelection.current = undefined;
    safeEmptyRef.current = false;
    beginSessionLoad("");
    if (services.recoverPersistedHistory) {
      restorationAttempt.current = undefined;
      void services.recoverPersistedHistory(null).catch(() => {});
    }
    if (pid) safeRemoveItem(`areal-gui:thread:${pid}`);
    setNoProject(!pid);
    setProjectId(pid ?? "");
    setThreadId("");
    if (!pid) safeWritePreference("areal-gui:project", "");
  };
  return {
    resourceBrowsing,
    prepareBrowserDraft,
    services,
    readOnly:
      services.capabilities?.mutations === false ||
      !!(thread && "persistedHistory" in thread && thread.persistedHistory === true),
    snapshot,
    library,
    projects,
    hiddenProjects,
    summaries,
    project,
    thread,
    projectId,
    threadId,
    noProject,
    initialLocation,
    workspaceHistory,
    restoration,
    restorationOwner,
    prewarmReady,
    selectionReady,
    resourceAction,
    contextualFileOpen,
    setSnapshot,
    subscribe,
    restoreConversation,
    synchronizeSelection,
    synchronizeRestoration,
    retryRestoration,
    recordWorkspaceLocation,
    selectConversation,
    selectDraft,
    dispose: () => {
      pendingSelection.current = undefined;
      restorationAttempt.current = undefined;
    },
    pendingRestoration: () =>
      restorationAttempt.current?.pending ? restorationAttempt.current.promise : undefined,
    selectProject(pid: string) {
      explicitSelection.current = true;
      pendingSelection.current = undefined;
      setNoProject(false);
      setProjectId(pid);
    },
    beginChosenProject(pid: string) {
      explicitSelection.current = true;
      pendingSelection.current = undefined;
      setNoProject(false);
      setProjectId(pid);
      setThreadId("");
    },
    traverse(index: number) {
      setWorkspaceHistory((history) => ({ ...history, index }));
    },
  };
}

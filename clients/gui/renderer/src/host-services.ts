import { userMessageIds } from "./pendingMessage.js";
import type { Data } from "./services.js";
import { profile } from "./host-browser/profile.js";
import { desktopBrowser } from "./host-browser/desktop.js";
import { candidatePreview } from "./host-browser-preview.js";
import {
  createStreamingFrameCoalescer,
  HIDDEN_THINKING_COALESCE_MS,
  isHiddenThinkingAppendContinuation,
  isStreamingContinuation,
} from "./lib/streamingFrameCoalescer.js";
import { blockedActivationMessage } from "./recoveryPresentation.js";
import { refreshTaskDirectory, type TaskDirectoryState } from "./host-task-directory.js";
import { recordRendererError } from "./resilience/rendererErrorBuffer.js";
import {
  createHostSnapshotProjector,
  shellSnapshot,
  type ShellSnapshot,
  type ReadProject,
  type ReadingWindow,
} from "./host-snapshot.js";
import {
  createHostCommandLifecycle,
  taskDraftTimeZone,
  settleHostCommand as settled,
  admitHostCommand as admitted,
} from "./host-command-lifecycle.js";
export type { ReadingTarget, ReadingWindow } from "./host-snapshot.js";
import {
  cacheHistoryPages,
  trimStalePages,
  retainTarget,
  encodedBytes,
  refreshReadingWindow,
} from "./host-history-cache.js";
import {
  BrowserRuntime,
  HostClient,
  isTextAppendContinuation,
  sessionLoadTiming,
  sessionDisplayKey,
  SESSION_READ_CACHE_MS,
  SESSION_READ_CACHE_LIMIT,
  type HostClientOptions,
  type SessionRead,
} from "@areal/client";
import {
  readObservationResult,
  readHistoryPage,
  readHistoryFragmentPage,
  readHistoryEntry,
  readInheritedHistoryPage,
} from "./desktop-services.js";
import { pageTopology } from "@areal/workbench/history-projection";
import {
  isCatalogResponse,
  commandResponseError,
  hostCommandError,
  isFileOpenTargets,
} from "./desktop-response.js";
import {
  backendUnavailable,
  chooseHostProject,
  createWorkbenchRoutes,
  hostDesktopCommand,
  jsonObject,
  object,
  openInBrowser,
  outcomeUnknown,
  hostPlatformCapabilities,
  desktopWindowCommand,
} from "./host-workbench.js";
import { createHostBots } from "./host-bots.js";
import { createWatchedHistory } from "./host-watched-history.js";
import {
  readAttentionDetail,
  refreshInspections,
  reviewToken,
  refreshModelCatalogs,
} from "./host-auxiliary-reads.js";
import { configureHostReadCache, disposeHostReadCache } from "./host-read-cache.js";
import type {
  CommandParams,
  NativeServices,
  PlatformServices,
  PlatformReadServices,
  Snapshot,
} from "./services.js";
import { markRendererStartup } from "./state/startupTiming.js";

export { readObservationResult };
export type Observation = ReturnType<typeof readObservationResult>;
export type HostHistoryPage = ReturnType<typeof readInheritedHistoryPage>;
export type HistoryEntry = ReturnType<typeof readHistoryEntry>;
export type HistoryPage = ReturnType<typeof readHistoryPage> & {
  pageId: string;
  cursor: string;
  rolled?: boolean;
};

export type PageRecord = {
  id: string;
  cursor: string;
  snapshotId?: string;
  afterItemId?: string;
  disjoint?: boolean;
  items: ReturnType<typeof pageTopology>;
};

const serviceDisposers = new WeakMap<PlatformServices, () => void>();
export function disposeHostReadServices(services: PlatformServices | undefined) {
  if (services) serviceDisposers.get(services)?.();
}

export function createHostReadServices(
  desktop: NativeServices | undefined,
  options: Omit<HostClientOptions, "writes"> & {},
): PlatformServices {
  const runtime = new BrowserRuntime();
  const resolveRuntime = (projectId?: string, threadId?: string) => {
    const shell = client.readsSnapshot().shell;
    if (shell.state !== "fresh") return;
    const project = snapshot.projects.find((p) => p.id === projectId) as ReadProject | undefined;
    const id = project
      ? executionProjectId(project, threadId)
      : projectId === undefined
        ? session?.projectId
        : undefined;
    const generation = shell.value.snapshot.projects.find(
      (p) => p.projectId === id,
    )?.serviceGeneration;
    if (!id || !generation) return;
    return { projectId: id, serviceGeneration: generation };
  };
  const resolveBrowser = (projectId?: string, threadId?: string) => {
    const target = resolveRuntime(projectId, threadId);
    if (!target) return;
    const thread =
      threadId ?? (session?.projectId === target.projectId ? session.threadId : undefined);
    if (!thread) return;
    return { ...target, threadId: thread };
  };
  const desktopProvider =
    desktop?.hostBrowser && !options.browser ? desktopBrowser(resolveBrowser) : undefined;
  const client: HostClient = new HostClient({
    ...options,
    writes: true,
    browserChannel: desktopProvider?.channel,
    browserRuntime: runtime,
  });
  configureHostReadCache(client, (projectId, threadId) => {
    const project = snapshot.projects.find((p) => p.id === projectId) as ReadProject | undefined;
    // 请求未携带 threadId 但当前活跃会话位于该项目的独立工作树时，也纳入工作树归属隔离，
    // 避免切换工作树 t1 -> t2 时复用旧工作树的只读缓存。
    const effectiveThreadId =
      threadId ??
      (project &&
      session &&
      session.projectId !== project.hostProjectId &&
      threadTargets.get(`${project.id}:${session.threadId}`) === session.projectId
        ? session.threadId
        : undefined);
    const target = resolveRuntime(projectId, effectiveThreadId);
    if (target) {
      return JSON.stringify([target.projectId, target.serviceGeneration, effectiveThreadId ?? ""]);
    }
    const shell = client.readsSnapshot().shell;
    const shellProjects = shell.state === "fresh" ? shell.value.snapshot.projects : undefined;
    const execId = project
      ? executionProjectId(project, effectiveThreadId)
      : shellProjects?.find((p) => p.projectId === projectId || p.alias?.projectId === projectId)
          ?.projectId;
    const generation = execId
      ? shellProjects?.find((p) => p.projectId === execId)?.serviceGeneration
      : undefined;
    if (!execId && !effectiveThreadId) return undefined;
    return JSON.stringify([execId ?? projectId ?? "", generation ?? "", effectiveThreadId ?? ""]);
  });
  const hostBots = createHostBots(client);
  let desktopSnapshot: Snapshot | undefined;
  let verifiedDesktopHost: Snapshot["verifiedDesktopHost"];
  const listeners = new Set<(snapshot: Snapshot) => void>();
  function notify(value: Snapshot) {
    for (const listener of listeners) listener(value);
  }
  const frame = createStreamingFrameCoalescer<() => void>((commit) => commit());
  let lastPushWasHiddenThinking = false;
  let auxRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  let lastShell: ReturnType<HostClient["readsSnapshot"]>["shell"] extends infer S
    ? S extends { value: infer V }
      ? V | undefined
      : undefined
    : undefined;
  let shellExtras: ShellSnapshot | undefined;
  const {
    resolveTarget: watchedTargetFor,
    watchedThreads,
    resolveWatched,
    reservedBytes,
    watch,
    current: watchedCurrent,
    find: findWatched,
  } = createWatchedHistory(client, readObservationResult);
  let librarySourceId: string | undefined;
  let lastReadyCapabilities: PlatformServices["capabilities"] | undefined;
  let snapshot: Snapshot = { projects: [], connection: { state: "connecting" } };
  let session: SessionRead | undefined;
  let observation: Observation | undefined;
  let readingWindow: ReadingWindow | undefined;
  const windows = new Map<string, ReadingWindow>();
  type ActiveOlderRead = {
    generation: string;
    requestKey: string;
    promise: Promise<void>;
    anonymousDemand: boolean;
    disjointBackfill: boolean;
    consumers: Map<string, number>;
  };
  type WindowDemand = {
    viewEpochs: Map<string, number>;
    releasedViews: Set<string>;
    activeRead?: ActiveOlderRead;
  };
  const windowDemands = new WeakMap<ReadingWindow, WindowDemand>();
  function getWindowDemand(owner: ReadingWindow): WindowDemand {
    let demand = windowDemands.get(owner);
    if (!demand) {
      demand = { viewEpochs: new Map(), releasedViews: new Set() };
      windowDemands.set(owner, demand);
    }
    return demand;
  }
  function hasActiveOlderReadDemand(demand: WindowDemand, active: ActiveOlderRead): boolean {
    if (active.anonymousDemand || active.disjointBackfill) return true;
    for (const [viewId, capturedEpoch] of active.consumers) {
      if (demand.releasedViews.has(viewId)) continue;
      const latestEpoch = demand.viewEpochs.get(viewId);
      if (latestEpoch !== undefined && latestEpoch !== capturedEpoch) continue;
      return true;
    }
    return false;
  }
  let cacheTimer: ReturnType<typeof setTimeout> | undefined;
  let historyVersion = 0;
  const ids = new Map<string, string>();
  const threadTargets = new Map<string, string>();
  const creationTargets = new Map<string, string>();
  const catalogs = new Map<string, { identity: string; value?: Record<string, unknown> }>();
  const inspections = new Map<string, { identity: string; value?: Record<string, unknown> }>();
  const commands = createHostCommandLifecycle(client, hostTarget, publish);
  const taskState: TaskDirectoryState = { tasks: new Map(), reads: new Map() };
  const projectSnapshot = createHostSnapshotProjector(
    client,
    desktop,
    options,
    ids,
    threadTargets,
    creationTargets,
    catalogs,
    inspections,
  );
  function pruneWindows() {
    clearTimeout(cacheTimer);
    for (const [key, value] of windows)
      if (value !== readingWindow && value.expires !== undefined && value.expires <= Date.now())
        windows.delete(key);
    while (windows.size > SESSION_READ_CACHE_LIMIT) {
      const victim = [...windows].find(([, value]) => value !== readingWindow);
      if (!victim) break;
      windows.delete(victim[0]);
    }
    const expires = Math.min(
      ...[...windows.values()].flatMap((value) =>
        value.expires === undefined ? [] : [value.expires],
      ),
    );
    if (Number.isFinite(expires))
      cacheTimer = setTimeout(pruneWindows, Math.max(0, expires - Date.now()));
  }
  function requireWindow(generation?: string) {
    const owner =
      generation === undefined || readingWindow?.viewGeneration === generation
        ? readingWindow
        : findWatched(generation);
    if (!owner || !windowCurrent(owner)) throw new Error("Conversation unavailable");
    return owner;
  }
  function windowCurrent(owner: ReadingWindow) {
    return readingWindow === owner
      ? client.readsSnapshot().session.state === "fresh"
      : watchedCurrent(owner);
  }
  function pruneStalePages(owner: ReadingWindow) {
    const pages = trimStalePages(owner, owner.stalePages);
    if (pages.length === owner.stalePages.length) return;
    owner.stalePages = pages;
    ++historyVersion;
    publish();
  }
  async function readOwnPage(
    owner: ReadingWindow,
    cursor: string,
    expectedSnapshotId = owner.observation.history?.snapshotId,
    pageId?: string,
  ): Promise<HistoryPage> {
    const generation = owner.viewGeneration;
    const subscription = owner.session.subscriptionId;
    const target = owner === readingWindow ? undefined : owner.session;
    const current = () =>
      windowCurrent(owner) &&
      owner.session.subscriptionId === subscription &&
      owner.viewGeneration === generation;
    let raw: unknown;
    try {
      raw = await client.history({ view: "own", cursor, maxBytes: 131072 }, target);
    } catch (cause) {
      const detail = cause as { code?: string; coreError?: { data?: { reason?: string } } };
      if (
        (detail?.code === "HISTORY_CURSOR_STALE" ||
          detail?.coreError?.data?.reason === "HISTORY_CURSOR_STALE") &&
        expectedSnapshotId !== owner.observation.history?.snapshotId &&
        current()
      ) {
        const fresh = refreshReadingWindow(owner, owner.session, owner.observation, {
          forceReset: true,
        });
        if (readingWindow === owner) {
          readingWindow = fresh;
          for (const [key, window] of windows) if (window === owner) windows.set(key, fresh);
        } else {
          // 附加观察持有窗口引用，换代后旧读取用发起时的代际识别失效。
          Object.assign(owner, fresh, { olderRead: undefined });
        }
        ++historyVersion;
        publish();
      }
      throw cause;
    }
    const page = readHistoryPage(raw);
    if (!current()) throw new Error("History read cancelled");
    if (page.snapshotId !== expectedSnapshotId) throw new Error("History snapshot changed");
    if (page.nextCursor === cursor && !page.complete)
      throw new Error("History cursor did not advance");
    return {
      ...page,
      cursor,
      pageId: pageId ?? crypto.randomUUID(),
    };
  }
  function cachePages(owner: ReadingWindow, input: HistoryPage[], startCursor: string | undefined) {
    if (!cacheHistoryPages(owner, input, startCursor)) return false;
    ++historyVersion;
    publish();
    return true;
  }
  /**
   * 纯文本后缀追加的 O(1) 快速校验：前驱快照已通过完整 readObservationResult 校验，
   * 若仅尾轮尾项经 applyConversationPatch.textAppend 增长且其余引用全部不变，则跳过全量结构递归校验。
   */
  function tryFastTailAppendObservation(
    previous: Observation | undefined,
    raw: unknown,
  ): Observation | undefined {
    if (!previous || !raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const candidate = raw as Record<string, unknown>;
    if (candidate.history !== previous.history) return undefined;
    const nextThread = candidate.thread;
    const prevThread = previous.thread;
    if (!nextThread || typeof nextThread !== "object" || Array.isArray(nextThread))
      return undefined;
    const threadRecord = nextThread as Record<string, unknown>;
    if (
      threadRecord.id !== prevThread.id ||
      threadRecord.desktop !== prevThread.desktop ||
      threadRecord.conversation !== prevThread.conversation ||
      threadRecord.error !== prevThread.error ||
      threadRecord.activity !== prevThread.activity
    )
      return undefined;
    const nextTurns = threadRecord.turns;
    const prevTurns = prevThread.turns;
    if (
      !Array.isArray(nextTurns) ||
      nextTurns.length === 0 ||
      nextTurns.length !== prevTurns.length
    )
      return undefined;
    const lastTurnIdx = prevTurns.length - 1;
    for (let i = 0; i < lastTurnIdx; i += 1) {
      if (nextTurns[i] !== prevTurns[i]) return undefined;
    }
    const prevTurn = prevTurns[lastTurnIdx];
    const nextTurn = nextTurns[lastTurnIdx] as Record<string, unknown> | undefined;
    if (
      !nextTurn ||
      nextTurn.id !== prevTurn.id ||
      nextTurn.status !== "inProgress" ||
      prevTurn.status !== "inProgress" ||
      nextTurn.error !== prevTurn.error ||
      nextTurn.modelRetry !== prevTurn.modelRetry ||
      !Array.isArray(nextTurn.items) ||
      nextTurn.items.length === 0 ||
      nextTurn.items.length !== prevTurn.items.length
    )
      return undefined;
    const lastItemIdx = prevTurn.items.length - 1;
    for (let i = 0; i < lastItemIdx; i += 1) {
      if (nextTurn.items[i] !== prevTurn.items[i]) return undefined;
    }
    const prevItem = prevTurn.items[lastItemIdx];
    const nextItem = nextTurn.items[lastItemIdx] as Record<string, unknown> | undefined;
    if (!nextItem || nextItem.id !== prevItem.id || nextItem.error !== prevItem.error)
      return undefined;
    const isAgentAppend =
      nextItem.type === "agentMessage" &&
      prevItem.type === "agentMessage" &&
      nextItem.phase === prevItem.phase &&
      isTextAppendContinuation(prevItem, nextItem);
    const isReasoningAppend =
      nextItem.type === "reasoning" &&
      prevItem.type === "reasoning" &&
      (nextItem.summary === undefined ||
        (Array.isArray(nextItem.summary) &&
          nextItem.summary.every((part) => typeof part === "string"))) &&
      (nextItem.content === undefined ||
        (Array.isArray(nextItem.content) &&
          nextItem.content.every((part) => typeof part === "string")));
    if (!isAgentAppend && !isReasoningAppend) return undefined;
    return candidate as Observation;
  }

  function materializeSnapshot(
    shell: typeof lastShell,
    shellFresh: boolean,
    currentSession: SessionRead | undefined,
    degradedSession: { projectId: string; threadId: string; summary: string } | undefined,
  ) {
    const projection = projectSnapshot(
      shell,
      shellFresh,
      degradedSession ? undefined : currentSession,
      observation,
      {
        shellExtras,
        desktopSnapshot,
        watched: watchedThreads(historyVersion),
        tasks: taskState.tasks,
        readingWindow,
        session,
        historyVersion,
        commandOutcomes: commands.outcomes,
      },
    );
    snapshot = degradedSession
      ? {
          ...projection.snapshot,
          projects: projection.snapshot.projects.map((project) =>
            project.id === degradedSession.projectId ||
            project.hostProjectId === degradedSession.projectId
              ? {
                  ...project,
                  // 仅隔离当前 (projectId, threadId) 会话观测错误，绝不污染整项目级 project.error。
                  observationErrors: {
                    ...project.observationErrors,
                    [degradedSession.threadId]: {
                      code: "SESSION_OBSERVATION_INVALID",
                      message: degradedSession.summary,
                      connectionGeneration: project.core?.connectionGeneration ?? "",
                    },
                  },
                }
              : project,
          ),
        }
      : projection.snapshot;
    if (projection.snapshot.connection?.state === "ready") markRendererStartup("shell_fresh");
    if (currentSession) sessionLoadTiming(currentSession.threadId)?.mark("projection");
    librarySourceId = projection.sourceId;
    if (desktop === undefined && client.snapshot().connection === "ready") {
      lastReadyCapabilities = hostPlatformCapabilities(
        client,
        desktop,
        librarySourceId,
        options.scopedSurface,
      );
    }
  }

  let activeProjectId: string | undefined;

  function scheduleAuxRefresh() {
    if (options.scopedSurface === "settings") return;
    if (auxRefreshTimer !== undefined) return;
    // 延后目录、任务和环境巡检等次级刷新，让主线程和 Host 连接先完成首屏与会话恢复；高频更新合并为单次宏任务。
    auxRefreshTimer = setTimeout(() => {
      auxRefreshTimer = undefined;
      const latestReads = client.readsSnapshot();
      const latestShell =
        "value" in latestReads.shell ? latestReads.shell.value : latestReads.shell.previous;
      const latestSession =
        "value" in latestReads.session ? latestReads.session.value : latestReads.session.previous;
      const preferredProjectId = activeProjectId ?? latestSession?.projectId;
      if (client.writable("project.models")) {
        markRendererStartup("aux_refresh_start");
        refreshModelCatalogs(
          client,
          latestShell?.snapshot.projects ?? [],
          catalogs,
          publish,
          snapshot.providerRevision,
          preferredProjectId,
        );
      }
      if (librarySourceId && client.writable("tasks.read"))
        refreshTaskDirectory(client, latestShell?.snapshot.projects ?? [], ids, taskState, publish);
      if (librarySourceId && client.writable("desktop.command"))
        refreshInspections(client, snapshot.projects as ReadProject[], inspections, publish);
    }, 0);
  }

  function publish(fromHostRead = false) {
    let streaming = false;
    const reads = client.readsSnapshot();
    const shellState = reads.shell;
    const shell = "value" in shellState ? shellState.value : shellState.previous;
    const shellChanged = shell !== lastShell;
    lastShell = shell;
    const currentSession = "value" in reads.session ? reads.session.value : reads.session.previous;
    let degradedSession: { projectId: string; threadId: string; summary: string } | undefined;
    if (currentSession && currentSession !== session) {
      const fastTailObs =
        fromHostRead && !shellChanged && reads.session.state === "fresh"
          ? tryFastTailAppendObservation(observation, currentSession.snapshot)
          : undefined;
      if (
        fastTailObs &&
        session &&
        session.subscriptionId === currentSession.subscriptionId &&
        session.connectionId === currentSession.connectionId &&
        session.gatewayGeneration === currentSession.gatewayGeneration &&
        session.serviceGeneration === currentSession.serviceGeneration &&
        session.projectId === currentSession.projectId &&
        session.threadId === currentSession.threadId &&
        currentSession.sequence === session.sequence + 1 &&
        !fastTailObs.error &&
        !fastTailObs.thread.error &&
        fastTailObs.thread.activity !== "failed"
      ) {
        const prevTailItem = observation?.thread.turns.at(-1)?.items.at(-1);
        const nextTailItem = fastTailObs.thread.turns.at(-1)?.items.at(-1);
        const hiddenThinking = isHiddenThinkingAppendContinuation(prevTailItem, nextTailItem);
        const exitingHiddenThinking = !hiddenThinking && lastPushWasHiddenThinking;
        lastPushWasHiddenThinking = hiddenThinking;
        if (readingWindow) {
          readingWindow.session = currentSession;
          readingWindow.observation = fastTailObs;
          readingWindow.expires = undefined;
        }
        observation = fastTailObs;
        session = currentSession;
        // 流式增量仅更新内存态，把整窗投影与订阅者通知一并合批到下一渲染帧；
        // 未闭合 <think> 或无摘要变化的 reasoning 增量改走慢节流，避免不可见思考刷爆主线程。
        frame.push(
          () => {
            const latestReads = client.readsSnapshot();
            const latestShell =
              "value" in latestReads.shell ? latestReads.shell.value : latestReads.shell.previous;
            const latestSession =
              "value" in latestReads.session
                ? latestReads.session.value
                : latestReads.session.previous;
            materializeSnapshot(
              latestShell,
              latestReads.shell.state === "fresh",
              latestSession,
              undefined,
            );
            notify(snapshot);
          },
          hiddenThinking
            ? { minIntervalMs: HIDDEN_THINKING_COALESCE_MS }
            : exitingHiddenThinking
              ? { minIntervalMs: 0 }
              : undefined,
        );
        return;
      }
      let nextObservation: Observation | undefined;
      try {
        nextObservation = readObservationResult(currentSession.snapshot);
      } catch (cause) {
        // 单会话快照校验失败仅隔离该会话视图，绝不把全局 connection 覆盖为 unavailable。
        recordRendererError({
          source: "session-observation",
          scope: "hostServices.readObservationResult",
          cause,
          errorCode: "SESSION_OBSERVATION_INVALID",
        });
        degradedSession = {
          projectId: currentSession.projectId,
          threadId: currentSession.threadId,
          summary: "当前会话数据校验异常，已隔离显示；你可以切换到其他健康会话或导出诊断。",
        };
        readingWindow = undefined;
        observation = undefined;
        session = undefined;
      }
      if (nextObservation) {
        const prevTailItem = observation?.thread.turns.at(-1)?.items.at(-1);
        const nextTailItem = nextObservation.thread.turns.at(-1)?.items.at(-1);
        streaming =
          fromHostRead &&
          !shellChanged &&
          reads.session.state === "fresh" &&
          isStreamingContinuation(session, currentSession, observation, nextObservation);
        const hiddenThinking =
          streaming && isHiddenThinkingAppendContinuation(prevTailItem, nextTailItem);
        const exitingHiddenThinking = streaming && !hiddenThinking && lastPushWasHiddenThinking;
        lastPushWasHiddenThinking = hiddenThinking;
        const connection = client.snapshot();
        if (connection.connection === "ready") {
          pruneWindows();
          const key = sessionDisplayKey(connection.identity.hostId, currentSession);
          const cached = windows.get(key);
          if (readingWindow && readingWindow !== cached)
            readingWindow.expires = Date.now() + SESSION_READ_CACHE_MS;
          readingWindow = refreshReadingWindow(cached, currentSession, nextObservation);
          windows.delete(key);
          windows.set(key, readingWindow);
          pruneWindows();
        }
        observation = nextObservation;
        session = currentSession;
        if (streaming) {
          frame.push(
            () => {
              const latestReads = client.readsSnapshot();
              const latestShell =
                "value" in latestReads.shell ? latestReads.shell.value : latestReads.shell.previous;
              const latestSession =
                "value" in latestReads.session
                  ? latestReads.session.value
                  : latestReads.session.previous;
              materializeSnapshot(
                latestShell,
                latestReads.shell.state === "fresh",
                latestSession,
                undefined,
              );
              notify(snapshot);
            },
            hiddenThinking
              ? { minIntervalMs: HIDDEN_THINKING_COALESCE_MS }
              : exitingHiddenThinking
                ? { minIntervalMs: 0 }
                : undefined,
          );
          return;
        }
      }
    } else if (!currentSession && readingWindow) {
      readingWindow.expires = Date.now() + SESSION_READ_CACHE_MS;
      readingWindow = undefined;
      session = undefined;
      observation = undefined;
      pruneWindows();
    }
    lastPushWasHiddenThinking = false;
    frame.cancel();
    materializeSnapshot(shell, shellState.state === "fresh", currentSession, degradedSession);
    notify(snapshot);
    scheduleAuxRefresh();
  }
  async function history(
    options: Parameters<PlatformReadServices["history"]>[0],
    target?: Parameters<PlatformReadServices["history"]>[1],
  ) {
    const { watchedTarget } = resolveWatched(target, session, ids, threadTargets);
    return readInheritedHistoryPage(await client.history(options, watchedTarget));
  }
  let opening: { projectId: string; threadId: string; promise: Promise<void> } | undefined;
  const reads: PlatformReadServices = {
    status: client.serviceStatus,
    cancelSessionRecovery(next) {
      const target = next && watchedTargetFor(next, ids, threadTargets);
      if (client.shouldCancelSessionRecovery(target)) void reads.selectSession(null);
    },
    recoveringSession: (error) => client.recoveringSession(error),
    canPrewarm: () => {
      const connection = client.snapshot();
      return (
        connection.connection === "ready" &&
        verifiedDesktopHost?.hostId === connection.identity.hostId &&
        verifiedDesktopHost?.generation === connection.identity.hostGeneration
      );
    },
    hasCachedSession: (target) => {
      const canonical =
        threadTargets.get(`${target.projectId}:${target.threadId}`) ??
        [...ids].find(([, alias]) => alias === target.projectId)?.[0] ??
        target.projectId;
      return client.hasCachedSession({ projectId: canonical, threadId: target.threadId });
    },
    subscribe: client.subscribe,
    connectRefreshesProjects: true,
    refreshProjects: () => client.refreshShell().then(() => undefined),
    watch: (target) => watch(target, ids, threadTargets),
    readWatched(target) {
      frame.flush();
      const execution = watchedTargetFor(target, ids, threadTargets);
      return client.captureWatchedSession(execution, () => {
        frame.flush();
        const current = hostTarget(target);
        const thread = current?.project.state.watchedThreads[target.threadId];
        if (
          current?.hostProjectId !== execution.projectId ||
          thread?.id !== target.threadId ||
          watchedTargetFor(target, ids, threadTargets).projectId !== execution.projectId
        )
          throw new Error("Conversation owner changed");
        return snapshot;
      });
    },
    async selectSession(target) {
      frame.flush();
      if (!target) {
        opening = undefined;
        activeProjectId = undefined;
        return client.selectSession(null);
      }
      const canonical =
        threadTargets.get(`${target.projectId}:${target.threadId}`) ??
        [...ids].find(([, alias]) => alias === target.projectId)?.[0] ??
        target.projectId;
      activeProjectId = canonical;
      scheduleAuxRefresh();
      const shellState = client.readsSnapshot().shell;
      const shell = "value" in shellState ? shellState.value : shellState.previous;
      const execution = shell?.snapshot.projects.find((project) => project.projectId === canonical);
      const isCloud =
        execution?.kind === "cloud" ||
        canonical.startsWith("cloud-session:") ||
        execution?.summaries.items.some(
          (summary) => summary.id === target.threadId && summary.cloud,
        ) === true;
      // Cloud 会话与自动读取由 Host session.open(mode: "auto") 原子完成连接恢复与观察，
      // 不再由客户端手工先调 30s 的 project.activate 再刷新 Shell。
      const promise = client.selectSession({
        ...target,
        projectId: canonical,
        ...(isCloud ? { mode: "auto", persisted: false } : {}),
      });
      opening = { projectId: canonical, threadId: target.threadId, promise };
      try {
        await promise;
      } finally {
        if (opening?.promise === promise) opening = undefined;
      }
    },
    history,
    async media(source, signal, target) {
      const { watchedTarget } = resolveWatched(target, session, ids, threadTargets);
      return client.media(source, signal, watchedTarget);
    },
    async loadOlder(pageId, generation, demandOptions) {
      const owner = requireWindow(generation);
      const oldest = Math.max(
        -1,
        ...owner.pages.map((page) =>
          owner.pageRecords.findIndex((record) => record.id === page.pageId),
        ),
      );
      const revisit = pageId
        ? owner.pageRecords.find((record) => record.id === pageId)
        : owner.pageRecords[oldest + 1];
      if (pageId && !revisit) throw new Error("History gap changed");
      const cursor = revisit?.cursor ?? owner.nextCursor;
      if (!cursor) return;
      const readGeneration = owner.viewGeneration;
      const requestKey = `${readGeneration}\0${cursor}\0${revisit?.id ?? ""}`;
      const demand = getWindowDemand(owner);
      const viewId = demandOptions?.viewId;
      const viewIntentEpoch = demandOptions?.viewIntentEpoch;
      const isDisjoint = demandOptions?.reason === "disjoint" || revisit?.disjoint === true;
      if (viewId && viewIntentEpoch !== undefined) {
        demand.releasedViews.delete(viewId);
        const latestEpoch = demand.viewEpochs.get(viewId);
        if (latestEpoch !== undefined && latestEpoch > viewIntentEpoch) {
          // 视图在请求到达前已发生更新的显式导航（如 End），静默放弃且不报错。
          return;
        }
        if (latestEpoch === undefined || viewIntentEpoch > latestEpoch) {
          demand.viewEpochs.set(viewId, viewIntentEpoch);
        }
      }
      if (owner.olderRead) {
        // 仅当共享在途请求与本次 (generation, cursor, pageId) 匹配时才将该视图登记为消费者；
        // 仅挂载或持有其他页的视图不成为本请求的消费者。
        const active = demand.activeRead;
        if (active && active.promise === owner.olderRead && active.requestKey === requestKey) {
          if (isDisjoint) active.disjointBackfill = true;
          if (viewId && viewIntentEpoch !== undefined) {
            active.consumers.set(viewId, viewIntentEpoch);
          } else if (!isDisjoint) {
            active.anonymousDemand = true;
          }
        }
        return owner.olderRead;
      }
      const expectedSnapshotId =
        revisit?.snapshotId ?? owner.nextCursorSnapshotId ?? owner.observation.history?.snapshotId;
      const activeRead: ActiveOlderRead = {
        generation: readGeneration,
        requestKey,
        promise: Promise.resolve(),
        anonymousDemand: (!viewId || viewIntentEpoch === undefined) && !isDisjoint,
        disjointBackfill: isDisjoint,
        consumers:
          viewId && viewIntentEpoch !== undefined
            ? new Map([[viewId, viewIntentEpoch]])
            : new Map(),
      };
      const read = Promise.resolve().then(async () => {
        try {
          if (owner.viewGeneration !== readGeneration) throw new Error("History read cancelled");
          // 经过 retain/注册微任务后先核对是否仍有有效消费者或独立 disjoint 补齐需求。
          if (!hasActiveOlderReadDemand(demand, activeRead)) return;
          let page: HistoryPage;
          try {
            page = await readOwnPage(owner, cursor, expectedSnapshotId, revisit?.id);
          } catch (cause) {
            if (!hasActiveOlderReadDemand(demand, activeRead)) return;
            throw cause;
          }
          // 紧邻写入缓存前再次核对：若等待期间全部消费者均已 End/释放且无独立 disjoint 原因，
          // 跳过本次提交、保持 pages/cursor 不变且不触发失败提示。
          if (!hasActiveOlderReadDemand(demand, activeRead)) return;
          if (!cachePages(owner, [page], cursor))
            throw new Error("History pages pinned by other reading views");
        } finally {
          if (owner.olderRead === read) owner.olderRead = undefined;
          if (demand.activeRead === activeRead) demand.activeRead = undefined;
          if (windowCurrent(owner)) {
            ++historyVersion;
            publish();
          }
        }
      });
      activeRead.promise = read;
      owner.olderRead = read;
      demand.activeRead = activeRead;
      ++historyVersion;
      publish();
      return read;
    },
    async acquire(viewId, generation) {
      const owner = requireWindow(generation);
      getWindowDemand(owner).releasedViews.delete(viewId);
    },
    async release(viewId, generation) {
      const owner =
        [...windows.values()].find((value) => value.viewGeneration === generation) ??
        findWatched(generation);
      if (!owner) return;
      const demand = getWindowDemand(owner);
      demand.releasedViews.add(viewId);
      demand.viewEpochs.delete(viewId);
      owner.targets.delete(viewId);
      pruneStalePages(owner);
    },
    async retain(viewId, revision, anchor, generation, viewIntentEpoch) {
      const owner = requireWindow(generation);
      if (typeof viewIntentEpoch === "number") {
        const demand = getWindowDemand(owner);
        demand.releasedViews.delete(viewId);
        const latestEpoch = demand.viewEpochs.get(viewId);
        if (latestEpoch === undefined || viewIntentEpoch > latestEpoch) {
          demand.viewEpochs.set(viewId, viewIntentEpoch);
        }
      }
      retainTarget(owner, viewId, revision, anchor);
      pruneStalePages(owner);
    },
    async ensureAnchor(viewId, revision, anchor, generation, viewIntentEpoch) {
      const owner = requireWindow(generation);
      if (typeof viewIntentEpoch === "number") {
        const demand = getWindowDemand(owner);
        demand.releasedViews.delete(viewId);
        const latestEpoch = demand.viewEpochs.get(viewId);
        if (latestEpoch === undefined || viewIntentEpoch > latestEpoch) {
          demand.viewEpochs.set(viewId, viewIntentEpoch);
        }
      }
      const intent = retainTarget(owner, viewId, revision, anchor);
      if (!intent) return "cancelled";
      const subscription = owner.session.subscriptionId;
      const readGeneration = owner.viewGeneration;
      const current = () =>
        owner.viewGeneration === readGeneration &&
        windowCurrent(owner) &&
        owner.session.subscriptionId === subscription &&
        owner.targets.get(viewId) === intent;
      const matches = (entry: HistoryEntry) =>
        entry.sourceTurnId === anchor.turnId && entry.sourceItemId === anchor.itemId;
      try {
        const shown =
          owner.observation.thread.turns
            .find((turn) => turn.id === anchor.turnId)
            ?.items.find((item) => item.id === anchor.itemId) ??
          owner.pages.flatMap((page) => page.data).find(matches)?.item;
        if (shown)
          return shown.type === "historyDeferred" && !owner.items.has(shown.id)
            ? "limited"
            : "ready";
        const cursorSource = () =>
          owner.pageRecords.find((record) =>
            record.items.some(
              (item) => item.turnId === anchor.turnId && item.itemId === anchor.itemId,
            ),
          ) ??
          owner.pageRecords.find(
            (record) =>
              !record.items.length && !owner.pages.some((page) => page.pageId === record.id),
          );
        let source = cursorSource();
        let cursor = source?.cursor ?? owner.nextCursor;
        let expectedSnapshotId =
          source?.snapshotId ?? owner.nextCursorSnapshotId ?? owner.observation.history?.snapshotId;
        const scanned: HistoryPage[] = [];
        let bytes = 0;
        for (let reads = 0; cursor && reads < 32; ++reads) {
          const page = await readOwnPage(
            owner,
            cursor,
            expectedSnapshotId,
            !scanned.length ? source?.id : undefined,
          );
          if (!current()) return "cancelled";
          bytes += encodedBytes(page);
          if (bytes > 8 * 1024 * 1024) return "limited";
          scanned.push(page);
          const boundary =
            source?.afterItemId === undefined
              ? -1
              : page.data.findIndex((entry) => entry.sourceItemId === source?.afterItemId);
          const found = page.data.slice(boundary + 1).find(matches);
          if (found) {
            if (found.item.type === "historyDeferred") return "limited";
            return cachePages(owner, scanned, scanned[0]?.cursor) ? "ready" : "limited";
          }
          if (source?.afterItemId && (boundary >= 0 || page.complete)) {
            if (!cachePages(owner, scanned, scanned[0].cursor)) return "limited";
            if (!current()) return "cancelled";
            scanned.length = 0;
            source = cursorSource();
            cursor = source?.cursor ?? owner.nextCursor;
            expectedSnapshotId =
              source?.snapshotId ??
              owner.nextCursorSnapshotId ??
              owner.observation.history?.snapshotId;
          } else {
            cursor = page.nextCursor ?? undefined;
            if (page.complete) break;
          }
        }
        if (!cursor) {
          owner.stalePages = trimStalePages(
            owner,
            owner.stalePages
              .map((page) => ({ ...page, data: page.data.filter((entry) => !matches(entry)) }))
              .filter((page) => page.data.length),
          );
          ++historyVersion;
          publish();
        }
        return cursor ? "limited" : "missing";
      } catch {
        return current() ? "limited" : "cancelled";
      }
    },
    async loadItem(itemId, target) {
      const { watchedTarget, owner, watchedObservation, auxiliary } = resolveWatched(
        target,
        session,
        ids,
        threadTargets,
      );
      const reading = auxiliary ?? requireWindow();
      const olderEntry = [...reading.pages, ...reading.stalePages]
        .flatMap((page) => page.data)
        .find((entry) => entry.item.id === itemId);
      const observed = watchedObservation ?? observation;
      const liveTurn = observed?.thread.turns.find((turn) =>
        turn.items.some((value) => value.id === itemId),
      );
      const item = liveTurn?.items.find((value) => value.id === itemId) ?? olderEntry?.item;
      const sourceThreadId = liveTurn ? observed?.thread.id : olderEntry?.sourceThreadId;
      const sourceTurnId = liveTurn?.id ?? olderEntry?.sourceTurnId;
      if (
        !item ||
        item.type !== "historyDeferred" ||
        typeof item.cursor !== "string" ||
        typeof item.version !== "string" ||
        typeof item.totalBytes !== "number"
      )
        throw new Error("History item unavailable");
      if (item.totalBytes > 4 * 1024 * 1024) throw new Error("History item exceeds display budget");
      if (reading.loading.has(itemId)) throw new Error("History item is already loading");
      const reserved = reservedBytes(windows);
      if (reserved + item.totalBytes > 128 * 1024 * 1024)
        throw new Error("History items exceed display budget");
      const loading = reading.loading;
      loading.set(itemId, item.totalBytes);
      try {
        const initialVersion = item.version;
        let cursor: string | undefined = item.cursor,
          activeStartCursor = item.cursor,
          expectedVersion = item.version,
          expectedTotalBytes = item.totalBytes,
          restarted = false,
          restarts = 0,
          text = "",
          offset = 0;
        while (cursor) {
          let rawPage: unknown;
          try {
            rawPage = watchedTarget
              ? await client.history({ view: "own", cursor, maxBytes: 131072 }, watchedTarget)
              : await history({ view: "own", cursor, maxBytes: 131072 });
          } catch (cause) {
            const detail = cause as {
              code?: string;
              coreError?: { data?: { reason?: string; restartCursor?: string } };
            };
            const restartCursor = detail?.coreError?.data?.restartCursor;
            const isItemChanged =
              detail?.code === "HISTORY_ITEM_CHANGED" ||
              detail?.coreError?.data?.reason === "HISTORY_ITEM_CHANGED";
            if (
              isItemChanged &&
              typeof restartCursor === "string" &&
              restartCursor &&
              restarts < 2
            ) {
              // 目标条目版本变化时丢弃旧分片，改用 Core 给出的 restartCursor 从 offset 0 重读。
              cursor = restartCursor;
              activeStartCursor = restartCursor;
              restarted = true;
              restarts += 1;
              text = "";
              offset = 0;
              continue;
            }
            throw cause;
          }
          const page = readHistoryFragmentPage(rawPage);
          if (
            !windowCurrent(reading) ||
            reading.loading !== loading ||
            owner?.subscriptionId !== reading.session.subscriptionId
          )
            throw new Error("History read cancelled");
          for (const entry of page.data) {
            const fragment = entry.fragment;
            if (restarted && offset === 0) {
              if (fragment.totalBytes > 4 * 1024 * 1024)
                throw new Error("History item exceeds display budget");
              const currentReserved = reading.loading.get(itemId) ?? 0;
              if (
                reservedBytes(windows) - currentReserved + fragment.totalBytes >
                128 * 1024 * 1024
              )
                throw new Error("History items exceed display budget");
              reading.loading.set(itemId, fragment.totalBytes);
              expectedVersion = fragment.version;
              expectedTotalBytes = fragment.totalBytes;
              restarted = false;
            }
            if (
              entry.sourceThreadId !== sourceThreadId ||
              entry.sourceTurnId !== sourceTurnId ||
              entry.sourceItemId !== itemId ||
              fragment.offsetUtf8 !== offset ||
              fragment.version !== expectedVersion ||
              fragment.totalBytes !== expectedTotalBytes
            )
              throw new Error("History fragment identity changed");
            text += fragment.text;
            offset += new TextEncoder().encode(fragment.text).length;
            if (offset !== fragment.nextOffsetUtf8 || offset > fragment.totalBytes)
              throw new Error("Invalid history fragment length");
          }
          if (page.complete) {
            if (offset !== expectedTotalBytes) throw new Error("Incomplete history item");
            break;
          }
          if (!page.nextCursor || page.nextCursor === cursor)
            throw new Error("History fragment cursor did not advance");
          cursor = page.nextCursor;
        }
        const entry = readHistoryEntry(JSON.parse(text));
        if (
          entry.sourceThreadId !== sourceThreadId ||
          entry.sourceTurnId !== sourceTurnId ||
          entry.sourceItemId !== itemId ||
          entry.item.id !== itemId
        )
          throw new Error("History item identity changed");
        if (expectedVersion !== initialVersion) {
          // 仅替换原四元组与 initialVersion 完全一致的缓存占位，避免迟到的 V2 覆盖已到达的 V3 占位。
          for (const cachedPage of [...reading.pages, ...reading.stalePages]) {
            for (const cachedEntry of cachedPage.data) {
              if (
                cachedEntry.sourceThreadId === sourceThreadId &&
                cachedEntry.sourceTurnId === sourceTurnId &&
                cachedEntry.sourceItemId === itemId &&
                cachedEntry.item.id === itemId &&
                cachedEntry.item.type === "historyDeferred" &&
                cachedEntry.item.version === initialVersion
              ) {
                cachedEntry.item = {
                  ...cachedEntry.item,
                  version: expectedVersion,
                  totalBytes: expectedTotalBytes,
                  cursor: activeStartCursor,
                };
              }
            }
          }
        }
        ++historyVersion;
        reading.items.set(itemId, {
          entry: {
            ...entry,
            item: {
              ...entry.item,
              historySource: {
                threadId: entry.sourceThreadId,
                turnId: entry.sourceTurnId,
                itemId: entry.sourceItemId,
              },
            },
          },
          version: expectedVersion,
          bytes: expectedTotalBytes,
          ...(expectedVersion !== initialVersion ? { supersededVersion: initialVersion } : {}),
        });
        publish();
      } finally {
        loading.delete(itemId);
      }
    },
    async readInteractionDetail(target) {
      if (!client.writable("attention.read")) {
        throw new Error("当前连接无法读取审批详情");
      }
      const hostProjectId =
        hostTarget({ projectId: target.projectId, threadId: target.threadId })?.hostProjectId ??
        ids.get(target.projectId) ??
        target.projectId;
      return readAttentionDetail(client, hostProjectId, {
        threadId: target.threadId,
        turnId: target.turnId,
        interactionId: target.requestId,
      });
    },
  };
  client.subscribeReads(() => {
    try {
      publish(true);
    } catch {
      snapshot = {
        ...snapshot,
        connection: { state: "unavailable", message: "Host conversation read unavailable" },
      };
      frame.cancel();
      notify(snapshot);
    }
  });
  client.subscribe(() => {
    const status = client.snapshot();
    if (status.connection === "ready") markRendererStartup("host_client_ready");
    else publish();
  });
  let stopDesktop: (() => void) | undefined;
  if (desktop) {
    // 外壳只提供窗口、电源、菜单栏、生命周期和代理设置；项目、会话、任务与其余设置都从 Host 读。
    const accept = (value: Snapshot) => {
      desktopSnapshot = value;
      verifiedDesktopHost = value.verifiedDesktopHost;
      shellExtras = shellSnapshot(value);
      publish();
    };
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = desktop.onState((value) => {
      clearTimeout(timer);
      if (!disposed) accept(value);
    });
    // 首次快照只补空缺，任何推送（包括撤销验证）都优先于在途读取。
    const readInitial = (attempt: number) => {
      if (disposed || desktopSnapshot) return;
      void desktop
        .snapshot()
        .then(
          (value) => {
            if (!disposed && !desktopSnapshot) accept(value);
          },
          () => {
            if (!disposed && !desktopSnapshot && attempt < 3)
              timer = setTimeout(() => readInitial(attempt + 1), 250 * 2 ** attempt);
          },
        )
        .catch(() => {});
    };
    readInitial(0);
    stopDesktop = () => {
      disposed = true;
      clearTimeout(timer);
      unsubscribe();
    };
  }
  client.retry();
  const dispose = () => {
    stopDesktop?.();
    frame.cancel();
    clearTimeout(cacheTimer);
    clearTimeout(auxRefreshTimer);
    auxRefreshTimer = undefined;
    windows.clear();
    hostBots.dispose();
    disposeHostReadCache(client);
    options.browser?.connect();
    client.close();
  };
  if (typeof window !== "undefined")
    window.addEventListener("pagehide", (event) => {
      if (event.persisted) return;
      dispose();
    });
  // 审批和回答在 Host 明确不接管时可退回桌面原路径。停止只能通过 Host 派发。
  const HOST_DECLINED = new Set(["TASK_CONTROL_REQUIRED"]);
  function shouldActivatePersisted(name: string, params: Record<string, unknown>) {
    if (["send", "configure", "media", "fork", "editMessage", "steer", "continue"].includes(name))
      return true;
    if (name !== "side") return false;
    return (
      params.operation === undefined || ["create", "recover"].includes(String(params.operation))
    );
  }
  function executionProjectId(project: ReadProject, threadId?: string) {
    return threadId
      ? (threadTargets.get(`${project.id}:${threadId}`) ?? project.hostProjectId)
      : project.hostProjectId;
  }
  function hostTarget(params: Record<string, unknown>) {
    const projectId = params.projectId;
    const threadId = params.threadId;
    if (typeof projectId !== "string" || typeof threadId !== "string") return undefined;
    const project = snapshot.projects.find((value) => value.id === projectId) as
      | ReadProject
      | undefined;
    const hostProjectId = project ? executionProjectId(project, threadId) : undefined;
    return project && hostProjectId ? { project, hostProjectId, threadId } : undefined;
  }
  // 只合并同一连接、执行项目与代次的交互唤醒。显式恢复调度仍单独派发。
  const activations = new Map<string, Promise<unknown>>();
  function wakeProject(projectId: string) {
    const owner = client.snapshot();
    if (owner.connection !== "ready") throw backendUnavailable("原项目尚未就绪");
    const { hostId, hostGeneration, connectionId } = owner.identity;
    const shell = client.readsSnapshot().shell;
    const current = "value" in shell ? shell.value : shell.previous;
    const generation = current?.snapshot.projects.find(
      (p) => p.projectId === projectId,
    )?.serviceGeneration;
    const key = JSON.stringify([hostId, hostGeneration, connectionId, projectId, generation]);
    const existing = activations.get(key);
    if (existing) return existing;
    const flight = client
      .query("project.activate", projectId, {})
      .then(async (result) => {
        if (object(result) && result.projectId === projectId && result.state === "ready") {
          const current = client.snapshot();
          if (current.connection !== "ready" || current.identity.connectionId !== connectionId)
            throw backendUnavailable("原项目尚未就绪");
          await client.refreshShell();
        }
        return result;
      })
      .finally(() => activations.delete(key));
    activations.set(key, flight);
    return flight;
  }
  async function activateProject(
    projectId: string,
    intent: "connect" | "submit",
    resume?: { projectId: string; threadId?: string },
  ) {
    if (resume && (!librarySourceId || !client.writable("desktop.command")))
      throw backendUnavailable("工作台后台尚未就绪，请稍后再试");
    const activation = resume
      ? await client.workbench("desktop.command", {
          sourceId: librarySourceId ?? "",
          command: "connect",
          request: { ...resume, resumeScheduling: true },
        })
      : await wakeProject(projectId);
    if (!object(activation) || activation.projectId !== projectId)
      throw new Error("Invalid project activation response");
    if (activation.state !== "ready") {
      const causeCode =
        activation.state === "blocked" &&
        activation.reason !== "explicitlyStopped" &&
        object(activation.error) &&
        typeof activation.error.code === "string"
          ? activation.error.code
          : undefined;
      throw Object.assign(
        new Error(
          activation.state === "blocked"
            ? blockedActivationMessage(causeCode, intent)
            : intent === "submit"
              ? "项目启动尚未完成，消息尚未提交，草稿已保留。"
              : "项目仍在启动中，请稍后重试。",
        ),
        {
          code: activation.state === "pending" ? "ACTIVATION_PENDING" : "ACTIVATION_BLOCKED",
          causeCode,
          activationIntent: intent,
          activationState: activation.state,
          activationReason: activation.reason,
          activationId: activation.activationId,
        },
      );
    }
    return activation;
  }
  // 只比较用户选定的值。切代后 revision 可以不同，命令仍使用已重读的实时 revision。
  function sendChoices(value: unknown) {
    if (!object(value)) return;
    const model = object(value.model) ? value.model : undefined;
    const options = object(value.options) ? value.options : undefined;
    const parameters = object(value.parameters) ? value.parameters : undefined;
    return JSON.stringify([
      model?.providerId,
      model?.modelId,
      value.profile,
      value.selectedSkills,
      options?.permissionPreset,
      options?.permissionMode,
      options?.approvalTools,
      options?.preapprovedTools,
      options?.appendInstructions,
      Boolean(
        value.readOnly || (object(value.profile) && value.profile.readOnly) || options?.readOnly,
      ),
      parameters?.reasoningEffort,
      parameters?.serviceTier,
    ]);
  }
  // 侧聊跨 Core 唤醒保留自己的订阅身份。关闭后再打开同一线程也不能接管旧发送。
  function sideOwner(project: ReadProject, threadId: string) {
    const thread = project.state.watchedThreads[threadId];
    const conversation = thread?.conversation;
    if (conversation?.kind !== "side") return;
    const parent = object(conversation.origin) ? conversation.origin.sourceThreadId : undefined;
    const execution = executionProjectId(project, threadId);
    const target = { projectId: execution, threadId };
    const current = client.watchedLease(target);
    const check = () => {
      const owner = hostTarget({ projectId: project.id, threadId });
      const next = owner?.project.state.watchedThreads[threadId];
      if (
        !current() ||
        owner?.hostProjectId !== execution ||
        next?.id !== threadId ||
        next.conversation?.kind !== "side" ||
        !parent ||
        !object(next.conversation.origin) ||
        next.conversation.origin.sourceThreadId !== parent ||
        next.conversation.policy?.kind !== conversation.policy?.kind
      )
        throw Object.assign(new Error("Original conversation changed"), {
          code: "STALE_CONNECTION",
        });
    };
    return {
      check,
      async refresh() {
        check();
        await client.captureWatchedSession(target, () => {
          frame.flush();
          check();
          const watched = client.watchedSnapshot().get(`${execution}:${threadId}`);
          if (watched?.state !== "fresh" || watched.value.access?.kind === "persisted")
            throw backendUnavailable("原会话尚未就绪");
        });
      },
    };
  }
  const stagedSends = new Map<
    string,
    {
      check: (params: Record<string, unknown>) => void;
      dispatch: (config: unknown, thread: ReadProject["state"]["threads"][string]) => void;
      signal?: AbortSignal;
      side?: ReturnType<typeof sideOwner>;
      background?: boolean;
    }
  >();
  const writes: NonNullable<PlatformServices["writes"]> = {
    deferred(projectId, threadId) {
      const commands = client.deferredCommands();
      const target = hostTarget({ projectId, threadId });
      if (
        !commands ||
        !target ||
        target.project.workspaceAvailable === false ||
        threadTargets.get(projectId + ":" + threadId) !== target.hostProjectId
      )
        return;
      return {
        commands,
        projectId: target.project.hostProjectId,
        executionProjectId: target.hostProjectId,
      };
    },
    isPreparingSend: (requestId) => stagedSends.has(requestId),
    stageSend(projectId, threadId, requestId, dispatch, signal, isSide, origin) {
      const owner = client.snapshot();
      const target = hostTarget({ projectId, threadId });
      const side = isSide && target ? sideOwner(target.project, threadId) : undefined;
      const expected = sendChoices(
        isSide
          ? target?.project.state.watchedThreads[threadId]?.desktop?.configuration
          : (origin?.configuration ?? target?.project.configurations[threadId]),
      );
      const check = (params: Record<string, unknown>) => {
        signal?.throwIfAborted();
        const current = client.snapshot();
        const selected = client.readsSnapshot().sessionTarget;
        side?.check();
        if (
          !target ||
          (isSide && !side) ||
          params.projectId !== projectId ||
          params.threadId !== threadId ||
          owner.connection !== "ready" ||
          current.connection !== "ready" ||
          owner.identity.hostId !== current.identity.hostId ||
          owner.identity.hostGeneration !== current.identity.hostGeneration ||
          owner.identity.connectionId !== current.identity.connectionId ||
          hostTarget({ projectId, threadId })?.hostProjectId !== target.hostProjectId ||
          (!side &&
            !origin &&
            (selected?.projectId !== target.hostProjectId || selected.threadId !== threadId)) ||
          !client.writable(origin?.steer ? "session.control" : "session.send")
        )
          throw Object.assign(new Error("Original conversation changed"), {
            code: "STALE_CONNECTION",
          });
      };
      stagedSends.set(requestId, {
        check,
        signal,
        side,
        background: !!origin && !isSide,
        dispatch(config, thread) {
          if (
            origin &&
            (origin.projectId !== thread.executionProjectId ||
              origin.generation !== thread.executionCore.serviceGeneration)
          )
            throw Object.assign(new Error("Original conversation changed"), {
              code: "STALE_CONNECTION",
            });
          signal?.throwIfAborted();
          if (expected && expected !== sendChoices(config))
            throw Object.assign(new Error("Conversation configuration changed"), {
              code: "RESYNC_REQUIRED",
            });
          dispatch(userMessageIds(thread.turns));
          stagedSends.delete(requestId);
        },
      });
      return () => stagedSends.delete(requestId);
    },
    async route(name, params) {
      frame.flush();
      if (name === "open") {
        const target = hostTarget(params);
        if (!target) throw new Error("Conversation unavailable");
        const selected = client.readsSnapshot().session;
        if (
          selected.state === "fresh" &&
          selected.value.projectId === target.hostProjectId &&
          selected.value.threadId === target.threadId &&
          target.project.state.threads[target.threadId]
        )
          return { routed: true, snapshot };
        const value = await client.captureWatchedSession(
          { projectId: target.hostProjectId, threadId: target.threadId },
          () => {
            const current = hostTarget(params);
            if (
              current?.hostProjectId !== target.hostProjectId ||
              !current.project.state.threads[target.threadId]
            )
              throw new Error("Conversation owner changed");
            return snapshot;
          },
        );
        return { routed: true, snapshot: value };
      }
      if (name === "list") {
        const original = client.snapshot();
        if (original.connection !== "ready") throw new Error("Project list unavailable");
        await client.refreshShell();
        if (client.snapshot() !== original || client.readsSnapshot().shell.state !== "fresh")
          throw new Error("Project list unavailable");
        return { routed: true, snapshot };
      }
      const staged =
        (name === "send" || name === "steer") && typeof params.requestId === "string"
          ? stagedSends.get(params.requestId)
          : undefined;
      const original = client.snapshot();
      if (staged) {
        staged.check(params);
        const target = hostTarget(params);
        if (!target) throw backendUnavailable("原项目尚未就绪");
        if (
          !staged.side &&
          !target.project.state.threads[target.threadId] &&
          opening?.projectId === target.hostProjectId &&
          opening.threadId === target.threadId
        ) {
          try {
            await opening.promise;
          } catch (error) {
            staged.signal?.throwIfAborted();
            if (
              !object(error) ||
              !["PERSISTED_HISTORY_UNAVAILABLE", "RESOURCE_BUSY", "CORE_UNAVAILABLE"].includes(
                String(error.code),
              )
            )
              throw error;
          }
          frame.flush();
          staged.check(params);
        }
      }
      if (original.connection !== "ready") return undefined;
      if (
        name === "projectless" &&
        (params.operation === "prepare" || params.operation === "scratch")
      ) {
        const prepared = await command(name, params as CommandParams<"projectless">);
        if (!prepared.ok) throw Object.assign(new Error(prepared.error.message), prepared.error); // raw-error-ok: 传输层解码，不上屏
        if (!isCatalogResponse(name, params, prepared.value) || !("projectId" in prepared.value)) {
          throw commandResponseError(name, params, new Error("Invalid prepared project"));
        }
        const { projectId } = prepared.value;
        // 预热失败不得掩盖已受理的 prepare/scratch 结果，也不得跨连接误激活。
        try {
          await client.refreshShell();
          const current = client.snapshot();
          const owner = snapshot.projects.find((value) => value.id === projectId) as
            | ReadProject
            | undefined;
          if (
            owner &&
            !owner.state?.connected &&
            current.connection === "ready" &&
            current.identity.connectionId === original.identity.connectionId
          ) {
            await activateProject(owner.hostProjectId, "connect");
          }
        } catch {}
        return { routed: true, value: prepared.value };
      }
      let project = snapshot.projects.find((value) => value.id === params.projectId) as
        | ReadProject
        | undefined;
      if (
        !project &&
        (name === "create" || name === "connect") &&
        typeof params.projectId === "string"
      ) {
        await client.refreshShell().catch(() => {});
        project = snapshot.projects.find((value) => value.id === params.projectId) as
          | ReadProject
          | undefined;
      }
      if (name === "connect") {
        const currentOwner = client.snapshot();
        if (
          !project ||
          currentOwner.connection !== "ready" ||
          currentOwner.identity.connectionId !== original.identity.connectionId
        )
          throw backendUnavailable("原项目尚未就绪");
        const activationProjectId = executionProjectId(
          project,
          typeof params.threadId === "string" ? params.threadId : undefined,
        );
        const beforeShellState = client.readsSnapshot().shell;
        const beforeShell =
          "value" in beforeShellState ? beforeShellState.value : beforeShellState.previous;
        const beforeTarget = beforeShell?.snapshot.projects.find(
          (value) => value.projectId === activationProjectId,
        );
        const previousGeneration =
          beforeTarget !== undefined
            ? beforeTarget.serviceGeneration
            : (project.core?.serviceGeneration ?? undefined);
        let activation: Awaited<ReturnType<typeof activateProject>>;
        try {
          activation = await activateProject(
            activationProjectId,
            "connect",
            params.resumeScheduling === true
              ? {
                  projectId: project.id,
                  ...(typeof params.threadId === "string" ? { threadId: params.threadId } : {}),
                }
              : undefined,
          );
        } catch (cause) {
          const failure = cause as { code?: string; activationReason?: string };
          // 跨重启首次恢复接管旧代际时，Host 会保持调度暂停并返回 explicitlyStopped；
          // 仅当本次刷新 Shell 成功且确认出现新就绪代际、仍处于调度暂停时视为本次连接已结算。
          if (
            failure?.code === "ACTIVATION_BLOCKED" &&
            failure?.activationReason === "explicitlyStopped"
          ) {
            let refreshedShell = false;
            try {
              await client.refreshShell();
              refreshedShell = true;
            } catch {}
            const current = client.snapshot();
            const shell = client.readsSnapshot().shell;
            const refreshed =
              refreshedShell && shell.state === "fresh"
                ? shell.value.snapshot.projects.find(
                    (value) => value.projectId === activationProjectId,
                  )
                : undefined;
            if (
              current.connection === "ready" &&
              current.identity.connectionId === original.identity.connectionId &&
              refreshed?.state === "ready" &&
              typeof refreshed.serviceGeneration === "string" &&
              refreshed.serviceGeneration &&
              refreshed.scheduleActivationSuppressed === true &&
              refreshed.serviceGeneration !== previousGeneration
            )
              return { routed: true };
          }
          throw cause;
        }
        if (params.resumeScheduling === true) await client.refreshShell();
        const current = client.snapshot();
        const shell = client.readsSnapshot().shell;
        if (
          current.connection !== "ready" ||
          current.identity.connectionId !== original.identity.connectionId ||
          typeof activation.serviceGeneration !== "string" ||
          !activation.serviceGeneration ||
          shell.state !== "fresh" ||
          shell.value.snapshot.projects.find((value) => value.projectId === activationProjectId)
            ?.serviceGeneration !== activation.serviceGeneration
        )
          throw Object.assign(new Error("Original project activation changed"), {
            code: "RESYNC_REQUIRED",
          });
        return { routed: true };
      }
      if (project && name === "create" && client.writable("session.create")) {
        if (!project.state?.connected) {
          const original = client.snapshot();
          if (original.connection !== "ready") throw new Error("Host unavailable");
          const activation = await activateProject(project.hostProjectId, "connect");
          const current = client.snapshot();
          const shell = client.readsSnapshot().shell;
          if (
            current.connection !== "ready" ||
            current.identity.connectionId !== original.identity.connectionId ||
            shell.state !== "fresh" ||
            shell.value.snapshot.projects.find((value) => value.projectId === project.hostProjectId)
              ?.serviceGeneration !== activation.serviceGeneration
          )
            throw Object.assign(new Error("Original project activation changed"), {
              code: "RESYNC_REQUIRED",
            });
        }
        const owner = client.snapshot();
        if (owner.connection !== "ready") throw new Error("Host unavailable");
        const { projectId: _projectId, ...input } = params;
        const commandId =
          typeof params.requestId === "string" ? params.requestId : crypto.randomUUID();
        const hasFirstMessage = input.firstMessage !== undefined;
        const result = commands.admitTracked(
          owner.identity.hostId,
          project.hostProjectId,
          await client.command(
            "session.create",
            project.hostProjectId,
            jsonObject(input),
            commandId,
          ),
          {
            method: "areal/thread/start",
            requestId: commandId,
            target: { kind: "project" },
          },
          owner.identity.connectionId,
        );
        const receipt =
          object(result.receipt) && object(result.receipt.result)
            ? result.receipt.result
            : undefined;
        const turnId =
          typeof result.turnId === "string" && result.turnId
            ? result.turnId
            : typeof receipt?.turnId === "string" && receipt.turnId
              ? receipt.turnId
              : object(result.receipt) &&
                  typeof result.receipt.turnId === "string" &&
                  result.receipt.turnId
                ? result.receipt.turnId
                : undefined;
        const queueItemId =
          typeof result.queueItemId === "string" && result.queueItemId
            ? result.queueItemId
            : typeof receipt?.queueItemId === "string" && receipt.queueItemId
              ? receipt.queueItemId
              : object(result.receipt) &&
                  typeof result.receipt.queueItemId === "string" &&
                  result.receipt.queueItemId
                ? result.receipt.queueItemId
                : undefined;
        const configRevision =
          typeof result.configRevision === "number"
            ? result.configRevision
            : typeof receipt?.configRevision === "number"
              ? receipt.configRevision
              : object(result.receipt) && typeof result.receipt.configRevision === "number"
                ? result.receipt.configRevision
                : undefined;
        // 缺少 threadId，或 1-RTT 建会附带首条消息却缺少权威 turnId/queueItemId 时均按 UNKNOWN 收口，绝不降级重发。
        if (typeof result.threadId !== "string" || (hasFirstMessage && !turnId && !queueItemId))
          throw Object.assign(new Error("创建结果尚未确认，草稿已保留。"), {
            requestId: commandId,
            submissionUnknown: true,
          });
        const execution =
          typeof receipt?.executionProjectId === "string"
            ? receipt.executionProjectId
            : project.hostProjectId;
        creationTargets.set(`${project.id}:${result.threadId}`, execution);
        threadTargets.set(`${project.id}:${result.threadId}`, execution);
        const refresh = client.refreshShell().catch(() => {
          // 目录读取失败不改变已确认的原创建结果。
        });
        // 新工作树要先获得执行项目的代际；源目录已就绪，首条消息可以继续提交。
        if (execution !== project.hostProjectId) await refresh;
        return {
          routed: true,
          value: {
            threadId: result.threadId,
            requestId: result.nativeRequestId ?? commandId,
            ...(hasFirstMessage
              ? {
                  commandId,
                  ...(typeof result.operationId === "string" && result.operationId
                    ? { operationId: result.operationId }
                    : {}),
                  ...(turnId ? { turnId } : {}),
                  ...(queueItemId ? { queueItemId } : {}),
                  ...(configRevision !== undefined ? { configRevision } : {}),
                }
              : configRevision !== undefined
                ? { configRevision }
                : {}),
          },
        };
      }
      if (
        project &&
        name === "send" &&
        typeof params.creationCommandId === "string" &&
        params.creationCommandId &&
        client.writable("session.send")
      ) {
        const owner = client.snapshot();
        if (owner.connection !== "ready") throw new Error("Host unavailable");
        if (!project.state?.connected) {
          await activateProject(project.hostProjectId, "connect");
        }
        const input = jsonObject({
          creationCommandId: params.creationCommandId,
          text: params.text ?? "",
          ...(params.attachments !== undefined ? { attachments: params.attachments } : {}),
          ...(params.conversationQuotes !== undefined
            ? { conversationQuotes: params.conversationQuotes }
            : {}),
          ...(params.mcpContent !== undefined ? { mcpContent: params.mcpContent } : {}),
          ...(params.contextParts !== undefined ? { contextParts: params.contextParts } : {}),
          ...(params.command !== undefined ? { command: params.command } : {}),
        });
        const commandId =
          typeof params.requestId === "string" ? params.requestId : crypto.randomUUID();
        const command = await client.command(
          "session.send",
          project.hostProjectId,
          input,
          commandId,
        );
        const boundThreadId =
          "threadId" in command && typeof command.threadId === "string"
            ? command.threadId
            : undefined;
        const result = commands.admitTracked(
          owner.identity.hostId,
          project.hostProjectId,
          command,
          {
            method: "turn/start",
            requestId: commandId,
            target: boundThreadId
              ? { kind: "thread", threadId: boundThreadId }
              : { kind: "project" },
          },
        );
        const queueItemId =
          typeof result.queueItemId === "string"
            ? result.queueItemId
            : object(result.receipt) && typeof result.receipt.queueItemId === "string"
              ? result.receipt.queueItemId
              : undefined;
        return {
          routed: true,
          value: {
            ...(typeof result.threadId === "string" ? { threadId: result.threadId } : {}),
            ...(typeof result.turnId === "string"
              ? { turnId: result.turnId }
              : {
                  queued: true,
                  ...(queueItemId ? { queueItemId } : {}),
                }),
            commandId,
            ...(typeof result.operationId === "string" ? { operationId: result.operationId } : {}),
          },
        };
      }
      if (
        project &&
        name === "reconcile" &&
        typeof params.requestId === "string" &&
        params.executionProjectId === undefined &&
        client.writable("command.read")
      ) {
        const fallbackOwner =
          session && threadTargets.get(`${project.id}:${session.threadId}`) === session.projectId
            ? session.projectId
            : project.hostProjectId;
        return {
          routed: true,
          value: await commands.reconcile(
            project,
            params.requestId,
            fallbackOwner,
            client.deferredCommands() ? project.hostProjectId : undefined,
          ),
        };
      }
      const persistedThreadId =
        typeof params.threadId === "string"
          ? params.threadId
          : typeof params.sourceThreadId === "string"
            ? params.sourceThreadId
            : undefined;
      const side = staged
        ? staged.side
        : project && persistedThreadId && shouldActivatePersisted(name, params)
          ? sideOwner(project, persistedThreadId)
          : undefined;
      // 冷读失败时工作树仍由目录中的执行项目管理，不能借用已连接的逻辑父项目。
      const execution =
        project && persistedThreadId
          ? ((side ? project.state.watchedThreads : project.state.threads)[persistedThreadId] ??
            project.summaries.find((item) => item.id === persistedThreadId))
          : undefined;
      if (
        project &&
        persistedThreadId !== undefined &&
        ((execution && "persistedHistory" in execution && execution.persistedHistory === true) ||
          (!(execution?.executionConnected ?? project.state.connected) &&
            ["stopped", "stopping", "starting"].includes(
              execution?.executionHostState ?? project.state.hostState ?? "",
            ))) &&
        shouldActivatePersisted(name, params)
      ) {
        const activationProjectId = executionProjectId(project, persistedThreadId);
        const connection = client.snapshot();
        const requireOriginal = () => {
          if (staged) return staged.check(params);
          if (side) return side.check();
          const selected = client.readsSnapshot().sessionTarget;
          const current = client.snapshot();
          if (
            connection.connection !== "ready" ||
            current.connection !== "ready" ||
            current.identity.connectionId !== connection.identity.connectionId ||
            executionProjectId(project, persistedThreadId) !== activationProjectId ||
            selected?.projectId !== activationProjectId ||
            selected?.threadId !== persistedThreadId
          )
            throw Object.assign(new Error("会话已切换，输入已保留。"), {
              code: "STALE_CONNECTION",
            });
        };
        // 历史读取不等原生连接；恢复执行前须让 Main 完成工具 owner 握手。
        if (desktop) {
          await new Promise<void>((resolve, reject) => {
            let unsubscribe = () => {};
            let finished = false;
            const finish = (error?: unknown) => {
              if (finished) return;
              finished = true;
              clearTimeout(timer);
              unsubscribe();
              if (error) reject(error);
              else resolve();
            };
            const timer = setTimeout(
              () =>
                finish(
                  Object.assign(new Error("桌面工具连接尚未就绪，输入已保留。"), {
                    code: "DESKTOP_UNAVAILABLE",
                  }),
                ),
              15_000,
            );
            const check = (value: Snapshot) => {
              if (finished) return;
              try {
                requireOriginal();
                if (
                  value.connection?.state === "ready" &&
                  connection.connection === "ready" &&
                  value.verifiedDesktopHost?.hostId === connection.identity.hostId &&
                  value.verifiedDesktopHost?.generation === connection.identity.hostGeneration
                )
                  finish();
                else if (value.connection?.state === "unavailable")
                  finish(
                    Object.assign(new Error("桌面工具连接不可用，输入已保留。"), {
                      code: "DESKTOP_UNAVAILABLE",
                    }),
                  );
              } catch (error) {
                finish(error);
              }
            };
            unsubscribe = desktop.onState(check);
            void desktop.snapshot().then(check, finish);
          });
          requireOriginal();
        }
        requireOriginal();
        const activation = await activateProject(activationProjectId, "submit").catch((error) => {
          staged?.signal?.throwIfAborted();
          throw error;
        });
        requireOriginal();
        const refreshedShell = client.readsSnapshot().shell;
        if (
          refreshedShell.state !== "fresh" ||
          refreshedShell.value.snapshot.projects.find(
            (value) => value.projectId === activationProjectId,
          )?.serviceGeneration !== activation.serviceGeneration
        )
          throw Object.assign(new Error("Original project activation changed"), {
            code: "RESYNC_REQUIRED",
          });
        if (side) await side.refresh();
        else await reads.selectSession({ projectId: project.id, threadId: persistedThreadId });
        requireOriginal();
      }
      const target = hostTarget(params);
      if (staged && !target) throw backendUnavailable("原项目尚未就绪");
      if (!target) return undefined;
      try {
        if (name === "media" && params.operation === "read" && typeof params.uri === "string") {
          return {
            routed: true,
            value: await client.attachment(target.hostProjectId, target.threadId, params.uri),
          };
        }
        if (
          name === "media" &&
          params.operation === "upload" &&
          client.writable("attachment.upload") &&
          params.bytes instanceof Uint8Array &&
          typeof params.mime === "string"
        ) {
          return {
            routed: true,
            value: await client.upload(
              target.hostProjectId,
              target.threadId,
              params.bytes,
              params.mime,
            ),
          };
        }
        if (
          (name === "send" && client.writable("session.send")) ||
          (name === "steer" && client.writable("session.control"))
        ) {
          let thread: ReadProject["state"]["threads"][string] | undefined = (
            side ? target.project.state.watchedThreads : target.project.state.threads
          )[target.threadId];
          const missingConfiguration = (candidate: typeof thread) => {
            const cfg = candidate?.desktop?.configuration;
            return !candidate || !object(cfg) || !Number.isSafeInteger(cfg.revision);
          };
          // 保留中的 staleHistory / persistedHistory 正文或尚未加载配置的占位线程不能提供给 send/steer 当作当前配置 revision；
          // 必须先重读当前执行代际的新鲜基线。
          if (
            missingConfiguration(thread) ||
            thread?.staleHistory === true ||
            thread?.persistedHistory === true
          ) {
            if (staged?.background) {
              // 已提交的输入固定到原执行项目。离开该会话后用独立观察读取，不能抢回当前选区。
              thread = await client.captureWatchedSession(
                { projectId: target.hostProjectId, threadId: target.threadId },
                () => {
                  frame.flush();
                  staged.check(params);
                  const watched = client
                    .watchedSnapshot()
                    .get(`${target.hostProjectId}:${target.threadId}`);
                  if (watched?.state !== "fresh" || watched.value.access?.kind === "persisted")
                    throw backendUnavailable("原会话尚未就绪");
                  return hostTarget(params)?.project.state.watchedThreads[target.threadId];
                },
              );
            } else {
              if (side) await side.refresh();
              else
                await reads.selectSession({
                  projectId: target.project.id,
                  threadId: target.threadId,
                });
              frame.flush();
              const refreshed = hostTarget(params)?.project.state;
              thread = (side ? refreshed?.watchedThreads : refreshed?.threads)?.[target.threadId];
            }
          }
          if (thread?.staleHistory === true || thread?.persistedHistory === true) {
            throw new Error("会话尚未同步到当前执行状态，请稍后重试。");
          }
          const config = thread?.desktop?.configuration;
          if (!thread || !object(config) || !Number.isSafeInteger(config.revision))
            throw new Error("会话配置尚未加载，请刷新后再提交。");
          const input = jsonObject({
            text: params.text ?? "",
            ...(params.attachments !== undefined ? { attachments: params.attachments } : {}),
            ...(params.conversationQuotes !== undefined
              ? { conversationQuotes: params.conversationQuotes }
              : {}),
            ...(params.mcpContent !== undefined ? { mcpContent: params.mcpContent } : {}),
            ...(params.contextParts !== undefined ? { contextParts: params.contextParts } : {}),
            ...(name === "send" && params.command !== undefined ? { command: params.command } : {}),
          });
          const commandId =
            typeof params.requestId === "string" ? params.requestId : crypto.randomUUID();
          const owner = client.snapshot();
          if (owner.connection !== "ready") throw new Error("Host unavailable");
          if (staged) {
            staged.check(params);
            if (thread.desktop?.archived || thread.source === "nativeTaskAgent")
              throw backendUnavailable("原会话只读");
          }
          const timeZone = taskDraftTimeZone(config);
          if (name === "send" && timeZone) {
            if (params.command !== undefined) throw new Error("定时任务配置草稿不支持插件命令");
            if (!client.writable("desktop.command")) throw new Error("Host unavailable");
            const operation = {
              method: "turn/start",
              requestId: commandId,
              target: { kind: "thread", threadId: target.threadId },
            } as const;
            let result;
            staged?.dispatch(config, thread);
            try {
              result = await client.workbench("desktop.command", {
                command: "manage",
                request: {
                  ...input,
                  operation: "taskDraftSend",
                  projectId: target.project.id,
                  threadId: target.threadId,
                  timeZone,
                  requestId: commandId,
                },
              });
            } catch (error) {
              if (!outcomeUnknown(error)) throw error;
              return {
                routed: true,
                value: admitted(
                  { admissionState: "unknown", commandId, transportError: "" },
                  operation,
                ),
              };
            }
            if (
              !object(result) ||
              result.threadId !== target.threadId ||
              typeof result.turnId !== "string"
            )
              return {
                routed: true,
                value: admitted(
                  { admissionState: "unknown", commandId, transportError: "" },
                  operation,
                ),
              };
            return { routed: true, value: result };
          }
          staged?.dispatch(config, thread);
          // 普通发送由 Host 在准入时决定是否排队，插件命令不接受轮次约束。
          const send = (revision: number) =>
            client.command(
              "session.send",
              target.hostProjectId,
              {
                threadId: target.threadId,
                expectedConfigRevision: revision,
                ...input,
              },
              commandId,
            );
          const original = client.readsSnapshot().sessionTarget;
          const command =
            name === "send"
              ? await send(Number(config.revision)).catch(async (error: unknown) => {
                  // 仅重试写入日志之前明确拒绝的配置冲突。未知、已记账、换代或实际选项变化都不得重放。
                  if (
                    !object(error) ||
                    error.code !== "TARGET_CHANGED" ||
                    outcomeUnknown(error) ||
                    side ||
                    !original
                  )
                    throw error;
                  const stillSelected = () => {
                    const selected = client.readsSnapshot().sessionTarget;
                    return (
                      client.snapshot() === owner &&
                      selected?.projectId === target.hostProjectId &&
                      selected.threadId === target.threadId &&
                      selected.serviceGeneration === original.serviceGeneration &&
                      hostTarget(params)?.hostProjectId === target.hostProjectId
                    );
                  };
                  if (!stillSelected()) throw error;
                  await client.selectSession({
                    projectId: target.hostProjectId,
                    threadId: target.threadId,
                    reconnect: true,
                  });
                  frame.flush();
                  if (!stillSelected() || client.readsSnapshot().session.state !== "fresh")
                    throw error;
                  staged?.check(params);
                  const current = hostTarget(params)?.project.state.threads[target.threadId];
                  const latest = current?.desktop?.configuration;
                  if (
                    !current ||
                    current.staleHistory ||
                    current.persistedHistory ||
                    current.desktop?.archived ||
                    !object(latest) ||
                    !Number.isSafeInteger(latest.revision) ||
                    Number(latest.revision) <= Number(config.revision) ||
                    sendChoices(latest) !== sendChoices(config)
                  )
                    throw error;
                  return send(Number(latest.revision));
                })
              : await client.command(
                  "session.control",
                  target.hostProjectId,
                  {
                    threadId: target.threadId,
                    operation: "steer",
                    expectedRevision: Number(config.revision),
                    values: {
                      ...input,
                      ...(params.expectedTurnId ? { expectedTurnId: params.expectedTurnId } : {}),
                    },
                  },
                  commandId,
                );
          const result = commands.admitTracked(
            owner.identity.hostId,
            target.hostProjectId,
            command,
            {
              method: name === "send" ? "turn/start" : "turn/steer",
              requestId: commandId,
              target: { kind: "thread", threadId: target.threadId },
            },
          );
          const queueItemId =
            typeof result.queueItemId === "string"
              ? result.queueItemId
              : object(result.receipt) && typeof result.receipt.queueItemId === "string"
                ? result.receipt.queueItemId
                : undefined;
          const isQueued =
            result.queued === true ||
            (object(result.receipt) && result.receipt.queued === true) ||
            (name === "send" && typeof result.turnId !== "string") ||
            Boolean(queueItemId);
          if (name === "steer") {
            const turnId =
              typeof result.turnId === "string"
                ? result.turnId
                : object(result.receipt) && typeof result.receipt.turnId === "string"
                  ? result.receipt.turnId
                  : undefined;
            if (!isQueued && !turnId) return { routed: true };
            return {
              routed: true,
              value: {
                threadId: target.threadId,
                ...(typeof result.operationId === "string"
                  ? { operationId: result.operationId }
                  : {}),
                ...(turnId && !isQueued ? { turnId } : {}),
                ...(!isQueued &&
                object(result.receipt) &&
                typeof result.receipt.messageId === "string"
                  ? { messageId: result.receipt.messageId }
                  : {}),
                ...(isQueued ? { queued: true, ...(queueItemId ? { queueItemId } : {}) } : {}),
              },
            };
          }
          return {
            routed: true,
            value: {
              threadId: target.threadId,
              ...(typeof result.operationId === "string"
                ? { operationId: result.operationId }
                : {}),
              ...(typeof result.turnId === "string" && !isQueued ? { turnId: result.turnId } : {}),
              ...(isQueued ? { queued: true, ...(queueItemId ? { queueItemId } : {}) } : {}),
            },
          };
        }
        if (name === "stop" && client.writable("turn.stop") && typeof params.turnId === "string") {
          const commandId =
            typeof params.requestId === "string" ? params.requestId : crypto.randomUUID();
          const owner = client.snapshot();
          if (owner.connection !== "ready") return undefined;
          const result = await client.command(
            "turn.stop",
            target.hostProjectId,
            { threadId: target.threadId, expectedTurnId: params.turnId },
            commandId,
          );
          commands.admitTracked(owner.identity.hostId, target.hostProjectId, result, {
            method: "turn/interrupt",
            requestId: commandId,
            target: { kind: "thread", threadId: target.threadId },
          });
          return { routed: true };
        }
        if (
          name === "respond" &&
          client.writable("interaction.respond") &&
          client.writable("attention.read") &&
          typeof params.requestId === "string"
        ) {
          const interactions = target.project.state.interactions[target.threadId] as
            | { data?: Array<Record<string, unknown>> }
            | undefined;
          const item = interactions?.data?.find(
            (entry) => entry.requestId === params.requestId && entry.status === "pending",
          );
          if (typeof item?.turnId !== "string") return undefined;
          const ids = {
            threadId: target.threadId,
            turnId: item.turnId,
            interactionId: params.requestId,
          };
          const reviewedToken =
            typeof params.reviewToken === "string" && params.reviewToken
              ? params.reviewToken
              : undefined;
          const reviewedDigest =
            typeof params.argumentsDigest === "string"
              ? params.argumentsDigest
              : item.argumentsDigest;
          const answer =
            params.decision === "deny"
              ? { decision: "deny", argumentsDigest: item.argumentsDigest }
              : reviewedToken
                ? params.answers
                  ? { answers: params.answers, reviewToken: reviewedToken }
                  : {
                      decision: params.decision,
                      argumentsDigest: reviewedDigest,
                      reviewToken: reviewedToken,
                    }
                : await reviewToken(client, target.hostProjectId, ids).then((review) =>
                    params.answers
                      ? { answers: params.answers, reviewToken: review.reviewToken }
                      : {
                          decision: params.decision,
                          argumentsDigest: review.argumentsDigest,
                          reviewToken: review.reviewToken,
                        },
                  );
          settled(
            await client.command("interaction.respond", target.hostProjectId, {
              ...ids,
              ...answer,
            } as Parameters<typeof client.command>[2]),
          );
          return { routed: true };
        }
      } catch (error) {
        if (
          error !== null &&
          typeof error === "object" &&
          !staged &&
          name !== "stop" &&
          !(name === "send" && params.command !== undefined) &&
          HOST_DECLINED.has(String((error as { code?: unknown }).code))
        )
          return undefined;
        throw error;
      }
      return undefined;
    },
  };
  const workbench = createWorkbenchRoutes(
    client,
    desktop,
    options.events,
    globalThis.document,
    () => librarySourceId,
    options.scopedSurface,
  );
  const unavailable = () => Promise.reject(new Error("此功能需要桌面应用"));
  const hostCommand = hostDesktopCommand(
    client,
    hostCommandError,
    (next) => {
      snapshot = next as unknown as Snapshot;
      publish();
    },
    () => librarySourceId,
    options.scopedSurface,
  );
  const openExternal = desktop?.openExternal ?? openInBrowser;
  const command = desktopWindowCommand(
    client,
    desktop,
    hostCommand,
    () => librarySourceId,
    commands.closedSide,
  ) as PlatformServices["command"];
  const nativeFileOpen = desktop?.fileOpen;
  let selectedThemeId = "system";
  const resolveBrowserTheme = (id = selectedThemeId) => {
    const prefersDark = matchMedia("(prefers-color-scheme: dark)").matches;
    const dark = id === "data-dense" ? true : id === "soft-glass" ? false : prefersDark;
    return {
      dark,
      id: id === "system" ? (dark ? "data-dense" : "soft-glass") : id,
    };
  };
  const schedules: NonNullable<PlatformServices["schedules"]> = {
    call: async (method, params) => (await client.workbench("schedules." + method, params)) as Data,
    listen: (listener) => client.onSchedules(listener),
  };
  const result: PlatformServices = {
    ...(desktop ?? {
      theme: async (id) => {
        selectedThemeId = id || "system";
        return resolveBrowserTheme(selectedThemeId);
      },
      onTheme: (listener) => {
        const media = matchMedia("(prefers-color-scheme: dark)");
        const handleChange = () => {
          if (selectedThemeId === "system") listener(resolveBrowserTheme("system"));
        };
        media.addEventListener?.("change", handleChange);
        return () => media.removeEventListener?.("change", handleChange);
      },
    }),
    preview: unavailable,
    browserRuntime:
      options.browser || !desktopProvider
        ? undefined
        : async (projectId, threadId, input) => {
            const target = resolveRuntime(projectId, threadId);
            if (!target) throw Error("RESYNC_REQUIRED");
            const result = await runtime.request(
              { projectId: target.projectId, serviceGeneration: target.serviceGeneration },
              input,
            );
            const current = resolveRuntime(projectId, threadId);
            if (
              current?.projectId !== target.projectId ||
              current.serviceGeneration !== target.serviceGeneration
            )
              throw Error("RESYNC_REQUIRED");
            return result;
          },
    ...desktopProvider?.services,
    ...(options.browser
      ? {
          ...candidatePreview(options.browser),
          browserProfile: async (params: Data) => profile.data(options.browser!, params),
        }
      : {}),
    chooseProject: (pick) =>
      chooseHostProject(client, desktop?.pickProjectDirectory ?? pick, librarySourceId),
    ...(nativeFileOpen && {
      async fileOpen(request) {
        if (request.operation === "openHtml") {
          const { projectId, threadId, path } = request;
          const project = snapshot.projects.find((p) => p.id === projectId);
          const root = project?.root;
          if (!desktopProvider || !root) throw Error("Browser owner unavailable");
          const prefix = root.endsWith("/") ? root : root + "/";
          const relativePath = path.startsWith(prefix) ? path.slice(prefix.length) : path;
          await desktopProvider.openHtml(projectId, threadId, relativePath);
          return {};
        }
        if (request.operation !== "setDefault") return nativeFileOpen(request);
        const catalog = await nativeFileOpen({ operation: "targets" });
        if (!isFileOpenTargets(catalog)) throw new Error("所选打开应用不可用，请重新选择");
        const target = catalog.targets.find(({ id }) => id === request.target);
        if (!target) throw new Error("所选打开应用不可用，请重新选择");
        await workbench.call("library", {
          operation: "settings",
          key: "fileOpenTarget",
          value: request.target,
        });
        return { ...catalog, preferred: target.id, preferredLabel: target.label };
      },
    }),
    command,
    openExternal,
    ...(options.scopedSurface === "settings"
      ? {
          scopedSettingsRead: (method) => client.scopedSettingsRead(method) as Promise<Data>,
        }
      : {}),
    get capabilities() {
      if (desktop !== undefined) return hostPlatformCapabilities(client, desktop, librarySourceId);
      if (client.snapshot().connection === "ready") {
        // 连接就绪时按 Host 权威授权刷新能力；临时断线重连期间保留上次已授权能力，
        // 避免网页工作台瞬时退回只读并卸载输入框/排队编辑态（写操作仍受连接状态拦截）。
        lastReadyCapabilities = hostPlatformCapabilities(
          client,
          desktop,
          librarySourceId,
          options.scopedSurface,
        );
        return lastReadyCapabilities;
      }
      return (
        lastReadyCapabilities ??
        hostPlatformCapabilities(client, desktop, librarySourceId, options.scopedSurface)
      );
    },
    reads,
    writes,
    workbench: {
      call(name, params) {
        frame.flush();
        return workbench.call(name, params);
      },
    },
    get schedules() {
      return client.writable("schedules.list") ? schedules : undefined;
    },
    bots: hostBots.bots,
    snapshot: async () => {
      if (frame.hasPending()) frame.flush();
      return snapshot;
    },
    onState(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  serviceDisposers.set(result, dispose);
  return result;
}

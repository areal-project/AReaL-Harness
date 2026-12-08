import type {
  HostClient,
  HostClientOptions,
  SessionRead,
  ShellRead,
  ShellProject,
  NavigationSummary,
  WorktreeDisplay,
  JsonObject,
} from "@areal/client";
import { mergeHistory, historyGaps } from "@areal/workbench/history-projection";
import type { ReadingAnchor } from "./readingViews.js";
import type { NativeServices, Snapshot } from "./services.js";
import type { Observation, HistoryPage, HistoryEntry, PageRecord } from "./host-services.js";

export function closedSidePublisher(
  client: HostClient,
  outcomes: Map<string, Record<string, JsonObject>>,
  target: (entry: { projectId: string; threadId: string }) => { hostProjectId: string } | undefined,
  publish: () => void,
) {
  return (closed: { projectId: string; threadId: string; requestId: string }[]) => {
    const connection = client.snapshot();
    if (connection.connection !== "ready") return;
    for (const entry of closed) {
      const project = target(entry);
      if (!project) continue;
      const key = JSON.stringify([connection.identity.hostId, project.hostProjectId]);
      outcomes.set(key, {
        ...outcomes.get(key),
        [entry.requestId]: {
          method: "areal/side/close",
          threadId: entry.threadId,
          accepted: true,
          cleanupConfirmed: true,
        },
      });
    }
    publish();
  };
}

export type ReadingTarget = {
  revision: number;
  anchor: Pick<ReadingAnchor, "turnId" | "itemId"> | null;
};
export type ReadingWindow = {
  session: SessionRead;
  observation: Observation;
  identity: string;
  viewGeneration: string;
  pages: HistoryPage[];
  stalePages: HistoryPage[];
  pageRecords: PageRecord[];
  targets: Map<string, ReadingTarget>;
  items: Map<
    string,
    { entry: HistoryEntry; version: string; bytes: number; supersededVersion?: string }
  >;
  loading: Map<string, number>;
  olderRead?: Promise<void>;
  nextCursor?: string;
  nextCursorSnapshotId?: string;
  complete: boolean;
  expires?: number;
  baselineFirstItemId?: string;
};
export function settleHostCommand(
  result: import("@areal/client").HostCommandResult,
  operation?: import("./recoveryPresentation.js").RecoveryOperation,
) {
  if (result.admissionState === "accepted" || result.admissionState === "pending") return;
  const rejected = result.admissionState === "rejected";
  const error = "error" in result ? result.error : undefined;
  const code =
    rejected &&
    error &&
    typeof error === "object" &&
    !Array.isArray(error) &&
    "code" in error &&
    typeof error.code === "string"
      ? error.code
      : undefined;
  const detail =
    error && typeof error === "object" && !Array.isArray(error)
      ? (error as Record<string, unknown>)
      : undefined;
  const message =
    typeof detail?.message === "string" && detail.message ? detail.message : "Host 拒绝了该操作";
  const outcome = rejected
    ? { kind: "rejected" }
    : operation
      ? { kind: "unconfirmed", operation }
      : undefined;
  throw Object.assign(
    new Error(rejected ? message : "操作结果尚未确认。正在核对原请求，不会自动重发。"),
    {
      commandId: result.commandId,
      requestId: result.commandId,
      submissionUnknown: !rejected,
      ...(code ? { code } : {}),
      ...(typeof detail?.reason === "string" ? { reason: detail.reason } : {}),
      outcome,
    },
  );
}
export function admitHostCommand(
  result: import("@areal/client").HostCommandResult,
  operation?: import("./recoveryPresentation.js").RecoveryOperation,
): JsonObject {
  if (result.admissionState === "accepted") return result;
  settleHostCommand(
    result.admissionState === "pending" ? { ...result, admissionState: "unknown" } : result,
    operation,
  );
  throw new Error("Invalid Host admission result");
}
export function hostCommandOutcome(result: unknown, requestId: string): JsonObject {
  const object = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);
  if (!object(result)) throw new Error("Invalid Host command result");
  if (result.commandId !== requestId) throw new Error("Host command identity changed");
  if (
    typeof result.admissionState !== "string" ||
    !["accepted", "rejected", "pending", "unknown", "notFound"].includes(result.admissionState)
  )
    throw new Error("Invalid Host admission state");
  const accepted = result.admissionState === "accepted";
  const rejected = result.admissionState === "rejected";
  const rejectedDetail = rejected && object(result.error) ? result.error : undefined;
  const rejectedMessage =
    typeof rejectedDetail?.message === "string" && rejectedDetail.message
      ? rejectedDetail.message
      : undefined;
  const threadId =
    typeof result.threadId === "string"
      ? result.threadId
      : object(result.target) && typeof result.target.threadId === "string"
        ? result.target.threadId
        : undefined;
  const method =
    result.method === "session.send"
      ? "turn/start"
      : result.method === "session.control" &&
          object(result.target) &&
          result.target.operation === "steer"
        ? "turn/steer"
        : undefined;
  return {
    admissionState: result.admissionState,
    ...(accepted || rejected ? { accepted, status: accepted ? "completed" : "failed" } : {}),
    ...(rejectedMessage ? { message: rejectedMessage } : {}),
    ...(threadId ? { threadId } : {}),
    ...(typeof result.turnId === "string" ? { turnId: result.turnId } : {}),
    ...(method && threadId
      ? {
          operation: {
            method,
            requestId,
            target: { kind: "thread", threadId },
          },
        }
      : {}),
  };
}
/** 任务目录行里能定位到的对话：任务自己的对话和最近、当前运行的对话。 */
function taskThreads(task: unknown) {
  if (!task || typeof task !== "object") return [];
  const value = task as Record<string, unknown>;
  return [value.threadId, ...(Array.isArray(value.runs) ? value.runs : [])]
    .map((entry) =>
      typeof entry === "string"
        ? entry
        : entry && typeof entry === "object"
          ? (entry as { threadId?: unknown }).threadId
          : undefined,
    )
    .filter((id): id is string => typeof id === "string" && id.length > 0);
}
export function windowIdentity(observation: Observation) {
  return JSON.stringify([
    observation.history,
    observation.thread.turns.flatMap((turn) => turn.items)[0]?.id,
  ]);
}
type ExecutionView = {
  executionProjectId: string;
  executionRoot: string;
  executionCore: {
    connectionGeneration: string;
    instanceId: string;
    serviceGeneration: string | null;
  };
  executionConnected: boolean;
  executionLocalReady?: boolean;
  executionHostState?: ShellProject["state"];
  executionError: null;
  cloud?: NavigationSummary["cloud"];
  worktree?: WorktreeDisplay;
};
export type ReadProject = Record<string, unknown> & {
  id: string;
  hostProjectId: string;
  logicalProjectId?: string;
  root: string;
  projectless: boolean;
  models: readonly unknown[];
  profiles: readonly unknown[];
  configurations: Record<string, unknown>;
  core: ExecutionView["executionCore"] & Record<string, unknown>;
  state: {
    connected: boolean;
    hostState?: ShellProject["state"];
    error: null;
    threads: Record<string, Observation["thread"] & ExecutionView>;
    queues: Record<string, unknown>;
    interactions: Record<string, unknown>;
    tasks?: Record<string, unknown>;
  };
  summaries: (NavigationSummary & ExecutionView)[];
  summariesLoaded: boolean;
  summariesFreshness: "fresh" | "cached" | "unknown";
};

/** Electron 外壳独有的应用状态；业务数据一律来自 Host 读模型。 */
export const SHELL_SNAPSHOT_KEYS = [
  "power",
  "menuBar",
  "networkPolicy",
  "diagnosticsRecall",
  "serviceSummary",
  "verifiedDesktopHost",
  "lifecycle",
  "subscription",
  "projectless",
] as const;
/** 代理设置可能带凭据，Host 读模型不含；桌面设置页从外壳读。 */
export const SHELL_SETTING_KEYS = ["httpProxy", "httpProxyNoProxy", "httpProxyCaCertPath"] as const;
export type ShellSnapshot = Partial<Pick<Snapshot, (typeof SHELL_SNAPSHOT_KEYS)[number]>> & {
  settings?: Record<string, unknown>;
  connectionStage?: string;
};

export function shellSnapshot(value: Snapshot): ShellSnapshot {
  const settings: Record<string, unknown> = value.library?.settings ?? {};
  return {
    ...Object.fromEntries(
      SHELL_SNAPSHOT_KEYS.flatMap((key) => (key in value ? [[key, value[key]]] : [])),
    ),
    ...(value.connection?.stage ? { connectionStage: value.connection.stage } : {}),
    settings: Object.fromEntries(
      SHELL_SETTING_KEYS.flatMap((key) => (key in settings ? [[key, settings[key]]] : [])),
    ),
  };
}

export function projectReadingWindow(
  thread: Observation["thread"],
  readingWindow: ReadingWindow,
  freshness: string | undefined,
) {
  const pages = [...readingWindow.pages].sort(
    (a, b) =>
      readingWindow.pageRecords.findIndex((record) => record.id === b.pageId) -
      readingWindow.pageRecords.findIndex((record) => record.id === a.pageId),
  );
  const gaps = historyGaps(readingWindow);
  const entries = [...readingWindow.stalePages, ...pages].flatMap((page) => page.data);
  const sources = new Map(entries.map((entry) => [entry.sourceItemId, entry]));
  const merged = mergeHistory(thread, entries);
  return {
    ...merged,
    turns: merged.turns.map((turn) => ({
      ...turn,
      items: turn.items.map((item) => {
        const source = sources.get(item.id);
        const expanded = readingWindow.items.get(item.id);
        const value =
          item.type === "historyDeferred" &&
          expanded &&
          (expanded.version === item.version || expanded.supersededVersion === item.version)
            ? expanded.entry.item
            : item;
        return source
          ? {
              ...value,
              historySource: {
                threadId: source.sourceThreadId,
                turnId: source.sourceTurnId,
                itemId: source.sourceItemId,
              },
            }
          : value;
      }),
    })),
    displayHistory: {
      supported: readingWindow.observation.history !== undefined,
      viewGeneration: readingWindow.viewGeneration,
      revision: readingWindow.session.sequence,
      complete: readingWindow.complete && !gaps.some((gap) => gap.atTop),
      gaps,
      omitted: readingWindow.pageRecords.length > readingWindow.pages.length,
      pageTopology: readingWindow.pageRecords
        .filter((record) => record.items.length)
        .map(({ id, items }) => ({ id, items })),
      restoringItems: readingWindow.stalePages.flatMap((page) =>
        page.data.map((entry) => entry.sourceItemId),
      ),
      baselineFirstItemId: readingWindow.baselineFirstItemId,
      freshness,
      loadingOlder: !!readingWindow.olderRead,
    },
  };
}

export function configurationIdentity(configuration: unknown) {
  const value = configuration as { revision?: unknown; defaultModelRevision?: unknown } | null;
  return JSON.stringify([value?.revision ?? null, value?.defaultModelRevision ?? null]);
}

export function createHostSnapshotProjector(
  client: HostClient,
  desktop: NativeServices | undefined,
  options: HostClientOptions & { preferredSourceId?: string },
  ids: Map<string, string>,
  threadTargets: Map<string, string>,
  creationTargets: Map<string, string>,
  catalogs: Map<string, { identity: string; value?: Record<string, unknown> }>,
  inspections: Map<
    string,
    { identity: string; scope?: string; value?: Record<string, unknown> }
  > = new Map(),
) {
  let revision = 0;
  let lastSourceId: string | undefined;
  const projectViews = new Map<
    string,
    {
      source: ShellProject;
      auxiliary: unknown;
      inspection: unknown;
      bound: boolean;
      session?: SessionRead;
      historyVersion: number;
      fresh: boolean;
      localExecutionReady?: boolean;
      sessionFreshness?: string;
      sessionError?: unknown;
      sessionState?: ReturnType<HostClient["readsSnapshot"]>["session"];
      sessionTarget?: ReturnType<HostClient["readsSnapshot"]>["sessionTarget"];
      outcomes?: Record<string, JsonObject>;
      tasks?: Record<string, unknown>;
      watched: Observation["thread"][];
      value: ReadProject;
    }
  >();
  const logicalViews = new Map<string, { owners: ReadProject[]; value: ReadProject }>();
  function projectSnapshot(
    shell: ShellRead | undefined,
    fresh: boolean,
    currentSession: SessionRead | undefined,
    native: Observation | undefined,
    {
      shellExtras,
      desktopSnapshot,
      watched,
      tasks,
      readingWindow,
      session,
      historyVersion,
      commandOutcomes,
    }: {
      shellExtras?: ShellSnapshot;
      desktopSnapshot?: Snapshot;
      /** 附加观察（侧边讨论）的会话，按 Host 项目归组。 */
      watched: ReadonlyMap<string, Observation["thread"][]>;
      tasks: ReadonlyMap<string, Record<string, unknown>>;
      readingWindow?: ReadingWindow;
      session?: SessionRead;
      historyVersion: number;
      commandOutcomes: ReadonlyMap<string, Record<string, JsonObject>>;
    },
  ): { snapshot: Snapshot; sourceId?: string } {
    ids.clear();
    threadTargets.clear();
    for (const [target, execution] of creationTargets) threadTargets.set(target, execution);
    const connection = client.snapshot();
    if (connection.connection === "ready") lastSourceId = connection.identity.preferredSourceId;
    const preferredSourceId = options.preferredSourceId ?? lastSourceId;
    fresh = fresh && connection.connection === "ready";
    const sources = shell?.snapshot.navigation ?? [];
    const navigation = preferredSourceId
      ? sources.find((source) => source.sourceId === preferredSourceId)
      : sources.length === 1
        ? sources[0]
        : undefined;
    // 新装时资料库还没有导航条目，命令通道仍按本连接的首选来源走。
    const sourceId = navigation?.sourceId ?? preferredSourceId;
    for (const project of shell?.snapshot.projects ?? [])
      ids.set(
        project.projectId,
        navigation?.bindings.find((b) => b.projectId === project.projectId)?.alias ??
          (sources.length === 1 ? project.alias?.projectId : undefined) ??
          project.projectId,
      );
    const canonical = (id: string) => ids.get(id) ?? id;
    const rows = (shell?.snapshot.projects ?? []).map((project) => {
      const id = canonical(project.projectId);
      const auxiliary = catalogs.get(project.projectId)?.value;
      const projectTasks = tasks.get(project.projectId);
      const sideThreads = watched.get(project.projectId) ?? [];
      const bound = !!navigation?.bindings.some(
        (binding) => binding.projectId === project.projectId && binding.alias === id,
      );
      // 保留同一已授权目标的已读正文：断线或换代期间标为 staleHistory，避免屏幕突然清空。
      const selectedSession =
        currentSession?.projectId === project.projectId ? currentSession : undefined;
      const inspectedThread = selectedSession ? native?.thread : undefined;
      const configuration = inspectedThread?.desktop?.configuration;
      const inspectionEntry = inspectedThread && inspections.get(`${id}:${inspectedThread.id}`);
      const inspection =
        connection.connection === "ready" &&
        inspectionEntry &&
        inspectionEntry.scope ===
          JSON.stringify([connection.identity.connectionId, project.serviceGeneration]) &&
        inspectionEntry.identity === configurationIdentity(configuration)
          ? inspectionEntry.value
          : undefined;
      const localExecutionReady = desktop
        ? desktopSnapshot?.connection?.state === "ready" &&
          connection.connection === "ready" &&
          desktopSnapshot.verifiedDesktopHost?.hostId === connection.identity.hostId &&
          desktopSnapshot.verifiedDesktopHost?.generation === connection.identity.hostGeneration &&
          fresh &&
          project.state === "ready" &&
          !!project.serviceGeneration &&
          project.scheduleActivationSuppressed !== true
        : undefined;
      const cached = projectViews.get(project.projectId);
      const outcomes =
        connection.connection === "ready"
          ? commandOutcomes.get(JSON.stringify([connection.identity.hostId, project.projectId]))
          : undefined;
      const displayVersion = selectedSession ? historyVersion : 0;
      const sessionFreshness = selectedSession ? client.readsSnapshot().session.state : undefined;
      const reads = client.readsSnapshot();
      const selectedSessionError =
        selectedSession && reads.session.state === "stale"
          ? ("failure" in reads.session && reads.session.failure) ||
            ("error" in reads.session && reads.session.error) ||
            undefined
          : undefined;
      const isCloudProject =
        project.kind === "cloud" || project.projectId.startsWith("cloud-session:");
      const sessionTarget =
        reads.sessionTarget?.projectId === project.projectId &&
        (reads.sessionTarget.serviceGeneration === project.serviceGeneration || isCloudProject)
          ? reads.sessionTarget
          : undefined;
      const sessionState = sessionTarget ? reads.session : undefined;
      if (
        cached &&
        cached.source === project &&
        cached.auxiliary === auxiliary &&
        cached.inspection === inspection &&
        cached.bound === bound &&
        cached.session === selectedSession &&
        cached.historyVersion === displayVersion &&
        cached.fresh === fresh &&
        cached.localExecutionReady === localExecutionReady &&
        cached.sessionFreshness === sessionFreshness &&
        cached.sessionError === selectedSessionError &&
        cached.sessionState === sessionState &&
        cached.sessionTarget === sessionTarget &&
        cached.outcomes === outcomes &&
        cached.tasks === projectTasks &&
        cached.watched.length === sideThreads.length &&
        cached.watched.every((thread, index) => thread === sideThreads[index]) &&
        cached.value.id === id
      ) {
        for (const summary of cached.value.summaries)
          threadTargets.set(
            `${canonical(project.logicalProjectId ?? project.projectId)}:${summary.id}`,
            project.projectId,
          );
        for (const id of Object.keys(cached.value.state.threads))
          threadTargets.set(
            `${canonical(project.logicalProjectId ?? project.projectId)}:${id}`,
            project.projectId,
          );
        return cached.value;
      }
      let thread = selectedSession ? native?.thread : undefined;
      if (thread && selectedSession?.access?.kind === "persisted")
        thread = { ...thread, persistedHistory: true };
      const isCachedDisplay = selectedSession?.cachedDisplay === true;
      const isStaleHistory = Boolean(
        thread &&
        selectedSession &&
        selectedSession.access?.kind !== "persisted" &&
        (isCachedDisplay ||
          sessionFreshness === "stale" ||
          selectedSession.serviceGeneration !== project.serviceGeneration),
      );
      // 仅在执行代际变更、项目不可用、本地展示缓存或会话收到失效错误时隐藏队列与交互控件；
      // 同代际下的瞬态 Host WebSocket 重连保留队列投影（按钮由 connected=false 禁用），避免误报外部冲突。
      const suppressStaleControls = Boolean(
        isCachedDisplay ||
        (isStaleHistory &&
          selectedSession &&
          (selectedSession.serviceGeneration !== project.serviceGeneration ||
            project.state !== "ready" ||
            Boolean(selectedSessionError))),
      );
      if (thread && isStaleHistory) thread = { ...thread, staleHistory: true };
      if (thread && session && readingWindow)
        thread = projectReadingWindow(thread, readingWindow, sessionFreshness);
      const executionCore = {
        connectionGeneration: project.serviceGeneration ?? "",
        instanceId: project.serviceGeneration ?? "",
        serviceGeneration: project.serviceGeneration ?? null,
      };
      const cloud = project.summaries.items.find((summary) => summary.cloud)?.cloud;
      const execution = {
        ...(cloud ? { cloud } : {}),
        executionProjectId: id,
        executionRoot: project.workspace,
        executionCore,
        executionConnected:
          fresh && project.state === "ready" && (!desktop || localExecutionReady === true),
        ...(desktop ? { executionLocalReady: localExecutionReady } : {}),
        executionHostState: fresh ? project.state : undefined,
        executionSchedulingSuppressed: project.scheduleActivationSuppressed === true,
        executionError: null,
        ...(project.worktree ? { worktree: project.worktree } : {}),
      };
      const logicalId = canonical(project.logicalProjectId ?? project.projectId);
      const summaries = project.summaries.items.map((summary) => {
        threadTargets.set(`${logicalId}:${summary.id}`, project.projectId);
        return { ...summary, ...execution };
      });
      const threadDesktop = thread?.desktop;
      const taskThreadIds = new Set(
        Object.values(projectTasks ?? {}).flatMap((task) => taskThreads(task)),
      );
      for (const threadId of taskThreadIds)
        threadTargets.set(`${logicalId}:${threadId}`, project.projectId);
      const auxiliaryThreads = sideThreads
        .filter((side) => side.id !== thread?.id)
        .map((side) => [side.id, side] as const);
      for (const [threadId] of auxiliaryThreads)
        threadTargets.set(`${logicalId}:${threadId}`, project.projectId);
      const value: ReadProject = {
        ...auxiliary,
        models: Array.isArray(auxiliary?.models) ? auxiliary.models : [],
        profiles: Array.isArray(auxiliary?.profiles) ? auxiliary.profiles : [],
        id,
        hostProjectId: project.projectId,
        ...(desktop ? { localExecutionReady } : {}),
        scheduling: { suppressed: project.scheduleActivationSuppressed === true },
        root: project.workspace,
        projectless: project.projectless,
        logicalProjectId: project.logicalProjectId
          ? canonical(project.logicalProjectId)
          : undefined,
        core: {
          ...(auxiliary?.core as Record<string, unknown> | undefined),
          // 权限与功能能力随 project.models 一起从 Host 来，桌面与网页相同。
          ...(auxiliary?.features ? { features: auxiliary.features } : {}),
          serviceGeneration: project.serviceGeneration ?? null,
          connectionGeneration: project.serviceGeneration ?? "",
          instanceId: project.serviceGeneration ?? "",
        },
        state: {
          ...(projectTasks
            ? {
                tasks: Object.fromEntries(
                  Object.entries(projectTasks).map(([id, task]) => [
                    id,
                    Object.assign({}, task, {
                      executionConnected: execution.executionConnected,
                      executionCore,
                    }),
                  ]),
                ),
              }
            : {}),
          connected:
            fresh && project.state === "ready" && (!desktop || localExecutionReady === true),
          hostState: fresh ? project.state : undefined,
          error: null,
          threads: {
            ...Object.fromEntries(
              auxiliaryThreads.map(([key, side]) => [key, { ...side, ...execution }]),
            ),
            ...(thread ? { [thread.id]: { ...thread, ...execution } } : {}),
          },
          queues: {
            ...Object.fromEntries(
              auxiliaryThreads
                .filter(([, side]) => side.desktop?.queue)
                .map(([key, side]) => [key, side.desktop!.queue]),
            ),
            ...(thread && !suppressStaleControls && threadDesktop?.queue
              ? { [thread.id]: threadDesktop.queue }
              : {}),
          },
          interactions: {
            ...Object.fromEntries(
              auxiliaryThreads
                .filter(([, side]) => side.desktop?.interactions)
                .map(([key, side]) => [
                  key,
                  {
                    revision: side.desktop!.interactionRevision ?? 0,
                    data: side.desktop!.interactions,
                  },
                ]),
            ),
            ...(thread && !suppressStaleControls && threadDesktop?.interactions
              ? {
                  [thread.id]: {
                    revision: threadDesktop.interactionRevision ?? 0,
                    data: threadDesktop.interactions,
                  },
                }
              : {}),
          },
        },
        configurations: {
          ...Object.fromEntries(
            auxiliaryThreads
              .filter(([, side]) => side.desktop?.configuration)
              .map(([key, side]) => [key, side.desktop!.configuration]),
          ),
          ...(thread && threadDesktop?.configuration
            ? {
                [thread.id]: {
                  ...threadDesktop.configuration,
                  // 会话配置不带解析后的模型名；网页经后台 inspect 补上，与桌面一致。
                  ...inspection,
                },
              }
            : {}),
        },
        summaries,
        summariesLoaded: project.summaries.state === "fresh",
        summariesFreshness: project.summaries.state,
        pending: [],
        outcomes: outcomes ?? {},
        error: null,
        conversationReads:
          sessionTarget && sessionState
            ? {
                [sessionTarget.threadId]: {
                  state: sessionState.state,
                  connectionGeneration: sessionTarget.serviceGeneration ?? "",
                },
              }
            : {},
        observationErrors:
          sessionTarget &&
          sessionState &&
          (("failure" in sessionState && sessionState.failure) ||
            ("error" in sessionState && sessionState.error))
            ? {
                [sessionTarget.threadId]: {
                  ...("failure" in sessionState && sessionState.failure
                    ? sessionState.failure
                    : { message: "error" in sessionState ? sessionState.error : "" }),
                  connectionGeneration: project.serviceGeneration ?? "",
                },
              }
            : {},
        attention: project.attention,
      };
      projectViews.set(project.projectId, {
        source: project,
        auxiliary,
        inspection,
        bound,
        session: selectedSession,
        historyVersion: displayVersion,
        fresh,
        localExecutionReady,
        sessionFreshness,
        sessionError: selectedSessionError,
        sessionState,
        sessionTarget,
        outcomes,
        tasks: projectTasks,
        watched: sideThreads,
        value,
      });
      return value;
    });
    const liveProjects = new Set(rows.map((row) => row.hostProjectId));
    for (const key of projectViews.keys()) if (!liveProjects.has(key)) projectViews.delete(key);
    const rowIds = new Set(rows.map((row) => row.id));
    const projects = rows
      .filter((row) => !row.logicalProjectId || !rowIds.has(row.logicalProjectId))
      .map((logical) => {
        const owners = rows.filter(
          (row) => row.id === logical.id || row.logicalProjectId === logical.id,
        );
        if (owners.length === 1) return logical;
        const cached = logicalViews.get(logical.id);
        if (
          cached &&
          cached.owners.length === owners.length &&
          owners.every((owner, index) => owner === cached.owners[index])
        )
          return cached.value;
        const value: ReadProject = {
          ...logical,
          configurations: Object.fromEntries(
            owners.flatMap((owner) => Object.entries(owner.configurations)),
          ),
          outcomes: Object.assign({}, ...owners.map((owner) => owner.outcomes)),
          conversationReads: Object.assign({}, ...owners.map((owner) => owner.conversationReads)),
          observationErrors: Object.assign({}, ...owners.map((owner) => owner.observationErrors)),
          summaries: owners.flatMap((owner) => owner.summaries),
          summariesLoaded: owners.every((owner) => owner.summariesLoaded),
          // 多工作树项目聚合 freshness：任一所有者尚未 fresh 时按 cached/unknown 聚合，
          // 避免 summariesLoaded=false 与逻辑项目 summariesFreshness="fresh" 组合误触发全列表 statePending 闪烁。
          summariesFreshness: owners.every((owner) => owner.summariesFreshness === "fresh")
            ? "fresh"
            : owners.some(
                  (owner) =>
                    owner.summariesFreshness === "cached" || owner.summariesFreshness === "fresh",
                )
              ? "cached"
              : "unknown",
          state: {
            ...logical.state,
            ...(owners.some((owner) => owner.state.tasks)
              ? {
                  tasks: Object.fromEntries(
                    owners.flatMap((owner) => Object.entries(owner.state.tasks ?? {})),
                  ),
                }
              : {}),
            threads: Object.fromEntries(
              owners.flatMap((owner) => Object.entries(owner.state.threads)),
            ),
            queues: Object.fromEntries(
              owners.flatMap((owner) => Object.entries(owner.state.queues)),
            ),
            interactions: Object.fromEntries(
              owners.flatMap((owner) => Object.entries(owner.state.interactions)),
            ),
          },
        };
        logicalViews.set(logical.id, { owners, value });
        return value;
      });
    const logicalIds = new Set(projects.map((project) => project.id));
    for (const key of logicalViews.keys()) if (!logicalIds.has(key)) logicalViews.delete(key);
    const navigationProjects = { ...navigation?.projects };
    const projectedNavigation: Record<
      string,
      import("@areal/client").NavigationMetadata & {
        navigationSummaries?: (typeof rows)[number]["summaries"];
      }
    > = navigationProjects;
    for (const project of projects)
      if (!project.summariesLoaded)
        projectedNavigation[project.id] = {
          ...projectedNavigation[project.id],
          navigationSummaries: project.summaries,
        };
    const navigationSettings: Record<string, unknown> = { ...navigation?.settings };
    for (const key of [
      "sidebarSort",
      "sidebarSortChats",
      "sidebarSortProjects",
      "sidebarSortPinned",
      "showPinned",
      "showCompleted",
    ] as const) {
      delete navigationSettings[key];
      const value = navigation?.preferences[key];
      if (value !== undefined) navigationSettings[key] = value;
    }
    const { settings: shellSettings, connectionStage, ...shellState } = shellExtras ?? {};
    Object.assign(navigationSettings, shellSettings);
    return {
      sourceId,
      snapshot: {
        ...shellState,
        projects,
        providerRevision: navigation?.providerRevision,
        revision: ++revision,
        // 握手、目录基线和自动退避都属于加载；仅桌面连接所有者的明确失败提供恢复入口。
        connection: fresh
          ? { state: "ready" }
          : desktopSnapshot?.connection?.state === "unavailable"
            ? desktopSnapshot.connection
            : {
                state: "connecting",
                ...(connectionStage ? { stage: connectionStage } : {}),
              },
        desktopCapabilities: { currentCommands: desktop !== undefined },
        library: {
          projects: projectedNavigation,
          threads: navigation?.threads ?? {},
          projectOrder: navigation?.projectOrder ?? [],
          sections: navigation?.sections ?? [],
          sidebarThreadOrder: navigation?.sidebarThreadOrder ?? [],
          sidebarRevision: navigation?.sidebarRevision ?? 0,
          settings: navigationSettings,
        },
      },
    };
  }
  return projectSnapshot;
}

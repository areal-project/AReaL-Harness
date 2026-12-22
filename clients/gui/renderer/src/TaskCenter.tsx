import { UiMessageError } from "./i18n/uiMessage.js";
import { currentErrorText } from "./errors/currentErrorText.js";
import { useState, useRef, useEffect, useLayoutEffect, useCallback } from "react";
import type { Action, Data, ObservedCatalogOwner } from "./services.js";
import { formatTaskCatalogErrors } from "./TaskCatalogNotice.js";
import { type RecoveryFailure } from "./recoveryPresentation.js";
import { useScheduleCreation } from "./task-center/useScheduleCreation.js";
import type { TaskCenterProps, ReadChannel } from "./task-center/types.js";
import {
  ChannelQuestionForm,
  type ChannelQuestionProps,
} from "./task-center/ChannelQuestionForm.js";
import {
  projectCatalog,
  ownerRows,
  type CatalogIdentity,
  type OwnerRead,
  type OwnerRows,
} from "./task-center/catalogProjection.js";
import { RunHistory } from "./task-center/RunHistory.js";
import { useTaskDetails } from "./task-center/useTaskDetails.js";
import { useNotificationFocus } from "./task-center/useNotificationFocus.js";
import { TaskCenterWorkspace } from "./task-center/TaskCenterWorkspace.js";
import { taskFolderName } from "./task-center/taskPresentation.js";
import "@areal/harness-ui/workbench.css";
import "./TaskCenter.layout.css";
import "@areal/harness-ui/task-center.css";

export { taskFolderName };

export { pendingChannelQuestions } from "./task-center/ChannelQuestionForm.js";
// 进程内热缓存：切走再回到定时任务页时首帧先展示最近一次目录，同时后台静默复核，避免冷空态与“正在读取任务…”闪烁。
const warmTaskCatalog = new Map<string, OwnerRows>();
const warmCatalogIdentity: CatalogIdentity = { requestId: "warm-cache", viewEpoch: 0 };

const catalogTrace = (
  kind: "begin" | "response_received" | "epoch_discarded" | "owner_committed" | "end" | "abandoned",
  identity: CatalogIdentity,
  projectId?: string,
  rows?: number,
) => {
  console.info(
    `[task-catalog] ${JSON.stringify({ kind, ...identity, ...(projectId ? { projectId } : {}), ...(rows === undefined ? {} : { rows }), at: performance.now() })}`,
  );
};

const readChannelMessages: ReadChannel = async (action, owner, acceptPage, isCurrent) => {
  let afterSequence = 0;
  for (;;) {
    const page = await action("manage", {
      ...owner,
      operation: "taskChannel",
      afterSequence,
      limit: 100,
    });
    if (isCurrent && !isCurrent()) return;
    acceptPage(page.data);
    if (!page.hasMore) return;
    if (page.nextSequence <= afterSequence) throw new UiMessageError({ id: "errors.channelPage" });
    afterSequence = page.nextSequence;
  }
};

async function submitReply(
  action: Action,
  row: Data,
  projectId: string,
  answers: Record<string, string>,
) {
  const message = row.message;
  const result = await action("manage", {
    projectId,
    executionProjectId: row.executionProjectId,
    operation: "taskReply",
    taskId: row.taskId,
    runId: message.runId,
    questionId: message.id,
    answers,
  });
  if (
    result?.accepted !== true ||
    result.taskId !== row.taskId ||
    result.runId !== message.runId ||
    result.questionId !== message.id
  )
    throw unconfirmedError(new UiMessageError({ id: "errors.answerMismatch" }));
}

function unconfirmedError(error: UiMessageError, requestId?: string) {
  return Object.assign(error, {
    submissionUnknown: true,
    ...(requestId === undefined ? {} : { requestId }),
  });
}

function isUnconfirmed(cause: unknown) {
  return Boolean((cause as RecoveryFailure).submissionUnknown);
}

export function ChannelQuestion(props: ChannelQuestionProps) {
  return (
    <ChannelQuestionForm
      {...props}
      readChannel={readChannelMessages}
      submitReply={submitReply}
      isReplyUnknown={isUnconfirmed}
    />
  );
}

export function TaskCenter(props: TaskCenterProps) {
  const { projects, connected, action, onOpenThread, target, catalogRequest } = props;
  const [allRunsShown, setAllRunsShown] = useState(false);
  const [catalog, setCatalog] = useState<Record<string, OwnerRead>>(() =>
    Object.fromEntries(
      projects.flatMap((owner) => {
        const cached = warmTaskCatalog.get(owner.id);
        return cached
          ? [[owner.id, { status: "ready" as const, identity: warmCatalogIdentity, value: cached }]]
          : [];
      }),
    ),
  );
  const catalogState = useRef(catalog);
  catalogState.current = catalog;
  const committedOwners = useRef(new Map<string, string>());
  useLayoutEffect(() => {
    for (const [projectId, read] of Object.entries(catalog)) {
      if (read.status === "pending") continue;
      const identity = `${read.identity.viewEpoch}:${read.identity.requestId}`;
      if (committedOwners.current.get(projectId) === identity) continue;
      committedOwners.current.set(projectId, identity);
      catalogTrace("owner_committed", read.identity, projectId, ownerRows(read)?.data.length ?? 0);
    }
  }, [catalog]);
  const [selected, setSelected] = useState(""),
    [creating, setCreating] = useState(false);
  const selection = useRef({ selected, projects, target });
  selection.current = { selected, projects, target };
  const [error, setError] = useState("");
  // 在详情中再次点击侧栏的定时入口，也应回到目录。
  useLayoutEffect(() => {
    setCreating(false);
    setSelected(target ? `${target.projectId}:${target.taskId}` : "");
    setAllRunsShown(!!target);
    setError("");
  }, [target, catalogRequest]);
  const sequence = useRef(0),
    mutation = useRef(false);
  const refreshRead = useRef<
    (more?: boolean, retryProjectId?: string, executionProjectId?: string) => Promise<void>
  >(async () => {});
  // 后台变化只做静默重读：已有行的项目不回到读取中，失败时保留上一版。
  const quietRead = useRef<(projectIds?: string[]) => Promise<void>>(async () => {});
  const pages = useRef(1);
  const refresh = useCallback(
    (more = false, retryProjectId?: string, executionProjectId?: string) =>
      refreshRead.current(more, retryProjectId, executionProjectId),
    [],
  );
  const projection = projectCatalog(projects, catalog, connected, selected, pages.current);
  const { catalogSupported, listedTask, failedProjects } = projection;
  const projectIds = projects.map((project) => project.id).join(":");
  const directoryRevision = projects
    .map((project) => project.core?.taskDirectoryRevision ?? 0)
    .join(":");
  useEffect(() => {
    const viewEpoch = ++sequence.current;
    const batches = new Set<CatalogIdentity>();
    let active = true,
      reading = false;
    const queued = new Map<string, string | undefined>();
    const quietQueued = new Set<string>();
    const owners = selection.current.projects;
    setCatalog((previous) =>
      Object.fromEntries(
        owners.flatMap((owner) => (previous[owner.id] ? [[owner.id, previous[owner.id]]] : [])),
      ),
    );
    const read = async (
      more = false,
      retryProjectId?: string,
      explicitRefresh = false,
      quietOwners?: string[],
      executionTarget?: string,
    ) => {
      if (!active || !connected || !catalogSupported) return;
      if (reading) {
        if (quietOwners) for (const id of quietOwners) quietQueued.add(id);
        else queued.set(retryProjectId ?? "", executionTarget);
        return;
      }
      if (more) pages.current++;
      reading = true;
      const identity = { requestId: crypto.randomUUID(), viewEpoch };
      batches.add(identity);
      catalogTrace("begin", identity);
      const queue = owners
        .filter((owner) => !retryProjectId || owner.id === retryProjectId)
        .filter((owner) => !quietOwners || quietOwners.includes(owner.id))
        .sort(
          (a, b) =>
            Number(
              b.hasTaskHistory ||
                !!ownerRows(catalogState.current[b.id])?.data.length ||
                Object.values<Data>(b.state?.tasks ?? {}).some((task) => task.mode === "scheduled"),
            ) -
            Number(
              a.hasTaskHistory ||
                !!ownerRows(catalogState.current[a.id])?.data.length ||
                Object.values<Data>(a.state?.tasks ?? {}).some((task) => task.mode === "scheduled"),
            ),
        );
      await Promise.all(
        Array.from({ length: Math.min(6, queue.length) }, async () => {
          while (active && queue.length) {
            const owner = queue.shift();
            if (!owner) continue;
            const quiet = !!quietOwners && catalogState.current[owner.id]?.status === "ready";
            const explicit = !!retryProjectId || explicitRefresh;
            const hasWarmRows = !explicit && catalogState.current[owner.id]?.status === "ready";
            if (!quiet && !hasWarmRows)
              setCatalog((previous) => ({
                ...previous,
                [owner.id]: {
                  status: "pending",
                  identity,
                  previous: ownerRows(previous[owner.id]),
                  explicit,
                },
              }));
            try {
              if (retryProjectId)
                await action("connect", {
                  projectId: executionTarget ?? owner.id,
                });
              const result = explicit
                ? await action("tasks", {
                    operation: "list",
                    projectId: owner.id,
                    limit: Math.min(1024, 30 * pages.current),
                    ...identity,
                  }).then((result) => ({
                    ...result,
                    owners: result.owners.map((observation): ObservedCatalogOwner =>
                      observation.status === "ready"
                        ? {
                            ...observation,
                            source: "live",
                            coverage: { kind: "complete" },
                            readAt: Date.now(),
                          }
                        : observation,
                    ),
                  }))
                : await action("tasks", {
                    operation: "observe",
                    projectId: owner.id,
                    limit: Math.min(1024, 30 * pages.current),
                    ...identity,
                  });
              catalogTrace("response_received", identity, owner.id, result.data.length);
              if (!active) {
                catalogTrace("epoch_discarded", identity, owner.id);
                continue;
              }
              if (
                result.projectId !== owner.id ||
                result.requestId !== identity.requestId ||
                result.viewEpoch !== viewEpoch
              )
                throw new UiMessageError({ id: "operations.schedules.backendUpdateRequired" });
              const observation = result.owners[0];
              if (result.errors.length || observation.status === "error") {
                if (quiet) continue;
                setCatalog((previous) => ({
                  ...previous,
                  [owner.id]: {
                    status: "error",
                    identity,
                    message: formatTaskCatalogErrors(result.errors),
                    previous: result.data.length
                      ? {
                          source: "retained",
                          coverage: { kind: "retained" },
                          data: result.data,
                          hasMore: result.hasMore,
                        }
                      : ownerRows(previous[owner.id]),
                    explicit: !!retryProjectId,
                  },
                }));
                continue;
              }
              const value: OwnerRows = {
                ...observation,
                data: result.data,
                hasMore: result.hasMore,
              };
              // 部分覆盖不能证明旧任务已删除，保留本项目尚未被此次读取覆盖的行。
              if (
                value.source === "published" &&
                ["partial", "requiresCore"].includes(value.coverage.kind)
              ) {
                const cached = ownerRows(catalogState.current[owner.id]);
                if (cached) {
                  const seen = new Set(value.data.map((row) => row.id));
                  value.data = [...value.data, ...cached.data.filter((row) => !seen.has(row.id))];
                }
              }
              warmTaskCatalog.set(owner.id, value);
              setCatalog((previous) => ({
                ...previous,
                [owner.id]: { status: "ready", identity, value },
              }));
            } catch (cause) {
              if (!active) {
                catalogTrace("epoch_discarded", identity, owner.id);
                continue;
              }
              if (quiet) continue;
              setCatalog((previous) => ({
                ...previous,
                [owner.id]: {
                  status: "error",
                  identity,
                  message: currentErrorText(cause),
                  previous: ownerRows(previous[owner.id]),
                  explicit: !!retryProjectId,
                },
              }));
            }
          }
        }),
      );
      reading = false;
      if (batches.delete(identity)) catalogTrace("end", identity);
      if (active && queued.size) {
        const pending = [...queued];
        queued.clear();
        for (const [id, target] of pending)
          void read(false, id || undefined, !!id, undefined, target);
      } else if (active && quietQueued.size) {
        const pending = [...quietQueued];
        quietQueued.clear();
        void read(false, undefined, false, pending);
      }
    };
    refreshRead.current = (more, retryProjectId, executionTarget) =>
      read(more, retryProjectId, true, undefined, executionTarget);
    quietRead.current = (projectIds) =>
      read(false, undefined, false, projectIds ?? owners.map((owner) => owner.id));
    void read();
    const listener = (event: Event) => {
      const projectId = (event as CustomEvent).detail;
      if (!mutation.current)
        void read(false, undefined, false, typeof projectId === "string" ? [projectId] : undefined);
    };
    window.addEventListener("areal-scheduled-tasks-changed", listener);
    return () => {
      active = false;
      window.removeEventListener("areal-scheduled-tasks-changed", listener);
      for (const identity of batches) catalogTrace("abandoned", identity);
      batches.clear();
    };
  }, [action, connected, catalogSupported, projectIds]);
  const seenRevisions = useRef(new Map<string, number>());
  useEffect(() => {
    const changed = projects.flatMap((project) => {
      const revision = project.core?.taskDirectoryRevision ?? 0;
      const previous = seenRevisions.current.get(project.id);
      seenRevisions.current.set(project.id, revision);
      return previous !== undefined && previous !== revision ? [project.id] : [];
    });
    if (changed.length) void quietRead.current(changed);
    // projects 每次渲染都是新数组；只看各项目的目录版本。
  }, [directoryRevision]);
  const details = useTaskDetails({
    projects,
    target,
    listedTask,
    selected,
    failedProjects,
    connected,
    action,
    selection,
    mutation,
    refresh,
    setError,
    readMessages: readChannelMessages,
  });
  const { task, project } = details;
  const { runs } = details;
  const revealKey = useNotificationFocus(target, selected, runs.targetRead?.status);
  const newTaskButton = useRef<HTMLButtonElement>(null);
  const lastTaskButton = useRef<HTMLButtonElement>(null);
  const closeDetails = () => {
    setCreating(false);
    setSelected("");
    setError("");
    requestAnimationFrame(() => {
      const button = lastTaskButton.current;
      (button?.isConnected ? button : newTaskButton.current)?.focus();
    });
  };
  const selectTask = (key: string) => {
    setSelected(key);
    setAllRunsShown(false);
    setError("");
  };
  const creation = useScheduleCreation({
    action,
    connected,
    projects,
    onOpenThread,
    creating,
    setCreating,
    selectTask,
    refresh,
    closeDetails,
    unconfirmedError,
    isUnconfirmed,
  });
  return (
    <TaskCenterWorkspace
      {...props}
      creating={creating}
      setCreating={setCreating}
      selected={selected}
      onSelect={(key, button) => {
        lastTaskButton.current = button;
        setCreating(false);
        selectTask(key);
      }}
      newTaskButton={newTaskButton}
      closeDetails={closeDetails}
      projection={projection}
      catalog={catalog}
      refresh={refresh}
      error={error}
      setError={setError}
      creation={creation}
      details={details}
      revealKey={revealKey}
      runHistory={
        task &&
        project && (
          <RunHistory
            task={task}
            project={project}
            details={details}
            selected={selected}
            target={target}
            connected={connected}
            action={action}
            onOpenThread={onOpenThread}
            allRunsShown={allRunsShown}
            setAllRunsShown={setAllRunsShown}
            refresh={refresh}
            Question={ChannelQuestion}
          />
        )
      }
    />
  );
}

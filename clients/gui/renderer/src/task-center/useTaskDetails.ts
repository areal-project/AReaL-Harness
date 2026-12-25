import { UiMessageError } from "../i18n/uiMessage.js";
import { currentErrorText } from "../errors/currentErrorText.js";
import { useRunHistory } from "./useRunHistory.js";
import { useI18n } from "../i18n/IntlProvider.js";
import type { Data, Action } from "../services.js";
import { useState, useEffect, useLayoutEffect, useRef, useCallback, type RefObject } from "react";
import { errorText } from "../errors/errorCopy.js";
import { taskKey } from "./taskPresentation.js";
import type { ReadChannel, TaskTarget } from "./types.js";
import { flushSync } from "react-dom";

export function useTaskDetails({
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
  readMessages,
}: {
  projects: Data[];
  target?: TaskTarget;
  listedTask?: Data;
  selected: string;
  failedProjects: string[];
  connected: boolean;
  action: Action;
  selection: RefObject<{ selected: string; target?: TaskTarget }>;
  mutation: RefObject<boolean>;
  refresh: () => Promise<void>;
  setError: (value: string) => void;
  readMessages: ReadChannel;
}) {
  const { t } = useI18n();
  const [messages, setMessages] = useState<Data[]>([]);
  const [busy, setBusy] = useState(false);
  const [viewId] = useState(() => {
    const key = "areal-gui:global-task-view";
    const id = sessionStorage.getItem(key) ?? crypto.randomUUID();
    sessionStorage.setItem(key, id);
    return id;
  });
  const [controlView, setControlView] = useState<Data | null>(null);
  const [detailAttempt, setDetailAttempt] = useState(0);
  const [channelError, setChannelError] = useState("");
  const [confirmedWatch, setConfirmedWatch] = useState<{
    owner: string;
    executionProjectId?: string;
    generation: number | string;
    live: boolean;
    openedCold: boolean;
    task?: Data;
  } | null>(null);
  // The control receipt is the Core response for this pause or cancel. Keep it
  // visible until the following read returns, including when a newer snapshot
  // has already settled the same workers.
  const watchedProject = projects.find((owner) => owner.id === listedTask?.projectId);
  const liveTask = watchedProject?.state?.tasks?.[listedTask?.id];
  const executionProjectId = listedTask?.executionProjectId;
  const taskConnected =
    liveTask?.executionConnected ?? (!executionProjectId && !!watchedProject?.state?.connected);
  const taskGeneration =
    liveTask?.executionCore?.connectionGeneration ??
    watchedProject?.core?.connectionGeneration ??
    0;
  // 同一任务换代时保留已显示内容，直到新连接确认订阅才重新开放控制。
  const watchedTask =
    confirmedWatch?.owner === selected && confirmedWatch.executionProjectId === executionProjectId
      ? confirmedWatch.task
      : undefined;
  const watchConfirmed =
    confirmedWatch?.generation === taskGeneration && confirmedWatch?.live === taskConnected;
  const task =
    controlView && taskKey(controlView) === selected
      ? controlView
      : watchedTask && listedTask
        ? {
            ...watchedTask,
            projectId: listedTask.projectId,
            executionProjectId: listedTask.executionProjectId,
            executionConnected: taskConnected,
            executionWorkspaceAvailable:
              liveTask?.executionWorkspaceAvailable ?? listedTask.executionWorkspaceAvailable,
            publishedDetail: !taskConnected,
            openedCold: confirmedWatch?.openedCold,
            executionCore: liveTask?.executionCore,
            projectName: listedTask.projectName,
            scope: listedTask.scope,
          }
        : listedTask;
  const project = projects.find((p) => p.id === task?.projectId);
  const ownerFailed = !!project && failedProjects.includes(project.id);
  const readable = !!task && !!project && connected && !ownerFailed;
  const detailsReady = readable && !!watchedTask;
  const pending =
    project?.pending?.filter(
      (p: Data) => p.method.startsWith("areal/task/") || p.method === "areal/channel/reply",
    ) ?? [];
  const disabled =
    !detailsReady ||
    !watchConfirmed ||
    (task?.executionWorkspaceAvailable ?? project?.workspaceAvailable) === false ||
    project?.scheduling?.suppressed ||
    busy ||
    pending.length > 0 ||
    listedTask?.revision > task?.revision;
  const channelEpoch = useRef(0);
  const loadedChannelOwner = useRef("");
  // 失败或迟到的读取不能替换已经显示的频道记录。
  // 只有这次分页完整结束、且该任务仍是当前选择时，才用新结果替换。
  const readChannel = useCallback(
    async (projectId: string, taskId: string, executionProjectId?: string) => {
      const epoch = ++channelEpoch.current;
      const owner = `${projectId}:${taskId}`;
      try {
        const byId = new Map<string, Data>();
        const current = () =>
          epoch === channelEpoch.current && selection.current.selected === owner;
        await readMessages(
          action,
          { projectId, taskId, executionProjectId },
          (data) => {
            for (const message of data) {
              const previous = byId.get(message.id);
              if (!previous || previous.sequence < message.sequence) byId.set(message.id, message);
            }
          },
          current,
        );
        if (epoch !== channelEpoch.current || selection.current.selected !== owner) return;
        setMessages(
          [...byId.values()].sort((a, b) => a.createdAt - b.createdAt || a.sequence - b.sequence),
        );
        setChannelError("");
      } catch (cause) {
        if (epoch !== channelEpoch.current || selection.current.selected !== owner) return;
        setChannelError(currentErrorText(cause));
      }
    },
    [action, readMessages],
  );
  const control = async (
    request:
      | { operation: "taskRunNow" }
      | { operation: "taskResumeRun" | "taskStopRun"; runId: string },
  ) => {
    if (!task || !project || disabled || mutation.current) return;
    const owner = selected;
    const current = () => selection.current.selected === owner;
    mutation.current = true;
    setBusy(true);
    setError("");
    try {
      const receipt = await action("manage", {
        projectId: project.id,
        executionProjectId,
        taskId: task.id,
        expectedRevision: task.revision,
        ...(request.operation === "taskRunNow"
          ? request
          : { operation: request.operation, expectedRunId: request.runId }),
      });
      if (current() && "id" in receipt && receipt.id) {
        const view = {
          ...task,
          ...receipt,
          projectId: project.id,
          projectName: task.projectName,
          scope: task.scope,
        };
        flushSync(() => {
          setControlView(view);
        });
        // A following read can settle in the same turn. Leave the receipt on
        // screen for one frame so that pause/cancel settling is visible.
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      }
      await refresh();
      setControlView(null);
    } catch (cause) {
      setControlView(null);
      if (current()) setError(currentErrorText(cause));
      await action("manage", {
        projectId: project.id,
        executionProjectId,
        operation: "task",
        taskId: task.id,
      }).catch(() => {});
    } finally {
      mutation.current = false;
      setBusy(false);
    }
  };
  const runs = useRunHistory({
    action,
    connected,
    detailsReady: readable,
    project,
    executionProjectId,
    taskGeneration,
    task,
    selected,
    target,
    selection,
  });
  useEffect(() => {
    if (!task || !project || !readable) {
      setConfirmedWatch(null);
      return;
    }
    let live = true;
    const confirmation = {
      owner: taskKey(task),
      executionProjectId,
      generation: taskGeneration,
      live: taskConnected,
      openedCold: !taskConnected || !!(watchedTask && confirmedWatch?.openedCold),
    };
    void action("manage", {
      projectId: project.id,
      executionProjectId,
      taskId: task.id,
      ...(taskConnected
        ? { operation: "taskWatch" as const, viewId }
        : { operation: "task" as const }),
    })
      .then((watched) => {
        if (!live) return;
        const watchedRecord =
          watched && typeof watched === "object"
            ? "task" in watched && watched.task && typeof watched.task === "object"
              ? (watched.task as Data)
              : "id" in watched
                ? (watched as Data)
                : undefined
            : undefined;
        if (!watchedRecord || watchedRecord.id !== task.id)
          throw new UiMessageError({ id: "errors.taskObservation" });
        setConfirmedWatch({ ...confirmation, task: watchedRecord });
      })
      .catch((cause) => {
        if (live) {
          setConfirmedWatch(null);
          setError(errorText(t, cause));
        }
      });
    return () => {
      live = false;
      if (!taskConnected) return;
      void action("manage", {
        projectId: project.id,
        executionProjectId,
        operation: "taskUnwatch",
        taskId: task.id,
        viewId,
      }).catch(() => {});
    };
  }, [
    action,
    readable,
    project?.id,
    executionProjectId,
    taskConnected,
    taskGeneration,
    listedTask?.revision,
    listedTask?.channelSequence,
    task?.id,
    viewId,
    detailAttempt,
  ]);
  useLayoutEffect(() => {
    const owner = task && project ? `${project.id}:${task.id}` : "";
    if (loadedChannelOwner.current === owner) return;
    loadedChannelOwner.current = owner;
    channelEpoch.current++;
    setMessages([]);
    setChannelError("");
  }, [project?.id, task?.id]);
  useEffect(() => {
    if (!task || !project || !readable) return;
    void readChannel(project.id, task.id, executionProjectId);
    return () => {
      channelEpoch.current++;
    };
  }, [
    readable,
    taskGeneration,
    project?.id,
    executionProjectId,
    readChannel,
    task?.channelSequence,
    task?.id,
  ]);
  return {
    task,
    project,
    taskConnected,
    taskGeneration,
    executionProjectId,
    detailsReady,
    retryDetails: () => {
      setError("");
      setDetailAttempt((attempt) => attempt + 1);
    },
    ownerFailed,
    busy,
    pending,
    disabled,
    control,
    messages,
    channelError,
    runs,
  };
}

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
  const [channelError, setChannelError] = useState("");
  const [confirmedWatch, setConfirmedWatch] = useState<{
    owner: string;
    executionProjectId?: string;
    generation: number | string;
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
  const watchConfirmed =
    confirmedWatch?.owner === selected &&
    confirmedWatch?.executionProjectId === executionProjectId &&
    confirmedWatch?.generation === taskGeneration;
  const watchedTask = watchConfirmed ? confirmedWatch?.task : undefined;
  const task =
    controlView && taskKey(controlView) === selected
      ? controlView
      : watchedTask && listedTask
        ? {
            ...watchedTask,
            projectId: listedTask.projectId,
            executionProjectId: listedTask.executionProjectId,
            executionConnected: taskConnected,
            executionCore: liveTask?.executionCore,
            projectName: listedTask.projectName,
            scope: listedTask.scope,
          }
        : listedTask;
  const project = projects.find((p) => p.id === task?.projectId);
  const ownerFailed = !!project && failedProjects.includes(project.id);
  const detailsReady = !!task && !!watchedTask && connected && taskConnected && !ownerFailed;
  const pending =
    project?.pending?.filter(
      (p: Data) => p.method.startsWith("areal/task/") || p.method === "areal/channel/reply",
    ) ?? [];
  const disabled =
    !detailsReady || busy || pending.length > 0 || listedTask?.revision > task?.revision;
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
    detailsReady,
    project,
    executionProjectId,
    taskGeneration,
    task,
    selected,
    target,
    selection,
  });
  useEffect(() => {
    if (!task || !connected || !project || !taskConnected || ownerFailed) return;
    let live = true;
    const confirmation = {
      owner: taskKey(task),
      executionProjectId,
      generation: taskGeneration,
    };
    void action("manage", {
      projectId: project.id,
      executionProjectId,
      operation: "taskWatch",
      taskId: task.id,
      viewId,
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
    connected,
    ownerFailed,
    project?.id,
    executionProjectId,
    taskConnected,
    taskGeneration,
    listedTask?.revision,
    listedTask?.channelSequence,
    task?.id,
    viewId,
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
    if (!task || !project || !detailsReady) return;
    void readChannel(project.id, task.id, executionProjectId);
    return () => {
      channelEpoch.current++;
    };
  }, [detailsReady, project?.id, executionProjectId, readChannel, task?.channelSequence, task?.id]);
  return {
    task,
    project,
    taskConnected,
    taskGeneration,
    executionProjectId,
    detailsReady,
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

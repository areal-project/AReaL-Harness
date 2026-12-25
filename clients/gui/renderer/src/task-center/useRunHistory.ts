import { UiMessageError } from "../i18n/uiMessage.js";
import type { Data, Action } from "../services.js";
import { useEffect, useRef, useState, type RefObject } from "react";
import type { TaskTarget } from "./types.js";
import { currentErrorText } from "../errors/currentErrorText.js";

type HistoryReadMode = "head" | "more" | "refresh";
type RunHistory = {
  owner: string;
  enabled: boolean | null;
  runNow: boolean;
  data: Data[];
  nextCursor: string | null;
  runCount: number;
  headRunCount: number;
  pending: boolean;
  error: string;
  retryMode: HistoryReadMode;
  needsRefresh: boolean;
};

const emptyRunHistory = (owner = ""): RunHistory => ({
  owner,
  enabled: null,
  runNow: false,
  data: [],
  nextCursor: null,
  runCount: 0,
  headRunCount: 0,
  pending: false,
  error: "",
  retryMode: "head",
  needsRefresh: false,
});
export const mergeRuns = (previous: Data[], next: Data[]) => [
  ...new Map([...previous, ...next].map((run) => [run.id, run])).values(),
];

export function useRunHistory({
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
}: {
  action: Action;
  connected: boolean;
  detailsReady: boolean;
  project?: Data;
  executionProjectId?: string;
  taskGeneration: string | number;
  task?: Data;
  selected: string;
  target?: TaskTarget;
  selection: RefObject<{ selected: string; target?: TaskTarget }>;
}) {
  const [history, setHistory] = useState<RunHistory>(() => emptyRunHistory());
  const historyEpoch = useRef(0);
  const readRuns = useRef<(mode?: HistoryReadMode) => Promise<void>>(async () => {});
  useEffect(() => {
    const epoch = ++historyEpoch.current;
    const owner = task && project ? `${project.id}:${task.id}` : "";
    setHistory((previous) =>
      previous.owner === owner && detailsReady ? previous : emptyRunHistory(owner),
    );
    readRuns.current = async () => {};
    if (!task || !project || !detailsReady) return;
    const projectId = project.id,
      taskId = task.id;
    let enabled: boolean | null = null,
      loading = false;
    let cursor: string | null = null,
      headRunCount: number | null = null;
    const seenCursors = new Set<string>();
    const current = () => historyEpoch.current === epoch && selection.current.selected === owner;
    const read = async (mode: HistoryReadMode = "head") => {
      const more = mode === "more";
      if (!current() || loading || (more && !cursor)) return;
      loading = true;
      setHistory((previous) => ({ ...previous, pending: true, error: "", retryMode: mode }));
      try {
        if (enabled === null) {
          const capabilities = await action("manage", {
            projectId,
            executionProjectId,
            operation: "taskHistoryCapabilities",
          });
          if (!current()) return;
          enabled = capabilities.enabled === true;
          setHistory((previous) => ({
            ...previous,
            enabled,
            runNow: capabilities.runNow === true,
          }));
        }
        if (!enabled) return;
        const page = await action("manage", {
          projectId,
          executionProjectId,
          operation: "taskRuns",
          taskId,
          ...(more ? { cursor } : {}),
          limit: 100,
        });
        if (!current()) return;
        if (
          !Array.isArray(page.data) ||
          !Number.isSafeInteger(page.runCount) ||
          page.runCount < 0 ||
          typeof page.hasMore !== "boolean" ||
          (page.hasMore &&
            (typeof page.nextCursor !== "string" ||
              !page.nextCursor ||
              (more && (page.nextCursor === cursor || seenCursors.has(page.nextCursor)))))
        )
          throw new UiMessageError({ id: "errors.historyPage" });
        const reset = mode === "refresh" || headRunCount === null;
        const gap =
          !more &&
          !reset &&
          headRunCount !== null &&
          page.runCount - headRunCount > page.data.length;
        if (more && cursor) seenCursors.add(cursor);
        if (reset) seenCursors.clear();
        if (more || reset) cursor = page.hasMore ? page.nextCursor : null;
        if (!more) headRunCount = page.runCount;
        setHistory((previous) => ({
          ...previous,
          data: mode === "refresh" ? page.data : mergeRuns(previous.data, page.data),
          nextCursor: cursor,
          runCount: Math.max(previous.runCount, page.runCount),
          headRunCount: more ? previous.headRunCount : page.runCount,
          needsRefresh: reset ? false : previous.needsRefresh || gap,
        }));
      } catch (cause) {
        if (current()) setHistory((previous) => ({ ...previous, error: currentErrorText(cause) }));
      } finally {
        loading = false;
        if (current()) setHistory((previous) => ({ ...previous, pending: false }));
      }
    };
    readRuns.current = read;
    void read();
    return () => {
      historyEpoch.current++;
    };
  }, [action, connected, detailsReady, project?.id, executionProjectId, taskGeneration, task?.id]);
  useEffect(() => {
    if (
      history.owner === selected &&
      history.enabled &&
      !history.pending &&
      !history.error &&
      task?.runCount > history.headRunCount
    )
      void readRuns.current();
  }, [
    history.owner,
    history.enabled,
    history.pending,
    history.error,
    history.headRunCount,
    selected,
    task?.runCount,
  ]);
  const historyRuns = history.owner === selected ? history.data : [];
  const displayedRuns = mergeRuns(historyRuns, task?.runs ?? []).sort(
    (a, b) => b.scheduledAt - a.scheduledAt || String(b.id).localeCompare(String(a.id)),
  );
  const [targetRead, setTargetRead] = useState<{
    target: typeof target;
    epoch: number;
    status: "pending" | "ready" | "error";
    error: string;
  } | null>(null);
  useEffect(() => {
    if (
      !target?.runId ||
      (targetRead?.target === target && targetRead.epoch === historyEpoch.current) ||
      !history.enabled ||
      history.owner !== selected ||
      selected !== `${target.projectId}:${target.taskId}` ||
      displayedRuns.some((run) => run.id === target.runId)
    )
      return;
    const epoch = historyEpoch.current;
    setTargetRead({ target, epoch, status: "pending", error: "" });
    void action("manage", {
      projectId: target.projectId,
      executionProjectId,
      operation: "taskRun",
      taskId: target.taskId,
      runId: target.runId,
    })
      .then((run) => {
        if (
          epoch !== historyEpoch.current ||
          selection.current.selected !== history.owner ||
          selection.current.target !== target
        )
          return;
        if (run.id !== target.runId) throw new UiMessageError({ id: "errors.historyTarget" });
        setHistory((previous) => ({ ...previous, data: mergeRuns(previous.data, [run]) }));
        setTargetRead({ target, epoch, status: "ready", error: "" });
      })
      .catch((cause) => {
        if (
          epoch === historyEpoch.current &&
          selection.current.selected === history.owner &&
          selection.current.target === target
        )
          setTargetRead({ target, epoch, status: "error", error: currentErrorText(cause) });
      });
  }, [
    action,
    target,
    targetRead,
    selected,
    executionProjectId,
    history.enabled,
    history.owner,
    displayedRuns,
  ]);
  return { history, readRuns, displayedRuns, targetRead, setTargetRead, historyEpoch };
}

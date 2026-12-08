import { dataItems } from "../data-shapes.js";
import type { Data } from "../services.js";
import type { Translate } from "../i18n/IntlProvider.js";
import { taskUserState } from "../state/userStates.js";
import { hasUnsettledWorkers } from "../ScheduledTasks.js";

export const terminal = (run?: Data) =>
  !!run && ["completed", "failed", "cancelled"].includes(run.status);
const missedOnce = (task: Data) =>
  task.lastTriggerDecision?.outcome?.kind === "missedWindow" &&
  task.nextRunAt == null &&
  !(task.hasUnsettledWork ?? dataItems(task.runs).some((run: Data) => !terminal(run)));
export const finished = (task: Data) =>
  (terminal(task.latestRun ?? task.runs?.at(-1)) || missedOnce(task)) && task.nextRunAt == null;
// Task flags acknowledge durable control intent. Run and worker facts describe
// whether execution has actually stopped; a receipt alone cannot settle it.
const stopping = (task: Data) =>
  task.cancelled &&
  (task.hasUnsettledWork ??
    dataItems(task.runs).some(
      (run: Data) =>
        hasUnsettledWorkers(run) || (!terminal(run) && (task.cancelled || run.status !== "paused")),
    ));
export const date = (seconds: number | null, zone?: string) => {
  if (seconds == null) return "—";
  try {
    return new Date(seconds * 1000).toLocaleString(
      undefined,
      zone ? { timeZone: zone } : undefined,
    );
  } catch {
    return new Date(seconds * 1000).toLocaleString(undefined, { timeZone: "UTC" });
  }
};

// Shutdown can retain a paused flag on finished tasks. Preserve the outcome;
// a recurring schedule with another run still has a meaningful paused state.
// 列表只显示用户状态（state/userStates.ts）；停止或暂停还在结算时如实说“正在…”。
export const taskStatus = (task: Data, t: Translate) =>
  t(
    stopping(task)
      ? task.cancelled
        ? "operations.schedules.statusCancelling"
        : "operations.schedules.statusPausing"
      : taskUserState(task).message,
  );
export const taskKey = (task: Data) => `${task.projectId}:${task.id}`;
/** 无项目任务的子目录名：日期、指令开头几个字和短 id，例如 2026-11-03-每天review代码-1a2b3c4d。 */
export function taskFolderName(objective: string, requestId: string, now = new Date()) {
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const words = objective
    .split(/\r?\n/, 1)[0]
    .replace(/[\\/:*?"<>|.\s]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
  return [date, words, requestId.replace(/-/g, "").slice(0, 8)].filter(Boolean).join("-");
}

export const projectLabel = (project: Data) =>
  project.name ?? project.root?.split(/[\\/]/).pop() ?? "项目";

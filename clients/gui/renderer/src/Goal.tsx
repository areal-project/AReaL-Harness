import { Textarea, Button } from "@areal/ui-web";
import { useI18n } from "./i18n/IntlProvider.js";
import { useEffect, useRef, useState } from "react";
import { Maximize2, PauseCircle, PlayCircle, RotateCcw, Target, Trash2 } from "lucide-react";
import { ControlHintTooltip } from "./ControlHintTooltip.js";
import { useReadOnly, useTaskReadOnly } from "./PlatformReadContext.js";
import { currentErrorText } from "./errors/currentErrorText.js";
import { goalBudgetMessage } from "./conversationPresentation.js";
import { GoalUsageSummary } from "./GoalUsage.js";
import { goalReportItems } from "./data-shapes.js";
import { canRetryScheduledRun, scheduledRunTask } from "./scheduleText.js";

export const goalControlError = (cause: unknown) => {
  const message = cause instanceof Error ? cause.message : ""; // raw-error-ok: 仅匹配已知错误码，兜底经 currentErrorText 格式化
  if (message.includes("unknown field `inferLimits`"))
    return "当前 Core 不支持读取停止条件，请更新后重试。草稿已保留。";
  if (message.includes("prompt limits cannot replace a recurring Task budget"))
    return "周期任务的总 Token 预算不能通过修改目标解除。草稿已保留。";
  if (message.includes("increase exhausted goal budget before resuming"))
    return "目标预算已用尽，请先在「编辑目标」中调高预算后再恢复。";
  return message.includes("TASK_TOKEN_BUDGET")
    ? "当前运行的 Token 预算不能超过周期任务的剩余额度。"
    : currentErrorText(cause);
};
import type { Action, Data, ManagementRequest } from "./services.js";
import "./Goal.layout.css";
import "@areal/harness-ui/goal.css";

type GoalState = import("./services.js").ManagementResponseMap["goal"];
type Goal = NonNullable<GoalState["goal"]>;
type GoalStatus = Goal["status"];
type Props = { project: Data; thread: Data; action: Action };
const labels: Record<GoalStatus, string> = {
  active: "进行中的目标",
  paused: "已暂停的目标",
  blocked: "目标受阻",
  completed: "目标已完成",
  budgetLimited: "目标已达到预算",
  failed: "目标失败",
};
const reasons: Record<string, string> = {
  user: "已由你暂停",
  interrupted: "运行已中断",
  usageUnknown: "存在未确认的用量，请核对后恢复",
  progressUnreported: "连续运行未报告进度，目标已暂停",
  goalBudget: "已达到目标预算，请调整停止条件后恢复",
};
const stateOf = (thread: Data): GoalState =>
  thread.goals ?? { revision: 0, eventSequence: 0, goal: null };
const duration = (seconds: number) => `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;
function executionProjectOf(task: Data | undefined): string | undefined {
  return typeof task?.executionProjectId === "string" && task.executionProjectId
    ? task.executionProjectId
    : undefined;
}

function taskTouchesThread(task: Data, threadId: string): boolean {
  if (task?.mode !== "scheduled") return false;
  if (task.threadId === threadId || task.sourceThreadId === threadId) return true;
  const runs: Data[] = [
    ...(Array.isArray(task.runs) ? task.runs : []),
    ...(task.activeRun ? [task.activeRun] : []),
    ...(task.latestRun ? [task.latestRun] : []),
  ];
  return runs.some((run) => run?.threadId === threadId);
}

export function resolveGoalControlRequest({
  operation,
  project,
  threadId,
  goalId,
  revision,
}: {
  operation: "goalPause" | "goalResume" | "goalClear";
  project: Data;
  threadId: string;
  goalId: string;
  revision: number;
}): {
  request: ManagementRequest;
  scheduled: boolean;
  executionProjectId?: string;
  taskId?: string;
} {
  const scheduledTask = scheduledRunTask(project.state?.tasks, goalId);
  const scheduledRun = Array.isArray(scheduledTask?.runs)
    ? scheduledTask.runs.find((run: Data) => run?.goalId === goalId)
    : undefined;
  // 周期定时任务的运行由 Task 统筹恢复，必须走 taskResumeRun 写入 resumeRequested 后再拉起 Goal。
  if (operation === "goalResume" && scheduledTask && scheduledRun) {
    const executionProjectId = executionProjectOf(scheduledTask);
    return {
      scheduled: true,
      executionProjectId,
      taskId: String(scheduledTask.id),
      request: {
        projectId: String(project.id),
        ...(executionProjectId ? { executionProjectId } : {}),
        operation: "taskResumeRun",
        taskId: String(scheduledTask.id),
        expectedRevision: Number(scheduledTask.revision),
        expectedRunId: String(scheduledRun.id),
      },
    };
  }
  return {
    scheduled: false,
    request: {
      projectId: String(project.id),
      threadId,
      operation,
      goalId,
      expectedRevision: revision,
    },
  };
}

function candidateRunsForThread(task: Data, threadId: string): Data[] {
  const seen = new Set<string>();
  const runs: Data[] = [];
  for (const run of [
    ...(task.activeRun ? [task.activeRun] : []),
    ...(task.latestRun ? [task.latestRun] : []),
    ...(Array.isArray(task.runs) ? task.runs : []),
  ]) {
    if (!run || (run.threadId && run.threadId !== threadId)) continue;
    const key = typeof run.id === "string" && run.id ? run.id : `${runs.length}`;
    if (seen.has(key)) continue;
    seen.add(key);
    runs.push(run);
  }
  return runs;
}

function candidatePriority(task: Data, threadId: string): [number, number] {
  const runs = candidateRunsForThread(task, threadId);
  let bestTier = 0;
  let bestTime = 0;
  for (const run of runs) {
    const time = Number(run.startedAt ?? run.scheduledAt ?? 0);
    const tier = canRetryScheduledRun(task, run)
      ? 3
      : run.status === "blocked" || run.status === "paused"
        ? 2
        : 1;
    if (tier > bestTier || (tier === bestTier && time > bestTime)) {
      bestTier = tier;
      bestTime = time;
    }
  }
  return [bestTier, bestTime];
}

function pickScheduledGoalCandidate(candidates: Data[], threadId: string): Data | undefined {
  let best: Data | undefined;
  let bestTier = -1;
  let bestTime = -1;
  for (const candidate of candidates) {
    if (typeof candidate?.id !== "string" || !candidate.id) continue;
    const [tier, time] = candidatePriority(candidate, threadId);
    if (!best || tier > bestTier || (tier === bestTier && time > bestTime)) {
      best = candidate;
      bestTier = tier;
      bestTime = time;
    }
  }
  return best;
}

/**
 * 解析 Goal 控制请求：目录行不含 goalId 且可能尚未加载，恢复前按需读取最匹配的单个权威任务详情确认归属并保留工作树 executionProjectId。
 */
export async function resolveAuthoritativeGoalControlRequest({
  operation,
  project,
  threadId,
  goalId,
  revision,
  action,
}: {
  operation: "goalPause" | "goalResume" | "goalClear";
  project: Data;
  threadId: string;
  goalId: string;
  revision: number;
  action: Action;
}): Promise<{
  request: ManagementRequest;
  scheduled: boolean;
  executionProjectId?: string;
  taskId?: string;
}> {
  const direct = resolveGoalControlRequest({ operation, project, threadId, goalId, revision });
  if (operation !== "goalResume" || direct.scheduled) return direct;

  let candidates: Data[] = [];
  if (project.state?.tasks && typeof project.state.tasks === "object") {
    candidates = Object.values<Data>(project.state.tasks).filter((task) =>
      taskTouchesThread(task, threadId),
    );
  } else {
    try {
      const observed = await action("tasks", {
        operation: "observe",
        projectId: String(project.id),
      });
      if (Array.isArray(observed?.data)) {
        candidates = observed.data.filter((task: Data) => taskTouchesThread(task, threadId));
      }
    } catch (cause) {
      // Remote 网页只支持直接控制会话 Goal，不提供任务目录观察接口；其余真实错误继续抛出避免误发 goalResume。
      const desktopOnlyMessage = "此操作请在桌面处理";
      const reasonText = cause instanceof Error ? cause.message : ""; // raw-error-ok: 仅匹配远端不支持的桌面操作
      if (reasonText !== desktopOnlyMessage) {
        throw cause;
      }
      return direct;
    }
  }

  // 同一对话同时只存在一个可恢复的 Goal，挑选最匹配的单个定时任务做一次权威读取，避免循环扇出 RPC。
  const candidate = pickScheduledGoalCandidate(candidates, threadId);
  if (!candidate) return direct;

  const executionProjectId = executionProjectOf(candidate);
  const detail = await action("manage", {
    projectId: String(project.id),
    ...(executionProjectId ? { executionProjectId } : {}),
    operation: "task",
    taskId: candidate.id,
  });
  const matchedRun = Array.isArray(detail?.runs)
    ? detail.runs.find((run: Data) => run?.goalId === goalId)
    : undefined;
  if (!matchedRun) return direct;
  if (!canRetryScheduledRun(detail, matchedRun)) {
    throw Object.assign(new Error("目标状态已更新，请刷新后重试。"), {
      code: "TARGET_CHANGED",
    });
  }
  return {
    scheduled: true,
    executionProjectId,
    taskId: String(detail.id),
    request: {
      projectId: String(project.id),
      ...(executionProjectId ? { executionProjectId } : {}),
      operation: "taskResumeRun",
      taskId: String(detail.id),
      expectedRevision: Number(detail.revision),
      expectedRunId: String(matchedRun.id),
    },
  };
}

const pendingGoal = (project: Data, thread: Data, scheduledTaskId?: string) =>
  Array.isArray(project.pending) &&
  project.pending.some(
    (entry: Data) =>
      entry.params?.threadId === thread.id ||
      (scheduledTaskId &&
        entry.params?.taskId === scheduledTaskId &&
        entry.method?.startsWith("areal/task/")),
  );

export function GoalCard({ project, thread, action, onEdit }: Props & { onEdit: () => void }) {
  const readOnly = useReadOnly();
  const taskReadOnly = useTaskReadOnly();
  const { goal, revision } = stateOf(thread);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const locked = useRef(false);
  useEffect(() => {
    if (readOnly || !goal || (goal.status !== "active" && !goal.settling)) return;
    let cancelled = false,
      reading = false;
    const refresh = async () => {
      if (cancelled || reading) return;
      reading = true;
      try {
        await action("manage", { projectId: project.id, threadId: thread.id, operation: "goal" });
      } catch {
        /* Connection errors belong to the existing reconnect UI. */
      } finally {
        reading = false;
      }
    };
    // Usage changes between lifecycle events; read Core while work is active.
    void refresh();
    const interval = window.setInterval(() => void refresh(), 3000);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [action, project.id, thread.id, goal?.status, goal?.settling, readOnly]);
  if (!goal) return null;
  const scheduledTask =
    scheduledRunTask(project.state?.tasks, goal.id) ??
    (project.state?.tasks && typeof project.state.tasks === "object"
      ? Object.values<Data>(project.state.tasks).find((task) => taskTouchesThread(task, thread.id))
      : undefined);
  const scheduledRun = Array.isArray(scheduledTask?.runs)
    ? scheduledTask.runs.find((run: Data) => run?.goalId === goal.id)
    : undefined;
  const resumeDisabled = scheduledRun
    ? taskReadOnly || !canRetryScheduledRun(scheduledTask, scheduledRun)
    : readOnly && (!scheduledTask || taskReadOnly);
  const disabled =
    busy ||
    pendingGoal(project, thread, scheduledTask?.id) ||
    !project.state?.connected ||
    thread.desktop?.archived;
  const control = async (operation: "goalPause" | "goalResume" | "goalClear") => {
    if (locked.current || disabled) return;
    if (operation === "goalResume" ? resumeDisabled : readOnly) return;
    locked.current = true;
    setBusy(true);
    setError("");
    let resolved: Awaited<ReturnType<typeof resolveAuthoritativeGoalControlRequest>> | undefined;
    try {
      resolved = await resolveAuthoritativeGoalControlRequest({
        operation,
        project,
        threadId: thread.id,
        goalId: goal.id,
        revision,
        action,
      });
      // 目录行可能只有 threadId。详情确认归属后，按实际写入路径再次检查权限。
      if (resolved.scheduled ? taskReadOnly : readOnly) return;
      await action("manage", resolved.request);
      if (resolved.scheduled) {
        window.dispatchEvent(
          new CustomEvent("areal-scheduled-tasks-changed", { detail: project.id }),
        );
      }
    } catch (cause) {
      setError(goalControlError(cause));
      if (resolved?.scheduled && resolved.taskId) {
        await action("manage", {
          projectId: String(project.id),
          ...(resolved.executionProjectId
            ? { executionProjectId: resolved.executionProjectId }
            : {}),
          operation: "task",
          taskId: resolved.taskId,
        }).catch(() => {});
        window.dispatchEvent(
          new CustomEvent("areal-scheduled-tasks-changed", { detail: project.id }),
        );
      }
    } finally {
      locked.current = false;
      setBusy(false);
    }
  };
  return (
    <section className="goal-dock" data-testid="goal-card" aria-label="当前目标">
      <div className="goal-strip">
        <div className="flex min-w-0 flex-1">
          <Button
            type="button"
            variant="row"
            size="none"
            className="h-control-sm min-w-0 flex-1 gap-1"
            disabled={readOnly}
            onClick={readOnly ? undefined : onEdit}
          >
            <Target size={14} className="shrink-0" aria-hidden="true" />
            <span className="goal-status">{labels[goal.status]}</span>
            <span className="goal-objective">{goal.objective}</span>
            <span className="goal-elapsed">{duration(goal.usage.timeUsedSeconds)}</span>
          </Button>
        </div>
        <ControlHintTooltip
          title={goal.status === "active" || goal.settling ? "暂停目标后可清除" : "清除目标"}
        >
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="清除目标"
            disabled={readOnly || disabled || goal.status === "active" || goal.settling}
            onClick={() => void control("goalClear")}
          >
            <Trash2 />
          </Button>
        </ControlHintTooltip>
        {goal.status !== "completed" && (
          <ControlHintTooltip title={goal.status === "active" ? "暂停目标" : "恢复目标"}>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={goal.status === "active" ? "暂停目标" : "恢复目标"}
              disabled={
                disabled || goal.settling || (goal.status === "active" ? readOnly : resumeDisabled)
              }
              onClick={() => void control(goal.status === "active" ? "goalPause" : "goalResume")}
            >
              {goal.status === "active" ? <PauseCircle /> : <PlayCircle />}
            </Button>
          </ControlHintTooltip>
        )}
        <ControlHintTooltip title="编辑目标">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="编辑目标"
            disabled={readOnly}
            onClick={readOnly ? undefined : onEdit}
          >
            <Maximize2 />
          </Button>
        </ControlHintTooltip>
      </div>
      {(goal.reason ||
        goal.settling ||
        goal.waitingForInput ||
        goal.waitingForAgents ||
        goal.waitingForCapacity) && (
        <p className="goal-detail" role="status">
          {goal.settling
            ? "正在等待运行结束…"
            : goal.waitingForInput
              ? "等待回答"
              : goal.waitingForAgents
                ? "等待子任务"
                : goal.waitingForCapacity
                  ? "等待可用执行容量"
                  : (goalBudgetMessage(goal.reason) ?? reasons[goal.reason ?? ""] ?? goal.reason)}
        </p>
      )}
      {error && (
        <p className="goal-detail text-destructive" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

type Draft = { objective: string };
const draftOf = (goal: Goal | null): Draft => ({ objective: goal?.objective ?? "" });
const isDraft = (value: unknown): value is Draft =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as Record<string, unknown>).objective === "string";
function loadDraft(key: string, goal: Goal | null): { base: Draft; draft: Draft } {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null");
    if (isDraft(saved?.base) && isDraft(saved?.draft))
      return {
        base: { objective: saved.base.objective },
        draft: { objective: saved.draft.objective },
      };
  } catch {
    /* Ignore a malformed local draft. */
  }
  const current = draftOf(goal);
  return { base: current, draft: current };
}
export function GoalEditor({ project, thread, action }: Props) {
  const readOnly = useReadOnly();
  const { t, intl } = useI18n();
  const { goal, revision } = stateOf(thread);
  const draftKey = `areal-gui:goal-draft:${project.id}:${thread.id}:${goal?.id ?? "new"}`;
  const [initial] = useState(() => loadDraft(draftKey, goal));
  const [base, setBase] = useState(initial.base);
  const [draft, setDraft] = useState(initial.draft);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const saving = useRef(false);
  const dirty = JSON.stringify(draft) !== JSON.stringify(base);
  const current = draftOf(goal);
  const conflict = JSON.stringify(current) !== JSON.stringify(base);
  useEffect(() => {
    if (!dirty) {
      setBase(draftOf(goal));
      setDraft(draftOf(goal));
    }
  }, [goal?.objective, goal?.tokenBudget, goal?.maxTurns, goal?.maxActiveSeconds]);
  const change = (key: keyof Draft, value: string) => {
    const next = { ...draft, [key]: value };
    setDraft(next);
    localStorage.setItem(draftKey, JSON.stringify({ base, draft: next }));
  };
  const restore = () => {
    setBase(current);
    setDraft(current);
    localStorage.removeItem(draftKey);
    setError("");
  };
  const active =
    goal?.status === "active" ||
    goal?.settling ||
    thread.turns?.some((turn: Data) => turn.status === "inProgress");
  const save = async () => {
    if (readOnly || saving.current || active || conflict || !draft.objective.trim()) return;
    setError("");
    saving.current = true;
    setBusy(true);
    try {
      const result: GoalState = await action("manage", {
        projectId: project.id,
        threadId: thread.id,
        ...(goal ? { operation: "goalUpdate", goalId: goal.id } : { operation: "goalCreate" }),
        expectedRevision: revision,
        objective: draft.objective,
        inferLimits: true,
      });
      localStorage.removeItem(draftKey);
      setBase(draftOf(result.goal));
      setDraft(draftOf(result.goal));
    } catch (cause) {
      setError(goalControlError(cause));
    } finally {
      saving.current = false;
      setBusy(false);
    }
  };
  return (
    <section className="goal-editor" aria-label={goal ? "编辑目标" : "设置目标"}>
      <Textarea
        variant="bare"
        aria-label="目标"
        value={draft.objective}
        maxLength={4000}
        placeholder="描述你希望完成的目标"
        disabled={readOnly || busy || goal?.status === "completed"}
        onChange={(event) => change("objective", event.target.value)}
      />
      {goal && (
        <p className="goal-editor-notice">
          {intl.formatNumber(goal.usage.tokensUsed)} Token 已使用 · {goal.usage.turnsStarted} 轮 ·{" "}
          {duration(goal.usage.timeUsedSeconds)}
        </p>
      )}
      {goal && (
        <>
          <GoalUsageSummary usage={goal.usage} label="目标用量" />
          <p className="goal-editor-notice">
            {goal.limitsPending
              ? "停止条件等待 Core 确认"
              : `当前停止条件：Token ${goal.tokenBudget ?? "未设置"} · 轮次 ${goal.maxTurns ?? "未设置"} · 活动时间 ${goal.maxActiveSeconds == null ? "未设置" : `${goal.maxActiveSeconds} 秒`}`}
          </p>
          {goal.report && (
            <section className="goal-editor-report" aria-label={t("common.goal.progress")}>
              <h4>{t("common.goal.progress")}</h4>
              <p>{goal.report.summary}</p>
              {goal.report.blocker && <p role="status">受阻原因：{goal.report.blocker}</p>}
              {goalReportItems(goal.report.evidence).length > 0 && (
                <>
                  <p>确认依据</p>
                  <ul>
                    {goalReportItems(goal.report.evidence).map((item, index) => (
                      <li key={index}>{item}</li>
                    ))}
                  </ul>
                </>
              )}
              {goalReportItems(goal.report.remaining).length > 0 && (
                <>
                  <p>剩余工作</p>
                  <ul>
                    {goalReportItems(goal.report.remaining).map((item, index) => (
                      <li key={index}>{item}</li>
                    ))}
                  </ul>
                </>
              )}
            </section>
          )}
        </>
      )}
      {goal && (!goal.usage.accountingComplete || goal.usage.unknownRequests > 0) && (
        <p className="goal-editor-notice" role="status">
          用量尚未结算完整，剩余额度不能作为最终消费结果。
        </p>
      )}
      {active && (
        <p className="goal-editor-notice">
          暂停目标并等待当前运行结束后，可以保存修改。草稿会保留。
        </p>
      )}
      {conflict && dirty && (
        <p role="alert">目标已在其他位置修改。草稿已保留，请核对后还原到最新目标再编辑。</p>
      )}
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      <footer>
        <span>
          {busy ? "保存中…" : dirty ? "未保存的修改" : goal ? "已保存" : "设置后开始执行"}
        </span>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="还原"
          disabled={busy || (!dirty && !conflict)}
          onClick={restore}
        >
          <RotateCcw />
        </Button>
        <Button
          variant="default"
          size="sm"
          disabled={
            readOnly ||
            busy ||
            active ||
            pendingGoal(project, thread) ||
            !project.state?.connected ||
            thread.desktop?.archived ||
            goal?.status === "completed" ||
            conflict ||
            !draft.objective.trim() ||
            (!!goal && !dirty)
          }
          onClick={() => void save()}
        >
          {goal ? "保存" : "开始目标"}
        </Button>
      </footer>
    </section>
  );
}

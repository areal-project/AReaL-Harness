import type { Data } from "./services.js";

export type RetryProgress = {
  id: string;
  attempts: number;
  state: "waiting" | "retrying" | "recovered" | "exhausted" | "stopped";
  delayMs?: number;
  error?: string;
  afterItemId?: string | null;
};

export type SettledRetryProgress = RetryProgress & {
  state: "recovered" | "exhausted" | "stopped";
};

export type TurnTimelineNotice =
  | {
      id: string;
      type: "timelineNotice";
      noticeKind: "compaction";
      activity: Data;
      afterItemId?: string | null;
    }
  | {
      id: string;
      type: "timelineNotice";
      noticeKind: "retry";
      retry: SettledRetryProgress;
      afterItemId?: string | null;
    };

export function isTurnTimelineNotice(item: Data | undefined): item is TurnTimelineNotice {
  return (
    !!item &&
    item.type === "timelineNotice" &&
    (item.noticeKind === "compaction" || item.noticeKind === "retry")
  );
}

export function runningCompaction(turn: Data): boolean {
  const activities = Array.isArray(turn.trace?.activities) ? turn.trace.activities : [];
  return activities.some(
    (activity: Data) => activity?.kind === "compaction" && activity.status === "running",
  );
}

export function retryProgress(turn: Data): RetryProgress[] {
  const requests = new Map<string, Data[]>();
  for (const activity of turn.trace?.activities ?? []) {
    if (!activity.logicalId || !["model", "retryWait"].includes(activity.kind)) continue;
    const entries = requests.get(activity.logicalId) ?? [];
    entries.push(activity);
    requests.set(activity.logicalId, entries);
  }
  return [...requests].flatMap(([id, entries]) => {
    const models = entries.filter((entry) => entry.kind === "model");
    const last = entries.at(-1)!;
    const model = models.at(-1);
    if (
      !entries.some((entry) => entry.kind === "retryWait" || entry.retryDisposition === "exhausted")
    )
      return [];
    const state =
      model?.status === "completed" && last === model
        ? "recovered"
        : last.retryDisposition === "exhausted" && turn.status !== "inProgress"
          ? "exhausted"
          : turn.status !== "inProgress"
            ? "stopped"
            : last.kind === "retryWait" && last.status === "running"
              ? "waiting"
              : "retrying";
    const anchored = entries.find(
      (entry) => typeof entry.afterItemId === "string" && entry.afterItemId,
    );
    const hasAfterField = entries.some((entry) => Object.hasOwn(entry, "afterItemId"));
    const lastError = [...entries]
      .reverse()
      .find((entry) => typeof entry.error === "string" && entry.error.trim())
      ?.error?.trim();
    return [
      {
        id,
        attempts: models.length,
        state,
        delayMs: last.retryDelayMs,
        ...(lastError ? { error: lastError } : {}),
        ...(anchored
          ? { afterItemId: anchored.afterItemId }
          : hasAfterField
            ? { afterItemId: null }
            : {}),
      },
    ];
  });
}

/** 提取本轮应按时间线锚点呈现的压缩与已结算重试事件，保持 trace.activities 的原始顺序。 */
export function turnTimelineNotices(turn: Data): TurnTimelineNotice[] {
  const activities: Data[] = Array.isArray(turn.trace?.activities) ? turn.trace.activities : [];
  if (!activities.length) return [];
  const settledRetries = new Map<string, SettledRetryProgress>();
  for (const retry of retryProgress(turn)) {
    if (retry.state === "waiting" || retry.state === "retrying") continue;
    settledRetries.set(retry.id, { ...retry, state: retry.state });
  }
  const emittedRetries = new Set<string>();
  const notices: TurnTimelineNotice[] = [];
  for (const activity of activities) {
    if (!activity || typeof activity !== "object") continue;
    if (activity.kind === "compaction") {
      // 进行中的轮次由底部唯一实时状态行表达“正在压缩上下文…”，不提前插入静态分割线。
      if (activity.status === "running" && turn.status === "inProgress") continue;
      notices.push({
        id: `compaction:${activity.id}`,
        type: "timelineNotice",
        noticeKind: "compaction",
        activity,
        afterItemId: activity.afterItemId,
      });
      continue;
    }
    if (
      typeof activity.logicalId === "string" &&
      settledRetries.has(activity.logicalId) &&
      !emittedRetries.has(activity.logicalId)
    ) {
      emittedRetries.add(activity.logicalId);
      const retry = settledRetries.get(activity.logicalId)!;
      notices.push({
        id: `retry:${retry.id}`,
        type: "timelineNotice",
        noticeKind: "retry",
        retry,
        afterItemId: retry.afterItemId,
      });
    }
  }
  return notices;
}

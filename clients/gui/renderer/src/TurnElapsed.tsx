import { Button } from "@areal/ui";
import { WorkedForDivider } from "@areal/ui/compositions";
import { useI18n } from "./i18n/IntlProvider.js";
import { useEffect, useState, type ReactNode } from "react";
import type { Data } from "./services.js";
import { ActivityIcon } from "./ActivityIcon.js";
import { executionOutcome, processItems } from "./conversationPresentation.js";

/** Terminal duration is a Core receipt, never a sum of tool execution times. */
export function completedTimeLabel(
  turn: Data,
  t: ReturnType<typeof useI18n>["t"],
): string | undefined {
  if (turn.status === "inProgress" || !Number.isSafeInteger(turn.durationMs) || turn.durationMs < 0)
    return undefined;
  const rawItems: Data[] = Array.isArray(turn.items) ? turn.items : [];
  const items = rawItems.map((item) =>
    item.type === "historyDeferred" && item.originalType === "dynamicToolCall" && item.preview
      ? item.preview
      : item,
  );
  const omittedFailures = rawItems.filter(
    (item) => item.historyOmitted === true && item.historyFailed === true,
  ).length;
  const failures =
    executionOutcome(processItems(items, turn.status), turn.status).failures + omittedFailures;
  const label = t("chat.progress.worked", { duration: durationText(turn.durationMs, t) });
  return failures ? `${label} · ${t("chat.activity.part.failures", { count: failures })}` : label;
}

function durationText(milliseconds: number, t: ReturnType<typeof useI18n>["t"]): string {
  const seconds = Math.floor(milliseconds / 1000);
  return t("chat.progress.duration", {
    minutes: Math.floor(seconds / 60),
    seconds: seconds % 60,
  });
}

// 超过 1 分钟的长程运行轮次补充“几秒/几分前有进展”，避免用户看大时长秒表误以为卡死。
const LONG_RUN_FRESHNESS_THRESHOLD_MS = 60_000;

/** 从 Core 权威轨迹与条目时间提取本轮最近一次真实活动时间（毫秒），无记录时不猜测。 */
export function latestTurnActivityAtMs(turn: Data): number | undefined {
  let latest: number | undefined;
  const considerMs = (value: unknown) => {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) {
      latest = latest === undefined ? value : Math.max(latest, value);
    }
  };
  const activities: Data[] = Array.isArray(turn.trace?.activities) ? turn.trace.activities : [];
  for (const activity of activities) {
    if (!activity || typeof activity !== "object") continue;
    considerMs(activity.completedAtMs);
    considerMs(activity.startedAtMs);
  }
  const items: Data[] = Array.isArray(turn.items) ? turn.items : [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.updatedAt === "number" && Number.isFinite(item.updatedAt) && item.updatedAt > 0)
      considerMs(item.updatedAt * 1000);
    if (typeof item.createdAt === "number" && Number.isFinite(item.createdAt) && item.createdAt > 0)
      considerMs(item.createdAt * 1000);
  }
  return latest;
}

export function runningFreshnessLabel(
  turn: Data,
  nowMs: number,
  t: ReturnType<typeof useI18n>["t"],
): string | undefined {
  if (turn.status !== "inProgress") return undefined;
  const startedMs =
    Number.isSafeInteger(turn.startedAt) && turn.startedAt > 0 ? turn.startedAt * 1000 : undefined;
  if (startedMs === undefined || nowMs - startedMs < LONG_RUN_FRESHNESS_THRESHOLD_MS)
    return undefined;
  const lastMs = latestTurnActivityAtMs(turn);
  if (lastMs === undefined || nowMs < lastMs) return undefined;
  const ageSeconds = Math.floor((nowMs - lastMs) / 1000);
  if (ageSeconds < 15) return t("chat.progress.updatedJustNow");
  if (ageSeconds < 60) return t("chat.progress.updatedSecondsAgo", { seconds: ageSeconds });
  return t("chat.progress.updatedMinutesAgo", { minutes: Math.floor(ageSeconds / 60) });
}

/** Refresh only the display. History and reconnect retain Core's original start. */
export function TurnElapsed({
  turn,
  connected,
  awaiting = false,
  disclosure,
  indicator,
}: {
  turn: Data;
  connected: boolean;
  awaiting?: boolean;
  indicator?: ReactNode;
  disclosure?: {
    expanded: boolean;
    controls: string;
    onToggle: () => void;
  };
}) {
  const { t } = useI18n();
  const [now, setNow] = useState(Date.now);
  const running = turn.status === "inProgress";
  const hasStart = Number.isSafeInteger(turn.startedAt) && turn.startedAt > 0;
  useEffect(() => {
    // 等待用户批准的时间不算 agent 在工作，计时停在这里。
    if (!running || !connected || !hasStart || awaiting) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [turn.id, turn.startedAt, running, connected, hasStart, awaiting]);
  const label = running
    ? !connected
      ? "连接已中断，耗时待同步"
      : awaiting
        ? t("chat.progress.awaiting")
        : hasStart && now >= turn.startedAt * 1000
          ? t("chat.progress.working", {
              duration: durationText(now - turn.startedAt * 1000, t),
            })
          : undefined
    : completedTimeLabel(turn, t);
  const freshness =
    running && connected && !awaiting ? runningFreshnessLabel(turn, now, t) : undefined;
  if (!label && !disclosure) return null;
  if (!running && !disclosure && label) {
    return (
      <div className="turn-elapsed turn-progress-heading" data-testid="turn-elapsed">
        <WorkedForDivider label={label} meta={indicator} />
      </div>
    );
  }
  return (
    <div className="turn-elapsed turn-progress-heading" data-testid="turn-elapsed">
      <div className="turn-progress-label">
        {disclosure ? (
          <Button
            variant="ghost-subtle"
            size="none"
            type="button"
            aria-label={t("chat.progress.accessibleLabel", {
              label: label ?? t("chat.progress.defaultLabel"),
            })}
            aria-expanded={disclosure.expanded}
            aria-controls={disclosure.controls}
            onClick={disclosure.onToggle}
          >
            <span>{label ?? t("chat.progress.defaultLabel")}</span>
            <ActivityIcon kind="chevron" size={14} className={disclosure.expanded ? "open" : ""} />
          </Button>
        ) : (
          <span className="turn-progress-summary">{label}</span>
        )}
        {freshness && (
          <span className="turn-elapsed-freshness" data-testid="turn-elapsed-freshness">
            {`· ${freshness}`}
          </span>
        )}
        {indicator}
      </div>
      <div className="turn-progress-divider" />
    </div>
  );
}

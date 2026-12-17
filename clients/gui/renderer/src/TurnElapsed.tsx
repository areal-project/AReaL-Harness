import { Button } from "@areal/ui-web";
import { WorkedForDivider } from "@areal/harness-ui/compositions";
import { useI18n } from "./i18n/IntlProvider.js";
import { useEffect, useState, type ReactNode } from "react";
import type { Data } from "./services.js";
import { ActivityIcon } from "./ActivityIcon.js";

/** Terminal duration is a Core receipt, never a sum of tool execution times. */
export function completedTimeLabel(
  turn: Data,
  t: ReturnType<typeof useI18n>["t"],
): string | undefined {
  if (
    turn.status === "inProgress" ||
    turn.status === "interrupted" ||
    !Number.isSafeInteger(turn.durationMs) ||
    turn.durationMs < 0
  )
    return undefined;
  return t("chat.progress.worked", { duration: durationText(turn.durationMs, t) });
}

function durationText(milliseconds: number, t: ReturnType<typeof useI18n>["t"]): string {
  const seconds = Math.floor(milliseconds / 1000);
  return t("chat.progress.duration", {
    minutes: Math.floor(seconds / 60),
    seconds: seconds % 60,
  });
}

/** Refresh only the display. History and reconnect retain Core's original start. */
export function TurnElapsed({
  turn,
  connected,
  awaiting = false,
  disclosure,
  indicator,
  compactionCount = 0,
}: {
  turn: Data;
  connected: boolean;
  awaiting?: boolean;
  indicator?: ReactNode;
  compactionCount?: number;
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
    // 等待用户批准的时间不算 agent 在工作，计时停在这里；窗口隐藏时暂停 1s 轮询以节省后台主线程/合成开销。
    if (!running || !connected || !hasStart || awaiting) return;
    let timer: ReturnType<typeof setInterval> | undefined;
    const stop = () => {
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
    };
    const sync = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") {
        stop();
        return;
      }
      setNow(Date.now());
      if (timer === undefined) timer = setInterval(() => setNow(Date.now()), 1000);
    };
    sync();
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", sync);
    return () => {
      stop();
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", sync);
    };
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
  if (!label && !disclosure) return null;
  if (!running && !disclosure && label) {
    return (
      <div className="turn-elapsed turn-progress-heading" data-testid="turn-elapsed">
        <WorkedForDivider label={label} meta={indicator} />
      </div>
    );
  }
  const fallbackLabel = running
    ? t("chat.progress.defaultLabel")
    : turn.status === "interrupted"
      ? t("chat.turn.interruptedProgress")
      : t("chat.turn.completedProgress");
  const baseLabel = label ?? fallbackLabel;
  // 过程区折叠时将轮内上下文整理次数收口到标题摘要，避免外层再出现全宽压缩分隔线。
  const showCompactionSummary = compactionCount > 0 && (!disclosure || !disclosure.expanded);
  const displayLabel = showCompactionSummary
    ? `${baseLabel} · ${t("chat.progress.compactionCount", { count: compactionCount })}`
    : baseLabel;
  return (
    <div
      className={
        turn.status === "interrupted"
          ? "turn-progress-heading"
          : "turn-elapsed turn-progress-heading"
      }
      data-testid={turn.status === "interrupted" ? undefined : "turn-elapsed"}
    >
      <div className="turn-progress-label">
        {disclosure ? (
          <Button
            variant="ghost-subtle"
            size="none"
            type="button"
            aria-label={t("chat.progress.accessibleLabel", {
              label: displayLabel,
            })}
            aria-expanded={disclosure.expanded}
            aria-controls={disclosure.controls}
            onClick={disclosure.onToggle}
          >
            <span>{displayLabel}</span>
            <ActivityIcon kind="chevron" size={14} className={disclosure.expanded ? "open" : ""} />
          </Button>
        ) : (
          <span className="turn-progress-summary">{label}</span>
        )}
        {indicator}
      </div>
      <div className="turn-progress-divider" />
    </div>
  );
}

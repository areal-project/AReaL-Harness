import { Button } from "@areal/ui";
import { ActivityRow, ActivityRowStatus, ActivityRowText } from "@areal/ui/compositions";
import { Check, CircleAlert, CircleMinus } from "lucide-react";
import { ActivityIcon } from "./ActivityIcon.js";
import { ControlHintTooltip } from "./ControlHintTooltip.js";
import { useI18n } from "./i18n/IntlProvider.js";
import type { Data } from "./services.js";
import { retryProgress } from "./conversationEvents.js";
import type { ComponentProps } from "react";

export function TimelineNotice({ children, className = "", ...props }: ComponentProps<"div">) {
  return (
    <div {...props} className={`conversation-event ${className}`}>
      <span className="conversation-event-content">{children}</span>
    </div>
  );
}

export function CompactionNotices({ turn }: { turn: Data }) {
  const { t } = useI18n();
  return (turn.trace?.activities ?? [])
    .filter((activity: Data) => activity.kind === "compaction")
    .map((activity: Data) => (
      <TimelineNotice key={activity.id} data-compaction={activity.id} role="status">
        {t(
          activity.status === "completed"
            ? "chat.timeline.compaction.completed"
            : activity.status === "running"
              ? "chat.timeline.compaction.running"
              : "chat.timeline.compaction.failed",
        )}
      </TimelineNotice>
    ));
}

export function MessageTime({ createdAt }: { createdAt?: number }) {
  const { locale, t } = useI18n();
  if (!Number.isSafeInteger(createdAt) || !createdAt || createdAt <= 0) return null;
  const date = new Date(createdAt * 1000);
  const full = new Intl.DateTimeFormat(locale, { dateStyle: "full", timeStyle: "long" }).format(
    date,
  );
  return (
    <ControlHintTooltip title={full}>
      <span className="message-time">
        <Button
          variant="ghost"
          size="xs"
          type="button"
          aria-label={t("chat.timeline.messageTime", { time: full })}
        >
          <time dateTime={date.toISOString()}>
            {new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(date)}
          </time>
        </Button>
      </span>
    </ControlHintTooltip>
  );
}

function formatModelChangeSide(side?: Data) {
  if (!side) return "";
  const provider =
    side.providerName ||
    (typeof side.providerId === "string" && !/^(restored_|app_)/.test(side.providerId)
      ? side.providerId
      : undefined);
  return [provider, side.modelId].filter(Boolean).join(" / ");
}

export function ModelChanges({ changes, afterTurnId }: { changes?: Data[]; afterTurnId?: string }) {
  const { t } = useI18n();
  return (changes ?? [])
    .filter((change) => (change.afterTurnId ?? undefined) === afterTurnId)
    .map((change) => (
      <TimelineNotice
        className="model-change-notice"
        data-model-change={change.revision}
        key={change.revision}
      >
        {t("chat.timeline.modelChange", {
          from: formatModelChangeSide(change.from),
          to: formatModelChangeSide(change.to),
        })}
      </TimelineNotice>
    ));
}

export function TurnRetries({ turn }: { turn: Data }) {
  const { t } = useI18n();
  return retryProgress(turn).flatMap((retry) => {
    if (retry.state === "waiting" || retry.state === "retrying") return [];
    return (
      <TimelineNotice
        className="turn-retry-notice"
        data-retry-state={retry.state}
        key={retry.id}
        role="status"
      >
        {retry.state === "recovered" ? (
          <Check size={14} aria-hidden="true" />
        ) : retry.state === "exhausted" ? (
          <CircleAlert className="turn-retry-attention" size={14} aria-hidden="true" />
        ) : (
          <CircleMinus size={14} aria-hidden="true" />
        )}
        <span>
          {t(`chat.timeline.retry.${retry.state}.label`)}
          {" · "}
          {t("chat.timeline.retry.attempts", { attempts: retry.attempts })}
        </span>
      </TimelineNotice>
    );
  });
}

const TRACE_STEP_KINDS = new Set(["model", "compaction", "modelCapacityWait"]);

export type TraceProgressStep = {
  id: string;
  kind: "model" | "compaction" | "modelCapacityWait";
  status: string;
  label?: string;
  durationMs?: number;
};

/** 仅提取对用户有意义的执行轨迹步骤（过滤短暂退避等待 retryWait，避免噪音）。 */
export function traceProgressSteps(turn: Data): TraceProgressStep[] {
  const activities = Array.isArray(turn.trace?.activities) ? turn.trace.activities : [];
  const steps: TraceProgressStep[] = [];
  for (const activity of activities) {
    if (
      !activity ||
      typeof activity !== "object" ||
      typeof activity.id !== "string" ||
      typeof activity.kind !== "string" ||
      !TRACE_STEP_KINDS.has(activity.kind)
    ) {
      continue;
    }
    const durationMs =
      typeof activity.durationMs === "number" && activity.durationMs >= 0
        ? activity.durationMs
        : typeof activity.startedAtMs === "number" &&
            typeof activity.completedAtMs === "number" &&
            activity.completedAtMs > activity.startedAtMs
          ? activity.completedAtMs - activity.startedAtMs
          : undefined;
    steps.push({
      id: activity.id,
      kind: activity.kind as TraceProgressStep["kind"],
      status: typeof activity.status === "string" ? activity.status : "running",
      label:
        typeof activity.label === "string" && activity.label.trim()
          ? activity.label.trim()
          : undefined,
      durationMs,
    });
  }
  return steps;
}

/**
 * 在尚未产生工具或思考项时决定是否把轨迹步骤挂到 TurnProgress 下：
 * 进行中始终展示具体步骤；已结束且只有单次正常模型回复的普通对话保持简洁，不额外展开步骤。
 */
export function hasTraceProgressSteps(turn: Data): boolean {
  const steps = traceProgressSteps(turn);
  if (steps.length === 0) return false;
  if (turn.status === "inProgress") return true;
  return (
    steps.length > 1 || steps.some((step) => step.status !== "completed" || step.kind !== "model")
  );
}

function traceStepDuration(
  durationMs: number | undefined,
  t: ReturnType<typeof useI18n>["t"],
): string | undefined {
  if (typeof durationMs !== "number" || durationMs < 1000) return undefined;
  const seconds = Math.floor(durationMs / 1000);
  return t("chat.progress.duration", {
    minutes: Math.floor(seconds / 60),
    seconds: seconds % 60,
  });
}

function traceStepActionKey(kind: TraceProgressStep["kind"]) {
  if (kind === "compaction") return "chat.trace.compaction";
  if (kind === "modelCapacityWait") return "chat.trace.capacityWait";
  return "chat.trace.model";
}

function traceStepIcon(kind: TraceProgressStep["kind"]) {
  if (kind === "compaction") return "list";
  if (kind === "modelCapacityWait") return "wait";
  return "globe";
}

export function TurnTraceSteps({ turn }: { turn: Data }) {
  const { t } = useI18n();
  const steps = traceProgressSteps(turn);
  if (!steps.length) return null;
  return (
    <div className="turn-execution" data-testid="turn-trace-steps">
      {steps.map((step) => {
        const duration = traceStepDuration(step.durationMs, t);
        const statusLabel =
          step.status === "failed"
            ? duration
              ? `${t("chat.activity.status", { state: "failed" })} · ${duration}`
              : t("chat.activity.status", { state: "failed" })
            : step.status === "running"
              ? t("chat.activity.status", { state: "running" })
              : step.status === "completed"
                ? (duration ?? t("chat.activity.status", { state: "completed" }))
                : t("chat.activity.status", { state: "stopped" });
        return (
          <div key={step.id} className="execution-row">
            <ActivityRow
              data-trace-activity={step.id}
              data-trace-kind={step.kind}
              data-trace-status={step.status}
              icon={<ActivityIcon kind={traceStepIcon(step.kind)} />}
            >
              <ActivityRowText
                action={t(traceStepActionKey(step.kind))}
                detail={step.kind === "model" ? step.label : undefined}
                running={step.status === "running"}
              />
              <ActivityRowStatus tone={step.status === "failed" ? "failed" : undefined}>
                {statusLabel}
              </ActivityRowStatus>
            </ActivityRow>
          </div>
        );
      })}
    </div>
  );
}

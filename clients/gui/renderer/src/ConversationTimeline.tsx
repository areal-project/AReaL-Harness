import "./ConversationTimeline.layout.css";
import { useId, useState, type ComponentProps } from "react";
import { Button } from "@areal/ui";
import {
  ActivityGroup,
  ActivityRow,
  ActivityRowStatus,
  ActivityRowText,
} from "@areal/ui/compositions";
import { Check, CircleAlert, CircleMinus, Layers, Minimize2 } from "lucide-react";
import { ActivityIcon } from "./ActivityIcon.js";
import { ControlHintTooltip } from "./ControlHintTooltip.js";
import { turnFailureMessage } from "./conversationPresentation.js";
import { diagnosticDetail, presentError } from "./errors/errorCopy.js";
import { useI18n, type Translate } from "./i18n/IntlProvider.js";
import type { Data } from "./services.js";
import type { TurnTimelineNotice } from "./conversationEvents.js";
import { turnUiStateStore, usePersistedTurnState } from "./messages/turnUiStateStore.js";
import { useTurnTranscriptScope } from "./messages/turnTranscriptContext.js";

export type SystemNoticeEntry = {
  id: string;
  kind: "compaction" | "retry" | "interruption" | "continuation" | "status";
  label: string;
  continuedFromTurnId?: string;
  detail?: string;
  timestampMs?: number;
  status?: string;
  dataCompaction?: string;
  onContinue?: () => void;
  continueDisabled?: boolean;
};

function formatCompactCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`;
  return String(value);
}

function formatCompactBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function formatShortTime(timestampMs: unknown, locale: string): string | undefined {
  if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs) || timestampMs <= 0)
    return undefined;
  try {
    return new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" }).format(
      new Date(timestampMs),
    );
  } catch {
    return undefined;
  }
}

export function compactionLabelKey(status: unknown) {
  return status === "completed"
    ? "chat.timeline.compaction.completed"
    : status === "running"
      ? "chat.timeline.compaction.running"
      : status === "unknown"
        ? "chat.timeline.compaction.unknown"
        : "chat.timeline.compaction.failed";
}

export function formatCompactionDetail(activity: Data, t: Translate): string | undefined {
  const parts: string[] = [];
  const tokensBefore =
    typeof activity.tokensBefore === "number" && activity.tokensBefore > 0
      ? activity.tokensBefore
      : undefined;
  const tokensAfter =
    typeof activity.tokensAfter === "number" && activity.tokensAfter >= 0
      ? activity.tokensAfter
      : undefined;
  if (tokensBefore !== undefined && tokensAfter !== undefined) {
    const base = `${formatCompactCount(tokensBefore)} → ${formatCompactCount(tokensAfter)}`;
    const freedPercent =
      tokensBefore > tokensAfter
        ? Math.round(((tokensBefore - tokensAfter) / tokensBefore) * 100)
        : 0;
    parts.push(
      freedPercent > 0
        ? `${base} (${t("chat.timeline.compaction.freed", { percent: freedPercent })})`
        : base,
    );
  } else {
    const bytesBefore =
      typeof activity.bytesBefore === "number" && activity.bytesBefore > 0
        ? activity.bytesBefore
        : undefined;
    const bytesAfter =
      typeof activity.bytesAfter === "number" && activity.bytesAfter >= 0
        ? activity.bytesAfter
        : undefined;
    if (bytesBefore !== undefined && bytesAfter !== undefined) {
      const base = `${formatCompactBytes(bytesBefore)} → ${formatCompactBytes(bytesAfter)}`;
      const freedPercent =
        bytesBefore > bytesAfter ? Math.round(((bytesBefore - bytesAfter) / bytesBefore) * 100) : 0;
      parts.push(
        freedPercent > 0
          ? `${base} (${t("chat.timeline.compaction.freed", { percent: freedPercent })})`
          : base,
      );
    }
  }
  const duration = traceStepDuration(
    typeof activity.durationMs === "number"
      ? activity.durationMs
      : typeof activity.startedAtMs === "number" &&
          typeof activity.completedAtMs === "number" &&
          activity.completedAtMs > activity.startedAtMs
        ? activity.completedAtMs - activity.startedAtMs
        : undefined,
    t,
  );
  if (duration) parts.push(duration);
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

export function TimelineNotice({ children, className = "", ...props }: ComponentProps<"div">) {
  return (
    <div {...props} className={`conversation-event ${className}`}>
      <span className="conversation-event-content">{children}</span>
    </div>
  );
}

/** 将 2 条及以上相邻系统事件收口为单个可展开紧凑行，避免连续堆叠多道全宽横线分隔符。 */
export function SystemNoticeCluster({ entries }: { entries: SystemNoticeEntry[] }) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  if (entries.length === 0) return null;
  const allCompletedCompactions = entries.every(
    (entry) => entry.kind === "compaction" && (entry.status ?? "completed") === "completed",
  );
  const resumed =
    entries.length === 2 &&
    entries[0].kind === "interruption" &&
    entries[1].kind === "continuation" &&
    entries[1].continuedFromTurnId &&
    entries[0].id === `interruption:${entries[1].continuedFromTurnId}`;
  const summaryLabel = resumed
    ? t("chat.timeline.resumed", { reason: entries[0].label })
    : allCompletedCompactions
      ? t("chat.timeline.compaction.repeated", { count: entries.length })
      : t("chat.timeline.noticeGroup.summary", {
          first: entries[0].label,
          count: entries.length - 1,
        });
  return (
    <div
      className="execution-row"
      data-testid="system-notice-cluster"
      data-notice-count={entries.length}
      role="status"
    >
      <ActivityGroup
        presentation="collapsible"
        open={open}
        onOpenChange={setOpen}
        label={summaryLabel}
        listLabel={summaryLabel}
        icon={
          allCompletedCompactions ? (
            <Minimize2 size={14} aria-hidden="true" />
          ) : (
            <Layers size={14} aria-hidden="true" />
          )
        }
      >
        {entries.map((entry) => {
          const timeText = formatShortTime(entry.timestampMs, locale);
          return (
            <div
              key={entry.id}
              className="execution-row"
              data-compaction={entry.dataCompaction}
              data-notice-kind={entry.kind}
            >
              <ActivityRow
                icon={
                  entry.kind === "compaction" ? (
                    <Minimize2 size={14} aria-hidden="true" />
                  ) : (
                    <CircleMinus size={14} aria-hidden="true" />
                  )
                }
              >
                <ActivityRowText action={entry.label} detail={entry.detail} />
                {timeText && <ActivityRowStatus>{timeText}</ActivityRowStatus>}
                {entry.onContinue && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="xs"
                    disabled={entry.continueDisabled}
                    data-testid="timeline-continue-button"
                    onClick={entry.onContinue}
                  >
                    {t("chat.timeline.continue")}
                  </Button>
                )}
              </ActivityRow>
            </div>
          );
        })}
      </ActivityGroup>
    </div>
  );
}

export function TurnTimelineNoticeItem({
  notice,
  onContinue,
  continueDisabled = false,
  inline = false,
}: {
  notice: TurnTimelineNotice;
  onContinue?: () => void;
  continueDisabled?: boolean;
  /** 位于 TurnProgress 过程区内部时以安静行内条目呈现，替代全宽横线分隔符。 */
  inline?: boolean;
}) {
  const { t, locale } = useI18n();
  const scope = useTurnTranscriptScope();
  const store = scope.uiStateStore ?? turnUiStateStore;
  const ownerKey = scope.ownerKey ?? "timeline-notice";
  const [detailOpen, setDetailOpen] = usePersistedTurnState<boolean>(
    scope.viewId,
    ownerKey,
    `timeline-notice:${notice.id}:detailOpen`,
    false,
    store,
  );
  if (notice.noticeKind === "compaction") {
    const { activity } = notice;
    const label = t(compactionLabelKey(activity.status));
    if (inline) {
      const metricsDetail = formatCompactionDetail(activity, t);
      const timeText = formatShortTime(activity.completedAtMs ?? activity.startedAtMs, locale);
      const summaryText =
        typeof activity.summary === "string" && activity.summary.trim()
          ? activity.summary.trim()
          : undefined;
      const errorText =
        typeof activity.error === "string" && activity.error.trim()
          ? activity.error.trim()
          : undefined;
      const expandableDetail = summaryText ?? errorText;
      if (expandableDetail) {
        return (
          <div
            className="execution-row"
            data-compaction={activity.id}
            data-compaction-inline="true"
            role="status"
          >
            <ActivityGroup
              presentation="collapsible"
              open={detailOpen}
              onOpenChange={setDetailOpen}
              label={label}
              duration={[metricsDetail, timeText].filter(Boolean).join(" · ") || undefined}
              listLabel={label}
              icon={<Minimize2 size={14} aria-hidden="true" />}
            >
              <ActivityRow>
                <ActivityRowText detail={expandableDetail} />
              </ActivityRow>
            </ActivityGroup>
          </div>
        );
      }
      return (
        <div
          className="execution-row"
          data-compaction={activity.id}
          data-compaction-inline="true"
          role="status"
        >
          <ActivityRow icon={<Minimize2 size={14} aria-hidden="true" />}>
            <ActivityRowText action={label} detail={metricsDetail} />
            {timeText && <ActivityRowStatus>{timeText}</ActivityRowStatus>}
          </ActivityRow>
        </div>
      );
    }
    return (
      <TimelineNotice data-compaction={activity.id} role="status">
        {label}
      </TimelineNotice>
    );
  }
  const { retry } = notice;
  const stoppedOrExhausted = retry.state === "exhausted" || retry.state === "stopped";
  const presented =
    stoppedOrExhausted && retry.error ? presentError(t, { message: retry.error }) : undefined;
  return (
    <TurnNoticeWithDetail
      retryState={retry.state}
      summary={presented?.message}
      detail={presented?.detail}
      open={detailOpen}
      onOpenChange={setDetailOpen}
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
      {stoppedOrExhausted && onContinue && (
        <Button
          type="button"
          variant="secondary"
          size="xs"
          disabled={continueDisabled}
          data-testid="timeline-continue-button"
          onClick={onContinue}
        >
          {t("chat.timeline.continue")}
        </Button>
      )}
    </TurnNoticeWithDetail>
  );
}

export function TurnFailureNotice({ turn }: { turn: Data }) {
  const { t } = useI18n();
  const scope = useTurnTranscriptScope();
  const [open, setOpen] = usePersistedTurnState<boolean>(
    scope.viewId,
    scope.ownerKey ?? "timeline-notice",
    `turn-failure:${turn.id}:detailOpen`,
    false,
    scope.uiStateStore ?? turnUiStateStore,
  );
  const detail = diagnosticDetail({
    ...turn.error,
    code: turn.error?.outcome?.code ?? turn.error?.code,
  });
  return (
    <TurnNoticeWithDetail detail={detail} open={open} onOpenChange={setOpen}>
      <span className="turn-failure-message">
        <CircleAlert className="turn-retry-attention" size={14} aria-hidden="true" />
        <span>{turnFailureMessage(turn, t)}</span>
      </span>
    </TurnNoticeWithDetail>
  );
}

function TurnNoticeWithDetail({
  retryState,
  summary,
  detail,
  open,
  onOpenChange,
  children,
}: {
  retryState?: string;
  summary?: string;
  detail?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: React.ReactNode;
}) {
  const { t } = useI18n();
  const detailId = useId();
  return (
    <div className="turn-retry-block">
      <TimelineNotice
        className={retryState ? "turn-retry-notice" : "turn-failure-notice"}
        data-retry-state={retryState}
        role="status"
      >
        {children}
        {detail && (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            aria-expanded={open}
            aria-controls={detailId}
            onClick={() => onOpenChange(!open)}
          >
            {retryState
              ? t(open ? "chat.timeline.retry.hideDetail" : "chat.timeline.retry.showDetail")
              : t(open ? "chat.timeline.failure.hide" : "recovery.details")}
          </Button>
        )}
      </TimelineNotice>
      {detail && open && (
        <div
          id={detailId}
          className="turn-retry-detail"
          role="region"
          aria-label={t("recovery.details")}
        >
          {summary && <p className="turn-retry-detail-summary">{summary}</p>}
          <p className="turn-retry-detail-raw">{detail}</p>
        </div>
      )}
    </div>
  );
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

// 压缩事件由时间线锚点（TurnTimelineNoticeItem）与底部实时状态行（TurnActivity）统一表达，避免与轨迹步骤重复。
const TRACE_STEP_KINDS = new Set(["model", "modelCapacityWait"]);

export type TraceProgressStep = {
  id: string;
  kind: "model" | "modelCapacityWait";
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
  // 纯文本中断轮次仅有单条非失败模型轨迹，中断终态已由分隔提示表达，不额外展开空过程区。
  if (
    turn.status === "interrupted" &&
    steps.length === 1 &&
    steps[0].kind === "model" &&
    steps[0].status !== "failed"
  ) {
    return false;
  }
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
  if (kind === "modelCapacityWait") return "chat.trace.capacityWait";
  return "chat.trace.model";
}

function traceStepIcon(kind: TraceProgressStep["kind"]) {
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

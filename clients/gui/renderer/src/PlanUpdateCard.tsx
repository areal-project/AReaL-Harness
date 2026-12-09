import { useState } from "react";
import { CheckCircle2, Circle, CircleDot, ListChecks, XCircle } from "lucide-react";
import { ActivityRowChevron } from "@areal/ui/compositions";
import { Button } from "./components/ui/button.js";
import type { PlanUpdateStep, PlanUpdateSummary } from "./conversationPresentation.js";
import { useI18n } from "./i18n/IntlProvider.js";

const COLLAPSED_STEP_LIMIT = 5;

function visiblePlanSteps(steps: PlanUpdateStep[], expanded: boolean): PlanUpdateStep[] {
  if (expanded || steps.length <= COLLAPSED_STEP_LIMIT + 1) return steps;
  const activeIndex = steps.findIndex(
    (step) => step.status === "inProgress" || step.status === "pending",
  );
  if (activeIndex <= 1) return steps.slice(0, COLLAPSED_STEP_LIMIT);
  const start = Math.max(0, Math.min(activeIndex - 1, steps.length - COLLAPSED_STEP_LIMIT));
  return steps.slice(start, start + COLLAPSED_STEP_LIMIT);
}

function PlanStepIcon({ status }: { status: PlanUpdateStep["status"] }) {
  if (status === "completed") {
    return (
      <CheckCircle2
        size={14}
        aria-hidden="true"
        className="mt-0.5 shrink-0 text-foreground-subtle"
      />
    );
  }
  if (status === "inProgress") {
    return <CircleDot size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-foreground" />;
  }
  if (status === "cancelled") {
    return (
      <XCircle size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-foreground-subtle" />
    );
  }
  return <Circle size={14} aria-hidden="true" className="mt-0.5 shrink-0 text-foreground-subtle" />;
}

export function PlanUpdateCard({
  summary,
  running,
  rawOpen,
  recordId,
  onToggleRaw,
}: {
  summary: PlanUpdateSummary;
  running: boolean;
  rawOpen: boolean;
  recordId: string;
  onToggleRaw: () => void;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const visibleSteps = visiblePlanSteps(summary.steps, expanded);
  const canToggleSteps = summary.steps.length > COLLAPSED_STEP_LIMIT + 1;

  return (
    <div
      className="rounded-panel border border-border bg-surface-card px-3 py-2 text-ui-sm"
      data-testid="plan-update-card"
      role="region"
      aria-label={t("chat.plan.region")}
    >
      <div className="flex min-w-0 items-center gap-2">
        <ListChecks size={14} aria-hidden="true" className="shrink-0 text-foreground-subtle" />
        <span className="font-medium text-foreground">{t("chat.plan.title")}</span>
        <span className="text-ui-caption text-foreground-subtle tabular-nums">
          {t("chat.plan.progress", {
            completed: summary.completedCount,
            total: summary.totalCount,
          })}
        </span>
        {running && (
          <span className="text-ui-caption text-foreground-subtle">{t("chat.plan.updating")}</span>
        )}
        <Button
          type="button"
          variant="ghost-subtle"
          size="icon-xs"
          className="ml-auto shrink-0"
          aria-label={t("chat.activity.rawRecord")}
          aria-expanded={rawOpen}
          aria-controls={recordId}
          onClick={onToggleRaw}
        >
          <ActivityRowChevron open={rawOpen} />
        </Button>
      </div>
      <ol className="mt-1.5 flex flex-col gap-1">
        {visibleSteps.map((step) => (
          <li
            key={step.id}
            data-plan-step-status={step.status}
            className="flex min-w-0 items-start gap-2"
          >
            <PlanStepIcon status={step.status} />
            <span className="sr-only">
              {t("chat.plan.stepStatus", {
                status: step.status === "cancelled" ? "canceled" : step.status,
              })}
            </span>
            <span
              className={
                step.status === "inProgress"
                  ? "min-w-0 flex-1 font-medium text-foreground"
                  : step.status === "completed" || step.status === "cancelled"
                    ? "min-w-0 flex-1 text-foreground-subtle line-through"
                    : "min-w-0 flex-1 text-foreground-subtle"
              }
            >
              {step.text}
            </span>
          </li>
        ))}
      </ol>
      {canToggleSteps && (
        <div className="mt-1.5">
          <Button
            type="button"
            variant="ghost-subtle"
            size="xs"
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded
              ? t("chat.plan.showLess")
              : t("chat.plan.showAll", { count: summary.totalCount })}
          </Button>
        </div>
      )}
    </div>
  );
}

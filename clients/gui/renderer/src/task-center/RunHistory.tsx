import { useContext, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { ScheduleContext } from "./scheduleClient.js";
import { currentErrorText } from "../errors/currentErrorText.js";
import { Button } from "@areal/ui-web";
import { useI18n } from "../i18n/IntlProvider.js";
import type { Data } from "../services.js";
import {
  formatCompactTokens,
  formatRunDuration,
  formatRunStatus,
  formatRunTimestamp,
} from "./taskPresentation.js";
import { scheduleTimeZone } from "../scheduleText.js";
import type { TaskCenterProps } from "./types.js";

function InternalHistory({
  taskId,
  runId,
  connected,
}: {
  taskId: string;
  runId: string;
  connected: boolean;
}) {
  const { t } = useI18n();
  const api = useContext(ScheduleContext);
  const [messages, setMessages] = useState<string[]>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const read = async () => {
    if (!api || loading) return;
    setLoading(true);
    try {
      setError("");
      setMessages((await api.call("runHistory", { taskId, runId })).messages);
    } catch (e) {
      setError(currentErrorText(e));
    } finally {
      setLoading(false);
    }
  };
  return (
    <>
      <div className="task-run-action">
        <Button
          size="xs"
          variant="ghost-subtle"
          disabled={!connected || !api || loading}
          onClick={() => void read()}
        >
          {t("operations.schedules.viewConversation")}
          <ArrowUpRight size={13} aria-hidden="true" />
        </Button>
      </div>
      {error && (
        <p role="alert" className="scheduled-edit-error">
          {error}
        </p>
      )}
      {messages && (
        <p className="task-run-transcript">
          {messages.join("\n") || t("operations.schedules.unavailable")}
        </p>
      )}
    </>
  );
}

export function RunHistory({
  task,
  connected,
  onOpenThread,
}: { task: Data } & Pick<TaskCenterProps, "connected" | "onOpenThread">) {
  const { t, locale } = useI18n();
  const runs = Array.isArray(task.runs) ? [...task.runs].reverse() : [];
  const zone = scheduleTimeZone(task);
  if (!runs.length) {
    return (
      <section className="task-resource-history" aria-label={t("operations.runHistory")}>
        <p className="task-runs-empty">{t("operations.schedules.noRuns")}</p>
      </section>
    );
  }
  const isGlobal = task.scopeKind === "global_internal";
  const hasThreadColumn = !isGlobal && runs.some((entry: Data) => Boolean(entry.threadId));
  return (
    <section className="task-resource-history" aria-label={t("operations.runHistory")}>
      {runs.map((run: Data) => {
        const status = formatRunStatus(run.status, t);
        const timestamp = formatRunTimestamp(run.scheduledAt, locale, zone);
        const duration = formatRunDuration(run.scheduledAt, run.completedAt);
        const tokens =
          typeof run.tokensUsed === "number" && Number.isFinite(run.tokensUsed)
            ? formatCompactTokens(run.tokensUsed)
            : "";
        const canOpenThread = Boolean(run.threadId && !isGlobal && connected);
        const summary =
          typeof run.summary === "string" && run.summary.trim() ? run.summary.trim() : status.label;

        return (
          <div
            key={run.runId ?? run.id}
            className="task-run-row"
            data-task-run-id={run.runId ?? run.id}
            data-clickable={canOpenThread ? "true" : undefined}
          >
            <div className="task-run-row-main">
              <time className="task-run-time">{timestamp}</time>
              <span className="task-run-outcome" role="status">
                <span className="task-run-dot" data-tone={status.tone} aria-hidden="true" />
                <span className="task-run-outcome-text">{summary}</span>
              </span>
              {duration && <span className="task-run-metric">{duration}</span>}
              {tokens && <span className="task-run-metric">{tokens}</span>}
              {hasThreadColumn && (
                <div className="task-run-action">
                  {run.threadId ? (
                    <Button
                      size="xs"
                      disabled={!connected}
                      variant="ghost-subtle"
                      onClick={() => onOpenThread(task.projectId, run.threadId)}
                    >
                      {t(
                        run.status === "running"
                          ? "operations.viewCurrentRun"
                          : "operations.schedules.viewConversation",
                      )}
                      <ArrowUpRight size={13} aria-hidden="true" />
                      <span className="task-run-row-hitarea" aria-hidden="true" />
                    </Button>
                  ) : null}
                </div>
              )}
            </div>
            {run.threadId && isGlobal && (
              <InternalHistory taskId={task.id} runId={run.runId} connected={connected} />
            )}
          </div>
        );
      })}
    </section>
  );
}

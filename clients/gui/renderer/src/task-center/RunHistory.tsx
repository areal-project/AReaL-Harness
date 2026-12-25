import { useContext, useState } from "react";
import { ScheduleContext } from "./scheduleClient.js";
import { currentErrorText } from "../errors/currentErrorText.js";
import { Button } from "@areal/ui-web";
import { useI18n } from "../i18n/IntlProvider.js";
import type { Data } from "../services.js";
import { date } from "./taskPresentation.js";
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
  const [error, setError] = useState("");
  const read = async () => {
    if (!api) return;
    try {
      setError("");
      setMessages((await api.call("runHistory", { taskId, runId })).messages);
    } catch (e) {
      setError(currentErrorText(e));
    }
  };
  return (
    <>
      <Button variant="ghost" disabled={!connected || !api} onClick={() => void read()}>
        {t("operations.schedules.conversation")}
      </Button>
      {error && <p role="alert">{error}</p>}
      {messages && (
        <p className="whitespace-pre-wrap break-words">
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
  const { t } = useI18n();
  return (
    <section className="task-resource-history" aria-label={t("operations.runHistory")}>
      {[...task.runs].reverse().map((r: Data) => (
        <div key={r.runId}>
          {date(r.scheduledAt)} · {r.status}{" "}
          {r.threadId && task.scopeKind === "global_internal" && (
            <InternalHistory taskId={task.id} runId={r.runId} connected={connected} />
          )}
          {r.threadId && task.scopeKind !== "global_internal" && (
            <Button
              disabled={!connected}
              variant="ghost"
              onClick={() => onOpenThread(task.projectId, r.threadId)}
            >
              {t(
                r.status === "running"
                  ? "operations.viewCurrentRun"
                  : "operations.schedules.conversation",
              )}
            </Button>
          )}
        </div>
      ))}
    </section>
  );
}

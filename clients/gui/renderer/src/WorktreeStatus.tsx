import { UiMessageError } from "./i18n/uiMessage.js";
import { currentErrorText } from "./errors/currentErrorText.js";
import { Button, Popover, PopoverContent, PopoverTrigger } from "@areal/ui-web";
import { WorktreeStatus as StatusView, WorktreeWorkspace } from "@areal/harness-ui/compositions";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { errorText, noticeText } from "./errors/errorCopy.js";
import { GitBranch, GitFork } from "lucide-react";
import { useI18n } from "./i18n/IntlProvider.js";
import type { Action, Data } from "./services.js";
import "@areal/harness-ui/worktree.css";
import "./Worktree.layout.css";
import "@areal/harness-ui/starter.css";

const stateMessages = {
  ready: "worktree.ready",
  created: "worktree.created",
  binding: "worktree.binding",
  settingUp: "worktree.settingUp",
  cancelling: "worktree.cancelling",
  cancelled: "worktree.cancelled",
  failed: "worktree.failed",
  unknown: "worktree.unknown",
  creating: "worktree.creating",
} as const;

export function WorktreeStatus({
  events = [],
  current,
  controls,
}: {
  events?: Data[];
  current?: Data;
  controls?: ReactNode;
}) {
  const { t } = useI18n();
  if (!events.length && !current) return null;
  const latest = { ...events.at(-1), ...current };
  const state = latest.state ?? latest.status ?? "creating";
  const record = latest.record ?? latest;
  const setup = latest.setup ?? record.setup;
  const directory = latest.directory ?? record.directory;
  const branch = latest.branch ?? record.branch;
  const statusMessage = latest.message ?? setup?.message;
  const message = statusMessage && noticeText(t, statusMessage);
  const ready = state === "ready";
  const checkoutCreated = ready || ["created", "binding", "settingUp"].includes(state);
  const running = ["creating", "created", "binding", "settingUp", "cancelling"].includes(state);
  const phaseMessage = stateMessages[state as keyof typeof stateMessages] ?? "worktree.unknown";
  const stages = [
    ...new Map([...events, latest].map((event) => [event.state ?? event.status, event])).values(),
  ].filter((event) => stateMessages[(event.state ?? event.status) as keyof typeof stateMessages]);
  const hasDetails = !!(directory || branch || setup?.output || events.length || message);
  return (
    <StatusView
      state={state}
      label={t(checkoutCreated ? "worktree.createdLabel" : phaseMessage)}
      regionLabel={t("worktree.events")}
      running={running}
      message={message}
      showLabel={t("worktree.showDetails")}
      hideLabel={t("worktree.hideDetails")}
      controls={controls}
      stages={stages.map((event) => {
        const id = event.state ?? event.status ?? "creating";
        return {
          id,
          current: id === state,
          label: t(
            id === "creating"
              ? "worktree.preparingWorkspace"
              : (stateMessages[id as keyof typeof stateMessages] ?? "worktree.creating"),
          ),
        };
      })}
      details={
        hasDetails && (
          <>
            {branch && (
              <p className="flex items-center gap-2">
                <GitBranch className="size-3.5 shrink-0" aria-hidden="true" />
                <span>{branch}</span>
              </p>
            )}
            {directory && <code>{directory}</code>}
            {running && message && <p>{message}</p>}
            {setup?.output && (
              <pre aria-label={t("worktree.output")} className="worktree-status-log">
                {setup.output}
              </pre>
            )}
            {ready && (
              <p>{t(latest.automatic ? "worktree.automaticEvent" : "worktree.commitOnly")}</p>
            )}
          </>
        )
      }
    />
  );
}

export function WorktreeActions({
  projectId,
  threadId,
  worktree,
  action,
}: {
  projectId: string;
  threadId: string;
  worktree: Data;
  action: Action;
}) {
  const { t } = useI18n();
  const [record, setRecord] = useState<Data>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [output, setOutput] = useState("");
  const request = useRef(action);
  request.current = action;
  useEffect(() => {
    let active = true;
    void request.current("workspace", { projectId, operation: "worktreeList" }).then(
      (result) => {
        if (active)
          setRecord(
            result.worktrees?.find((item: Data) => item.threadId === threadId && !item.deleted),
          );
      },
      (cause) => {
        if (active) {
          setError(errorText(t, cause));
        }
      },
    );
    return () => {
      active = false;
    };
  }, [projectId, threadId]);
  const run = async (actionId: string) => {
    if (busy || !record) return;
    setBusy(true);
    setError("");
    setOutput("");
    try {
      const result = await action("workspace", {
        projectId,
        operation: "worktreeAction",
        requestId: crypto.randomUUID(),
        worktreeRequestId: record.requestId,
        actionId,
      });
      if (!result) throw new UiMessageError({ id: "worktree.failed" });
      setOutput(result.output ?? "");
      if (result.status !== "succeeded") {
        const message =
          result.status === "unknown"
            ? t("worktree.unknown")
            : result.message
              ? noticeText(t, result.message)
              : t("worktree.failed");
        setError(message);
      }
    } catch (cause) {
      const message = currentErrorText(cause);
      setError(message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            aria-label={t("worktree.threadWorkspace", { branch: worktree.branch })}
            title={worktree.directory}
          />
        }
      >
        <GitFork className="size-3.5" />
        <span className="max-w-36 truncate">{worktree.branch}</span>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80">
        <WorktreeWorkspace
          heading={
            record
              ? t(stateMessages[record.state as keyof typeof stateMessages] ?? "worktree.unknown")
              : worktree.branch
          }
          directory={worktree.directory}
          busy={busy}
          busyLabel={t("worktree.actionRunning")}
          error={error}
          output={output}
          outputLabel={t("worktree.output")}
          actions={(record?.environment?.actions ?? []).map((item: Data) => (
            <Button
              variant="secondary"
              size="sm"
              key={item.id}
              disabled={busy || record?.state !== "ready"}
              onClick={() => void run(item.id)}
            >
              {item.name}
            </Button>
          ))}
        />
      </PopoverContent>
    </Popover>
  );
}

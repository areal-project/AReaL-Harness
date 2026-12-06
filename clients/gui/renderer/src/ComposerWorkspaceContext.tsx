import { TitleTooltip } from "@areal/ui";
import { useEffect, useRef, useState } from "react";
import { GitBranch, GitFork } from "lucide-react";
import { useI18n } from "./i18n/IntlProvider.js";
import {
  WorkspacePreparationStatus,
  type WorkspacePreparationState,
} from "./WorkspacePreparationStatus.js";
import type { Action, Data } from "./services.js";

export function ComposerWorkspaceContext({
  project,
  threadId,
  action,
  readAction,
  backendReady = false,
  showBranch = true,
  cloud = false,
}: {
  project: Data;
  threadId?: string;
  action: Action;
  readAction?: Action;
  backendReady?: boolean;
  showBranch?: boolean;
  cloud?: boolean;
}) {
  const { t } = useI18n();
  const suppressed = project.scheduling?.suppressed === true;
  const error = project.error || project.state?.error;
  const hostState = project.state?.hostState;
  const unavailable =
    !cloud && backendReady && (suppressed || Boolean(error) || hostState === "unavailable");
  const schedulingPaused = hostState === "ready" && suppressed && !error;
  const connected = !cloud && backendReady && !!project.state?.connected && !suppressed;
  const targetOwner = JSON.stringify([project.id, threadId, project.root, cloud]);
  const fetchOwner = JSON.stringify([project.id, threadId, project.root, connected, cloud]);
  const connectRequest = useRef(action);
  connectRequest.current = action;
  const readRequest = useRef(readAction ?? action);
  readRequest.current = readAction ?? action;
  const [result, setResult] = useState<{
    targetOwner: string;
    info?: Data;
  }>();
  useEffect(() => {
    if (!connected) return;
    let active = true;
    void readRequest
      .current("workspace", {
        projectId: project.id,
        ...(threadId ? { threadId } : {}),
        operation: "info",
      })
      .then(
        (info) => {
          if (active) setResult({ targetOwner, info });
        },
        () => {
          // 分支与工作树只是补充信息，读不到时静默跳过，不打断输入。
        },
      );
    return () => {
      active = false;
    };
  }, [fetchOwner]);
  const cachedInfo = result?.targetOwner === targetOwner ? result.info : undefined;
  const preparation: WorkspacePreparationState = unavailable
    ? { kind: "unavailable", detail: error || "" }
    : { kind: "preparing" };
  return (
    <div className="composer-workspace-context" role="group" aria-label={t("workspace.context")}>
      {cloud ? null : unavailable ? (
        <WorkspacePreparationStatus
          key={fetchOwner}
          state={preparation}
          scope={schedulingPaused ? "schedulingPaused" : "connection"}
          onRetry={() =>
            connectRequest.current("connect", {
              projectId: project.id,
              ...(threadId ? { threadId } : {}),
              resumeScheduling: true,
            })
          }
        />
      ) : cachedInfo ? (
        <>
          {cachedInfo.target && (
            <TitleTooltip title={cachedInfo.root ?? project.root}>
              <span className="composer-workspace-location">
                <GitFork className="size-3.5" aria-hidden="true" />
                {t("workspace.worktree")}
              </span>
            </TitleTooltip>
          )}
          {showBranch && cachedInfo.git !== false && cachedInfo.branch && (
            <TitleTooltip title={cachedInfo.branch}>
              <span className="composer-workspace-branch" aria-label={t("workspace.currentBranch")}>
                <GitBranch className="size-3.5 shrink-0" aria-hidden="true" />
                <span>
                  {cachedInfo.branch === "(detached)"
                    ? t("workspace.detachedHead")
                    : cachedInfo.branch}
                </span>
              </span>
            </TitleTooltip>
          )}
        </>
      ) : null}
    </div>
  );
}

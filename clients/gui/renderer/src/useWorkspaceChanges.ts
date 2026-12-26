import { currentErrorText } from "./errors/currentErrorText.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { processItems, toolPresentation } from "./conversationPresentation.js";
import { invalidateAllHostReadCaches } from "./host-read-cache.js";
import type { Action, Data } from "./services.js";

/**
 * 任务的分支与未暂存改动。读一次后保留结果，工具结算或手动刷新时在后台重读，
 * 摘要按钮和摘要卡共用这一份，打开卡片不再闪“正在读取”。
 */
export function useWorkspaceChanges(project: Data, thread: Data, action: Action) {
  const [git, setGit] = useState<Data>({ loading: true });
  const [revision, refresh] = useState(0);
  const request = useRef(action);
  request.current = action;
  const previousTriggerRef = useRef<{
    target: string;
    checkpoint: string;
    revision: number;
  }>(undefined);
  const turns = thread.turns;
  const checkpoint = useMemo(() => {
    const settledTools: string[] = [];
    for (const turn of turns ?? []) {
      const tools = processItems(turn?.items ?? [], turn?.status).filter(
        (item: Data) => item.type === "dynamicToolCall" && !item.processOwnerId,
      );
      for (const item of tools) {
        if (!toolPresentation(item).running && !item.processUnsettled) {
          settledTools.push(`${turn.id}:${item.id}`);
        }
      }
    }
    return JSON.stringify(settledTools);
  }, [turns]);
  const connected = thread.executionConnected ?? !!project.state?.connected;
  useEffect(() => {
    const target = JSON.stringify([project.id, thread.id]);
    const previous = previousTriggerRef.current;
    const settledOrManual =
      previous?.target === target &&
      (previous.checkpoint !== checkpoint || previous.revision !== revision);
    previousTriggerRef.current = { target, checkpoint, revision };
    if (!connected) return;
    // 工具结算或手动刷新时显式失效 workspace 读缓存，确保总是读到编辑后的最新分支与未暂存变更。
    if (settledOrManual) {
      invalidateAllHostReadCaches(["workspace"]);
    }
    let live = true;
    setGit((previous) => ({ ...previous, loading: true }));
    void (async () => {
      try {
        const info = await request.current("workspace", {
          projectId: project.id,
          threadId: thread.id,
          operation: "info",
        });
        const review =
          !("git" in info) && info.head
            ? await request.current("workspace", {
                projectId: project.id,
                threadId: thread.id,
                operation: "review",
                scope: "unstaged",
                summaryOnly: true,
              })
            : undefined;
        if (live) setGit({ info, review });
      } catch (cause) {
        if (live) setGit({ error: currentErrorText(cause) });
      }
    })();
    return () => {
      live = false;
    };
  }, [project.id, thread.id, connected, checkpoint, revision]);
  const files: Data[] = git.review?.files ?? [];
  const total = (key: string) => files.reduce((sum, file) => sum + (file[key] ?? 0), 0);
  return {
    git,
    connected,
    files,
    additions: total("additions"),
    deletions: total("deletions"),
    refresh: () => {
      invalidateAllHostReadCaches(["workspace"]);
      refresh((value) => value + 1);
    },
  };
}
export type WorkspaceChanges = ReturnType<typeof useWorkspaceChanges>;

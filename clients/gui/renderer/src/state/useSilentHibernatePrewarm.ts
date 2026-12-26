import { useEffect, useRef } from "react";
import type { Action, Data } from "../services.js";
import { isProjectHibernated } from "./userStates.js";

/**
 * 项目因空闲休眠时，静默预热 Core（不带 resumeScheduling，严格保留 #307 暂停调度契约）：
 * - 新建对话入口（prewarmOnEntry=true）：进入原本已休眠的项目草稿时立即静默预热，
 *   但若同一会话从已连接进入空闲休眠，绝不自动唤醒（避免破坏后台空闲回收）。
 * - 聚焦输入（focusSignal 递增）或主动编辑出非空输入：立即静默预热，不再等到按下首字符或回车才启动。
 * - 单飞去重：同一休眠周期内仅派发一次 connect。
 *
 * 返回当前输入会话是否处于本次触发的静默唤醒窗口内，避免编辑器在 starting 期间变灰。
 */
export function useSilentHibernatePrewarm({
  project,
  threadId,
  text,
  action,
  enabled = true,
  prewarmOnEntry = false,
  focusSignal = 0,
}: {
  project: Data | undefined;
  threadId?: string;
  text: string;
  action: Action;
  enabled?: boolean;
  prewarmOnEntry?: boolean;
  focusSignal?: number;
}): boolean {
  const hibernated = isProjectHibernated(project);
  const connected = project?.state?.connected === true;
  const hostState = project?.state?.hostState;
  const scope = project ? `${project.id}:${threadId ?? ""}` : "";
  const previousTextRef = useRef<{ scope: string; text: string }>({ scope, text });
  const previousFocusRef = useRef<{ scope: string; signal: number }>({
    scope,
    signal: focusSignal,
  });
  const wasConnectedScopeRef = useRef<string | null>(null);
  const prewarmedScopeRef = useRef<string | null>(null);
  const requestRef = useRef(action);
  requestRef.current = action;

  if (!project) {
    prewarmedScopeRef.current = null;
    wasConnectedScopeRef.current = null;
  } else if (connected) {
    prewarmedScopeRef.current = null;
    wasConnectedScopeRef.current = scope;
  } else if (wasConnectedScopeRef.current !== null && wasConnectedScopeRef.current !== scope) {
    wasConnectedScopeRef.current = null;
  }

  useEffect(() => {
    const previousText = previousTextRef.current;
    const textChanged = previousText.scope === scope && previousText.text !== text;
    previousTextRef.current = { scope, text };

    const previousFocus = previousFocusRef.current;
    const focusChanged =
      previousFocus.scope === scope && focusSignal > 0 && previousFocus.signal !== focusSignal;
    previousFocusRef.current = { scope, signal: focusSignal };

    if (!enabled || !project || !hibernated) return;
    if (prewarmedScopeRef.current === scope) return;

    const enteredHibernatedDraft = prewarmOnEntry && wasConnectedScopeRef.current !== scope;
    const editedNonEmpty = textChanged && Boolean(text.trim());
    if (!enteredHibernatedDraft && !focusChanged && !editedNonEmpty) return;

    prewarmedScopeRef.current = scope;
    void requestRef
      .current("connect", {
        projectId: project.id,
        ...(threadId ? { threadId } : {}),
      })
      .catch(() => {
        if (prewarmedScopeRef.current === scope) prewarmedScopeRef.current = null;
      });
  }, [enabled, focusSignal, hibernated, prewarmOnEntry, project, scope, text, threadId]);

  return (
    !connected && prewarmedScopeRef.current === scope && (hibernated || hostState === "starting")
  );
}

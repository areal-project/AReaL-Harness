import { useEffect, useRef } from "react";
import type { TaskTarget } from "./types.js";

export function useNotificationFocus(
  target: TaskTarget | undefined,
  selected: string,
  readStatus: string | undefined,
) {
  const focusedTarget = useRef<string | undefined>(undefined);
  const revealKey =
    target && selected === `${target.projectId}:${target.taskId}` ? target.eventId : undefined;
  useEffect(() => {
    if (
      !target ||
      !revealKey ||
      (!target.runId && !target.questionId) ||
      focusedTarget.current === revealKey
    )
      return;
    const notification = target;
    let observedRoot = false;
    const observer = new MutationObserver(focus);
    const deadline = AbortSignal.timeout(15000);
    const disconnect = () => observer.disconnect();
    deadline.addEventListener("abort", disconnect, { once: true });
    function settle() {
      focusedTarget.current = revealKey;
      observer.disconnect();
      deadline.removeEventListener("abort", disconnect);
    }
    function focus() {
      const historyRoot = [
        ...document.querySelectorAll<HTMLElement>("[data-task-history-owner]"),
      ].find((element) => element.dataset.taskHistoryOwner === selected);
      if (!historyRoot) {
        if (observedRoot) settle();
        return;
      }
      observedRoot = true;
      const attribute = notification.questionId ? "data-question-id" : "data-run-id";
      const id = notification.questionId ?? notification.runId;
      const element = [...historyRoot.querySelectorAll<HTMLElement>(`[${attribute}]`)].find(
        (candidate) => candidate.getAttribute(attribute) === id,
      );
      if (!element) return;
      element.scrollIntoView({ block: "nearest" });
      element
        .querySelector<HTMLElement>('textarea, button, [role="combobox"]')
        ?.focus({ preventScroll: true });
      settle();
    }
    observer.observe(document.body, { childList: true, subtree: true });
    focus();
    return () => {
      observer.disconnect();
      deadline.removeEventListener("abort", disconnect);
    };
  }, [target, selected, revealKey, readStatus]);
  return revealKey;
}

import { isThreadArchived } from "./threadArchived.js";
import { useI18n } from "./i18n/IntlProvider.js";
import { currentErrorText } from "./errors/currentErrorText.js";
import { useEffect, useRef, useState } from "react";
import type { Action, Data } from "./services.js";
import { recoveredOutcome, recoveryMessage, type RecoveryFailure } from "./recoveryPresentation.js";
import { attachmentDrafts, attachmentErrors } from "./Composer.js";
import { registerTransientComposer, forgetTransientComposer } from "./composerDraftStorage.js";
import {
  clearConversationSelections,
  conversationSelectionScope,
} from "./conversationSelectionReference.js";

import {
  awaitingCreation,
  beginSideSubmit,
  belongsTo,
  closeSlot,
  getWatchableChildId,
  inspectionId,
  onCreateResolved,
  settleSideSlot,
  type SideSlot,
  type SideState,
} from "@areal/client/side-chat-session";

export type SideChatTab = SideSlot & { id: `side:${string}`; parentId: string; childId: string };
function asTab(slot: SideSlot): SideChatTab {
  const childId = slot.childId ?? slot.slotId;
  return { ...slot, id: `side:${childId}`, parentId: slot.parentThreadId, childId };
}
export const isSideChatTab = (id: string) => id.startsWith("side:");
export const sideResourceTab = (childId: string, resource: string) =>
  `side-resource:${childId}:${resource}`;
export function parseSideResourceTab(
  id: string,
): { childId: string; resource: string } | undefined {
  if (!id.startsWith("side-resource:")) return;
  const separator = id.indexOf(":", "side-resource:".length);
  if (separator < 0) return;
  return {
    childId: id.slice("side-resource:".length, separator),
    resource: id.slice(separator + 1),
  };
}
export type SideResourceBinding = { close: (resource: string) => Promise<void> };

const method = "areal/side/create";
const visible = (s: SideSlot) => s.status !== "closing" && !s.background;

export function useSideChatTabs(
  action: Action,
  projects: Data[],
  connectionId?: string,
  replaceTab?: (from: SideChatTab, to: SideChatTab) => void,
  onSurfaceTab?: (tab: SideChatTab) => void,
) {
  const { t } = useI18n();
  const [state, render] = useState<SideState>([]);
  const ref = useRef(state);
  const connection = useRef(connectionId);
  connection.current = connectionId;
  const commit = (next: SideState) => {
    ref.current = next;
    render(next);
  };
  const find = (projectId: string, parentThreadId: string) =>
    ref.current.find((s) => belongsTo(s, { projectId, parentThreadId }) && awaitingCreation(s));
  const update = (slot: SideSlot, patch: Partial<SideSlot>) =>
    commit(ref.current.map((s) => (s.slotId === slot.slotId ? { ...s, ...patch } : s)));
  const forget = (tab: SideChatTab) => {
    const current = ref.current.find((s) => s.slotId === tab.slotId);
    if (!current || (current.status === "closing" && tab.status !== "closing")) return;
    if (current.childId) {
      const key = `areal-gui:draft:${tab.projectId}:${current.childId}`;
      forgetTransientComposer(tab.projectId, current.childId);
      attachmentDrafts.delete(key);
      attachmentErrors.delete(key);
      clearConversationSelections(conversationSelectionScope(tab.projectId, current.childId));
    }
    commit(ref.current.filter((s) => s !== current));
  };
  const closeChild = async (
    current: SideChatTab,
    mode: "interactive" | "background" = "interactive",
  ) => {
    const project = projects.find((item) => item.id === current.projectId);
    const staleConnection = Boolean(
      current.connectionId && current.connectionId !== connection.current,
    );
    const archived = Boolean(project?.state?.threads?.[current.childId]?.desktop?.archived);
    // 仅移除本地标签，不把归档或断线当作清理回执；原连接仍在且已有未确认关闭请求时，继续按原请求核对。
    if (staleConnection || (archived && !current.closeRequestId)) return forget(current);
    let requestId = current.closeRequestId ?? crypto.randomUUID();

    update(current, { closeRequestId: requestId, closeError: undefined });
    try {
      const result: Data = await action(
        "side",
        current.closeRequestId
          ? {
              operation: "recover",
              method: "areal/side/close",
              projectId: current.projectId,
              threadId: current.childId,
              requestId,
            }
          : {
              operation: "close",
              projectId: current.projectId,
              threadId: current.childId,
              requestId,
            },
      );
      if (typeof result.requestId === "string") requestId = result.requestId;
      if (result.confirmed === true && result.accepted === false && isThreadArchived(result))
        return forget(current);
      if (!result.cleanupConfirmed) throw new Error(t("chat.side.closeUnconfirmed"));
      forget(current);
    } catch (cause) {
      if (isThreadArchived(cause)) return forget(current);
      const failure = cause as Error & { submissionUnknown?: boolean; outcome?: { kind: string } };
      const rejected = failure.outcome?.kind === "rejected";

      update(current, {
        closeRequestId: rejected ? undefined : requestId,
        closeError: currentErrorText(failure) || t("chat.side.closeUnconfirmed"),
      });
      if (mode === "interactive") throw cause;
    }
  };
  const close = async (tab: SideChatTab) => {
    const slot = ref.current.find((s) => s.slotId === tab.slotId);
    if (!slot) return;
    const change = closeSlot(ref.current, slot.slotId);
    commit(change.state);
    if (change.effects.length) await closeChild(asTab(slot));
  };
  const resolve = (
    slot: SideSlot,
    result: Parameters<typeof onCreateResolved>[3],
    id = inspectionId(slot),
  ) => {
    const next = onCreateResolved(ref.current, slot, id, result);
    if (next.state === ref.current) return;
    const [effect] = next.effects;
    if (effect?.type === "closeChild") {
      // 只登记晚到的关闭意图。快照可能一次确认多个子会话，不能在遍历中发起请求。
      commit([...next.state, { ...slot, status: "closing", childId: effect.childId }]);
      return;
    }
    commit(next.state);
    const child = next.state.find(
      (s) => s.requestId === id && belongsTo(s, slot) && getWatchableChildId(s),
    );
    if (!child) return;
    const tab = asTab(child);
    registerTransientComposer(tab.projectId, tab.childId);
    if (child.slotId === slot.slotId || !next.state.some((s) => s.slotId === slot.slotId))
      replaceTab?.(asTab(slot), tab);
    else onSurfaceTab?.(tab);
    return tab;
  };
  const settle = (slot: SideSlot, result: Data, id = inspectionId(slot)) =>
    resolve(
      slot,
      result.status === "failed" || result.accepted === false
        ? {
            kind: "failed",
            error: recoveryMessage({ message: result.message || t("chat.side.unavailable") }),
          }
        : result.threadId
          ? { kind: "success", childId: result.threadId }
          : { kind: "unknown" },
      id,
    );

  useEffect(() => {
    for (const project of projects) {
      for (const entry of project.pending ?? []) {
        if (entry.method !== method || !entry.params?.sourceThreadId || !entry.params.requestId)
          continue;
        const { sourceThreadId: parentThreadId, requestId } = entry.params;
        const owner = { projectId: project.id, parentThreadId };
        let slot = find(project.id, parentThreadId);
        if (!slot && !ref.current.some((s) => belongsTo(s, owner) && s.requestId === requestId)) {
          const begun = beginSideSubmit(ref.current, {
            owner,
            requestId,
            prompt: "",
            now: Date.now(),
            connectionId,
          });
          if (!begun.accepted) continue;
          slot = { ...begun.effects[0].slot, background: true };
          commit([...ref.current, slot]);
        }
        if (
          slot &&
          (slot.status === "creating" || (slot.status === "closing" && !slot.unconfirmed)) &&
          !entry.awaitingResponse &&
          slot.requestId === requestId
        )
          resolve(slot, { kind: "unknown" });
      }
      for (const slot of ref.current) {
        if (slot.projectId !== project.id || !awaitingCreation(slot)) continue;
        const requestId = inspectionId(slot);
        const outcome = recoveredOutcome(project, requestId, slot.parentThreadId, {
          requestId,
          method,
          target: { kind: "project" },
        });
        if (
          outcome &&
          (outcome.threadId || outcome.status === "failed" || outcome.accepted === false)
        )
          settle(slot, outcome);
      }
    }
  }, [projects, connectionId]);
  useEffect(() => {
    // 每次只清理一个已确认的子会话。未结算的关闭留待手动核对，不阻塞下一项。
    const next = ref.current.find((s) => s.status === "closing" && s.childId && !s.closeError);
    if (!next || next.closeRequestId) return;
    void closeChild(asTab(next), "background");
  }, [state]);
  const recoverCreation = async (projectId: string, parentThreadId: string) => {
    const slot = find(projectId, parentThreadId);
    if (!slot) return;
    const requestId = inspectionId(slot);
    const result = await action("side", {
      operation: "recover",
      method,
      projectId,
      sourceThreadId: parentThreadId,
      requestId,
    });
    if (result.confirmed && (!result.requestId || result.requestId === requestId))
      return settle(slot, result, requestId);
  };
  const dispatch = async (slot: SideSlot) => {
    const { projectId, parentThreadId, requestId, prompt } = slot;
    try {
      const result = await action("side", {
        operation: "create",
        projectId,
        sourceThreadId: parentThreadId,
        requestId,
        ...(prompt ? { firstInput: { text: prompt } } : {}),
      });
      if (result.requestId && result.requestId !== requestId)
        return resolve(slot, { kind: "unknown", originalRequestId: result.requestId }, requestId);
      return settle(slot, result, requestId);
    } catch (cause) {
      const failure = cause as RecoveryFailure;
      const outcome = failure.outcome;
      const unknown =
        failure.submissionUnknown ||
        outcome?.kind === "unconfirmed" ||
        outcome?.kind === "admitted";
      const originalRequestId =
        (outcome && "operation" in outcome ? outcome.operation.requestId : undefined) ??
        failure.requestId;
      const error = recoveryMessage(failure);
      resolve(
        slot,
        unknown ? { kind: "unknown", originalRequestId, error } : { kind: "failed", error },
        requestId,
      );
      throw cause;
    }
  };
  const begin = (
    projectId: string,
    parentThreadId: string,
    prompt: string,
    retrySlotId?: string,
  ) => {
    const change = beginSideSubmit(
      ref.current,
      {
        owner: { projectId, parentThreadId },
        prompt,
        requestId: crypto.randomUUID(),
        now: Date.now(),
        connectionId,
      },
      retrySlotId,
    );
    if (!change.accepted) {
      const prior = find(projectId, parentThreadId);
      return { accepted: false, tab: prior && visible(prior) ? asTab(prior) : undefined } as const;
    }
    const slot = change.effects[0].slot;
    commit(
      change.state.filter(
        (item) => !(item.background && item.status === "failed" && belongsTo(item, slot)),
      ),
    );
    return { accepted: true, tab: asTab(slot), completion: dispatch(slot) } as const;
  };
  const getTab = (projectId: string, childId: string) => {
    const slot = ref.current.find(
      (s) => visible(s) && s.projectId === projectId && (s.childId ?? s.slotId) === childId,
    );
    return slot && asTab(slot);
  };
  const cleanup = (projectId: string, parentThreadId: string) =>
    ref.current.find(
      (s) =>
        belongsTo(s, { projectId, parentThreadId }) &&
        s.status === "closing" &&
        s.childId &&
        s.closeError,
    );
  return {
    tabs: state.filter(visible).map(asTab),
    begin,
    close,
    forget,
    recoverCreation,
    getTab,
    settleWatch: (tab: SideChatTab) => commit(settleSideSlot(ref.current, tab.slotId, tab.childId)),
    hasChild: (projectId: string, childId: string) => !!getTab(projectId, childId),
    cleanup,
    inspectCleanup: (slot: SideSlot) => closeChild(asTab(slot)),
    creationError: (projectId: string, parentThreadId: string) =>
      cleanup(projectId, parentThreadId)?.closeError ??
      ref.current.find(
        (s) => belongsTo(s, { projectId, parentThreadId }) && s.background && s.status === "failed",
      )?.error,
    pendingCreation: (projectId: string, parentId: string) => {
      const slot = find(projectId, parentId);
      return slot && (slot.status === "unknown" || slot.unconfirmed)
        ? { ...slot, requestId: inspectionId(slot) }
        : undefined;
    },
  };
}

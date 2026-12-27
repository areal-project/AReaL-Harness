import { isThreadArchived } from "./threadArchived.js";
import { useI18n } from "./i18n/IntlProvider.js";
import { currentErrorText } from "./errors/currentErrorText.js";
import { diagnosticDetail } from "./errors/errorCopy.js";
import { useEffect, useRef, useState } from "react";
import type { Action, Data } from "./services.js";
import {
  recoveredOutcome,
  recoveryMessage,
  type RecoveryFailure,
  type RecoveryOperation,
} from "./recoveryPresentation.js";
import { attachmentDrafts, attachmentErrors } from "./Composer.js";
import { registerTransientComposer, forgetTransientComposer } from "./composerDraftStorage.js";
import {
  clearConversationSelections,
  conversationSelectionScope,
} from "./conversationSelectionReference.js";

export const isPendingSideChildId = (childId: string) => childId.startsWith("pending:");

export type SideChatTabCreation =
  | {
      status: "creating";
      requestId: string;
      initialText: string;
    }
  | {
      status: "connecting";
      requestId: string;
      initialText: string;
      turnId?: string;
    }
  | {
      status: "awaitingRecovery";
      requestId: string;
      initialText: string;
      message: string;
      detail?: string;
    }
  | {
      status: "failed";
      requestId: string;
      initialText: string;
      message: string;
      detail?: string;
    };

export type SideChatTab = {
  id: `side:${string}`;
  projectId: string;
  parentId: string;
  childId: string;
  ordinal: number;
  connectionId?: string;
  closeRequestId?: string;
  closeError?: string;
  creation?: SideChatTabCreation;
};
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
type PendingCreation = {
  projectId: string;
  sourceThreadId: string;
  requestId: string;
  operation?: RecoveryOperation;
};
type CreateSideOptions = {
  onPending?: (tab: SideChatTab) => void;
  existingTab?: SideChatTab;
};
type SideTabCallbacks = {
  onTabPromoted?: (previous: SideChatTab, promoted: SideChatTab) => void;
};

export function useSideChatTabs(
  action: Action,
  projects: Data[],
  connectionId?: string,
  callbacks?: SideTabCallbacks,
) {
  const { t } = useI18n();
  const [tabs, updateTabs] = useState<SideChatTab[]>([]);
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const connectionIdRef = useRef(connectionId);
  connectionIdRef.current = connectionId;
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;
  const pending = useRef(new Map<string, PendingCreation>());
  const dismissedCreations = useRef(new Set<string>());
  const [unconfirmed, setUnconfirmed] = useState<Record<string, PendingCreation>>({});
  const [creationErrors, setCreationErrors] = useState<Record<string, string>>({});
  const setCreationError = (owner: string, message: string) =>
    setCreationErrors((current) =>
      current[owner] === message ? current : { ...current, [owner]: message },
    );
  const clearPending = (owner: string, expectedRequestId?: string) => {
    const active = pending.current.get(owner);
    if (expectedRequestId && active && active.requestId !== expectedRequestId) return;
    pending.current.delete(owner);
    setUnconfirmed((current) => {
      if (!current[owner]) return current;
      if (expectedRequestId && current[owner].requestId !== expectedRequestId) return current;
      const next = { ...current };
      delete next[owner];
      return next;
    });
  };
  const setTabs = (next: SideChatTab[]) => {
    tabsRef.current = next;
    updateTabs(next);
  };
  const nextOrdinal = (projectId: string, parentId: string) => {
    let ordinal = 1;
    const siblings = tabsRef.current.filter(
      (tab) => tab.projectId === projectId && tab.parentId === parentId,
    );
    while (siblings.some((tab) => tab.ordinal === ordinal)) ordinal++;
    return ordinal;
  };
  const add = (
    projectId: string,
    parentId: string,
    childId: string,
    creation?: SideChatTabCreation,
  ) => {
    const existing = tabsRef.current.find(
      (tab) => tab.projectId === projectId && tab.childId === childId,
    );
    if (existing) return existing;
    const tab: SideChatTab = {
      id: `side:${childId}`,
      projectId,
      parentId,
      childId,
      ordinal: nextOrdinal(projectId, parentId),
      connectionId: connectionIdRef.current,
      ...(creation ? { creation } : {}),
    };
    registerTransientComposer(projectId, childId);
    setTabs([...tabsRef.current, tab]);
    return tab;
  };
  const upsertPendingTab = (
    projectId: string,
    parentId: string,
    requestId: string,
    initialText: string,
    existingTab?: SideChatTab,
  ) => {
    if (existingTab) {
      const current = tabsRef.current.find((item) => item.id === existingTab.id);
      if (current) {
        const updated: SideChatTab = {
          ...current,
          connectionId: connectionIdRef.current,
          creation: { status: "creating", requestId, initialText },
        };
        setTabs(tabsRef.current.map((item) => (item.id === current.id ? updated : item)));
        return updated;
      }
    }
    const pendingChildId = `pending:${crypto.randomUUID()}`;
    const tab: SideChatTab = {
      id: `side:${pendingChildId}`,
      projectId,
      parentId,
      childId: pendingChildId,
      ordinal: nextOrdinal(projectId, parentId),
      connectionId: connectionIdRef.current,
      creation: { status: "creating", requestId, initialText },
    };
    setTabs([...tabsRef.current, tab]);
    return tab;
  };
  const findPendingTabByRequest = (projectId: string, parentId: string, requestId: string) =>
    tabsRef.current.find(
      (tab) =>
        tab.projectId === projectId &&
        tab.parentId === parentId &&
        isPendingSideChildId(tab.childId) &&
        tab.creation?.requestId === requestId,
    );
  const updatePendingCreation = (tabId: string, creation: SideChatTabCreation) => {
    const current = tabsRef.current.find((item) => item.id === tabId);
    if (!current || !isPendingSideChildId(current.childId)) return;
    setTabs(tabsRef.current.map((item) => (item.id === tabId ? { ...item, creation } : item)));
  };
  const promotePendingTab = (
    pendingTab: SideChatTab,
    childId: string,
    creation: SideChatTabCreation,
  ) => {
    const existing = tabsRef.current.find(
      (tab) => tab.projectId === pendingTab.projectId && tab.childId === childId,
    );
    if (existing) {
      setTabs(tabsRef.current.filter((item) => item.id !== pendingTab.id));
      callbacksRef.current?.onTabPromoted?.(pendingTab, existing);
      return existing;
    }
    const promoted: SideChatTab = {
      id: `side:${childId}`,
      projectId: pendingTab.projectId,
      parentId: pendingTab.parentId,
      childId,
      ordinal: pendingTab.ordinal,
      connectionId: connectionIdRef.current,
      creation,
    };
    registerTransientComposer(pendingTab.projectId, childId);
    setTabs(tabsRef.current.map((item) => (item.id === pendingTab.id ? promoted : item)));
    callbacksRef.current?.onTabPromoted?.(pendingTab, promoted);
    return promoted;
  };
  const settleCreation = (projectId: string, childId: string) => {
    const current = tabsRef.current.find(
      (tab) => tab.projectId === projectId && tab.childId === childId,
    );
    if (!current?.creation || isPendingSideChildId(current.childId)) return;
    setTabs(
      tabsRef.current.map((item) =>
        item.id === current.id ? { ...item, creation: undefined } : item,
      ),
    );
  };
  useEffect(() => {
    // journal 是恢复的权威；本地只保留响应到达前的身份，缺记录不代表未受理。
    for (const project of projects) {
      for (const entry of project.pending ?? []) {
        if (
          entry.method !== "areal/side/create" ||
          !entry.params?.sourceThreadId ||
          !entry.params.requestId
        )
          continue;
        const owner = `${project.id}:${entry.params.sourceThreadId}`;
        const request: PendingCreation = {
          projectId: project.id,
          sourceThreadId: entry.params.sourceThreadId,
          requestId: entry.params.requestId,
          operation: entry.operation,
        };
        pending.current.set(owner, request);
        const operation = request.operation ?? {
          requestId: request.requestId,
          method: entry.method,
          target: { kind: "project" as const },
        };
        if (
          !entry.awaitingResponse &&
          !recoveredOutcome(project, request.requestId, request.sourceThreadId, operation)
        )
          setUnconfirmed((current) =>
            current[owner]?.requestId === request.requestId
              ? current
              : { ...current, [owner]: request },
          );
      }
    }
    for (const [owner, request] of pending.current) {
      const project = projects.find((item) => item.id === request.projectId);
      if (!project) continue;
      const operation = request.operation ?? {
        requestId: request.requestId,
        method: "areal/side/create",
        target: { kind: "project" as const },
      };
      const outcome = recoveredOutcome(
        project,
        request.requestId,
        request.sourceThreadId,
        operation,
      );
      if (!outcome) continue;
      clearPending(owner, request.requestId);
      const pendingTab = findPendingTabByRequest(
        request.projectId,
        request.sourceThreadId,
        request.requestId,
      );
      if (outcome.status === "failed" || outcome.accepted === false) {
        const message = recoveryMessage({ message: outcome.message || t("chat.side.unavailable") });
        setCreationError(owner, message);
        if (pendingTab?.creation) {
          updatePendingCreation(pendingTab.id, {
            status: "failed",
            requestId: request.requestId,
            initialText: pendingTab.creation.initialText,
            message,
          });
        }
      } else if (outcome.threadId) {
        setCreationError(owner, "");
        if (dismissedCreations.current.has(request.requestId)) {
          dismissedCreations.current.delete(request.requestId);
          continue;
        }
        if (pendingTab?.creation) {
          promotePendingTab(pendingTab, outcome.threadId, {
            status: "connecting",
            requestId: request.requestId,
            initialText: pendingTab.creation.initialText,
            turnId: typeof outcome.turnId === "string" ? outcome.turnId : undefined,
          });
        } else {
          add(request.projectId, request.sourceThreadId, outcome.threadId);
        }
      }
    }
  }, [projects, unconfirmed]);
  const create = async (
    projectId: string,
    sourceThreadId: string,
    firstText = "",
    options?: CreateSideOptions,
  ): Promise<SideChatTab | undefined> => {
    const owner = `${projectId}:${sourceThreadId}`;
    const journalEntry = projects
      .find((project) => project.id === projectId)
      ?.pending?.find(
        (entry: Data) =>
          entry.method === "areal/side/create" &&
          entry.params?.sourceThreadId === sourceThreadId &&
          typeof entry.params?.requestId === "string",
      );
    if (journalEntry && !pending.current.has(owner))
      pending.current.set(owner, {
        projectId,
        sourceThreadId,
        requestId: journalEntry.params.requestId,
        operation: journalEntry.operation,
      });
    if (pending.current.has(owner) || journalEntry) {
      const activeRequest = pending.current.get(owner);
      const existingPending = activeRequest
        ? findPendingTabByRequest(projectId, sourceThreadId, activeRequest.requestId)
        : undefined;
      if (existingPending) options?.onPending?.(existingPending);
      return recoverCreation(projectId, sourceThreadId);
    }
    setCreationError(owner, "");
    const requestId = crypto.randomUUID();
    const request = { projectId, sourceThreadId, requestId };
    pending.current.set(owner, request);
    const pendingTab = upsertPendingTab(
      projectId,
      sourceThreadId,
      requestId,
      firstText,
      options?.existingTab,
    );
    options?.onPending?.(pendingTab);
    try {
      const result = await action("side", {
        operation: "create",
        ...request,
        ...(firstText ? { firstInput: { text: firstText } } : {}),
      });
      if (!result.threadId)
        throw Object.assign(new Error(t("chat.side.missingIdentity")), {
          submissionUnknown: true,
          requestId,
        });
      clearPending(owner, requestId);
      if (dismissedCreations.current.has(requestId)) {
        dismissedCreations.current.delete(requestId);
        return undefined;
      }
      const livePending = tabsRef.current.find((item) => item.id === pendingTab.id);
      if (!livePending) return undefined;
      return promotePendingTab(livePending, result.threadId, {
        status: "connecting",
        requestId,
        initialText: firstText,
        turnId: typeof result.turnId === "string" ? result.turnId : undefined,
      });
    } catch (cause) {
      const failure = cause as RecoveryFailure;
      const isUnconfirmed = Boolean(
        failure.submissionUnknown ||
        failure.outcome?.kind === "unconfirmed" ||
        failure.outcome?.kind === "admitted",
      );
      const detail = diagnosticDetail(failure);
      if (isUnconfirmed) {
        const operation =
          failure.outcome && "operation" in failure.outcome ? failure.outcome.operation : undefined;
        const original = {
          ...request,
          requestId: operation?.requestId ?? failure.requestId ?? requestId,
          operation,
        };
        pending.current.set(owner, original);
        setUnconfirmed((current) => ({ ...current, [owner]: original }));
        if (!dismissedCreations.current.has(requestId)) {
          updatePendingCreation(pendingTab.id, {
            status: "awaitingRecovery",
            requestId: original.requestId,
            initialText: firstText,
            message: t("chat.side.unknownCreation"),
            detail,
          });
        }
      } else {
        clearPending(owner, requestId);
        const message = recoveryMessage(failure, "operation", t);
        if (dismissedCreations.current.has(requestId)) {
          dismissedCreations.current.delete(requestId);
        } else {
          setCreationError(owner, message);
          updatePendingCreation(pendingTab.id, {
            status: "failed",
            requestId,
            initialText: firstText,
            message,
            detail,
          });
        }
      }
      throw cause;
    }
  };
  const retryCreation = async (
    tab: SideChatTab,
    options?: { onPending?: (tab: SideChatTab) => void },
  ) => {
    const current = tabsRef.current.find((item) => item.id === tab.id);
    if (!current || !isPendingSideChildId(current.childId) || current.creation?.status !== "failed")
      return undefined;
    return create(current.projectId, current.parentId, current.creation.initialText, {
      onPending: options?.onPending,
      existingTab: current,
    });
  };
  const recoverCreation = async (projectId: string, sourceThreadId: string) => {
    const owner = `${projectId}:${sourceThreadId}`;
    const request = pending.current.get(owner);
    if (!request) return;
    try {
      const result = await action("side", {
        operation: "recover",
        method: "areal/side/create",
        projectId: request.projectId,
        sourceThreadId: request.sourceThreadId,
        requestId: request.requestId,
      });
      if (!result.confirmed) return;
      clearPending(owner, request.requestId);
      const pendingTab = findPendingTabByRequest(
        request.projectId,
        request.sourceThreadId,
        request.requestId,
      );
      if (result.status === "failed" || result.accepted === false) {
        const message = recoveryMessage({ message: result.message || t("chat.side.unavailable") });
        setCreationError(owner, message);
        if (pendingTab?.creation) {
          updatePendingCreation(pendingTab.id, {
            status: "failed",
            requestId: request.requestId,
            initialText: pendingTab.creation.initialText,
            message,
          });
        }
        return;
      }
      setCreationError(owner, "");
      if (dismissedCreations.current.has(request.requestId)) {
        dismissedCreations.current.delete(request.requestId);
        return undefined;
      }
      if (!result.threadId) return undefined;
      if (pendingTab?.creation) {
        return promotePendingTab(pendingTab, result.threadId, {
          status: "connecting",
          requestId: request.requestId,
          initialText: pendingTab.creation.initialText,
          turnId: typeof result.turnId === "string" ? result.turnId : undefined,
        });
      }
      return add(projectId, sourceThreadId, result.threadId);
    } catch (cause) {
      const message = recoveryMessage(cause as RecoveryFailure, "operation", t);
      setCreationError(owner, message);
      throw cause;
    }
  };
  const forget = (tab: SideChatTab) => {
    if (!isPendingSideChildId(tab.childId)) {
      forgetTransientComposer(tab.projectId, tab.childId);
      const key = `areal-gui:draft:${tab.projectId}:${tab.childId}`;
      attachmentDrafts.delete(key);
      attachmentErrors.delete(key);
      clearConversationSelections(conversationSelectionScope(tab.projectId, tab.childId));
    }
    setTabs(tabsRef.current.filter((item) => item !== tab && item.id !== tab.id));
  };
  const close = async (tab: SideChatTab) => {
    const current = tabsRef.current.find((item) => item.id === tab.id);
    if (!current) return;
    if (isPendingSideChildId(current.childId)) {
      if (
        current.creation?.status === "creating" ||
        current.creation?.status === "awaitingRecovery"
      ) {
        dismissedCreations.current.add(current.creation.requestId);
      } else if (current.creation?.status === "failed") {
        setCreationError(`${current.projectId}:${current.parentId}`, "");
      }
      forget(current);
      return;
    }
    const project = projects.find((item) => item.id === current.projectId);
    const staleConnection = Boolean(
      current.connectionId && current.connectionId !== connectionIdRef.current,
    );
    const archived = Boolean(project?.state?.threads?.[current.childId]?.desktop?.archived);
    // 仅移除本地标签，不把归档或断线当作清理回执；原连接仍在且已有未确认关闭请求时，继续按原请求核对。
    if (staleConnection || (archived && !current.closeRequestId)) return forget(current);
    let requestId = current.closeRequestId ?? crypto.randomUUID();
    setTabs(
      tabsRef.current.map((item) =>
        item.id === current.id
          ? { ...item, closeRequestId: requestId, closeError: undefined }
          : item,
      ),
    );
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
      setTabs(
        tabsRef.current.map((item) =>
          item.id === current.id
            ? {
                ...item,
                closeRequestId: rejected ? undefined : requestId,
                closeError: currentErrorText(failure),
              }
            : item,
        ),
      );
      throw cause;
    }
  };
  return {
    tabs,
    create,
    retryCreation,
    close,
    forget,
    recoverCreation,
    settleCreation,
    getTab: (projectId: string, childId: string) =>
      tabsRef.current.find((tab) => tab.projectId === projectId && tab.childId === childId),
    hasChild: (projectId: string, childId: string) =>
      tabsRef.current.some((tab) => tab.projectId === projectId && tab.childId === childId),
    creationError: (projectId: string, parentId: string) =>
      creationErrors[`${projectId}:${parentId}`],
    pendingCreation: (projectId: string, parentId: string) =>
      unconfirmed[`${projectId}:${parentId}`],
  };
}

import { useEffect, useRef, useState } from "react";
import type { Action, Data } from "../services.js";
import { UiMessageError, useI18n } from "../i18n/IntlProvider.js";
import {
  readSubmissionIdentityJson,
  safeReadPreferenceJson,
  safeReadString,
  safeRemoveItem,
  writeSubmissionIdentity,
} from "../resilience/safeStorage.js";
import {
  recoveredOutcome,
  recoveryMessage,
  type RecoveryFailure,
} from "../recoveryPresentation.js";
import { modelParameters, type ScheduledTaskValues } from "../ScheduledTaskEditDialog.js";
import { stageComposerDraft } from "../composerDraftStorage.js";
import { taskFolderName } from "./taskPresentation.js";

type ScheduleCreation = {
  prepareId: string;
  requestId: string;
  text: string;
  projectId?: string;
  threadId?: string;
  pending?: boolean;
};

function creationOutcome(project: Data, requestId: string) {
  return recoveredOutcome(project, requestId, "", {
    requestId,
    method: "areal/thread/start",
    target: { kind: "project" },
  });
}

export function useScheduleCreation({
  action,
  connected,
  projects,
  onOpenThread,
  creating,
  setCreating,
  selectTask,
  refresh,
  closeDetails,
  unconfirmedError,
  isUnconfirmed,
}: {
  action: Action;
  connected: boolean;
  projects: Data[];
  onOpenThread: (projectId: string, threadId: string) => void;
  creating: boolean;
  setCreating: (v: boolean) => void;
  selectTask: (key: string) => void;
  refresh: (more: boolean, projectId: string) => Promise<void>;
  closeDetails: () => void;
  unconfirmedError: (error: UiMessageError, requestId: string) => Error;
  isUnconfirmed: (cause: unknown) => boolean;
}) {
  const { t } = useI18n();
  const [creationError, setCreationError] = useState("");
  const [creationTone, setCreationTone] = useState<"warning" | "error">("error");
  const [creationRequestId, setCreationRequestId] = useState<string>();
  const [creationChecked, setCreationChecked] = useState(false);
  const [composer, setComposer] = useState<{ text: string; requestId: string } | null>(null);
  const creatingRequest = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const openCreatedSchedule = (draft: ScheduleCreation) => {
    if (!draft.projectId || !draft.threadId)
      throw new UiMessageError({ id: "errors.scheduleNoIdentity" });
    stageComposerDraft(
      { kind: "thread", projectId: draft.projectId, threadId: draft.threadId },
      draft.text,
    );
    if (mounted.current) onOpenThread(draft.projectId, draft.threadId);
    safeRemoveItem("areal-gui:ordinary-schedule-creation");
    setCreating(false);
    setCreationError("");
    setCreationChecked(false);
  };
  // 定时页新建的任务不关联项目：放进共用的无项目工作区，每个任务一个子目录和一个专属对话。
  const createScheduled = async (values: ScheduledTaskValues, requestId: string) => {
    const scratch = (await action("projectless", { operation: "scratch" })) as {
      projectId: string;
      cwd: string;
    };
    const separator = scratch.cwd.includes("/") ? "/" : "\\";
    const created = (await action("manage", {
      projectId: scratch.projectId,
      operation: "taskCreate",
      requestId,
      mode: "scheduled",
      objective: values.objective,
      scheduleV2: values.scheduleV2,
      interactionMode: "interactive",
      delivery: values.delivery,
      ...(values.model
        ? { model: values.model, parameters: modelParameters(values.reasoningEffort) }
        : {}),
      cwd: `${scratch.cwd}${separator}${taskFolderName(values.objective, requestId)}`,
    })) as Data;
    window.dispatchEvent(
      new CustomEvent("areal-scheduled-tasks-changed", { detail: scratch.projectId }),
    );
    selectTask(`${scratch.projectId}:${created.id}`);
    void refresh(false, scratch.projectId);
  };
  const beginCreate = async (text = "") => {
    if (creatingRequest.current || !connected) return;
    creatingRequest.current = true;
    setCreating(true);
    setCreationError("");
    setCreationChecked(false);
    const storageKey = "areal-gui:ordinary-schedule-creation";
    const saved = safeReadPreferenceJson<ScheduleCreation | null>(storageKey, null);
    if (!saved) {
      creatingRequest.current = false;
      setCreating(false);
      setComposer({ text, requestId: crypto.randomUUID() });
      return;
    }
    const draft = saved;
    setCreationRequestId(draft.requestId);
    const persist = () => {
      if (!writeSubmissionIdentity(storageKey, JSON.stringify(draft)).ok) {
        throw new UiMessageError({ id: "chat.composer.sendIdentityUnavailable" });
      }
    };
    try {
      persist();
      if (!draft.projectId) {
        const owner = await action("projectless", {
          operation: "prepare",
          requestId: draft.prepareId,
        });
        draft.projectId = owner.projectId;
        persist();
      }
      if (draft.pending) {
        const record = await action("workspace", {
          projectId: draft.projectId,
          operation: "worktreeRead",
          requestId: draft.requestId,
        });
        if (record.state === "failed" || record.state === "cancelled") {
          draft.pending = false;
          draft.requestId = crypto.randomUUID();
          persist();
          throw new UiMessageError({ id: "errors.scheduleCreationFailed" });
        }
        if (record?.state === "ready" && record.threadId) {
          draft.threadId = record.threadId;
          draft.pending = false;
          persist();
        } else {
          const result = await action("reconcile", {
            projectId: draft.projectId,
            requestId: draft.requestId,
          });
          const outcome = creationOutcome({ outcomes: result.outcomes }, draft.requestId);
          const method = outcome?.operation?.method ?? outcome?.method;
          if (
            (!record || record.state === "missing") &&
            outcome?.accepted === true &&
            outcome.status === "completed" &&
            method === "areal/thread/start" &&
            outcome.threadId
          ) {
            draft.threadId = outcome.threadId;
            draft.pending = false;
            persist();
          } else if (outcome?.status === "failed" && method === "areal/thread/start") {
            draft.pending = false;
            draft.requestId = crypto.randomUUID();
            persist();
            throw new UiMessageError({ id: "errors.scheduleRejected" });
          } else {
            setCreationChecked(true);
            throw unconfirmedError(
              new UiMessageError({ id: "recovery.createUnconfirmed" }),
              draft.requestId,
            );
          }
        }
      }
      if (!draft.threadId) {
        draft.pending = true;
        persist();
        try {
          const result = await action("create", {
            projectId: draft.projectId,
            requestId: draft.requestId,
          });
          draft.threadId = result.threadId;
          draft.pending = false;
          persist();
        } catch (cause) {
          if (!isUnconfirmed(cause)) {
            draft.pending = false;
            draft.requestId = crypto.randomUUID();
            persist();
          }
          throw cause;
        }
      }
      openCreatedSchedule(draft);
    } catch (cause) {
      setCreationTone(isUnconfirmed(cause) || draft.pending ? "warning" : "error");
      setCreationError(recoveryMessage(cause as RecoveryFailure));
    } finally {
      creatingRequest.current = false;
    }
  };
  const retainCreation = () => {
    if (!creationChecked || creatingRequest.current) return;
    try {
      const saved = safeReadString("areal-gui:ordinary-schedule-creation");
      const loaded = readSubmissionIdentityJson<ScheduleCreation>(
        "areal-gui:ordinary-schedule-creation",
      );
      const draft = loaded.status === "ok" ? loaded.value : null;
      if (!saved || !draft?.pending || draft.requestId !== creationRequestId)
        throw new UiMessageError({ id: "worktree.recoveryMismatch" });
      if (!window.confirm(t("operations.schedules.retainCreationConfirm"))) return;
      if (
        !writeSubmissionIdentity(`areal-gui:retained-schedule-creation:${draft.requestId}`, saved)
          .ok
      ) {
        throw new UiMessageError({ id: "chat.composer.sendIdentityUnavailable" });
      }
      safeRemoveItem("areal-gui:ordinary-schedule-creation");
      setCreationError("");
      setCreationChecked(false);
      setCreationRequestId(undefined);
      closeDetails();
    } catch (cause) {
      setCreationTone("error");
      setCreationError(recoveryMessage(cause as RecoveryFailure));
    }
  };
  useEffect(() => {
    if (!creating || creatingRequest.current) return;
    const loaded = readSubmissionIdentityJson<ScheduleCreation>(
      "areal-gui:ordinary-schedule-creation",
    );
    if (loaded.status !== "ok") return;
    const draft = loaded.value;
    if (!draft?.pending || !draft.projectId) return;
    const owner = projects.find((item) => item.id === draft.projectId);
    if (!owner) return;
    const record = owner.worktreeOperations?.findLast(
      (item: Data) => item.requestId === draft.requestId,
    );
    const outcome = creationOutcome(owner, draft.requestId);
    const method = outcome?.operation?.method ?? outcome?.method;
    const id =
      record?.state === "ready"
        ? record.threadId
        : (!record || record.state === "missing") &&
            outcome?.accepted === true &&
            outcome.status === "completed" &&
            method === "areal/thread/start"
          ? outcome.threadId
          : undefined;
    if (id) {
      if (
        writeSubmissionIdentity(
          "areal-gui:ordinary-schedule-creation",
          JSON.stringify({ ...draft, threadId: id, pending: false }),
        ).ok
      ) {
        setCreationError(t("recovery.checkOriginal"));
      }
    }
  }, [projects, creating, creationError]);
  return {
    creationError,
    creationTone,
    creationRequestId,
    creationChecked,
    creatingRequest,
    beginCreate,
    retainCreation,
    composer,
    setComposer,
    createScheduled,
  };
}

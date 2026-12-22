import { FeedbackNotice, Button } from "@areal/ui-web";
import { feedbackProps } from "../../i18n/IntlProvider.js";
import type { PluginSession } from "./usePluginSession.js";
import { useI18n, type UiMessage } from "../../i18n/IntlProvider.js";
import { useRef } from "react";

import { recoveredOutcome } from "../../recoveryPresentation.js";
import { failure, failureText } from "../usePluginSubmission.js";
import type { PluginDetail, PluginOperation } from "../pluginTypes.js";
import type { PluginCenterProps } from "../PluginCenter.js";
import { reviewDigest, previewFromResult } from "./pluginMetadata.js";
import { pluginMethods, pendingPluginOperations } from "./pluginPendingOperations.js";

function isSourceOperation(
  operation: PluginOperation | null | undefined,
  projectId: string | undefined,
  pluginId: string | undefined,
) {
  return (
    !!operation &&
    !!projectId &&
    !!pluginId &&
    operation.mutation === "pluginResolve" &&
    operation.projectId === projectId &&
    operation.pluginId === pluginId
  );
}
export function usePluginOperations({
  session,
  options,
}: {
  session: PluginSession;
  options: Pick<PluginCenterProps, "project" | "onOpenThread">;
}) {
  const { navigation, host, reads, writes, form, controls, operationState } = session;
  const { setRoute, listRoute, selected, selectedRef, updateSelected } = navigation;
  const { project, projectId, connected, currentProject, actionRef, panelGeneration, api } = host;
  const { catalog, loading, detail, refresh, readDetail, mounted } = reads;
  const { unconfirmedFailure, error, setError, message, setMessage, submission, activity, active } =
    writes;
  const { setAdding, setRoot, setArchive } = form;
  const { preview, setPreview, setInstallReview } = controls;
  const {
    busy,
    disabled,
    marketplaceDisabled,
    scope,
    blockingPending,
    checkingProjectOperation,
    setCheckingProjectOperation,
    projectCheckMessages,
    setProjectCheckMessages,
    setSetup,
  } = operationState;
  const { project: selectedProject, onOpenThread } = options;
  const { t } = useI18n();
  const acceptPreview = (result: Partial<PluginDetail> | undefined, operation: PluginOperation) => {
    const next = previewFromResult(result);
    if (!next || (operation.pluginId && next.id !== operation.pluginId)) {
      setPreview(null);
      setError({
        message: { id: "settings.pluginCenter.sourceResolutionCompletedButTheReturnedPreview" },
        operation,
      });
      return false;
    }
    setPreview(next);
    return true;
  };
  const writeContext = {
    projectId,
    connected,
    disabled,
    marketplaceDisabled,
    api,
    mounted,
    selectedRef,
    refresh,
    readDetail,
    onPreparing: (operation: PluginOperation) => {
      if (operation.mutation === "pluginResolve") setPreview(null);
    },
    onAccepted: (
      result:
        | import("../../services.js").ManagementResponseMap[
            | import("../../services.js").PluginMutation
            | "pluginAuth"]
        | undefined,
      original: PluginOperation,
      recovered: boolean,
    ) => {
      if (original.projectId !== currentProject.current) return true;
      const operation = original.mutation;
      if (operation === "pluginResolve" || operation === "pluginArchiveImport") {
        if (!acceptPreview(result && "sourceDigest" in result ? result : undefined, original))
          return false;
        if (operation === "pluginArchiveImport" && result && "sourceDigest" in result) {
          setArchive(null);
          setInstallReview(true);
          updateSelected(result.id);
          setRoute({ kind: "plugin", id: result.id, returnTo: listRoute });
        }
      }
      if (
        operation === "pluginSetup" &&
        original.projectId &&
        original.pluginId &&
        result &&
        "thread" in result
      )
        setSetup({
          projectId: original.projectId,
          pluginId: original.pluginId,
          threadId: result.thread.id,
        });
      if (operation === "pluginUninstall")
        setSetup((current) => (current?.pluginId === original.pluginId ? undefined : current));
      if (operation === "marketplaceAdd" || operation === "marketplaceAddGit") {
        setAdding(false);
        setRoot("");
      }
      if (operation === "pluginInstall") setInstallReview(false);
      if (!recovered)
        setMessage(
          operation === "pluginAuth"
            ? ""
            : operation === "pluginSetup"
              ? { id: "settings.pluginCenter.theSetupSkillWasSubmittedReturnTo" }
              : ["pluginResolve", "pluginConnection", "pluginInstall"].includes(operation)
                ? ""
                : { id: "settings.pluginCenter.operationCompleted" },
        );
      return true;
    },
  };
  const mutate: import("../pluginTypes.js").PluginMutate = (values) =>
    writes.mutate(values, writeContext);
  const { submissionAwaiting, recoverable, projectPendingEntries } = pendingPluginOperations(
    blockingPending,
    submission,
    projectId,
  );
  const projectCheckOwner = useRef({ projectId, selectedProjectId: selectedProject?.id });
  projectCheckOwner.current = { projectId, selectedProjectId: selectedProject?.id };
  const checkProjectOperation = async () => {
    if (!projectId || active.current || !connected) return;
    const owner = projectCheckOwner.current;
    const generation = panelGeneration.current;
    const current = () =>
      mounted.current &&
      projectCheckOwner.current.projectId === owner.projectId &&
      projectCheckOwner.current.selectedProjectId === owner.selectedProjectId &&
      panelGeneration.current === generation;
    const entries = [...projectPendingEntries];
    active.current = true;
    setCheckingProjectOperation(true);
    setProjectCheckMessages({});
    try {
      for (const [index, entry] of entries.entries()) {
        const requestId = entry.params?.requestId;
        const key = requestId ?? String(index);
        let resultMessage: UiMessage | string;
        if (typeof requestId !== "string" || !requestId) {
          resultMessage = { id: "settings.pluginCenter.originalRequestIdUnavailable" };
        } else {
          try {
            const result = await actionRef.current("reconcile", { projectId, requestId });
            const outcome = recoveredOutcome(
              result ?? {},
              requestId,
              entry.params?.threadId ?? "",
              entry.operation,
            );
            resultMessage = {
              id:
                outcome?.status === "failed"
                  ? "settings.pluginCenter.projectOperationConfirmedFailed"
                  : outcome?.status === "completed"
                    ? "settings.pluginCenter.projectOperationConfirmedComplete"
                    : "settings.pluginCenter.projectOperationStillUnconfirmed",
            };
          } catch (cause) {
            resultMessage = {
              id: "settings.pluginCenter.couldNotCheckTheOriginalSubmissionValue",
              values: { value0: failureText(failure(cause), t) },
            };
          }
        }
        if (!current()) return;
        setProjectCheckMessages((previous) => ({ ...previous, [key]: resultMessage }));
      }
      if (current()) await refresh();
    } finally {
      if (mounted.current) setCheckingProjectOperation(false);
      active.current = false;
    }
  };
  const projectRecoveryDetails = (
    <div className="grid justify-items-start gap-2">
      {projectPendingEntries.map((entry, index) => {
        const threadId = entry.params?.threadId ?? entry.operation?.threadId;
        return (
          <div key={entry.params?.requestId ?? index}>
            <p className="break-all text-ui-sm">
              {t(
                entry.method === "areal/mcp/configure"
                  ? "settings.pluginCenter.mcpConfiguration"
                  : "settings.pluginCenter.pluginSubmissionStatus",
              )}
              {entry.params?.requestId && (
                <> · {t("settings.pluginCenter.requestId", { value0: entry.params.requestId })}</>
              )}
            </p>
            <FeedbackNotice
              layout="stacked"
              {...feedbackProps(
                t,
                undefined,
                projectCheckMessages[entry.params?.requestId ?? String(index)],
              )}
            />
            {threadId && project?.state?.threads?.[threadId] && onOpenThread && (
              <Button variant="ghost" onClick={() => onOpenThread(projectId!, threadId)}>
                {t("settings.pluginCenter.openOperationConversation")}
              </Button>
            )}
          </div>
        );
      })}
      <Button
        variant="outline"
        disabled={!connected || busy || loading}
        onClick={() => void checkProjectOperation()}
      >
        {t(
          checkingProjectOperation
            ? "settings.pluginCenter.checkingProjectOperation"
            : "settings.pluginCenter.checkProjectOperation",
        )}
      </Button>
    </div>
  );
  const projectRecovery = projectPendingEntries.length > 0 && projectRecoveryDetails;
  const recoverSubmission = () =>
    recoverable ? writes.recover(recoverable, writeContext) : Promise.resolve();
  const recoveryButton = recoverable && (
    <Button variant="outline" disabled={busy || loading} onClick={() => void recoverSubmission()}>
      {recoverable?.mutation === "pluginConnection"
        ? t("settings.pluginCenter.checkConnectionResult")
        : t("settings.pluginCenter.checkPluginSubmission")}
    </Button>
  );
  const previewCurrent =
    !!detail &&
    !!preview &&
    preview.id === detail.id &&
    preview.source === detail.source &&
    preview.sourceDigest === detail.sourceDigest &&
    reviewDigest(preview) === reviewDigest(detail) &&
    preview.revision === catalog?.revision;
  const pendingKind =
    blockingPending.some(
      (entry) =>
        entry.params?.id === selected &&
        pluginMethods[entry.method] &&
        entry.awaitingResponse !== true,
    ) ||
    (submission &&
      submission.projectId === projectId &&
      (!submission.pluginId || submission.pluginId === selected) &&
      !submissionAwaiting) ||
    (unconfirmedFailure &&
      unconfirmedFailure.operation?.projectId === projectId &&
      (!unconfirmedFailure.operation?.pluginId ||
        unconfirmedFailure.operation?.pluginId === selected) &&
      !submissionAwaiting)
      ? "unknown"
      : blockingPending.some(
            (entry) => entry.params?.id === selected && pluginMethods[entry.method],
          ) ||
          (busy && activity?.projectId === projectId && activity?.pluginId === selected) ||
          submissionAwaiting
        ? "active"
        : "none";
  const pendingMessage =
    pendingKind === "unknown"
      ? blockingPending.some(
          (entry) =>
            entry.awaitingResponse !== true &&
            (!pluginMethods[entry.method] || typeof entry.params?.requestId !== "string"),
        ) || !recoverable
        ? t("settings.pluginCenter.aProjectOperationHasAnUnconfirmedResult")
        : t("settings.pluginCenter.theOriginalPluginSubmissionResultIsUnconfirmed")
      : pendingKind === "active"
        ? (activity?.kind === "submit" && activity.mutation === "marketplaceAddGit") ||
          blockingPending.some(
            (entry) =>
              entry.awaitingResponse === true && entry.method === "areal/marketplace/addGit",
          )
          ? t("settings.pluginCenter.addingPluginMarketplace")
          : t("settings.pluginCenter.aProjectOperationIsProcessingPleaseWait")
        : "";
  const displayedError =
    (error?.operation &&
      (error.operation.projectId !== projectId ||
        (error.operation.pluginId && error.operation.pluginId !== selected))) ||
    (unconfirmedFailure &&
      submissionAwaiting &&
      unconfirmedFailure.requestId === submission?.requestId)
      ? null
      : error;
  const hasUnconfirmedError = !!displayedError && displayedError === unconfirmedFailure;
  const operationError = hasUnconfirmedError ? "" : failureText(displayedError, t);
  const operationMessage = hasUnconfirmedError ? failureText(displayedError, t) : message;
  const sourceRecovery = isSourceOperation(recoverable, projectId, detail?.id);
  const checkingSource =
    activity?.kind === "check" && isSourceOperation(activity, projectId, detail?.id);
  const resolvingSource =
    (activity?.kind === "submit" && isSourceOperation(activity, projectId, detail?.id)) ||
    (submissionAwaiting && isSourceOperation(submission, projectId, detail?.id)) ||
    blockingPending.some(
      (entry) =>
        entry.awaitingResponse === true &&
        entry.method === "areal/plugin/resolve" &&
        entry.params?.id === detail?.id,
    );
  const sourceFailure = isSourceOperation(displayedError?.operation, projectId, detail?.id)
    ? displayedError
    : null;
  const sourceUnconfirmed = !!sourceFailure && hasUnconfirmedError;
  const sourceError =
    !checkingSource && !resolvingSource && !sourceRecovery && !sourceUnconfirmed
      ? failureText(sourceFailure, t)
      : "";
  const sourceMessage = checkingSource
    ? t("settings.pluginCenter.checkingTheOriginalSourceResolution")
    : resolvingSource
      ? t("settings.pluginCenter.resolvingSource")
      : sourceRecovery
        ? t("settings.pluginCenter.theSourceResolutionResultIsUnconfirmedAnd")
        : sourceUnconfirmed
          ? failureText(sourceFailure, t)
          : sourceError
            ? ""
            : pendingMessage ||
              (previewCurrent
                ? t("settings.pluginCenter.sourceResolvedReviewTheDigestBeforeInstalling")
                : "");
  const install = () => {
    if (!previewCurrent || !preview) return;
    void mutate({
      operation: "pluginInstall",
      id: preview.id,
      source: preview.source,
      expectedDigest: reviewDigest(preview),
      scope,
      expectedRevision: preview.revision,
    });
  };
  const configureComponent = (kind: "skill" | "mcpServer", id: string, enabled: boolean) => {
    if (!detail?.installedDigest) return;
    void mutate({
      operation: "pluginComponentConfigure",
      id: detail.id,
      component: { kind, id },
      enabled,
      expectedRevision: detail.revision,
      expectedDigest: detail.installedDigest,
    });
  };

  return {
    mutate,
    recoverable,
    projectPendingEntries,
    projectRecovery,
    recoverSubmission,
    recoveryButton,
    previewCurrent,
    pendingKind,
    pendingMessage,
    displayedError,
    operationError,
    operationMessage,
    checkingSource,
    resolvingSource,
    sourceError,
    sourceMessage,
    install,
    configureComponent,
  };
}

export type PluginOperations = ReturnType<typeof usePluginOperations>;

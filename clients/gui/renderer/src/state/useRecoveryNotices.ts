import { useCallback, useEffect, useRef, useState } from "react";
import { rawText } from "../errors/errorCopy.js";
import { scheduleReconcile } from "../errors/autoReconcile.js";
import { markReported } from "../errors/reported.js";
import { useI18n } from "../i18n/IntlProvider.js";
import { call, type Action, type Data, type PlatformServices, type Snapshot } from "../services.js";
import {
  isIndependentCreation,
  isTechnicalErrorMessage,
  recoveredOutcome,
  recoveryMessage,
  recoverySettings,
  type RecoveryFailure,
  type RecoveryNotice,
  type RecoveryOwner,
} from "../recoveryPresentation.js";

type ConnectAttempt = { scope: string };

function settleConnect(pending: Set<ConnectAttempt>, attempt: ConnectAttempt) {
  if (!pending.has(attempt)) return false;
  // Set 按发起顺序迭代。结算后，同一作用域内更早的调用即使迟到，也不能再改写错误通知。
  for (const entry of pending) {
    if (entry.scope === attempt.scope) pending.delete(entry);
    if (entry === attempt) break;
  }
  return true;
}

export function useRecoveryNotices(
  services: PlatformServices,
  snapshot: Snapshot,
  selection: RecoveryOwner,
) {
  const { t } = useI18n();
  const [notices, setNotices] = useState<RecoveryNotice[]>([]);
  const pendingConnects = useRef(new Set<ConnectAttempt>());
  const [dismissedNotices, setDismissedNotices] = useState<Set<string>>(() => new Set());
  const selectedRecoveryOwner = useRef<RecoveryOwner>({
    projectId: "",
    threadId: "",
    connectionGeneration: 0,
  });
  const recoverySnapshot = useRef(snapshot);
  recoverySnapshot.current = snapshot;
  const setError = useCallback(
    (message: string, detail?: string) => {
      if (message)
        setNotices((previous) => [
          ...previous,
          {
            ...selectedRecoveryOwner.current,
            id: crypto.randomUUID(),
            kind: "error",
            message: isTechnicalErrorMessage(message) ? t("recovery.operationFailed") : message,
            detail: detail ?? (isTechnicalErrorMessage(message) ? message : undefined),
          },
        ]);
    },
    [t],
  );
  const dismissNotice = (id: string) =>
    setDismissedNotices((previous) => new Set(previous).add(id));
  selectedRecoveryOwner.current = selection;
  useEffect(() => {
    setNotices((previous) => {
      let changed = false;
      const observed = [...previous];
      for (const owner of snapshot.projects)
        for (const entry of owner.pending ?? []) {
          const requestId = entry.params?.requestId;
          const ownerThreadId = entry.params?.threadId ?? entry.params?.sourceThreadId ?? "";
          if (
            !requestId ||
            isIndependentCreation(entry, []) ||
            entry.method === "areal/side/create" ||
            entry.awaitingResponse ||
            observed.some(
              (notice) => notice.projectId === owner.id && notice.requestId === requestId,
            ) ||
            recoveredOutcome(owner, requestId, ownerThreadId, entry.operation)
          )
            continue;
          changed = true;
          observed.push({
            projectId: owner.id,
            threadId: ownerThreadId,
            connectionGeneration: owner.core?.connectionGeneration ?? 0,
            id: `operation:${owner.id}:${requestId}`,
            kind: "unconfirmed",
            requestId,
            operation: entry.operation,
            message: "操作结果尚未确认。正在核对原请求，不会自动重发。",
          });
        }
      const next = observed.flatMap<RecoveryNotice>((notice) => {
        if (notice.kind !== "unconfirmed" || !notice.requestId) return [notice];
        const owner = snapshot.projects.find((item) => item.id === notice.projectId);
        const operation =
          notice.operation ??
          owner?.pending?.find((entry: Data) => entry.params?.requestId === notice.requestId)
            ?.operation;
        const outcome =
          owner && recoveredOutcome(owner, notice.requestId, notice.threadId, operation);
        if (!outcome) {
          if (operation && !notice.operation) {
            changed = true;
            return [{ ...notice, operation }];
          }
          return [notice];
        }
        changed = true;
        return outcome.status === "failed" || outcome.accepted === false
          ? [
              {
                ...notice,
                id: `failed:${notice.id}`,
                kind: "error" as const,
                message:
                  outcome.message ||
                  (outcome.accepted === false
                    ? "操作未受理，输入已保留，请检查后重试。"
                    : "操作已受理，但执行失败，请检查结果。"),
              },
            ]
          : [];
      });
      return changed ? next : previous;
    });
  }, [snapshot.projects, notices]);
  // 所有“结果未知”的操作走同一条出路：用原编号自动核对，核对期间不提示；
  // 查到结果由上面的 effect 结算，几次都查不到才提示一次。
  const [unresolved, setUnresolved] = useState<Set<string>>(() => new Set());
  const reconciling = useRef(new Map<string, () => void>());
  useEffect(() => {
    const open = new Map(
      notices
        .filter((notice) => notice.kind === "unconfirmed" && notice.requestId)
        .map((notice) => [notice.id, notice]),
    );
    for (const [id, stop] of reconciling.current)
      if (!open.has(id)) {
        stop();
        reconciling.current.delete(id);
      }
    for (const [id, notice] of open) {
      if (reconciling.current.has(id) || unresolved.has(id)) continue;
      reconciling.current.set(
        id,
        scheduleReconcile(
          async () => {
            const target = { projectId: notice.projectId };
            await call(services, "reconcile", { ...target, requestId: notice.requestId }).catch(
              () => {},
            );
            await call(services, "reconcile", target).catch(() => {});
          },
          () => setUnresolved((previous) => new Set(previous).add(id)),
        ),
      );
    }
  }, [notices, unresolved, services]);
  useEffect(() => {
    const timers = reconciling.current;
    return () => timers.forEach((stop) => stop());
  }, []);
  const operationNotices = notices.filter(
    (notice) =>
      (notice.viewProjectId ?? notice.projectId) === selection.projectId &&
      notice.threadId === selection.threadId &&
      !dismissedNotices.has(notice.id) &&
      (notice.kind !== "unconfirmed" || unresolved.has(notice.id)),
  );
  const action: Action = useCallback<Action>(
    async (name, params) => {
      const selected = selectedRecoveryOwner.current;
      const targetProjectId =
        ("projectId" in params ? params.projectId : undefined) ?? selected.projectId;
      const target = recoverySnapshot.current.projects.find((item) => item.id === targetProjectId);
      const owner = {
        projectId: targetProjectId,
        threadId: ("threadId" in params ? params.threadId : undefined) ?? selected.threadId,
        connectionGeneration: target?.core?.connectionGeneration ?? selected.connectionGeneration,
      };
      // 项目外草稿页选中的 projectId 为空串；保留真实 projectId 供 UNKNOWN 核对，仅用 viewProjectId 决定展示视图。
      const viewProjectId =
        selected.projectId === "" && (!target || target.projectless) ? "" : undefined;
      const connectScope = `connect:${JSON.stringify([
        viewProjectId ?? owner.projectId,
        owner.projectId,
        owner.threadId,
      ])}:`;
      const scoped =
        name === "workspace" &&
        selection.threadId &&
        "projectId" in params &&
        params.projectId === selection.projectId &&
        !("threadId" in params && params.threadId) &&
        "operation" in params &&
        typeof params.operation === "string" &&
        !params.operation.startsWith("worktree")
          ? { ...params, threadId: selection.threadId }
          : params;
      const request = ["create", "configure"].includes(name)
        ? {
            ...scoped,
            requestId:
              ("requestId" in params ? params.requestId : undefined) ?? crypto.randomUUID(),
          }
        : scoped;
      const connectAttempt = name === "connect" ? { scope: connectScope } : undefined;
      if (connectAttempt) pendingConnects.current.add(connectAttempt);
      try {
        const result = await call(services, name, request);
        if (connectAttempt && settleConnect(pendingConnects.current, connectAttempt)) {
          setNotices((previous) => {
            const next = previous.filter((notice) => !notice.id.startsWith(connectScope));
            return next.length === previous.length ? previous : next;
          });
        }
        return result;
      } catch (cause) {
        const failure = cause as RecoveryFailure;
        const composerRefusal =
          name === "send" &&
          (("requestId" in request &&
            typeof request.requestId === "string" &&
            services.writes?.isPreparingSend?.(request.requestId)) ||
            failure.outcome?.kind === "rejected" ||
            failure.activationIntent === "submit" ||
            (cause instanceof DOMException &&
              (cause.name === "AbortError" || cause.name === "TimeoutError")));
        if (
          !composerRefusal &&
          // 核对请求本身失败不提示：它由下面的自动核对按次数重试。
          name !== "reconcile" &&
          !["providers", "chatgpt", "prediction", "history"].includes(name) &&
          name !== "respond" &&
          name !== "media" &&
          name !== "feedback" &&
          !(name === "manage" && "operation" in params && params.operation === "goalCreate")
        ) {
          const operation =
            failure.outcome && "operation" in failure.outcome
              ? failure.outcome.operation
              : undefined;
          const requestId =
            operation?.requestId ??
            failure.requestId ??
            ("requestId" in request && typeof request.requestId === "string"
              ? request.requestId
              : undefined);
          const unconfirmed =
            failure.submissionUnknown === true ||
            failure.outcome?.kind === "admitted" ||
            failure.outcome?.kind === "unconfirmed";
          const replaceConnect = connectAttempt && !unconfirmed;
          const id =
            unconfirmed && requestId
              ? `operation:${owner.projectId}:${requestId}`
              : replaceConnect
                ? `${connectScope}${crypto.randomUUID()}`
                : crypto.randomUUID();
          const latest = recoverySnapshot.current.projects.find(
            (item) => item.id === targetProjectId,
          );
          if (
            (latest?.core?.connectionGeneration ?? owner.connectionGeneration) ===
            owner.connectionGeneration
          ) {
            const pendingOperation = latest?.pending?.find(
              (entry: Data) => entry.params?.requestId === requestId,
            )?.operation;
            markReported(failure);
            if (replaceConnect && !settleConnect(pendingConnects.current, connectAttempt))
              throw cause;
            const detailText = (failure as { detail?: string }).detail ?? rawText(failure);
            const detailParts = [
              detailText,
              failure.code !== undefined ? String(failure.code) : undefined,
              failure.causeCode,
              failure.activationReason,
              failure.activationId,
              failure.reason,
              operation?.method,
            ].filter(
              (value): value is string => typeof value === "string" && value.trim().length > 0,
            );
            setNotices((previous) => [
              ...previous.filter(
                (notice) =>
                  notice.id !== id && !(replaceConnect && notice.id.startsWith(connectScope)),
              ),
              {
                ...owner,
                ...(viewProjectId !== undefined ? { viewProjectId } : {}),
                id,
                requestId,
                operation: operation ?? pendingOperation,
                kind: unconfirmed ? "unconfirmed" : "error",
                message: recoveryMessage(failure, "operation", t),
                settings: recoverySettings(failure),
                detail: [...new Set(detailParts)].join("\n"),
              },
            ]);
          }
        }
        throw cause;
      } finally {
        if (connectAttempt) pendingConnects.current.delete(connectAttempt);
      }
    },
    [services, selection.projectId, selection.threadId, t],
  );
  return { operationNotices, dismissedNotices, dismissNotice, setError, action };
}

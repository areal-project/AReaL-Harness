import { isComposerFile } from "./ComposerAttachments.js";
import { composerUploadOwner, forgetComposerUploads } from "./ComposerUploadState.js";
import { consumeSnapShotFiles } from "./snapshots/drafts.js";
import { getPendingMessage } from "./pendingMessage.js";
import { retryDraft, updateDraft, type OutgoingDraft } from "./composer/outbox.js";
import {
  HoverActions,
  TitleTooltip,
  Button,
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "@areal/ui-web";
import { errorText } from "./errors/errorCopy.js";
import { isRequest } from "./services.js";
import { modelRecord } from "./services.js";
import { useState } from "react";
import {
  GripVertical,
  CornerDownRight,
  Trash2,
  Ellipsis,
  Pencil,
  ArrowUp,
  ArrowDown,
} from "lucide-react";
import { queueText, type QueueEditInput } from "./Queue.js";
import { queueInput } from "./data-shapes.js";
import { imageAnnotationTitle } from "./imageAnnotations.js";
import type { Action, Data } from "./services.js";
import { useI18n } from "./i18n/IntlProvider.js";
import {
  readSubmissionIdentityJson,
  safeRemoveItem,
  writeSubmissionIdentity,
} from "./resilience/safeStorage.js";
import { FeedbackNotice } from "./FeedbackNotice.js";
import { useAutoReconcile } from "./errors/autoReconcile.js";
import { wasReported } from "./errors/reported.js";
import { recoveredOutcome } from "./recoveryPresentation.js";

const queueLabel = (item: Data) => imageAnnotationTitle(queueText(item));

function isPlainTextActiveDraft(item: OutgoingDraft): boolean {
  if (item.status !== "active" || item.deferred || !item.requestId) return false;
  if (!Array.isArray(item.previousQueueIds)) return false;
  if (!item.text || item.files.length > 0) return false;
  const ctx = item.context;
  if (
    ctx &&
    (ctx.comments.length > 0 ||
      ctx.references.length > 0 ||
      ctx.skills.length > 0 ||
      ctx.plugins.length > 0)
  ) {
    return false;
  }
  return true;
}

function isExactTextQueueItem(item: Data, text: string): boolean {
  const input = queueInput(item);
  return input.length === 1 && input[0]?.type === "text" && input[0].text === text;
}

/** 仅在显示层过滤已被服务端待处理队列承接的本地行；不修改 outbox 状态、发送锁或恢复身份。 */
export function visibleOutboxRows(
  outbox: readonly OutgoingDraft[],
  serverPendingItems: readonly Data[],
  previewId?: string,
): OutgoingDraft[] {
  const serverIds = new Set(
    serverPendingItems
      .map((item) => item.id)
      .filter((id): id is string => typeof id === "string" && id.length > 0),
  );
  const claimedServerIds = new Set<string>();
  for (const item of outbox) {
    if (item.status === "queued" && item.queueItemId && serverIds.has(item.queueItemId)) {
      claimedServerIds.add(item.queueItemId);
    }
  }
  const local: OutgoingDraft[] = [];
  for (const item of outbox) {
    if (item.id === previewId) continue;
    if (item.status === "queued" && item.queueItemId && serverIds.has(item.queueItemId)) continue;
    if (isPlainTextActiveDraft(item)) {
      const previous = new Set(item.previousQueueIds);
      const matched = serverPendingItems.find(
        (serverItem) =>
          typeof serverItem.id === "string" &&
          !previous.has(serverItem.id) &&
          !claimedServerIds.has(serverItem.id) &&
          isExactTextQueueItem(serverItem, item.text),
      );
      if (matched) {
        claimedServerIds.add(matched.id);
        continue;
      }
    }
    local.push(item);
  }
  return local;
}

/** 排序、删除和引导只对已确认的服务队列生效。本地待发与失败行单独呈现。 */
export function ComposerQueue({
  project,
  thread,
  action,
  disabled,
  outbox = [],
  retryDisabled,
  editingId,
  onEdit,
}: {
  project: Data;
  thread: Data;
  action: Action;
  disabled: boolean;
  outbox?: readonly OutgoingDraft[];
  retryDisabled?: boolean;
  editingId?: string;
  onEdit: (item: Data) => void;
}) {
  const { t } = useI18n();
  const queue = project.state?.queues?.[thread.id];
  const items: Data[] = (queue?.items ?? []).filter((item: Data) => item.status === "pending");
  const [busy, setBusy] = useState(false);
  // 原请求还在路上时不核对；答复确实没回来才开始自动核对。
  const [awaiting, setAwaiting] = useState(false);
  const [unresolved, setUnresolved] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState<{ owner: string; revision: number } | null>(null);
  const [error, setError] = useState("");
  const operationKey = `areal-gui:draft:${project.id}:${thread.id}:queue-operation`;
  const [initialQueueState] = useState<{
    corrupt: boolean;
    unknown: { requestId: string; operation: QueueEditInput["operation"] } | null;
  }>(() => {
    // 读取原队列操作标识时损坏不抛出白屏，而是冻结新队列写入并保留原始记录供核对。
    const loaded = readSubmissionIdentityJson(operationKey);
    if (loaded.status === "missing") return { corrupt: false, unknown: null };
    if (loaded.status === "corrupt") return { corrupt: true, unknown: null };
    const value = loaded.value;
    if (!modelRecord(value)) return { corrupt: true, unknown: null };
    const request = { ...value, projectId: project.id, threadId: thread.id };
    if (!isRequest("queue", request) || request.requestId === undefined) {
      return { corrupt: true, unknown: null };
    }
    return {
      corrupt: false,
      unknown: { requestId: request.requestId, operation: request.operation },
    };
  });
  const corruptOperation = initialQueueState.corrupt;
  const [unknown, setUnknown] = useState<{
    requestId: string;
    operation: QueueEditInput["operation"];
  } | null>(initialQueueState.unknown);
  const [drag, setDrag] = useState<{ id: string; ids: string[]; revision: number } | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const running = thread.turns?.find((turn: Data) => turn.status === "inProgress");
  const locked =
    disabled ||
    thread.staleHistory ||
    thread.persistedHistory ||
    busy ||
    !!editingId ||
    !!unknown ||
    corruptOperation ||
    (confirmed?.owner === operationKey && queue?.revision < confirmed.revision);
  const edit = async (request: QueueEditInput, revision = queue.revision) => {
    if (locked) return;
    const unresolved = { requestId: crypto.randomUUID(), operation: request.operation };
    // 提交身份持久化失败必须阻止新派发，避免发出后丢回包无法核对。
    const persisted = writeSubmissionIdentity(operationKey, JSON.stringify(unresolved));
    if (!persisted.ok) {
      setError("本地存储已满或不可用，无法安全记录本次队列操作身份，已阻止发送。");
      return;
    }
    setBusy(true);
    setError("");
    setUnknown(unresolved);
    setAwaiting(true);
    try {
      const result = await action("queueEdit", {
        projectId: project.id,
        threadId: thread.id,
        expectedRevision: revision,
        requestId: unresolved.requestId,
        ...request,
      });
      const nextRevision = "revision" in result ? result.revision : result.queueRevision;
      setConfirmed({ owner: operationKey, revision: nextRevision });
      safeRemoveItem(operationKey);
      setUnknown(null);
      return nextRevision;
    } catch (cause) {
      const failure = cause as Error & { submissionUnknown?: boolean; requestId?: string };
      if (failure.submissionUnknown && failure.requestId) {
        const unresolved = { requestId: failure.requestId, operation: request.operation };
        writeSubmissionIdentity(operationKey, JSON.stringify(unresolved));
        setUnknown(unresolved);
      } else {
        safeRemoveItem(operationKey);
        setUnknown(null);
        if (!wasReported(failure)) setError(errorText(t, failure));
      }
    } finally {
      setAwaiting(false);
      setBusy(false);
    }
  };
  const reconcile = async () => {
    if (!unknown) return;
    setBusy(true);
    try {
      const result = await action("reconcile", { projectId: project.id });
      const request = unknown;
      const known = recoveredOutcome(
        { outcomes: result.outcomes },
        request.requestId,
        thread.id,
        result.outcomes?.[request.requestId]?.operation
          ? {
              requestId: request.requestId,
              method: `areal/queue/${request.operation}`,
              target: { kind: "thread", threadId: thread.id },
            }
          : undefined,
      );
      const observed = known
        ? null
        : await action("queue", { projectId: project.id, threadId: thread.id, ...request });
      const outcome = known ?? (observed?.confirmed ? observed : null);
      if (outcome) {
        localStorage.removeItem(operationKey);
        setUnknown(null);
        setUnresolved(null);
        if (outcome.status === "failed" || outcome.accepted === false)
          setError(outcome.message ?? "队列操作没有执行，当前显示的是最新队列。");
      }
    } finally {
      setBusy(false);
    }
  };
  useAutoReconcile(
    unknown && !awaiting ? unknown.requestId : null,
    project.state?.connected === true,
    reconcile,
    () => {
      setUnresolved(unknown?.requestId ?? null);
    },
  );
  const sendNow = async (queueItemId: string) => {
    if (running || project.core?.features?.idleQueueSteer === true) {
      await edit({ operation: "steer", queueItemId, expectedTurnId: running?.id ?? "idle" });
      return;
    }
    // 旧服务只能从队首启动。排序无确定回执时禁止继续，避免启动另一条消息。
    const revision =
      items[0]?.id === queueItemId
        ? queue.revision
        : await edit({
            operation: "reorder",
            queueItemIds: [
              queueItemId,
              ...items.filter((item) => item.id !== queueItemId).map((item) => item.id),
            ],
          });
    if (Number.isSafeInteger(revision)) await edit({ operation: "resume" }, revision);
  };
  const move = (id: string, offset: number) => {
    const ids = items.map((item) => item.id),
      at = ids.indexOf(id);
    if (at < 0 || at + offset < 0 || at + offset >= ids.length) return;
    [ids[at], ids[at + offset]] = [ids[at + offset], ids[at]];
    void edit({ operation: "reorder", queueItemIds: ids });
  };
  const drop = (target?: string) => {
    if (drag && target && drag.id !== target && drag.ids.includes(target)) {
      const ids = [...drag.ids],
        from = ids.indexOf(drag.id),
        to = ids.indexOf(target);
      ids.splice(from, 1);
      ids.splice(to, 0, drag.id);
      void edit({ operation: "reorder", queueItemIds: ids }, drag.revision);
    }
    setDrag(null);
    setOver(null);
  };
  const corruptNotice = corruptOperation && (
    <FeedbackNotice tone="warning" message="本地队列记录已损坏，已冻结变更，请核对原操作。" />
  );
  const unresolvedNotice = unresolved && (
    <FeedbackNotice
      transient
      tone="warning"
      requestId={unresolved}
      message={t("recovery.operationUnresolved")}
      onDismiss={() => setUnresolved(null)}
    />
  );
  const checkOriginal = unknown && (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      disabled={busy || !project.state?.connected}
      onClick={() => void reconcile()}
    >
      {t("recovery.checkOriginal")}
    </Button>
  );
  const draftKey = "areal-gui:draft:" + project.id + ":" + thread.id;
  const previewId = getPendingMessage(draftKey)?.draftId;
  const local = visibleOutboxRows(outbox, items, previewId);
  if (!items.length && !local.length && !error && !unresolved && !unknown && !corruptOperation)
    return null;
  if (!items.length && !local.length)
    return (
      <div className="composer-queue-feedback">
        {corruptNotice}
        {error && (
          <FeedbackNotice transient tone="error" message={error} onDismiss={() => setError("")} />
        )}
        {unresolvedNotice}
        {checkOriginal}
      </div>
    );
  return (
    <section className="composer-queue" aria-label={t("chat.queue.region")}>
      {corruptNotice}
      {checkOriginal}
      {error && (
        <FeedbackNotice transient tone="error" message={error} onDismiss={() => setError("")} />
      )}
      {unresolvedNotice}
      <div className="composer-queue-rows">
        {items.map((item, index) => (
          <div
            key={item.id}
            data-queue-id={item.id}
            className={`composer-queue-row${editingId === item.id ? " editing" : ""}${over === item.id ? " drop-target" : ""}`}
          >
            <span className="composer-queue-handle">
              <span className="composer-queue-index" aria-hidden="true">
                {index + 1}
              </span>
              <span className="composer-queue-grip">
                <Button
                  variant="ghost"
                  size="icon-xs"
                  type="button"
                  disabled={locked}
                  aria-label={`调整顺序 ${queueLabel(item)}`}
                  title="拖动调整顺序，或按上下方向键"
                  onKeyDown={(event) => {
                    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
                      event.preventDefault();
                      move(item.id, event.key === "ArrowUp" ? -1 : 1);
                    }
                  }}
                  onPointerDown={(event) => {
                    if (event.button !== 0) return;
                    event.preventDefault();
                    event.currentTarget.focus();
                    event.currentTarget.setPointerCapture(event.pointerId);
                    setDrag({
                      id: item.id,
                      ids: items.map((row) => row.id),
                      revision: queue.revision,
                    });
                  }}
                  onPointerMove={(event) => {
                    if (!drag) return;
                    const row = document
                      .elementFromPoint(event.clientX, event.clientY)
                      ?.closest<HTMLElement>("[data-queue-id]");
                    setOver(row?.dataset.queueId ?? null);
                  }}
                  onPointerUp={(event) => {
                    const row = document
                      .elementFromPoint(event.clientX, event.clientY)
                      ?.closest<HTMLElement>("[data-queue-id]");
                    drop(row?.dataset.queueId);
                    if (event.currentTarget.hasPointerCapture(event.pointerId))
                      event.currentTarget.releasePointerCapture(event.pointerId);
                  }}
                  onPointerCancel={() => {
                    setDrag(null);
                    setOver(null);
                  }}
                >
                  <GripVertical size={13} />
                </Button>
              </span>
            </span>
            <TitleTooltip title={queueLabel(item)}>
              <span className="composer-queue-copy">{queueLabel(item)}</span>
            </TitleTooltip>
            {editingId === item.id && <small>编辑中</small>}
            <HoverActions overlay className="absolute end-0">
              <span className="composer-queue-actions">
                <Button
                  variant="ghost"
                  size="icon-xs"
                  type="button"
                  disabled={locked}
                  aria-label={t("chat.queue.sendNowItem", { item: queueLabel(item) })}
                  title={t(running ? "chat.queue.sendNowHint" : "chat.queue.sendNow")}
                  onClick={() => void sendNow(item.id)}
                >
                  <CornerDownRight size={15} />
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  type="button"
                  disabled={locked}
                  aria-label={`删除排队消息 ${queueLabel(item)}`}
                  title={t("chat.queue.delete")}
                  onClick={() => void edit({ operation: "remove", queueItemId: item.id })}
                >
                  <Trash2 className="size-4" />
                </Button>
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        type="button"
                        disabled={locked}
                        title={t("chat.queue.more")}
                        aria-label={t("chat.queue.moreItem", { item: queueLabel(item) })}
                      >
                        <Ellipsis className="size-4" />
                      </Button>
                    }
                  />
                  <DropdownMenuContent
                    className="w-50"
                    side="top"
                    align="end"
                    aria-label="排队消息操作"
                  >
                    <DropdownMenuItem onClick={() => onEdit(item)}>
                      <Pencil size={17} />
                      编辑消息
                    </DropdownMenuItem>
                    <DropdownMenuItem disabled={index === 0} onClick={() => move(item.id, -1)}>
                      <ArrowUp size={17} />
                      上移
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      disabled={index === items.length - 1}
                      onClick={() => move(item.id, 1)}
                    >
                      <ArrowDown size={17} />
                      下移
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </span>
            </HoverActions>
          </div>
        ))}
        {local.map((item) => {
          const file = item.files[0];
          const label =
            item.text ||
            (file && ("name" in file ? file.name : file.text)) ||
            t("chat.queue.message");
          return (
            <div key={item.id} className="composer-queue-row" data-delivery={item.status}>
              <span className="composer-queue-handle" aria-hidden="true">
                {item.status === "failed" ? "!" : item.status === "unknown" ? "?" : "…"}
              </span>
              <TitleTooltip title={label}>
                <span className="composer-queue-copy">{label}</span>
              </TitleTooltip>
              {item.status === "active" && item.deferred && (
                <>
                  <small className="composer-queue-status" role="status">
                    {item.preparation?.unknown
                      ? t("chat.queue.unknown")
                      : t("chat.queue.preparing")}
                  </small>
                  {item.preparation?.error != null && (
                    <TitleTooltip title={errorText(t, item.preparation.error)}>
                      <span aria-label={errorText(t, item.preparation.error)}>?</span>
                    </TitleTooltip>
                  )}
                  {item.preparation?.check && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={item.preparation.check}
                    >
                      {t("recovery.checkOriginal")}
                    </Button>
                  )}
                  {item.preparation?.cancel && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      onClick={item.preparation.cancel}
                    >
                      {t("chat.side.cancelSend")}
                    </Button>
                  )}
                </>
              )}
              {item.status === "unknown" && (
                <small className="composer-queue-status">{t("chat.queue.unknown")}</small>
              )}
              {item.status === "failed" && (
                <>
                  <TitleTooltip title={item.reason ?? t("chat.queue.failed")}>
                    <small className="composer-queue-status" aria-label={item.reason}>
                      {t("chat.queue.failed")}
                    </small>
                  </TitleTooltip>
                  <span className="composer-queue-tail">
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={retryDisabled}
                      aria-label={t("chat.queue.retryItem", { item: label })}
                      onClick={() => retryDraft(draftKey, item.id)}
                    >
                      {t("errors.action.retry")}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      aria-label={t("chat.queue.deleteItem", { item: label })}
                      onClick={() => {
                        const files = item.files.filter(isComposerFile);
                        forgetComposerUploads(composerUploadOwner(project, thread.id), files);
                        void consumeSnapShotFiles(files);
                        updateDraft(draftKey, item.id);
                      }}
                    >
                      {t("chat.queue.delete")}
                    </Button>
                  </span>
                </>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}

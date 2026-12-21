import { botStatusText } from "./botUserCopy.js";
import { Badge, Button } from "@areal/ui-web";
import React, { useMemo, useState } from "react";
import { ChevronDown, ChevronUp, Clock, MessageSquare, RefreshCw, X } from "lucide-react";
import { useI18n } from "../i18n/IntlProvider.js";
import {
  isExternalThreadWatch,
  type BotAsyncWatch,
  type BotExternalThread,
  type BotRoutine,
  type BotTodoItem,
  type ConnectorDescriptor,
} from "./botTypes.js";

function routineTodoStats(rt: BotRoutine | null) {
  const items: BotTodoItem[] = rt?.todoItems ?? [];
  const doneCount = items.filter((it) => it.status === "done").length;
  const current =
    items.find((it) => it.status === "blocked") ??
    items.find((it) => it.status === "in_progress") ??
    items.find((it) => it.status === "pending") ??
    null;
  return { items, doneCount, total: items.length, current };
}

function routinePhaseLabel(rt: BotRoutine | null): string {
  if (!rt) return "";
  if (rt.status === "paused") return "待确认";
  switch (rt.phase) {
    case "blocked":
      return "待你拍板";
    case "awaiting_owner":
      return "待你确认";
    case "awaiting_person":
      return "等待协作方";
    case "executing":
      return "执行中";
    case "reviewing":
      return "验收中";
    case "planning":
      return "规划中";
    case "done":
      return "已完成";
    default:
      return rt.status === "waiting_external" ? "等待外部反馈" : "推进中";
  }
}

function providerDisplayName(
  provider: string,
  connectorLabels?: Readonly<Record<string, string>>,
): string {
  const key = provider.toLowerCase();
  if (connectorLabels?.[key]) return connectorLabels[key];
  if (connectorLabels?.[provider]) return connectorLabels[provider];
  return provider || "外部服务";
}

function formatClockTime(ms?: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export type WatchStopResult = {
  ok: boolean;
  error?: string;
  submissionUnknown?: boolean;
};

export function BotProgressStrip({
  routines,
  threads,
  watches = [],
  connectorDescriptors = [],
  quietMode = false,
  onCheckThread,
  onCloseThread,
  onCheckWatch,
  onStopWatch,
  onDraftFollowUp,
  onOpenRoutinesTab,
}: {
  routines: BotRoutine[];
  threads: BotExternalThread[];
  watches?: BotAsyncWatch[];
  connectorDescriptors?: readonly ConnectorDescriptor[];
  /** 方向 B / A1 极简模式：平时静默监听零占位（全部收进顶栏状态浮层），仅外部有新回信或阻塞需介入时轻浮 1 行。 */
  quietMode?: boolean;
  onCheckThread: (
    threadId: string,
  ) => Promise<{ ok: boolean; foundReply: boolean; message: string }>;
  onCloseThread: (threadId: string) => Promise<WatchStopResult>;
  onCheckWatch?: (
    watchId: string,
  ) => Promise<{ ok: boolean; foundActivity: boolean; message: string }>;
  onStopWatch?: (watchId: string) => Promise<WatchStopResult>;
  onDraftFollowUp: (peerName: string, replied: boolean) => void;
  onOpenRoutinesTab: () => void;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [closingId, setClosingId] = useState<string | null>(null);
  const [noticeById, setNoticeById] = useState<Record<string, string>>({});
  const [dismissedToastIds, setDismissedToastIds] = useState<Record<string, boolean>>({});

  const openThreads = useMemo(() => threads.filter((t) => t.status !== "closed"), [threads]);
  const repliedThreads = useMemo(
    () => openThreads.filter((t) => t.status === "replied"),
    [openThreads],
  );
  const escalatedThreads = useMemo(
    () => openThreads.filter((t) => t.status === "escalated"),
    [openThreads],
  );
  const awaitingThreads = useMemo(
    () => openThreads.filter((t) => t.status === "awaiting_reply" || t.status === "escalated"),
    [openThreads],
  );
  const connectorLabels = useMemo(() => {
    const map: Record<string, string> = {};
    for (const desc of connectorDescriptors) {
      map[desc.provider.toLowerCase()] = desc.shortLabel || desc.title;
    }
    return map;
  }, [connectorDescriptors]);

  const watchingGroups = useMemo(
    () =>
      openThreads.filter(
        (t) =>
          t.status === "watching" ||
          t.channel === "external_group_watch" ||
          t.channel === "group_watch",
      ),
    [openThreads],
  );
  const platformWatches = useMemo(
    () => watches.filter((w) => w.active && !isExternalThreadWatch(w, connectorDescriptors)),
    [connectorDescriptors, watches],
  );

  const primaryRoutine = useMemo(() => {
    const active = routines.filter((r) => r.status !== "done" && r.status !== "cancelled");
    if (active.length === 0) return null;
    return (
      active.find((r) => (r.todoItems?.length ?? 0) > 0) ??
      active.find((r) => Boolean(r.doneCriteria?.trim())) ??
      active[0] ??
      null
    );
  }, [routines]);

  if (quietMode) {
    const threadEventKey = (t: BotExternalThread) => `${t.id}:${t.updatedAt || t.sentAt || 0}`;
    const routineEventKey = (r: BotRoutine) => `${r.id}:${r.updatedAt || r.lastRunAt || 0}`;
    const urgentThread =
      repliedThreads.find((t) => !dismissedToastIds[threadEventKey(t)]) ??
      escalatedThreads.find((t) => !dismissedToastIds[threadEventKey(t)]) ??
      null;
    const blockedRoutine =
      primaryRoutine &&
      (primaryRoutine.phase === "blocked" || primaryRoutine.phase === "awaiting_owner") &&
      !dismissedToastIds[routineEventKey(primaryRoutine)]
        ? primaryRoutine
        : null;

    if (!urgentThread && !blockedRoutine) return null;

    if (urgentThread) {
      const isReplied = urgentThread.status === "replied";
      const eventKey = threadEventKey(urgentThread);
      return (
        <div className="bot-inbound-toast-wrap" data-testid="bot-inbound-toast">
          <div className="bot-inbound-toast" role="status">
            <span className="bot-inbound-toast-left">
              <span
                className={
                  isReplied ? "bot-progress-dot is-success" : "bot-progress-dot is-warning"
                }
                aria-hidden="true"
              />
              <span className="bot-inbound-toast-text">
                <strong>
                  {isReplied
                    ? `${urgentThread.peerName} 有新回复`
                    : `${urgentThread.peerName} 需要你介入`}
                </strong>
                {urgentThread.replySummary || urgentThread.purpose
                  ? `：“${urgentThread.replySummary || urgentThread.purpose}”`
                  : ""}
              </span>
            </span>
            <span className="bot-inbound-toast-actions">
              <Button
                type="button"
                variant="ghost-subtle"
                size="chip"
                shape="pill"
                onClick={() => onDraftFollowUp(urgentThread.peerName, isReplied)}
                data-testid="bot-inbound-toast-reply"
              >
                {isReplied ? t("bots.toast.bringFollowUp") : t("bots.toast.draftFollowUp")}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t("bots.toast.dismiss")}
                onClick={() => {
                  // 仅按当前回复事件本地忽略提醒，不隐式向服务端发 DELETE 停止监听。
                  setDismissedToastIds((prev) => ({ ...prev, [eventKey]: true }));
                }}
                data-testid="bot-inbound-toast-dismiss"
              >
                <X size={13} />
              </Button>
            </span>
          </div>
        </div>
      );
    }

    if (blockedRoutine) {
      const eventKey = routineEventKey(blockedRoutine);
      return (
        <div className="bot-inbound-toast-wrap" data-testid="bot-inbound-toast">
          <div className="bot-inbound-toast" role="status">
            <span className="bot-inbound-toast-left">
              <span className="bot-progress-dot is-warning" aria-hidden="true" />
              <span className="bot-inbound-toast-text">
                <strong>{blockedRoutine.title}</strong>
                <span> · {routinePhaseLabel(blockedRoutine)}</span>
              </span>
            </span>
            <span className="bot-inbound-toast-actions">
              <Button
                type="button"
                variant="ghost-subtle"
                size="chip"
                shape="pill"
                onClick={onOpenRoutinesTab}
              >
                {t("bots.toast.viewTasks")}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={t("bots.toast.dismiss")}
                onClick={() => setDismissedToastIds((prev) => ({ ...prev, [eventKey]: true }))}
              >
                <X size={13} />
              </Button>
            </span>
          </div>
        </div>
      );
    }
  }

  if (!primaryRoutine && openThreads.length === 0 && platformWatches.length === 0) return null;

  const { items: todoItems, doneCount, total, current } = routineTodoStats(primaryRoutine);

  let headline = "";
  if (primaryRoutine && awaitingThreads.length > 0) {
    const todoPart = total > 0 ? `${doneCount}/${total}` : routinePhaseLabel(primaryRoutine);
    const peerPart =
      awaitingThreads.length === 1
        ? `等 ${awaitingThreads[0]!.peerName} 回复`
        : `等 ${awaitingThreads.length} 人回复`;
    headline = `${todoPart} · ${peerPart}`;
  } else if (primaryRoutine && platformWatches.length > 0) {
    const todoPart = total > 0 ? `${doneCount}/${total}` : routinePhaseLabel(primaryRoutine);
    const first = platformWatches[0]!;
    headline = `${todoPart} · ${providerDisplayName(first.provider, connectorLabels)}监听中（${platformWatches.length}）`;
  } else if (primaryRoutine) {
    headline =
      total > 0
        ? `${doneCount}/${total} 已完成 · ${current ? current.title : "全部完成"}`
        : `${primaryRoutine.title} · ${primaryRoutine.nextCheckReason || primaryRoutine.scheduleLabel || routinePhaseLabel(primaryRoutine)}`;
  } else if (awaitingThreads.length === 1) {
    headline = `等 ${awaitingThreads[0]!.peerName} 回复 · ${awaitingThreads[0]!.replySummary || awaitingThreads[0]!.purpose}`;
  } else if (awaitingThreads.length > 1) {
    headline = `正在跟进 ${awaitingThreads.length} 位协作者回复`;
  } else if (platformWatches.length === 1) {
    const w = platformWatches[0]!;
    headline = `${providerDisplayName(w.provider, connectorLabels)}监听中 · ${w.targetSummary || w.externalRefId}`;
  } else if (platformWatches.length > 1) {
    headline = `后台监听 ${platformWatches.length} 项平台进展`;
  } else if (watchingGroups.length > 0) {
    headline =
      watchingGroups.length === 1
        ? `群聊动态关注中 · ${watchingGroups[0]!.peerName}`
        : `正在关注 ${watchingGroups.length} 个群聊动态`;
  } else if (openThreads.length > 0) {
    headline = `外部协同 · ${openThreads[0]!.peerName} 已回复`;
  }

  const nextTimestamps = [
    primaryRoutine?.status === "active" ? (primaryRoutine.nextRunAt ?? 0) : 0,
    ...awaitingThreads.map((t) => t.nextCheckAt ?? 0),
    ...platformWatches.map((w) => w.nextPollAt ?? 0),
  ]
    .filter((n) => n > 0)
    .sort((a, b) => a - b);
  const nextCheckMs = nextTimestamps[0] ?? 0;

  const stripTone =
    awaitingThreads.some((t) => t.status === "escalated") ||
    primaryRoutine?.phase === "blocked" ||
    primaryRoutine?.phase === "awaiting_owner" ||
    primaryRoutine?.status === "paused"
      ? "warning"
      : primaryRoutine?.phase === "done"
        ? "success"
        : "info";

  const handleCheckThread = async (threadId: string) => {
    if (checkingId) return;
    setCheckingId(threadId);
    const res = await onCheckThread(threadId);
    setNoticeById((prev) => ({ ...prev, [threadId]: res.message }));
    setCheckingId(null);
  };

  const handleCloseThread = async (threadId: string) => {
    if (closingId) return;
    setClosingId(threadId);
    const res = await onCloseThread(threadId);
    if (!res.ok) {
      setNoticeById((prev) => ({
        ...prev,
        [threadId]: res.error || "停止跟进失败，请稍后重试",
      }));
    }
    setClosingId(null);
  };

  const handleCheckPlatformWatch = async (watchId: string) => {
    if (checkingId || !onCheckWatch) return;
    setCheckingId(watchId);
    const res = await onCheckWatch(watchId);
    setNoticeById((prev) => ({ ...prev, [watchId]: res.message }));
    setCheckingId(null);
  };

  const handleStopPlatformWatch = async (watchId: string) => {
    if (closingId || !onStopWatch) return;
    setClosingId(watchId);
    const res = await onStopWatch(watchId);
    if (!res.ok) {
      setNoticeById((prev) => ({
        ...prev,
        [watchId]: res.error || "停止监听失败，请稍后重试",
      }));
    }
    setClosingId(null);
  };

  return (
    <div className="bot-progress-strip-wrap" data-testid="bot-progress-strip">
      <Button
        type="button"
        variant="surface"
        size="sm"
        align="start"
        className="w-full gap-2"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className={`bot-progress-dot is-${stripTone}`} aria-hidden="true" />
        <span className="bot-progress-headline">{headline}</span>
        {nextCheckMs > 0 && (
          <span className="bot-progress-next">
            <Clock size={12} aria-hidden="true" />
            {t("bots.progressExtra.nextCheckAt", { time: formatClockTime(nextCheckMs) })}
          </span>
        )}
        {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
      </Button>

      {expanded && (
        <div className="bot-progress-drawer">
          {primaryRoutine && (
            <div className="bot-progress-section">
              <div className="bot-progress-section-head">
                <strong>{primaryRoutine.title}</strong>
                <Button type="button" variant="ghost" size="sm" onClick={onOpenRoutinesTab}>
                  {t("bots.header.openTasks")}
                </Button>
              </div>
              {primaryRoutine.doneCriteria && (
                <p className="bot-progress-criteria">
                  {t("bots.progressExtra.doneCriteria", { criteria: primaryRoutine.doneCriteria })}
                </p>
              )}
              {todoItems.length > 0 && (
                <ul className="bot-todo-list">
                  {todoItems.map((it) => (
                    <li key={it.id} className={`bot-todo-item is-${it.status}`}>
                      <div className="bot-todo-copy">
                        <span>{it.title}</span>
                        {it.detail && <small>{it.detail}</small>}
                      </div>
                      <Badge
                        tone={
                          it.status === "done"
                            ? "success"
                            : it.status === "blocked"
                              ? "danger"
                              : it.status === "in_progress"
                                ? "info"
                                : "neutral"
                        }
                      >
                        {it.status === "done"
                          ? t("bots.progressExtra.todoDone")
                          : it.status === "blocked"
                            ? t("bots.progressExtra.todoBlocked")
                            : it.status === "in_progress"
                              ? t("bots.progressExtra.todoInProgress")
                              : t("bots.progressExtra.todoPending")}
                      </Badge>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {openThreads.length > 0 && (
            <div className="bot-progress-section">
              <div className="bot-progress-section-head">
                <strong>
                  {t("bots.progress.externalThreadsHeading", { count: openThreads.length })}
                </strong>
              </div>
              <ul className="bot-thread-list">
                {openThreads.map((th) => {
                  const isGroupWatch =
                    th.status === "watching" ||
                    th.channel === "external_group_watch" ||
                    th.channel === "group_watch";
                  return (
                    <li key={th.id} className="bot-thread-item">
                      <div className="bot-thread-top">
                        <span className="bot-thread-peer">
                          {th.peerName}
                          {th.role ? ` · ${th.role}` : ""}
                        </span>
                        <Badge
                          tone={
                            th.status === "replied"
                              ? "success"
                              : th.status === "escalated"
                                ? "warning"
                                : "info"
                          }
                        >
                          {th.status === "replied"
                            ? t("bots.progressExtra.threadReplied")
                            : th.status === "escalated"
                              ? t("bots.progressExtra.threadEscalated")
                              : isGroupWatch
                                ? t("bots.progressExtra.threadGroupWatching")
                                : t("bots.progressExtra.threadAwaitingReply")}
                        </Badge>
                      </div>
                      <p className="bot-thread-purpose">{th.replySummary || th.purpose}</p>
                      {noticeById[th.id] && (
                        <p className="bot-thread-notice">{noticeById[th.id]}</p>
                      )}
                      <div className="bot-thread-actions">
                        {th.status !== "replied" && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={checkingId === th.id}
                            onClick={() => void handleCheckThread(th.id)}
                          >
                            <RefreshCw size={12} />
                            {isGroupWatch
                              ? t("bots.progressExtra.checkGroupActivity")
                              : t("bots.progressExtra.checkReply")}
                          </Button>
                        )}
                        {!isGroupWatch && (
                          <Button
                            type="button"
                            variant={th.status === "replied" ? "outline" : "ghost"}
                            size="sm"
                            onClick={() => {
                              setExpanded(false);
                              onDraftFollowUp(th.peerName, th.status === "replied");
                            }}
                          >
                            <MessageSquare size={12} />
                            {th.status === "replied"
                              ? t("bots.progressExtra.draftReply")
                              : t("bots.toast.draftFollowUp")}
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={closingId === th.id}
                          onClick={() => void handleCloseThread(th.id)}
                        >
                          <X size={12} />
                          {th.status === "replied"
                            ? t("bots.progressExtra.dismissNotice")
                            : t("bots.inspector.stopWatch")}
                        </Button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {platformWatches.length > 0 && (
            <div className="bot-progress-section">
              <div className="bot-progress-section-head">
                <strong>
                  {t("bots.progressExtra.platformWatchesHeading", {
                    count: platformWatches.length,
                  })}
                </strong>
              </div>
              <ul className="bot-thread-list">
                {platformWatches.map((w) => (
                  <li key={w.id} className="bot-thread-item" data-testid={`bot-watch-item-${w.id}`}>
                    <div className="bot-thread-top">
                      <span className="bot-thread-peer">
                        {providerDisplayName(w.provider, connectorLabels)} ·{" "}
                        {w.targetSummary || w.externalRefId}
                      </span>
                      <Badge tone="info">
                        {w.lastStatus
                          ? botStatusText(t, w.lastStatus)
                          : t("bots.progressExtra.platformRunning")}
                      </Badge>
                    </div>
                    <p className="bot-thread-purpose">
                      {w.nextPollAt
                        ? t("bots.progressExtra.watchRefIdWithNextPoll", {
                            refId: w.externalRefId,
                            time: formatClockTime(w.nextPollAt),
                          })
                        : t("bots.progressExtra.watchRefId", { refId: w.externalRefId })}
                    </p>
                    {noticeById[w.id] && <p className="bot-thread-notice">{noticeById[w.id]}</p>}
                    <div className="bot-thread-actions">
                      {onCheckWatch && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={checkingId === w.id}
                          onClick={() => void handleCheckPlatformWatch(w.id)}
                        >
                          <RefreshCw size={12} />
                          {t("bots.progressExtra.checkStatus")}
                        </Button>
                      )}
                      {onStopWatch && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={closingId === w.id}
                          onClick={() => void handleStopPlatformWatch(w.id)}
                        >
                          <X size={12} />
                          {t("bots.progressExtra.stopWatching")}
                        </Button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

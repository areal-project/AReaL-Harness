import React, { useMemo, useState } from "react";
import { ChevronDown, ChevronUp, Clock, MessageSquare, RefreshCw, X } from "lucide-react";
import { Badge } from "@areal/ui";
import { Button } from "../components/ui/button.js";
import type { BotExternalThread, BotRoutine, BotTodoItem } from "./botTypes.js";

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

function formatClockTime(ms?: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function BotProgressStrip({
  routines,
  threads,
  onCheckThread,
  onCloseThread,
  onDraftFollowUp,
  onOpenRoutinesTab,
}: {
  routines: BotRoutine[];
  threads: BotExternalThread[];
  onCheckThread: (
    threadId: string,
  ) => Promise<{ ok: boolean; foundReply: boolean; message: string }>;
  onCloseThread: (threadId: string) => Promise<boolean>;
  onDraftFollowUp: (peerName: string, replied: boolean) => void;
  onOpenRoutinesTab: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [closingId, setClosingId] = useState<string | null>(null);
  const [noticeById, setNoticeById] = useState<Record<string, string>>({});

  const openThreads = useMemo(() => threads.filter((t) => t.status !== "closed"), [threads]);
  const awaitingThreads = useMemo(
    () => openThreads.filter((t) => t.status === "awaiting_reply" || t.status === "escalated"),
    [openThreads],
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

  if (!primaryRoutine && openThreads.length === 0) return null;

  const { items: todoItems, doneCount, total, current } = routineTodoStats(primaryRoutine);

  let headline = "";
  if (primaryRoutine && awaitingThreads.length > 0) {
    const todoPart = total > 0 ? `${doneCount}/${total}` : routinePhaseLabel(primaryRoutine);
    const peerPart =
      awaitingThreads.length === 1
        ? `等 ${awaitingThreads[0]!.peerName} 回复`
        : `等 ${awaitingThreads.length} 人回复`;
    headline = `${todoPart} · ${peerPart}`;
  } else if (primaryRoutine) {
    headline =
      total > 0
        ? `${doneCount}/${total} 已完成 · ${current ? current.title : "全部完成"}`
        : `${primaryRoutine.title} · ${primaryRoutine.nextCheckReason || primaryRoutine.scheduleLabel || routinePhaseLabel(primaryRoutine)}`;
  } else if (awaitingThreads.length === 1) {
    headline = `等 ${awaitingThreads[0]!.peerName} 回复 · ${awaitingThreads[0]!.replySummary || awaitingThreads[0]!.purpose}`;
  } else if (awaitingThreads.length > 1) {
    headline = `正在跟进 ${awaitingThreads.length} 位同事单聊回复`;
  } else if (openThreads.length > 0) {
    headline = `钉钉协同 · ${openThreads[0]!.peerName} 已回复`;
  }

  const rtNext = primaryRoutine?.status === "active" ? (primaryRoutine.nextRunAt ?? 0) : 0;
  const thNext =
    awaitingThreads
      .map((t) => t.nextCheckAt ?? 0)
      .filter((n) => n > 0)
      .sort((a, b) => a - b)[0] ?? 0;
  const nextCheckMs = rtNext > 0 && thNext > 0 ? Math.min(rtNext, thNext) : rtNext || thNext;

  const stripTone =
    awaitingThreads.some((t) => t.status === "escalated") ||
    primaryRoutine?.phase === "blocked" ||
    primaryRoutine?.phase === "awaiting_owner" ||
    primaryRoutine?.status === "paused"
      ? "warning"
      : primaryRoutine?.phase === "done"
        ? "success"
        : "info";

  const handleCheck = async (threadId: string) => {
    if (checkingId) return;
    setCheckingId(threadId);
    const res = await onCheckThread(threadId);
    setNoticeById((prev) => ({ ...prev, [threadId]: res.message }));
    setCheckingId(null);
  };

  const handleClose = async (threadId: string) => {
    if (closingId) return;
    setClosingId(threadId);
    await onCloseThread(threadId);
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
            下次 {formatClockTime(nextCheckMs)}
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
                  查看全部任务
                </Button>
              </div>
              {primaryRoutine.doneCriteria && (
                <p className="bot-progress-criteria">完工标准：{primaryRoutine.doneCriteria}</p>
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
                          ? "已完成"
                          : it.status === "blocked"
                            ? "已阻塞"
                            : it.status === "in_progress"
                              ? "进行中"
                              : "待处理"}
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
                <strong>钉钉协同跟进（{openThreads.length}）</strong>
              </div>
              <ul className="bot-thread-list">
                {openThreads.map((th) => (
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
                          ? "已回复"
                          : th.status === "escalated"
                            ? "需介入"
                            : "等待回复"}
                      </Badge>
                    </div>
                    <p className="bot-thread-purpose">{th.replySummary || th.purpose}</p>
                    {noticeById[th.id] && <p className="bot-thread-notice">{noticeById[th.id]}</p>}
                    <div className="bot-thread-actions">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={checkingId === th.id}
                        onClick={() => void handleCheck(th.id)}
                      >
                        <RefreshCw size={12} />
                        立即查回复
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => {
                          setExpanded(false);
                          onDraftFollowUp(th.peerName, th.status === "replied");
                        }}
                      >
                        <MessageSquare size={12} />
                        {th.status === "replied" ? "起草回复" : "起草跟进"}
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={closingId === th.id}
                        onClick={() => void handleClose(th.id)}
                      >
                        <X size={12} />
                        停止跟进
                      </Button>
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

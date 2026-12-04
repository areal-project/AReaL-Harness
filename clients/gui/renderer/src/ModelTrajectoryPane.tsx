import {
  Badge,
  Button,
  EmptyState,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  TitleTooltip,
} from "@areal/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Activity, ChevronDown, ChevronRight, Clock, RefreshCw, RotateCcw, X } from "lucide-react";
import type { Action, Data } from "./services.js";
import { trajectoryEntries, type TrajectoryEntry } from "./trajectory.js";
import { additionalSettlementMessages, turnSettlementMessage } from "./conversationPresentation.js";
import {
  activityDuration,
  copyTrace,
  loadTraceTree,
  traceCoverage,
  traceDuration,
  traceCreationTurn,
  traceReferences,
  type TraceNode,
} from "./trajectory-inspection.js";
import {
  formatTraceDuration,
  isQuietTraceEntry,
  splitHighlightSegments,
  traceEntryPreview,
  traceNeedsPolling,
  traceStatusTone,
} from "./ModelTrajectoryHelpers.js";
import { TrajectorySectionTitle } from "./ModelTrajectorySectionTitle.js";
import { CopyTextAction } from "./MessageActions.js";
import { trajectoryRoleTextClass } from "./ModelTrajectoryRoleStyles.js";
import { useI18n, type MessageId } from "./i18n/IntlProvider.js";
import { errorText, presentError } from "./errors/errorCopy.js";

const statusKeys: Record<string, MessageId> = {
  inProgress: "trace.running",
  running: "trace.running",
  completed: "trace.completed",
  succeeded: "trace.completed",
  failed: "trace.statusFailed",
  interrupted: "trace.interrupted",
  cancelled: "trace.cancelled",
  unknown: "trace.unknown",
};
const activityKeys: Record<string, MessageId> = {
  model: "trace.model",
  modelCapacityWait: "trace.modelCapacityWait",
  subagentWait: "trace.subagentWait",
  retryWait: "trace.retryWait",
  approvalWait: "trace.approvalWait",
  questionWait: "trace.questionWait",
  compaction: "trace.compaction",
};
const isException = (status?: string) => status === "failed" || status === "unknown";
const entryId = (node: TraceNode, turn: Data, entry: TrajectoryEntry) =>
  `${node.threadId}:${turn.id}:${entry.id}`;
const turnKey = (node: TraceNode, turn: Data) => `${node.threadId}:${turn.id}`;

function HighlightedContent({
  text,
  query,
  emptyLabel,
}: {
  text: string;
  query: string;
  emptyLabel: string;
}) {
  if (!text) {
    return <pre className="trajectory-content trajectory-content-empty">{emptyLabel}</pre>;
  }
  const segments = splitHighlightSegments(text, query);
  return (
    <pre className="trajectory-content">
      {segments.map((segment, index) =>
        segment.match ? <mark key={index}>{segment.text}</mark> : segment.text,
      )}
    </pre>
  );
}

function OriginalResult({
  uri,
  node,
  projectId,
  action,
}: {
  uri: string;
  node: TraceNode;
  projectId: string;
  action: Action;
}) {
  const { t } = useI18n();
  const [text, setText] = useState<string>(),
    [error, setError] = useState(""),
    [query, setQuery] = useState(""),
    [busy, setBusy] = useState(false);
  const load = async () => {
    setBusy(true);
    setError("");
    try {
      const value = node.target?.executionId
        ? await action("manage", {
            projectId,
            operation: "executionTraceResult",
            threadId: node.target.threadId,
            executionId: node.target.executionId,
            workerThreadId: node.threadId,
            uri,
          })
        : await action("media", { projectId, threadId: node.threadId, operation: "read", uri });
      setText(new TextDecoder().decode(new Uint8Array(value.bytes)));
    } catch (cause) {
      setError(errorText(t, cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="trajectory-raw">
      <div className="trajectory-raw-header">
        <span>{t("trace.rawAbbreviated")}</span>
        <Button size="xs" variant="outline" disabled={busy} onClick={() => void load()}>
          {t("trace.raw")}
        </Button>
      </div>
      {error && (
        <p className="trajectory-inline-alert" role="alert">
          {t("trace.rawMissing")}: {error}
        </p>
      )}
      {text !== undefined && (
        <>
          <Input
            aria-label={t("trace.rawSearch")}
            placeholder={t("trace.rawSearch")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <HighlightedContent
            text={
              query
                ? text
                    .split("\n")
                    .filter((line) => line.toLocaleLowerCase().includes(query.toLocaleLowerCase()))
                    .join("\n") || t("trace.noMatches")
                : text
            }
            query={query}
            emptyLabel={t("trace.entryEmpty")}
          />
        </>
      )}
    </div>
  );
}

export function ModelTrajectoryPane({
  thread,
  title,
  projectId,
  action,
  refresh,
  onClose,
}: {
  thread: Data;
  title: string;
  projectId: string;
  action: Action;
  refresh: () => Promise<unknown>;
  onClose: () => void;
}) {
  const { t, locale } = useI18n();
  const [root, setRoot] = useState<TraceNode>();
  const [query, setQuery] = useState(""),
    [filter, setFilter] = useState("all"),
    [threshold, setThreshold] = useState("10"),
    [custom, setCustom] = useState("10"),
    [sort, setSort] = useState("chronological");
  const [open, setOpen] = useState<Record<string, boolean>>({}),
    [collapsedTurns, setCollapsedTurns] = useState<Record<string, boolean>>({}),
    [expanded, setExpanded] = useState(false),
    [activeId, setActiveId] = useState("");
  const [busy, setBusy] = useState(true),
    [error, setError] = useState(""),
    [now, setNow] = useState(Date.now());
  const [revision, setRevision] = useState(0);
  const [locateRevision, setLocateRevision] = useState(0);
  const pane = useRef<HTMLElement>(null),
    search = useRef<HTMLInputElement>(null),
    previous = useRef<TraceNode | undefined>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      setBusy(true);
      let shouldPoll = true;
      try {
        const value = await loadTraceTree(
          action,
          projectId,
          thread.id,
          controller.signal,
          previous.current,
        );
        if (controller.signal.aborted) return;
        previous.current = value;
        setRoot(value);
        setError("");
        shouldPoll = traceNeedsPolling(value);
      } catch (cause) {
        if (!controller.signal.aborted) setError(errorText(t, cause));
      } finally {
        if (!controller.signal.aborted) {
          setBusy(false);
          if (shouldPoll) {
            timer = setTimeout(() => void read(), 2000);
          }
        }
      }
    };
    void read();
    return () => {
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [action, projectId, thread.id, revision]);

  const fallback: TraceNode = {
    threadId: thread.id,
    title,
    turns: thread.turns ?? [],
    children: [],
    queue: thread.desktop?.queue,
    errors: [],
    readAtMs: now,
  };
  const tree = root ?? fallback;
  const livePolling = traceNeedsPolling(tree);
  useEffect(() => {
    if (!livePolling) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [livePolling]);

  const coverage = [
    ...(root ? traceCoverage(root) : [t("trace.loading")]),
    ...(error ? [error] : []),
  ];
  const duration = (ms?: number) => formatTraceDuration(ms, locale, t("trace.unrecorded"));
  const status = (value?: string) => t(statusKeys[value ?? ""] ?? "trace.unconfirmed");
  const label = (entry: TrajectoryEntry) => {
    if (!entry.activity) return entry.label;
    if (entry.activity.kind === "model") {
      const phase =
        entry.status === "running"
          ? entry.activity.firstContentMs == null
            ? "trace.modelWait"
            : "trace.generation"
          : "trace.model";
      return `${t(phase)} · ${entry.label}`;
    }
    return t(activityKeys[entry.activity.kind] ?? "trace.current");
  };
  const getDuration = (entry: TrajectoryEntry, turn: Data, node?: TraceNode) =>
    activityDuration(
      error || node?.errors.length ? { ...entry, status: "unknown" } : entry,
      turn,
      now,
    );
  const candidates: {
    node: TraceNode;
    turn: Data;
    entry: TrajectoryEntry;
    id: string;
    path: string;
    duration?: number;
  }[] = [];
  const gather = (node: TraceNode, ancestors: string[]) => {
    for (const turn of node.turns) {
      for (const entry of trajectoryEntries(turn))
        candidates.push({
          node,
          turn,
          entry,
          id: entryId(node, turn, entry),
          path: [...ancestors, node.title || node.threadId, `${t("trace.turn")} ${turn.id}`].join(
            " → ",
          ),
          duration: getDuration(entry, turn, node),
        });
    }
    for (const child of node.children)
      for (const source of child.nodes)
        gather(source, [
          ...ancestors,
          node.title || node.threadId,
          `${t("trace.turn")} ${traceCreationTurn(node, child.execution) ?? t("trace.unrecorded")}`,
          child.execution.title || child.execution.executionId,
        ]);
  };
  gather(tree, []);
  const thresholdMs = Math.max(0, Number(threshold === "custom" ? custom : threshold) || 0) * 1000;
  const filtered = candidates.filter(({ node, turn, entry, duration: ms }) => {
    const matches =
      `${node.title} ${turn.id} ${turn.configuration?.model?.modelId ?? ""} ${status(turn.status)} ${JSON.stringify(turn.error ?? null)} ${label(entry)} ${entry.text}` // raw-error-ok: 搜索索引
        .toLocaleLowerCase()
        .includes(query.trim().toLocaleLowerCase());
    return (
      matches &&
      (filter === "all" ||
        (filter === "running" && turn.status === "inProgress" && entry.status === "running") ||
        (filter === "exceptions" && (isException(entry.status) || turn.status === "failed")) ||
        (filter === "failed" && turn.status === "failed") ||
        (filter === "slow" && ms != null && ms >= thresholdMs) ||
        (filter === "interrupted" && turn.status === "interrupted") ||
        (filter === "unknown" &&
          (entry.status === "unknown" || (!!node.errors.length && entry.status === "running"))))
    );
  });
  if (sort === "duration") filtered.sort((a, b) => (b.duration ?? -1) - (a.duration ?? -1));
  const filtering = !!query.trim() || filter !== "all" || sort !== "chronological";
  const resetFilters = () => {
    setQuery("");
    setFilter("all");
    setSort("chronological");
  };
  const locate = (id: string) => {
    setActiveId(id);
    setLocateRevision((value) => value + 1);
    const found = candidates.find((candidate) => candidate.id === id);
    if (!found) return;
    const ancestors: Record<string, boolean> = {};
    const find = (node: TraceNode): boolean => {
      if (node.threadId === found.node.threadId) return true;
      for (const child of node.children) {
        if (child.nodes.some(find)) {
          ancestors[child.execution.executionId] = true;
          return true;
        }
      }
      return false;
    };
    find(tree);
    setCollapsedTurns((values) => ({ ...values, [turnKey(found.node, found.turn)]: false }));
    setOpen((values) => ({ ...values, ...ancestors, [id]: true }));
  };
  useEffect(() => {
    if (activeId)
      pane.current
        ?.querySelector(`[data-entry-id="${CSS.escape(activeId)}"]`)
        ?.scrollIntoView({ block: "nearest" });
  }, [activeId, locateRevision]);
  const allCopy = useMemo(
    () => () =>
      copyTrace(tree, title, undefined, error ? [error] : root ? [] : [t("trace.loading")]),
    [tree, title, error, root, t],
  );
  const filteredCopy = () =>
    JSON.stringify(
      {
        format: "areal-harness-trajectory-v1",
        scope: "filtered",
        query,
        filter,
        thresholdMs,
        sort,
        coverage,
        readAtMs: tree.readAtMs,
        records: filtered.map((c) => ({
          threadId: c.node.threadId,
          turnId: c.turn.id,
          turnStatus: c.turn.status,
          outcomeCode: c.turn.error?.outcome?.code,
          outcomeReason: c.turn.error?.outcome?.details?.reason,
          path: c.path,
          entry: c.entry,
        })),
      },
      null,
      2,
    );

  const childView = (node: TraceNode, child: TraceNode["children"][number]) => {
    const id = child.execution.executionId;
    const childTurns = child.nodes.flatMap((n) => n.turns);
    const span =
      child.execution.durationMs ??
      (child.execution.elapsedMs != null
        ? child.execution.elapsedMs +
          (child.execution.settled || child.error ? 0 : Math.max(0, now - node.readAtMs))
        : childTurns.length === 1 && !child.nodes.some((value) => value.errors.length)
          ? traceDuration(childTurns[0], now)
          : undefined);
    const childOpen = open[id] ?? expanded;
    return (
      <div key={id} data-execution-id={id} className="trajectory-child">
        <Button
          size="auto"
          variant="row"
          align="start"
          aria-expanded={childOpen}
          onClick={() => setOpen((values) => ({ ...values, [id]: !childOpen }))}
        >
          <span className="trajectory-entry-row">
            <span className="trajectory-entry-chevron" aria-hidden="true">
              {childOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            </span>
            <span className="trajectory-entry-main">
              <span className="trajectory-entry-head">{child.execution.title || id}</span>
            </span>
            <span className="trajectory-entry-end">
              <Badge size="sm" tone={traceStatusTone(child.execution.status)}>
                {status(child.execution.status)}
              </Badge>
              <span className="trajectory-entry-duration">
                {duration(Number.isFinite(span) ? span : undefined)}
              </span>
            </span>
          </span>
        </Button>
        {child.execution.error && (
          <p className="trajectory-inline-alert" role="alert">
            {child.execution.error}
          </p>
        )}
        {child.error && (
          <p className="trajectory-inline-alert" role="alert">
            {t("trace.coverage")}: {child.error}
          </p>
        )}
        {childOpen && child.nodes.map(renderNode)}
      </div>
    );
  };

  const renderNode = (node: TraceNode) => (
    <div key={node.threadId} data-trace-thread={node.threadId}>
      {(node.queue?.items ?? [])
        .filter((item: Data) => item.status === "pending")
        .map((item: Data) => (
          <p className="trajectory-meta" key={item.id} data-queued-item={item.id}>
            {t("trace.queue")} ·{" "}
            {duration(item.queuedAtMs == null ? undefined : Math.max(0, now - item.queuedAtMs))} ·{" "}
            {(item.input ?? []).map((part: Data) => part.text ?? "").join(" ")}
          </p>
        ))}
      {node.turns.map((turn, index) => {
        const entries = trajectoryEntries(turn);
        const settlementMessage = turnSettlementMessage(turn);
        const children = node.children.filter(
          (c) => traceCreationTurn(node, c.execution) === turn.id,
        );
        const current = entries.filter(
          (e) => e.status === "running" && turn.status === "inProgress",
        );
        const slowest = entries
          .filter((e) => e.activity?.kind === "model" || e.role === "tool-call")
          .map((entry) => ({ entry, ms: getDuration(entry, turn, node) }))
          .filter((v) => v.ms != null)
          .sort((a, b) => b.ms! - a.ms!)
          .slice(0, 3);
        const retryCount = (turn.trace?.activities ?? []).filter(
          (a: Data) => a.kind === "retryWait",
        ).length;
        const errorCount =
          entries.filter((e) => isException(e.status)).length + (turn.status === "failed" ? 1 : 0);
        const turnStatusValue = error || node.errors.length ? "unknown" : turn.status;
        const turnStatusLabel =
          error || node.errors.length ? t("trace.unconfirmed") : status(turn.status);
        const currentTurnKey = turnKey(node, turn);
        const turnCollapsed = collapsedTurns[currentTurnKey] ?? false;
        return (
          <article key={turn.id} data-trajectory-turn={turn.id} className="trajectory-turn-card">
            <div className="trajectory-turn">
              <div className="trajectory-turn-title">
                <Button
                  size="icon-xs"
                  variant="ghost-subtle"
                  type="button"
                  aria-expanded={!turnCollapsed}
                  aria-label={t(turnCollapsed ? "trace.expandTurn" : "trace.collapseTurn")}
                  onClick={() =>
                    setCollapsedTurns((values) => ({
                      ...values,
                      [currentTurnKey]: !turnCollapsed,
                    }))
                  }
                >
                  {turnCollapsed ? <ChevronRight size={13} /> : <ChevronDown size={13} />}
                </Button>
                <TitleTooltip
                  title={`${t("trace.turn")} ${index + 1} · ${node.title || t("trace.main")}`}
                >
                  <strong>
                    {t("trace.turn")} {index + 1} · {node.title || t("trace.main")}
                  </strong>
                </TitleTooltip>
              </div>
              <div className="trajectory-turn-actions">
                <Badge size="sm" tone={traceStatusTone(turnStatusValue)}>
                  {turnStatusLabel}
                </Badge>
                <CopyTextAction
                  text={() =>
                    copyTrace(
                      node,
                      title,
                      turn.id,
                      error ? [error] : root ? [] : [t("trace.loading")],
                    )
                  }
                  noun={t("trace.copyTurn")}
                  iconSize={14}
                />
              </div>
            </div>
            <div className="trajectory-stats">
              <span className="trajectory-stat">
                {t("trace.queue")} {duration(turn.trace?.queueDurationMs)}
              </span>
              <span className="trajectory-stat">
                {t("trace.execution")}{" "}
                {duration(
                  traceDuration(
                    error || node.errors.length ? { ...turn, status: "unknown" } : turn,
                    now,
                  ),
                )}
              </span>
              <span className="trajectory-stat">
                {t("trace.subagents")} {children.length}
              </span>
              <span className="trajectory-stat" data-tone={retryCount > 0 ? "warning" : undefined}>
                {t("trace.retries")} {retryCount}
              </span>
              <span className="trajectory-stat" data-tone={errorCount > 0 ? "danger" : undefined}>
                {t("trace.errors")} {errorCount}
              </span>
            </div>
            {!turnCollapsed && (
              <>
                <div className="trajectory-model-row">
                  {turn.configuration?.model?.modelId && (
                    <span className="trajectory-model-id">{turn.configuration.model.modelId}</span>
                  )}
                  <span className="trajectory-usage">
                    {turn.usage
                      ? `IN ${turn.usage.inputTokens} · OUT ${turn.usage.outputTokens}`
                      : t("trace.usageMissing")}
                  </span>
                </div>
                {turn.continuedFromTurnId && (
                  <p className="trajectory-meta">
                    {t("trace.continued")} {turn.continuedFromTurnId}
                  </p>
                )}
                {settlementMessage && <p className="trajectory-meta">{t(settlementMessage)}</p>}
                {additionalSettlementMessages(turn).map((notice) => (
                  <p key={notice} className="trajectory-meta">
                    {t(notice)}
                  </p>
                ))}
                {turn.status !== "inProgress" && turn.durationMs == null && (
                  <p className="trajectory-meta">{t("trace.incompleteTime")}</p>
                )}
                {current.length > 0 && (
                  <div className="trajectory-summary-block">
                    <div className="trajectory-summary-label">
                      <Activity size={12} aria-hidden="true" />
                      <span>{t("trace.current")}</span>
                    </div>
                    {current.map((e) => (
                      <Button
                        key={e.id}
                        size="auto"
                        variant="row"
                        align="start"
                        type="button"
                        onClick={() => locate(entryId(node, turn, e))}
                      >
                        <span className="trajectory-summary-row">
                          <span className="trajectory-summary-title">
                            {error || node.errors.length ? t("trace.unconfirmed") : label(e)}
                          </span>
                          <span className="trajectory-summary-meta">
                            {duration(getDuration(e, turn, node))} · {t("trace.latest")}{" "}
                            {e.startedAtMs
                              ? new Date(
                                  e.startedAtMs + (e.activity?.firstContentMs ?? 0),
                                ).toLocaleTimeString(locale)
                              : t("trace.unrecorded")}
                          </span>
                        </span>
                      </Button>
                    ))}
                  </div>
                )}
                {!!slowest.length && (
                  <div className="trajectory-summary-block">
                    <div className="trajectory-summary-label">
                      <Clock size={12} aria-hidden="true" />
                      <span>{t("trace.longCalls")}</span>
                    </div>
                    {slowest.map(({ entry, ms }) => (
                      <Button
                        key={entry.id}
                        size="auto"
                        variant="row"
                        align="start"
                        type="button"
                        onClick={() => locate(entryId(node, turn, entry))}
                      >
                        <span className="trajectory-summary-row">
                          <span className="trajectory-summary-title">{label(entry)}</span>
                          <span className="trajectory-summary-meta">{duration(ms)}</span>
                        </span>
                      </Button>
                    ))}
                  </div>
                )}
                {entries.map((entry, entryIndex) => {
                  const input = entry.role === "system" || entry.role === "user";
                  const previousEntry = entries[entryIndex - 1];
                  const boundary =
                    !previousEntry ||
                    input !== (previousEntry.role === "system" || previousEntry.role === "user");
                  const id = entryId(node, turn, entry),
                    shown = open[id] ?? expanded;
                  const ms = getDuration(entry, turn, node);
                  const quiet = isQuietTraceEntry(entry);
                  const preview = traceEntryPreview(entry, {
                    locale,
                    firstContentLabel: t("trace.firstContent"),
                    noContentLabel: t("trace.noContent"),
                    unrecordedLabel: t("trace.unrecorded"),
                  });
                  const resolvedStatus =
                    turn.status !== "inProgress" && entry.status === "running"
                      ? "unknown"
                      : entry.status;
                  const created = node.children.filter(
                    (c) => c.execution.requestId === entry.callId && entry.role === "tool-call",
                  );
                  const references =
                    entry.role === "tool-call"
                      ? traceReferences(
                          node,
                          turn.items.find((item: Data) => item.callId === entry.callId) ?? {},
                        )
                      : [];
                  return (
                    <div
                      key={id}
                      data-entry-id={id}
                      data-quiet={quiet || undefined}
                      className={`trajectory-entry-item${id === activeId ? " trajectory-match" : ""}`}
                    >
                      {boundary && (
                        <TrajectorySectionTitle
                          kind={input ? "input" : "output"}
                          label={t(input ? "trace.input" : "trace.output")}
                        />
                      )}
                      <Button
                        variant="row"
                        align="start"
                        size="auto"
                        type="button"
                        aria-expanded={shown}
                        aria-current={id === activeId ? "true" : undefined}
                        onClick={() => setOpen((values) => ({ ...values, [id]: !shown }))}
                      >
                        <span className="trajectory-entry-row" data-quiet={quiet || undefined}>
                          <span className="trajectory-entry-chevron" aria-hidden="true">
                            {shown ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                          </span>
                          <span className="trajectory-entry-main">
                            <span
                              className={`trajectory-entry-head ${trajectoryRoleTextClass(entry.role)}`}
                            >
                              {label(entry)}
                            </span>
                            {!shown && preview && (
                              <span className="trajectory-entry-preview">{preview}</span>
                            )}
                          </span>
                          {(entry.status || ms != null) && (
                            <span className="trajectory-entry-end">
                              {entry.status && (
                                <span
                                  className="trajectory-entry-status"
                                  data-tone={traceStatusTone(resolvedStatus)}
                                >
                                  {resolvedStatus === "unknown" && entry.status === "running"
                                    ? t("trace.unconfirmed")
                                    : status(entry.status)}
                                </span>
                              )}
                              {ms != null && (
                                <span className="trajectory-entry-duration">{duration(ms)}</span>
                              )}
                            </span>
                          )}
                        </span>
                      </Button>
                      {shown && (
                        <div className="trajectory-entry-detail">
                          {(entry.activity?.kind === "model" ||
                            (entry.activity?.kind === "retryWait" &&
                              typeof entry.activity.retryDelayMs === "number") ||
                            entry.text) && (
                            <div className="trajectory-detail-toolbar">
                              {entry.activity?.kind === "model" ? (
                                <span className="trajectory-detail-meta">
                                  {t("trace.firstContent")}:{" "}
                                  {entry.activity.firstContentMs != null
                                    ? duration(entry.activity.firstContentMs)
                                    : entry.status === "completed" || entry.status === "failed"
                                      ? t("trace.noContent")
                                      : t("trace.unrecorded")}{" "}
                                  · {t("trace.generated")}:{" "}
                                  {entry.activity.firstContentMs != null && entry.durationMs != null
                                    ? duration(
                                        Math.max(
                                          0,
                                          entry.durationMs - entry.activity.firstContentMs,
                                        ),
                                      )
                                    : t("trace.unrecorded")}
                                </span>
                              ) : entry.activity?.kind === "retryWait" &&
                                typeof entry.activity.retryDelayMs === "number" ? (
                                <span className="trajectory-detail-meta">
                                  {t("trace.retryDelay")}: {duration(entry.activity.retryDelayMs)}
                                </span>
                              ) : (
                                <span className="trajectory-detail-meta" />
                              )}
                              {entry.text && (
                                <CopyTextAction
                                  text={() => entry.text}
                                  noun={t("trace.copyEntry")}
                                  iconSize={13}
                                />
                              )}
                            </div>
                          )}
                          <HighlightedContent
                            text={entry.text}
                            query={query}
                            emptyLabel={t("trace.entryEmpty")}
                          />
                          {entry.rawResult && (
                            <OriginalResult
                              uri={entry.rawResult}
                              node={node}
                              projectId={projectId}
                              action={action}
                            />
                          )}
                        </div>
                      )}
                      {created.map((child) => childView(node, child))}
                      {references.map((reference) => (
                        <Button
                          key={reference}
                          size="xs"
                          variant="ghost-subtle"
                          onClick={() => {
                            setOpen((values) => ({ ...values, [reference]: true }));
                            requestAnimationFrame(() =>
                              pane.current
                                ?.querySelector(`[data-execution-id="${CSS.escape(reference)}"]`)
                                ?.scrollIntoView({ block: "nearest" }),
                            );
                          }}
                        >
                          {t("trace.reference")} {reference}
                        </Button>
                      ))}
                    </div>
                  );
                })}
                {children
                  .filter(
                    (c) =>
                      !entries.some(
                        (e) => e.role === "tool-call" && e.callId === c.execution.requestId,
                      ),
                  )
                  .map((child) => childView(node, child))}
                {turn.error && turn.status !== "interrupted" && (
                  <pre className="trajectory-error" role="alert">
                    {[presentError(t, turn.error).message, presentError(t, turn.error).detail]
                      .filter(Boolean)
                      .join("\n")}
                  </pre>
                )}
              </>
            )}
          </article>
        );
      })}
      {node.children
        .filter((c) => !traceCreationTurn(node, c.execution))
        .map((child) => childView(node, child))}
    </div>
  );
  return (
    <section
      ref={pane}
      className="trajectory-pane"
      aria-label={t("trace.panel")}
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
          event.preventDefault();
          event.stopPropagation();
          search.current?.focus();
        }
        if (event.key === "Escape" && (query || document.activeElement === search.current)) {
          event.preventDefault();
          event.stopPropagation();
          setQuery("");
          search.current?.blur();
        }
      }}
    >
      <header className="trajectory-header">
        <div className="trajectory-toolbar">
          <TitleTooltip title={title}>
            <strong>{title}</strong>
          </TitleTooltip>
          <Button
            size="xs"
            variant="ghost-subtle"
            onClick={() => {
              setExpanded(!expanded);
              setOpen({});
            }}
          >
            {t(expanded ? "trace.collapse" : "trace.expand")}
          </Button>
          <CopyTextAction text={allCopy} noun={t("trace.copyAll")} iconSize={14} />
          <Button
            size="icon-sm"
            variant="ghost-subtle"
            aria-label={t("trace.refresh")}
            disabled={busy && !root}
            onClick={() => {
              void refresh().catch(() => {});
              setRevision((v) => v + 1);
            }}
          >
            <RefreshCw size={14} className={busy ? "animate-spin" : undefined} />
          </Button>
          <Button
            size="icon-sm"
            variant="ghost-subtle"
            aria-label={t("trace.close")}
            onClick={onClose}
          >
            <X size={14} />
          </Button>
        </div>
        <p
          className="trajectory-notice"
          role="status"
          data-tone={coverage.length ? "warning" : undefined}
        >
          {busy && !root
            ? t("trace.loading")
            : coverage.length
              ? t("trace.coverage")
              : t("trace.notice")}
        </p>
        {coverage.map((message, i) => (
          <p key={i} className="trajectory-coverage-detail">
            {message}
          </p>
        ))}
        <div className="trajectory-search">
          <div className="trajectory-search-field">
            <Input
              ref={search}
              type="search"
              aria-label={t("trace.search")}
              placeholder={t("trace.search")}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            {query && (
              <Button
                size="icon-xs"
                variant="ghost-subtle"
                type="button"
                aria-label={t("trace.clearSearch")}
                onClick={() => {
                  setQuery("");
                  search.current?.focus();
                }}
              >
                <X size={12} />
              </Button>
            )}
          </div>
          <CopyTextAction text={filteredCopy} noun={t("trace.copyFiltered")} iconSize={14} />
        </div>
        <div className="trajectory-filters">
          <Select value={filter} onValueChange={(value) => setFilter(value ?? "all")}>
            <SelectTrigger aria-label={t("trace.statusFilter")}>
              <SelectValue>{t(`trace.${filter}` as MessageId)}</SelectValue>
            </SelectTrigger>
            <SelectContent>
              {["all", "running", "exceptions", "failed", "slow", "interrupted", "unknown"].map(
                (value) => (
                  <SelectItem key={value} value={value}>
                    {t(`trace.${value}` as MessageId)}
                  </SelectItem>
                ),
              )}
            </SelectContent>
          </Select>
          {filter === "slow" && (
            <>
              <Select value={threshold} onValueChange={(value) => setThreshold(value ?? "10")}>
                <SelectTrigger aria-label={t("trace.threshold")}>
                  <SelectValue>
                    {threshold === "custom"
                      ? t("trace.custom")
                      : `${threshold} ${t("trace.seconds")}`}
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {["10", "30", "60"].map((value) => (
                    <SelectItem key={value} value={value}>
                      {value} {t("trace.seconds")}
                    </SelectItem>
                  ))}
                  <SelectItem value="custom">{t("trace.custom")}</SelectItem>
                </SelectContent>
              </Select>
              {threshold === "custom" && (
                <Input
                  type="number"
                  min={0}
                  aria-label={t("trace.custom")}
                  value={custom}
                  onChange={(event) => setCustom(event.target.value)}
                />
              )}
            </>
          )}
          <Select value={sort} onValueChange={(value) => setSort(value ?? "chronological")}>
            <SelectTrigger aria-label={t("trace.sort")}>
              <SelectValue>
                {t(sort === "duration" ? "trace.descending" : "trace.chronological")}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="chronological">{t("trace.chronological")}</SelectItem>
              <SelectItem value="duration">{t("trace.descending")}</SelectItem>
            </SelectContent>
          </Select>
          {filtering && (
            <Button size="xs" variant="ghost-subtle" type="button" onClick={resetFilters}>
              <RotateCcw size={12} aria-hidden="true" />
              {t("trace.clearFilters")}
            </Button>
          )}
        </div>
      </header>
      <div className="trajectory-scroll">
        {filtering && (
          <div className="trajectory-results">
            <div className="trajectory-results-header">
              <p role="status">
                {t("trace.matches")} {filtered.length}
                {coverage.length ? ` · ${t("trace.coverage")}` : ""}
              </p>
              <Button size="xs" variant="ghost-subtle" type="button" onClick={resetFilters}>
                {t("trace.clearFilters")}
              </Button>
            </div>
            {!filtered.length && <p className="trajectory-results-empty">{t("trace.noMatches")}</p>}
            {filtered.map((candidate) => (
              <Button
                key={candidate.id}
                variant="row"
                align="start"
                size="auto"
                onClick={() => locate(candidate.id)}
              >
                <span className="trajectory-result-row">
                  <span className="trajectory-result-main">
                    <span className="trajectory-result-path">{candidate.path}</span>
                    <span className="trajectory-result-label">{label(candidate.entry)}</span>
                  </span>
                  <span className="trajectory-entry-duration">{duration(candidate.duration)}</span>
                </span>
              </Button>
            ))}
          </div>
        )}
        {!tree.turns.length && (
          <div className="trajectory-empty">
            <EmptyState
              size="compact"
              title={t("trace.empty")}
              description={t("trace.emptyDescription")}
            />
          </div>
        )}
        {renderNode(tree)}
      </div>
    </section>
  );
}

import { Badge, Button, TitleTooltip } from "@areal/ui-web";
import { useCallback, type KeyboardEvent, type ReactNode } from "react";
import {
  Bot,
  ChevronDown,
  ChevronRight,
  Info,
  Settings,
  Sparkles,
  User,
  Wrench,
} from "lucide-react";
import type { Data } from "../services.js";
import { copyTrace } from "../trajectory-inspection.js";
import {
  formatTraceClockParts,
  formatTraceDuration,
  traceStatusTone,
} from "../ModelTrajectoryHelpers.js";
import { CopyTextAction } from "../MessageActions.js";
import { useI18n, type MessageId } from "../i18n/IntlProvider.js";
import { presentError } from "../errors/errorCopy.js";
import {
  buildVisibleLedgerRows,
  type LedgerDisplayRow,
  type LedgerNodeModel,
  type LedgerRecord,
  type LedgerRecordKind,
  type LedgerSubagentAttachment,
  type LedgerTurnMeta,
} from "./ledger-model.js";
import type { InspectorTarget } from "./TrajectoryInspector.js";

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

function KindIcon({ kind }: { kind: LedgerRecordKind }): ReactNode {
  switch (kind) {
    case "system":
      return <Settings size={12} aria-hidden="true" />;
    case "user":
      return <User size={12} aria-hidden="true" />;
    case "context":
      return <Info size={12} aria-hidden="true" />;
    case "assistant":
      return <Sparkles size={12} aria-hidden="true" />;
    case "tool":
    case "subtool":
      return <Wrench size={12} aria-hidden="true" />;
  }
}

export type TrajectoryLedgerProps = {
  rootModel: LedgerNodeModel;
  title: string;
  now: number;
  readErrors: string[];
  turnsByKey: ReadonlyMap<string, LedgerTurnMeta>;
  collapsedTurns: ReadonlySet<string>;
  collapsedAssistants: ReadonlySet<string>;
  openExecutions: Readonly<Record<string, boolean>>;
  expandedSubagentsDefault: boolean;
  selectedTarget: InspectorTarget | null;
  activeTurnKey: string | null;
  timelineFocusIds: ReadonlySet<string> | null;
  visibleRecordIds: ReadonlySet<string> | null;
  sortedRecords?: readonly LedgerRecord[] | null;
  onSelectTarget: (target: InspectorTarget) => void;
  onToggleTurn: (turnKey: string) => void;
  onToggleAssistant: (recordId: string) => void;
  onToggleExecution: (executionId: string) => void;
  onClearTimelineSelection: () => void;
};

export function TrajectoryLedger({
  rootModel,
  title,
  now,
  readErrors,
  turnsByKey,
  collapsedTurns,
  collapsedAssistants,
  openExecutions,
  expandedSubagentsDefault,
  selectedTarget,
  activeTurnKey,
  timelineFocusIds,
  visibleRecordIds,
  sortedRecords = null,
  onSelectTarget,
  onToggleTurn,
  onToggleAssistant,
  onToggleExecution,
  onClearTimelineSelection,
}: TrajectoryLedgerProps) {
  const { t, locale } = useI18n();

  const durationText = (ms?: number) => formatTraceDuration(ms, locale, t("trace.unrecorded"));
  const statusText = (value?: string) => t(statusKeys[value ?? ""] ?? "trace.unconfirmed");
  const renderClockTimestamp = (ms?: number): ReactNode => {
    const parts = formatTraceClockParts(ms);
    if (!parts) return null;
    return (
      <span className="trajectory-meta-timestamp">
        {parts.hms}
        <span className="trajectory-meta-ms">{parts.millis}</span>
      </span>
    );
  };
  const kindLabel = (kind: LedgerRecordKind): string => {
    switch (kind) {
      case "system":
        return t("trace.kindSystem");
      case "user":
        return t("trace.kindUser");
      case "context":
        return t("trace.kindContext");
      case "assistant":
        return t("trace.kindAssistant");
      case "tool":
        return t("trace.kindTool");
      case "subtool":
        return t("trace.kindSubtool");
    }
  };

  const selectedRecordId = selectedTarget?.type === "record" ? selectedTarget.recordId : null;
  const selectedRequestId = selectedTarget?.type === "request" ? selectedTarget.requestId : null;
  const selectedTurnKey = selectedTarget?.type === "turn" ? selectedTarget.turnKey : null;

  const summarizeTurn = useCallback(
    (steps: number, toolCalls: number) =>
      `${steps} ${t("trace.summarySteps")} · ${toolCalls} ${t("trace.summaryToolCalls")}`,
    [t],
  );

  const summarizeAssistantTools = useCallback(
    (count: number, names: string[]) => {
      const base = `${count} ${t("trace.summaryToolCalls")}`;
      return names.length > 0 ? `${base} · ${names.join(", ")}` : base;
    },
    [t],
  );

  const handleRowKeyDown = (
    event: KeyboardEvent<HTMLElement>,
    recordId: string,
    orderedRecordIds: string[],
  ) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const currentIdx = orderedRecordIds.indexOf(recordId);
    if (currentIdx === -1) return;
    const nextIdx =
      event.key === "ArrowDown"
        ? Math.min(orderedRecordIds.length - 1, currentIdx + 1)
        : Math.max(0, currentIdx - 1);
    if (nextIdx === currentIdx) return;
    event.preventDefault();
    const nextId = orderedRecordIds[nextIdx];
    onSelectTarget({ type: "record", recordId: nextId });
    const container = event.currentTarget.closest(".trajectory-ledger-scroll");
    const nextButton = container?.querySelector<HTMLElement>(
      `[data-entry-id="${CSS.escape(nextId)}"] [data-trajectory-row-trigger="true"]`,
    );
    nextButton?.focus();
  };

  const attachmentHasVisibleRecords = (attachment: LedgerSubagentAttachment): boolean => {
    if (visibleRecordIds === null) return true;
    return attachment.nodes.some((childNode) => nodeHasVisibleRecords(childNode));
  };

  const nodeHasVisibleRecords = (nodeModel: LedgerNodeModel): boolean => {
    if (visibleRecordIds === null) return true;
    if (nodeModel.records.some((record) => visibleRecordIds.has(record.id))) return true;
    for (const attachment of nodeModel.childrenById.values()) {
      if (attachmentHasVisibleRecords(attachment)) return true;
    }
    return false;
  };

  const renderSubagent = (attachment: LedgerSubagentAttachment): ReactNode => {
    if (visibleRecordIds !== null && !attachmentHasVisibleRecords(attachment)) return null;
    const id = attachment.execution.executionId;
    const isOpen = openExecutions[id] ?? expandedSubagentsDefault;
    return (
      <div key={id} data-execution-id={id} className="trajectory-subagent-block">
        <div className="trajectory-subagent-header">
          <Button
            size="auto"
            variant="row"
            align="start"
            type="button"
            aria-expanded={isOpen}
            onClick={() => onToggleExecution(id)}
          >
            <span className="trajectory-subagent-row">
              <span className="trajectory-subagent-chevron" aria-hidden="true">
                {isOpen ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
              </span>
              <span className="trajectory-kind-tag" data-kind="subtool">
                <span className="trajectory-kind-icon" aria-hidden="true">
                  <Bot size={11} />
                </span>
                <span className="trajectory-kind-label">{t("trace.kindSubagent")}</span>
              </span>
              <span className="trajectory-subagent-title">{attachment.execution.title || id}</span>
              <span className="trajectory-subagent-end">
                {attachment.startedAtMs != null && renderClockTimestamp(attachment.startedAtMs)}
                <Badge size="sm" tone={traceStatusTone(attachment.execution.status)}>
                  {statusText(attachment.execution.status)}
                </Badge>
                <span className="trajectory-entry-duration">{durationText(attachment.spanMs)}</span>
              </span>
            </span>
          </Button>
        </div>
        {attachment.execution.error && (
          <p className="trajectory-inline-alert" role="alert">
            {attachment.execution.error}
          </p>
        )}
        {attachment.error && (
          <p className="trajectory-inline-alert" role="alert">
            {t("trace.coverage")}: {attachment.error}
          </p>
        )}
        {isOpen && (
          <div className="trajectory-subagent-body">
            {attachment.nodes.map((childNode) => renderNode(childNode))}
          </div>
        )}
      </div>
    );
  };

  const renderRecordRow = (
    row: Extract<LedgerDisplayRow, { type: "record" }>,
    orderedRecordIds: string[],
    nodeModel: LedgerNodeModel,
    includeSubagents = true,
  ): ReactNode => {
    const { record, turnMeta, turnStart, turnEnd } = row;
    const isSelected = selectedRecordId === record.id;
    const isTurnActive = activeTurnKey === record.turnKey;
    const req = record.requestBoundary;
    const reqSelected = req !== undefined && selectedRequestId === req.id;
    const timelineFocusState =
      timelineFocusIds === null
        ? undefined
        : timelineFocusIds.has(record.id)
          ? "inside"
          : "outside";
    const isToolRow = record.kind === "tool" || record.kind === "subtool";
    const hasResultPreview = isToolRow && record.toolResultPreview !== undefined;
    const rowAriaLabel = [
      record.label,
      record.displayText,
      record.toolResultPreview ? `→ ${record.toolResultPreview}` : "",
    ]
      .filter(Boolean)
      .join(" ");

    const createdSubagents = includeSubagents
      ? record.createdChildren
          .map((child) => nodeModel.childrenById.get(child.execution.executionId))
          .filter(
            (item): item is LedgerSubagentAttachment =>
              Boolean(item) && attachmentHasVisibleRecords(item!),
          )
      : [];

    const handleRowDoubleClick = () => {
      if (collapsedTurns.has(record.turnKey)) {
        onToggleTurn(record.turnKey);
        return;
      }
      if (record.kind === "assistant" && record.childToolRecordIds.length > 0) {
        onToggleAssistant(record.id);
        return;
      }
      if (turnStart) {
        onToggleTurn(record.turnKey);
      }
    };

    const handleRowClick = () => {
      if (timelineFocusIds && !timelineFocusIds.has(record.id)) {
        onClearTimelineSelection();
      }
      onSelectTarget({ type: "record", recordId: record.id });
    };

    return (
      <div
        key={row.key}
        data-entry-id={record.id}
        data-kind={record.kind}
        data-turn-start={turnStart || undefined}
        data-turn-end={turnEnd || undefined}
        data-selected={isSelected || undefined}
        data-error={record.isError || undefined}
        data-running={record.isRunning || undefined}
        data-quiet={record.isQuiet || undefined}
        data-timeline-focus={timelineFocusState}
        className="trajectory-ledger-row-wrap"
      >
        <div
          className="trajectory-ledger-row"
          data-kind={record.kind}
          data-selected={isSelected || undefined}
          data-error={record.isError || undefined}
          data-running={record.isRunning || undefined}
          data-quiet={record.isQuiet || undefined}
          data-timeline-focus={timelineFocusState}
        >
          {isTurnActive && record.kind !== "system" && (
            <span className="trajectory-turn-rail" aria-hidden="true" />
          )}
          {isSelected && <span className="trajectory-selection-rail" aria-hidden="true" />}

          {req && (
            <div className="trajectory-request-dot-wrap">
              <TitleTooltip
                title={`${t("trace.requestNumber")} #${req.number}${req.durationMs != null ? ` · ${durationText(req.durationMs)}` : ""}`}
              >
                <Button
                  size="none"
                  variant="ghost-subtle"
                  type="button"
                  aria-label={`${t("trace.requestNumber")} #${req.number}`}
                  aria-pressed={reqSelected}
                  onClick={(event) => {
                    event.stopPropagation();
                    onSelectTarget({ type: "request", requestId: req.id });
                  }}
                >
                  <span
                    className="trajectory-request-dot-glyph"
                    data-active={reqSelected || undefined}
                    data-status={req.status}
                    aria-hidden="true"
                  />
                </Button>
              </TitleTooltip>
            </div>
          )}

          <Button
            size="none"
            variant="row"
            align="start"
            type="button"
            data-trajectory-row-trigger="true"
            aria-label={rowAriaLabel}
            aria-current={isSelected ? "true" : undefined}
            onClick={handleRowClick}
            onDoubleClick={handleRowDoubleClick}
            onKeyDown={(event) => handleRowKeyDown(event, record.id, orderedRecordIds)}
          >
            <span className="trajectory-row-grid">
              <span className="trajectory-cell-event">
                <span className="trajectory-kind-slot">
                  <TitleTooltip title={kindLabel(record.kind)}>
                    <span className="trajectory-kind-tag" data-kind={record.kind}>
                      <span className="trajectory-kind-icon" aria-hidden="true">
                        <KindIcon kind={record.kind} />
                      </span>
                      <span className="trajectory-kind-label">{kindLabel(record.kind)}</span>
                    </span>
                  </TitleTooltip>
                </span>
              </span>

              <span className="trajectory-cell-content">
                {isToolRow ? (
                  <span
                    className={
                      hasResultPreview ? "trajectory-tool-preview" : "trajectory-content-text"
                    }
                  >
                    <span className="trajectory-tool-request">
                      <span className="trajectory-tool-name">
                        {record.toolName || record.label}
                      </span>
                      {record.toolArgsPreview && (
                        <span className="trajectory-tool-args">{record.toolArgsPreview}</span>
                      )}
                    </span>
                    {hasResultPreview && (
                      <span
                        className="trajectory-tool-inline-result"
                        data-error={record.isError || undefined}
                      >
                        <span className="trajectory-tool-arrow" aria-hidden="true">
                          →
                        </span>
                        <span className="trajectory-tool-result-text">
                          {record.toolResultPreview}
                        </span>
                      </span>
                    )}
                  </span>
                ) : record.toolCallOnly ? (
                  <span className="trajectory-content-text trajectory-tool-call-only">
                    {record.displayText}
                  </span>
                ) : (
                  <span
                    className="trajectory-content-text"
                    data-error={record.isError || undefined}
                  >
                    {record.displayText || "—"}
                  </span>
                )}
              </span>

              {(record.startedAtMs != null || record.durationMs != null || record.isRunning) && (
                <span className="trajectory-cell-meta" aria-hidden="true">
                  {record.startedAtMs != null && renderClockTimestamp(record.startedAtMs)}
                  {record.startedAtMs != null &&
                    (record.durationMs != null || record.isRunning) && (
                      <span className="trajectory-meta-sep"> · </span>
                    )}
                  {(record.durationMs != null || record.isRunning) && (
                    <span>
                      {record.isRunning ? t("trace.running") : durationText(record.durationMs)}
                    </span>
                  )}
                </span>
              )}
            </span>
          </Button>
        </div>

        {createdSubagents.map(renderSubagent)}
        {turnMeta && record.entryIds.length > 1 && (
          <span className="sr-only" data-entry-id={record.entryIds[1]} />
        )}
      </div>
    );
  };

  const renderCollapsedRow = (
    row: Extract<LedgerDisplayRow, { type: "collapsed-summary" }>,
  ): ReactNode => (
    <div
      key={row.key}
      className="trajectory-collapsed-row"
      data-collapsed-kind={row.kind}
      data-turn-end={row.turnEnd || undefined}
    >
      <Button
        size="none"
        variant="row"
        align="start"
        type="button"
        aria-label={row.summary}
        onClick={() => {
          if (row.kind === "turn") onToggleTurn(row.targetKey);
          else onToggleAssistant(row.targetKey);
        }}
      >
        <span className="trajectory-collapsed-grid">
          <span className="trajectory-cell-event" aria-hidden="true" />
          <span className="trajectory-collapsed-content">
            <span className="trajectory-collapsed-ellipsis" aria-hidden="true">
              …
            </span>
            <span className="trajectory-collapsed-text">{row.summary}</span>
          </span>
        </span>
      </Button>
    </div>
  );

  const renderNode = (nodeModel: LedgerNodeModel): ReactNode => {
    const pendingQueue = (nodeModel.node.queue?.items ?? []).filter(
      (item: Data) => item.status === "pending",
    );

    return (
      <div
        key={nodeModel.node.threadId}
        data-trace-thread={nodeModel.node.threadId}
        className="trajectory-node-block"
      >
        {pendingQueue.map((item: Data) => (
          <div className="trajectory-queue-strip" key={item.id} data-queued-item={item.id}>
            <span className="trajectory-kind-tag" data-kind="context">
              {t("trace.queue")}
            </span>
            <span className="trajectory-queue-text">
              {durationText(
                item.queuedAtMs == null ? undefined : Math.max(0, now - item.queuedAtMs),
              )}{" "}
              ·{" "}
              {(Array.isArray(item.input) ? item.input : [])
                .map((part: Data) => part.text ?? "")
                .join(" ")}
            </span>
          </div>
        ))}

        {nodeModel.turns.map((turnMeta) => {
          const turnChildAttachments = nodeModel.node.children
            .map((child) => nodeModel.childrenById.get(child.execution.executionId))
            .filter(
              (attach): attach is LedgerSubagentAttachment =>
                Boolean(attach) &&
                attach!.parentTurnId === turnMeta.turn.id &&
                attachmentHasVisibleRecords(attach!),
            );
          const rawTurnRecords = nodeModel.records.filter(
            (record) =>
              record.turnKey === turnMeta.key &&
              (visibleRecordIds === null ||
                visibleRecordIds.has(record.id) ||
                record.createdChildren.some((child) => {
                  const attach = nodeModel.childrenById.get(child.execution.executionId);
                  return Boolean(attach && attachmentHasVisibleRecords(attach));
                })),
          );
          if (
            visibleRecordIds !== null &&
            rawTurnRecords.length === 0 &&
            turnChildAttachments.length === 0
          ) {
            return null;
          }
          const visibleRows = buildVisibleLedgerRows(
            rawTurnRecords,
            turnsByKey,
            collapsedTurns,
            collapsedAssistants,
            { summarizeTurn, summarizeAssistantTools },
          );
          const orderedRecordIds = visibleRows
            .filter(
              (row): row is Extract<LedgerDisplayRow, { type: "record" }> => row.type === "record",
            )
            .map((row) => row.record.id);
          const turnActive = activeTurnKey === turnMeta.key;
          const turnSelected = selectedTurnKey === turnMeta.key;
          const turnCollapsed = collapsedTurns.has(turnMeta.key);
          const unattachedTurnChildren = turnChildAttachments.filter(
            (attach) =>
              !rawTurnRecords.some((r) =>
                r.createdChildren.some(
                  (c) => c.execution.executionId === attach.execution.executionId,
                ),
              ),
          );

          return (
            <section
              key={turnMeta.turn.id}
              data-trajectory-turn={turnMeta.turn.id}
              className="trajectory-turn-section"
              data-turn-active={turnActive || undefined}
            >
              <div className="trajectory-turn-strip" data-selected={turnSelected || undefined}>
                <div className="trajectory-turn-strip-left">
                  <Button
                    size="xs"
                    variant="ghost-subtle"
                    type="button"
                    active={turnActive || turnSelected}
                    aria-pressed={turnSelected}
                    aria-label={`${t("trace.turn")} ${turnMeta.turnNumber}`}
                    onClick={() => onSelectTarget({ type: "turn", turnKey: turnMeta.key })}
                  >
                    <span className="trajectory-turn-pill-text">
                      <span className="trajectory-turn-label-full">
                        {t("trace.turn")} {turnMeta.turnNumber}
                      </span>
                      <span className="trajectory-turn-label-compact" aria-hidden="true">
                        #{turnMeta.turnNumber}
                      </span>
                    </span>
                  </Button>
                  <span className="trajectory-turn-inline-stats">
                    <span>{statusText(turnMeta.status)}</span>
                    {turnMeta.startedAtMs != null && (
                      <>
                        <span aria-hidden="true">·</span>
                        {renderClockTimestamp(turnMeta.startedAtMs)}
                      </>
                    )}
                    {turnMeta.durationMs != null && (
                      <span>· {durationText(turnMeta.durationMs)}</span>
                    )}
                    {turnMeta.modelId && (
                      <span className="trajectory-turn-model">{turnMeta.modelId}</span>
                    )}
                    <span aria-hidden="true">·</span>
                    <span data-tone={turnMeta.errorCount > 0 ? "danger" : undefined}>
                      {t("trace.errors")} {turnMeta.errorCount}
                    </span>
                    {turnMeta.retryCount > 0 && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span data-tone="warning">
                          {t("trace.retries")} {turnMeta.retryCount}
                        </span>
                      </>
                    )}
                  </span>
                </div>
                <div className="trajectory-turn-strip-actions">
                  <Button
                    size="icon-xs"
                    variant="ghost-subtle"
                    type="button"
                    aria-expanded={!turnCollapsed}
                    aria-label={t(turnCollapsed ? "trace.expandTurn" : "trace.collapseTurn")}
                    onClick={() => onToggleTurn(turnMeta.key)}
                  >
                    {turnCollapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
                  </Button>
                  <CopyTextAction
                    text={() => copyTrace(turnMeta.node, title, turnMeta.turn.id, readErrors)}
                    noun={t("trace.copyTurn")}
                    iconSize={12}
                  />
                </div>
              </div>

              {turnMeta.settlementKeys.map((msgKey) => (
                <p key={msgKey} className="trajectory-turn-note">
                  {t(msgKey)}
                </p>
              ))}

              <div className="trajectory-ledger-rows">
                {visibleRows.map((row) =>
                  row.type === "record"
                    ? renderRecordRow(row, orderedRecordIds, nodeModel)
                    : renderCollapsedRow(row),
                )}
              </div>

              {unattachedTurnChildren.map(renderSubagent)}

              {turnMeta.turn.error && turnMeta.turn.status !== "interrupted" && (
                <pre className="trajectory-error" role="alert">
                  {[
                    presentError(t, turnMeta.turn.error).message,
                    presentError(t, turnMeta.turn.error).detail,
                  ]
                    .filter(Boolean)
                    .join("\n")}
                </pre>
              )}
            </section>
          );
        })}

        {nodeModel.unattachedChildren.map(renderSubagent)}
      </div>
    );
  };

  if (sortedRecords !== null) {
    const nodeModelsByThread = new Map<string, LedgerNodeModel>();
    const collectNodes = (nodeModel: LedgerNodeModel) => {
      nodeModelsByThread.set(nodeModel.node.threadId, nodeModel);
      for (const child of nodeModel.childrenById.values()) {
        for (const childNode of child.nodes) collectNodes(childNode);
      }
    };
    collectNodes(rootModel);
    const orderedRecordIds = sortedRecords.map((record) => record.id);
    return (
      <div className="trajectory-ledger-body" data-sort="duration">
        <div className="trajectory-ledger-rows">
          {sortedRecords.map((record) => {
            const turnMeta = turnsByKey.get(record.turnKey);
            if (!turnMeta) return null;
            const ownerNode = nodeModelsByThread.get(record.node.threadId) ?? rootModel;
            return renderRecordRow(
              {
                type: "record",
                key: record.id,
                record,
                turnMeta,
                turnStart: false,
                turnEnd: false,
              },
              orderedRecordIds,
              ownerNode,
              false,
            );
          })}
        </div>
      </div>
    );
  }

  return <div className="trajectory-ledger-body">{renderNode(rootModel)}</div>;
}

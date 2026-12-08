import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Badge, Button, Input, Tabs, TabsList, TabsTrigger, TitleTooltip } from "@areal/ui";
import { ChevronDown, ChevronRight, Wrench, X } from "lucide-react";
import type { Action } from "../services.js";
import type { TraceNode } from "../trajectory-inspection.js";
import { copyTrace } from "../trajectory-inspection.js";
import {
  formatTraceDuration,
  formatTraceExactTime,
  splitHighlightSegments,
  traceStatusTone,
} from "../ModelTrajectoryHelpers.js";
import { CopyTextAction } from "../MessageActions.js";
import { MessageResponse } from "../components/ai-elements/message-response-renderer.js";
import { useI18n, type MessageId } from "../i18n/IntlProvider.js";
import { errorText, presentError } from "../errors/errorCopy.js";
import { TrajectoryJsonTree } from "./TrajectoryJsonTree.js";
import type {
  LedgerRecord,
  LedgerRecordKind,
  LedgerRequestBoundary,
  LedgerTurnMeta,
} from "./ledger-model.js";

const DETAILS_MIN_WIDTH = 300;
const DETAILS_MAX_WIDTH = 680;
const TABLE_MIN_WIDTH = 240;
const DETAILS_RESIZE_STEP = 16;

export type InspectorTarget =
  | { type: "record"; recordId: string; preferredTab?: InspectorTabId }
  | { type: "request"; requestId: string; preferredTab?: InspectorTabId }
  | { type: "turn"; turnKey: string };

export type InspectorTabId =
  | "summary"
  | "preview"
  | "raw"
  | "payload"
  | "result"
  | "usage"
  | "timing";

const statusMessageKeys: Record<string, MessageId> = {
  inProgress: "trace.running",
  running: "trace.running",
  completed: "trace.completed",
  succeeded: "trace.completed",
  failed: "trace.statusFailed",
  interrupted: "trace.interrupted",
  cancelled: "trace.cancelled",
  unknown: "trace.unknown",
};

function clampDetailsWidth(width: number, splitWidth: number): number {
  const maxWidth = Math.max(
    DETAILS_MIN_WIDTH,
    Math.min(DETAILS_MAX_WIDTH, splitWidth - TABLE_MIN_WIDTH),
  );
  return Math.round(Math.min(Math.max(width, DETAILS_MIN_WIDTH), maxWidth));
}

function MonoRow({ label, value, error }: { label: string; value: ReactNode; error?: boolean }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd data-error={error || undefined} className="trajectory-mono-value">
        {value}
      </dd>
    </div>
  );
}

function HighlightedPre({
  text,
  query,
  emptyLabel,
}: {
  text: string;
  query: string;
  emptyLabel: string;
}) {
  if (!text) {
    return (
      <pre className="trajectory-inspector-pre trajectory-inspector-pre-empty">{emptyLabel}</pre>
    );
  }
  const segments = splitHighlightSegments(text, query);
  return (
    <pre className="trajectory-inspector-pre">
      {segments.map((segment, index) =>
        segment.match ? <mark key={index}>{segment.text}</mark> : segment.text,
      )}
    </pre>
  );
}

function OriginalResultLoader({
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
  const loadKey = `${projectId}:${node.target?.executionId ?? ""}:${node.threadId}:${uri}`;
  const activeKeyRef = useRef(loadKey);
  const [text, setText] = useState<string>();
  const [error, setError] = useState("");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    activeKeyRef.current = loadKey;
    setText(undefined);
    setError("");
    setQuery("");
    setBusy(false);
  }, [loadKey]);

  const load = async () => {
    const requestKey = loadKey;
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
      if (activeKeyRef.current !== requestKey) return;
      setText(new TextDecoder().decode(new Uint8Array(value.bytes)));
    } catch (cause) {
      if (activeKeyRef.current !== requestKey) return;
      setError(errorText(t, cause));
    } finally {
      if (activeKeyRef.current === requestKey) setBusy(false);
    }
  };

  return (
    <div className="trajectory-raw">
      <div className="trajectory-raw-header">
        <span>{t("trace.rawAbbreviated")}</span>
        <Button
          size="xs"
          variant="outline"
          type="button"
          disabled={busy}
          onClick={() => void load()}
        >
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
            size="xs"
            aria-label={t("trace.rawSearch")}
            placeholder={t("trace.rawSearch")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <HighlightedPre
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

function OverviewSectionHeader({ label, onOpen }: { label: string; onOpen?: () => void }) {
  if (!onOpen) {
    return <h4 className="trajectory-inspector-section-heading">{label}</h4>;
  }
  return (
    <div className="trajectory-inspector-section-heading">
      <Button size="none" variant="inline-link" type="button" onClick={onOpen}>
        <span className="trajectory-inspector-section-link">
          <span>{label}</span>
          <ChevronRight size={12} aria-hidden="true" />
        </span>
      </Button>
    </div>
  );
}

function tabsForRecord(record: LedgerRecord): Array<{ id: InspectorTabId; labelKey: MessageId }> {
  if (record.kind === "tool" || record.kind === "subtool") {
    return [
      { id: "summary", labelKey: "trace.tabSummary" },
      ...(record.toolArgsRaw
        ? [{ id: "payload" as const, labelKey: "trace.tabPayload" as const }]
        : []),
      ...(record.toolResultRaw || record.rawResultUri
        ? [{ id: "result" as const, labelKey: "trace.tabResult" as const }]
        : []),
      { id: "timing", labelKey: "trace.tabTiming" },
    ];
  }
  const showTimingTab =
    record.kind === "user" || record.kind === "system"
      ? record.durationMs != null || record.completedAtMs != null
      : record.durationMs != null || record.startedAtMs != null || record.completedAtMs != null;
  return [
    { id: "summary", labelKey: "trace.tabSummary" },
    { id: "preview", labelKey: "trace.tabPreview" },
    { id: "raw", labelKey: "trace.tabRaw" },
    ...(showTimingTab ? [{ id: "timing" as const, labelKey: "trace.tabTiming" as const }] : []),
  ];
}

const REQUEST_TABS: Array<{ id: InspectorTabId; labelKey: MessageId }> = [
  { id: "summary", labelKey: "trace.tabSummary" },
  { id: "usage", labelKey: "trace.tabUsage" },
  { id: "timing", labelKey: "trace.tabTiming" },
];

export type TrajectoryInspectorProps = {
  target: InspectorTarget;
  title: string;
  projectId: string;
  action: Action;
  query: string;
  readErrors: string[];
  recordsById: ReadonlyMap<string, LedgerRecord>;
  requestsById: ReadonlyMap<string, LedgerRequestBoundary>;
  turnsByKey: ReadonlyMap<string, LedgerTurnMeta>;
  width: number | null;
  onWidthChange: (width: number | null) => void;
  onSelectTarget: (target: InspectorTarget) => void;
  onJumpExecution: (executionId: string) => void;
  onClose: () => void;
};

export function TrajectoryInspector({
  target,
  title,
  projectId,
  action,
  query,
  readErrors,
  recordsById,
  requestsById,
  turnsByKey,
  width,
  onWidthChange,
  onSelectTarget,
  onJumpExecution,
  onClose,
}: TrajectoryInspectorProps) {
  const { t, locale } = useI18n();
  const [activeTab, setActiveTab] = useState<InspectorTabId>("summary");
  const [thinkingExpanded, setThinkingExpanded] = useState(true);
  const [showUnix, setShowUnix] = useState(false);
  const tsRow = (label: string, timestamp?: number) => {
    const exact = formatTraceExactTime(timestamp);
    return (
      <div>
        <dt>{label}</dt>
        {timestamp == null || !exact ? (
          <dd>{t("trace.unrecorded")}</dd>
        ) : (
          <dd>
            <Button
              size="none"
              variant="inline-link"
              type="button"
              title={t(showUnix ? "trace.showLocalTime" : "trace.showUnixTime")}
              onClick={() => setShowUnix((prev) => !prev)}
            >
              <span className="trajectory-mono-value">
                {showUnix ? (timestamp / 1000).toFixed(3) : exact}
              </span>
            </Button>
          </dd>
        )}
      </div>
    );
  };
  const resizeDrag = useRef<{
    pointerId: number;
    startX: number;
    startWidth: number;
    splitWidth: number;
  } | null>(null);

  const record = target.type === "record" ? recordsById.get(target.recordId) : undefined;
  const request = target.type === "request" ? requestsById.get(target.requestId) : undefined;
  const turnMeta = target.type === "turn" ? turnsByKey.get(target.turnKey) : undefined;

  const tabs = useMemo(() => {
    if (record) return tabsForRecord(record);
    if (request) return REQUEST_TABS;
    return [{ id: "summary" as const, labelKey: "trace.tabSummary" as const }];
  }, [record, request]);

  const preferredTab = target.type === "turn" ? "summary" : target.preferredTab;
  const targetKey =
    target.type === "record"
      ? `r:${target.recordId}`
      : target.type === "request"
        ? `q:${target.requestId}`
        : `t:${target.turnKey}`;
  const tabIdsKey = tabs.map((tab) => tab.id).join("|");
  const lastSelectionRef = useRef<{
    targetKey: string;
    recordId: string | undefined;
    preferredTab: InspectorTabId | undefined;
  } | null>(null);
  const currentRecordId = target.type === "record" ? target.recordId : undefined;
  const currentEntryIdsKey = record ? record.entryIds.join("|") : "";

  useEffect(() => {
    const validTabIds = tabIdsKey.split("|").filter(Boolean) as InspectorTabId[];
    const fallback = validTabIds[0] ?? "summary";
    const prev = lastSelectionRef.current;
    const isIdentityRemap =
      Boolean(prev?.recordId) &&
      Boolean(currentRecordId) &&
      prev!.recordId !== currentRecordId &&
      currentEntryIdsKey.split("|").includes(prev!.recordId!);
    const selectionChanged =
      !prev ||
      (!isIdentityRemap && prev.targetKey !== targetKey) ||
      prev.preferredTab !== preferredTab;
    lastSelectionRef.current = { targetKey, recordId: currentRecordId, preferredTab };
    if (selectionChanged) {
      setActiveTab(preferredTab && validTabIds.includes(preferredTab) ? preferredTab : fallback);
    } else {
      // 实时刷新或流式活动合并改绑到同一最终记录时保留用户当前标签，仅当标签不可用才回退。
      setActiveTab((active) => (validTabIds.includes(active) ? active : fallback));
    }
  }, [targetKey, currentRecordId, currentEntryIdsKey, preferredTab, tabIdsKey]);

  if (!record && !request && !turnMeta) return null;

  const isDarkTheme =
    typeof document !== "undefined" && document.documentElement.classList.contains("dark");
  const durationText = (ms?: number) => formatTraceDuration(ms, locale, t("trace.unrecorded"));
  const statusText = (value?: string) => t(statusMessageKeys[value ?? ""] ?? "trace.unconfirmed");
  const kindBadgeLabel = (kind: LedgerRecordKind): string => {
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

  const parentAssistant = record?.assistantRecordId
    ? recordsById.get(record.assistantRecordId)
    : undefined;
  const linkedRequest = record?.requestId ? requestsById.get(record.requestId) : undefined;
  const childToolRecords = (record?.childToolRecordIds ?? [])
    .map((id) => recordsById.get(id))
    .filter((item): item is LedgerRecord => Boolean(item));
  const requestResultRecord = request?.resultRecordId
    ? recordsById.get(request.resultRecordId)
    : undefined;

  const copyPayload = () => {
    if (record) return record.rawText;
    if (request) return JSON.stringify(request.activity, null, 2);
    if (turnMeta) return copyTrace(turnMeta.node, title, turnMeta.turn.id, readErrors);
    return "";
  };

  const renderMarkdownContent = (content: string, thinking?: string, compact = false) => (
    <div className="trajectory-inspector-markdown" data-compact={compact || undefined}>
      {thinking && (
        <div className="trajectory-thinking-block">
          <Button
            size="xs"
            variant="ghost-subtle"
            type="button"
            aria-expanded={thinkingExpanded}
            onClick={() => setThinkingExpanded((prev) => !prev)}
          >
            {thinkingExpanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            <span>{t("trace.thinkingProcess")}</span>
          </Button>
          {thinkingExpanded && (
            <div className="trajectory-thinking-body">
              <MessageResponse theme={isDarkTheme ? "dark" : "light"}>{thinking}</MessageResponse>
            </div>
          )}
        </div>
      )}
      {content ? (
        <MessageResponse theme={isDarkTheme ? "dark" : "light"}>{content}</MessageResponse>
      ) : (
        !thinking && <p className="trajectory-inspector-empty">{t("trace.entryEmpty")}</p>
      )}
    </div>
  );

  return (
    <aside
      className="trajectory-inspector"
      aria-label={t("trace.inspectorAria")}
      style={width != null ? { width } : undefined}
    >
      <div
        className="trajectory-inspector-resize"
        role="separator"
        aria-label={t("trace.resizeInspector")}
        aria-orientation="vertical"
        tabIndex={0}
        onDoubleClick={() => onWidthChange(null)}
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          const details = event.currentTarget.parentElement;
          const split = details?.parentElement;
          if (!details || !split) return;
          resizeDrag.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startWidth: details.getBoundingClientRect().width,
            splitWidth: split.getBoundingClientRect().width,
          };
          event.currentTarget.setPointerCapture?.(event.pointerId);
          event.preventDefault();
        }}
        onPointerMove={(event) => {
          const drag = resizeDrag.current;
          if (!drag || drag.pointerId !== event.pointerId) return;
          onWidthChange(
            clampDetailsWidth(drag.startWidth + drag.startX - event.clientX, drag.splitWidth),
          );
        }}
        onPointerUp={(event) => {
          if (resizeDrag.current?.pointerId !== event.pointerId) return;
          resizeDrag.current = null;
          event.currentTarget.releasePointerCapture?.(event.pointerId);
        }}
        onPointerCancel={() => {
          resizeDrag.current = null;
        }}
        onKeyDown={(event) => {
          if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
          const details = event.currentTarget.parentElement;
          const split = details?.parentElement;
          if (!details || !split) return;
          const dir = event.key === "ArrowLeft" ? 1 : -1;
          onWidthChange(
            clampDetailsWidth(
              details.getBoundingClientRect().width + dir * DETAILS_RESIZE_STEP,
              split.getBoundingClientRect().width,
            ),
          );
          event.preventDefault();
        }}
      />

      <div className="trajectory-inspector-header">
        <div className="trajectory-inspector-title">
          {record && (
            <>
              <span className="trajectory-kind-tag" data-kind={record.kind}>
                {kindBadgeLabel(record.kind)}
              </span>
              <span className="trajectory-inspector-location">
                {t("trace.turn")} {record.turnNumber}
                {record.toolName ? ` · ${record.toolName}` : ` · ${record.label}`}
              </span>
            </>
          )}
          {request && (
            <>
              <span
                className="trajectory-request-dot-inline"
                data-error={request.status === "failed" || undefined}
              />
              <span className="trajectory-inspector-req-name">
                {t("trace.requestNumber")} #{request.number}
              </span>
              <span className="trajectory-inspector-location">
                {t("trace.turn")} {request.turnNumber}
              </span>
            </>
          )}
          {turnMeta && (
            <>
              <Badge size="sm" tone={traceStatusTone(turnMeta.status)}>
                {statusText(turnMeta.status)}
              </Badge>
              <span className="trajectory-inspector-location">
                {t("trace.turn")} {turnMeta.turnNumber} · {turnMeta.node.title || t("trace.main")}
              </span>
            </>
          )}
        </div>
        <div className="trajectory-inspector-header-actions">
          <CopyTextAction
            text={copyPayload}
            noun={turnMeta ? t("trace.copyTurn") : t("trace.copyEntry")}
            iconSize={13}
          />
          <TitleTooltip title={t("trace.closeInspector")}>
            <Button
              size="icon-xs"
              variant="ghost-subtle"
              type="button"
              aria-label={t("trace.closeInspector")}
              onClick={onClose}
            >
              <X size={13} />
            </Button>
          </TitleTooltip>
        </div>
      </div>

      {tabs.length > 1 && (
        <div className="trajectory-inspector-tabs">
          <Tabs value={activeTab} onValueChange={(value) => setActiveTab(value as InspectorTabId)}>
            <TabsList variant="line" aria-label={t("trace.inspectorTabsAria")}>
              {tabs.map((tab) => (
                <TabsTrigger key={tab.id} value={tab.id}>
                  {t(tab.labelKey)}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        </div>
      )}

      <div className="trajectory-inspector-body">
        {/* 1. Record inspector */}
        {record && activeTab === "summary" && (
          <div className="trajectory-inspector-stack">
            <dl className="trajectory-kv-list">
              <div>
                <dt>{t("trace.detailStatus")}</dt>
                <dd data-error={record.isError || undefined}>
                  {record.resolvedStatus === "unknown" && record.status === "running"
                    ? t("trace.unconfirmed")
                    : record.status
                      ? statusText(record.resolvedStatus ?? record.status)
                      : statusText(record.turn.status)}
                </dd>
              </div>
              {record.toolName && <MonoRow label={t("trace.detailTool")} value={record.toolName} />}
              {record.startedAtMs != null && tsRow(t("trace.timingStarted"), record.startedAtMs)}
              {record.completedAtMs != null &&
                tsRow(t("trace.timingCompleted"), record.completedAtMs)}
              {record.durationMs != null && (
                <MonoRow
                  label={t("trace.detailDuration")}
                  value={durationText(record.durationMs)}
                />
              )}
              {linkedRequest && (
                <div>
                  <dt>{t("trace.detailSource")}</dt>
                  <dd>
                    <Button
                      size="none"
                      variant="inline-link"
                      type="button"
                      onClick={() =>
                        onSelectTarget({ type: "request", requestId: linkedRequest.id })
                      }
                    >
                      <span className="trajectory-inspector-nav-link">
                        <span>
                          {t("trace.requestNumber")} #{linkedRequest.number}
                        </span>
                        <ChevronRight size={11} aria-hidden="true" />
                      </span>
                    </Button>
                  </dd>
                </div>
              )}
              {parentAssistant && (
                <div>
                  <dt>{t("trace.detailParent")}</dt>
                  <dd>
                    <Button
                      size="none"
                      variant="inline-link"
                      type="button"
                      onClick={() =>
                        onSelectTarget({ type: "record", recordId: parentAssistant.id })
                      }
                    >
                      <span className="trajectory-inspector-nav-link">
                        <span>{t("trace.kindAssistant")}</span>
                        <ChevronRight size={11} aria-hidden="true" />
                      </span>
                    </Button>
                  </dd>
                </div>
              )}
            </dl>

            {record.kind === "tool" || record.kind === "subtool" ? (
              <>
                {record.toolArgsRaw && (
                  <section className="trajectory-inspector-section">
                    <OverviewSectionHeader
                      label={t("trace.tabPayload")}
                      onOpen={() => setActiveTab("payload")}
                    />
                    <TrajectoryJsonTree
                      data={record.toolArgsData}
                      rawFallback={record.toolArgsRaw}
                      preview
                    />
                  </section>
                )}
                {(record.toolResultRaw || record.rawResultUri) && (
                  <section className="trajectory-inspector-section">
                    <OverviewSectionHeader
                      label={t("trace.tabResult")}
                      onOpen={() => setActiveTab("result")}
                    />
                    {record.toolResultRaw && (
                      <TrajectoryJsonTree
                        data={record.toolResultData}
                        rawFallback={record.toolResultRaw}
                        preview
                        isError={record.isError}
                      />
                    )}
                    {record.rawResultUri && (
                      <OriginalResultLoader
                        key={`${projectId}:${record.node.target?.executionId ?? ""}:${record.node.threadId}:${record.rawResultUri}`}
                        uri={record.rawResultUri}
                        node={record.node}
                        projectId={projectId}
                        action={action}
                      />
                    )}
                  </section>
                )}
              </>
            ) : (
              <section className="trajectory-inspector-section">
                <OverviewSectionHeader
                  label={t("trace.tabPreview")}
                  onOpen={() => setActiveTab("preview")}
                />
                {renderMarkdownContent(record.rawText, record.thinkingText, true)}
              </section>
            )}

            {childToolRecords.length > 0 && (
              <section className="trajectory-inspector-section">
                <OverviewSectionHeader label={t("trace.triggeredTools")} />
                <div className="trajectory-tool-jump-list">
                  {childToolRecords.map((toolRec) => (
                    <Button
                      key={toolRec.id}
                      size="auto"
                      variant="row"
                      align="start"
                      type="button"
                      onClick={() => onSelectTarget({ type: "record", recordId: toolRec.id })}
                    >
                      <span className="trajectory-tool-jump-item">
                        <Wrench size={12} aria-hidden="true" />
                        <span className="trajectory-tool-jump-name">{toolRec.toolName}</span>
                        {toolRec.toolArgsPreview && (
                          <span className="trajectory-tool-jump-args">
                            {toolRec.toolArgsPreview}
                          </span>
                        )}
                      </span>
                    </Button>
                  ))}
                </div>
              </section>
            )}

            {record.referencedExecutionIds.length > 0 && (
              <section className="trajectory-inspector-section">
                <OverviewSectionHeader label={t("trace.subagents")} />
                <div className="trajectory-tool-jump-list">
                  {record.referencedExecutionIds.map((refId) => (
                    <Button
                      key={refId}
                      size="xs"
                      variant="ghost-subtle"
                      type="button"
                      onClick={() => onJumpExecution(refId)}
                    >
                      {t("trace.reference")} {refId}
                    </Button>
                  ))}
                </div>
              </section>
            )}
          </div>
        )}

        {record && activeTab === "preview" && (
          <div className="trajectory-inspector-pad">
            {renderMarkdownContent(record.rawText, record.thinkingText, false)}
          </div>
        )}

        {record && activeTab === "raw" && (
          <div className="trajectory-inspector-pad">
            <HighlightedPre
              text={
                record.thinkingText && record.rawText && record.rawText !== record.thinkingText
                  ? `${record.thinkingText}\n\n${record.rawText}`
                  : record.rawText
              }
              query={query}
              emptyLabel={t("trace.entryEmpty")}
            />
          </div>
        )}

        {record && activeTab === "payload" && (
          <TrajectoryJsonTree
            data={record.toolArgsData}
            rawFallback={record.toolArgsRaw}
            copyNoun={t("trace.tabPayload")}
          />
        )}

        {record && activeTab === "result" && (
          <div className="trajectory-inspector-stack">
            <TrajectoryJsonTree
              data={record.toolResultData}
              rawFallback={record.toolResultRaw}
              isError={record.isError}
              copyNoun={t("trace.tabResult")}
            />
            {record.rawResultUri && (
              <OriginalResultLoader
                key={`${projectId}:${record.node.target?.executionId ?? ""}:${record.node.threadId}:${record.rawResultUri}`}
                uri={record.rawResultUri}
                node={record.node}
                projectId={projectId}
                action={action}
              />
            )}
          </div>
        )}

        {record && activeTab === "timing" && (
          <dl className="trajectory-kv-list">
            {tsRow(t("trace.timingStarted"), record.startedAtMs)}
            {record.kind === "assistant" &&
              record.firstContentAtMs != null &&
              tsRow(t("trace.firstContentAt"), record.firstContentAtMs)}
            {tsRow(t("trace.timingCompleted"), record.completedAtMs)}
            <MonoRow label={t("trace.detailDuration")} value={durationText(record.durationMs)} />
            {record.kind === "assistant" && (
              <>
                <MonoRow
                  label={t("trace.firstContent")}
                  value={
                    record.firstContentMs != null
                      ? durationText(record.firstContentMs)
                      : t("trace.unrecorded")
                  }
                />
                <MonoRow
                  label={t("trace.generated")}
                  value={
                    record.firstContentMs != null && record.durationMs != null
                      ? durationText(Math.max(0, record.durationMs - record.firstContentMs))
                      : t("trace.unrecorded")
                  }
                />
              </>
            )}
          </dl>
        )}

        {/* 2. Request boundary inspector */}
        {request && activeTab === "summary" && (
          <div className="trajectory-inspector-stack">
            <dl className="trajectory-kv-list">
              <div>
                <dt>{t("trace.detailStatus")}</dt>
                <dd data-error={request.status === "failed" || undefined}>
                  {statusText(request.status)}
                </dd>
              </div>
              {request.modelId && (
                <MonoRow label={t("trace.detailModel")} value={request.modelId} />
              )}
              <MonoRow label={t("trace.detailToolCalls")} value={request.toolCallCount} />
              {request.error && (
                <div>
                  <dt>{t("trace.errors")}</dt>
                  <dd data-error="true">{request.error}</dd>
                </div>
              )}
              {requestResultRecord && (
                <div>
                  <dt>{t("trace.tabResult")}</dt>
                  <dd>
                    <Button
                      size="none"
                      variant="inline-link"
                      type="button"
                      onClick={() =>
                        onSelectTarget({ type: "record", recordId: requestResultRecord.id })
                      }
                    >
                      <span className="trajectory-inspector-nav-link">
                        <span>{t("trace.kindAssistant")}</span>
                        <ChevronRight size={11} aria-hidden="true" />
                      </span>
                    </Button>
                  </dd>
                </div>
              )}
            </dl>
            <section className="trajectory-inspector-section">
              <OverviewSectionHeader
                label={t("trace.tabTiming")}
                onOpen={() => setActiveTab("timing")}
              />
              <dl className="trajectory-kv-list">
                {request.startedAtMs != null &&
                  tsRow(t("trace.timingStarted"), request.startedAtMs)}
                {request.firstContentAtMs != null &&
                  tsRow(t("trace.firstContentAt"), request.firstContentAtMs)}
                {request.completedAtMs != null &&
                  tsRow(t("trace.timingCompleted"), request.completedAtMs)}
                <MonoRow
                  label={t("trace.detailDuration")}
                  value={durationText(request.durationMs)}
                />
                <MonoRow
                  label={t("trace.firstContent")}
                  value={
                    request.firstContentMs != null
                      ? durationText(request.firstContentMs)
                      : t("trace.unrecorded")
                  }
                />
                <MonoRow
                  label={t("trace.generated")}
                  value={
                    request.generationMs != null
                      ? durationText(request.generationMs)
                      : t("trace.unrecorded")
                  }
                />
              </dl>
            </section>
          </div>
        )}

        {request && activeTab === "usage" && (
          <dl className="trajectory-kv-list">
            {request.usage ? (
              <>
                <MonoRow label={t("trace.usageInput")} value={request.usage.inputTokens ?? 0} />
                <MonoRow label={t("trace.usageOutput")} value={request.usage.outputTokens ?? 0} />
              </>
            ) : (
              <p className="trajectory-inspector-empty">{t("trace.usageMissing")}</p>
            )}
          </dl>
        )}

        {request && activeTab === "timing" && (
          <dl className="trajectory-kv-list">
            {tsRow(t("trace.timingStarted"), request.startedAtMs)}
            {request.firstContentAtMs != null &&
              tsRow(t("trace.firstContentAt"), request.firstContentAtMs)}
            {tsRow(t("trace.timingCompleted"), request.completedAtMs)}
            <MonoRow label={t("trace.detailDuration")} value={durationText(request.durationMs)} />
            <MonoRow
              label={t("trace.firstContent")}
              value={
                request.firstContentMs != null
                  ? durationText(request.firstContentMs)
                  : request.status === "completed" || request.status === "failed"
                    ? t("trace.noContent")
                    : t("trace.unrecorded")
              }
            />
            <MonoRow
              label={t("trace.generated")}
              value={
                request.generationMs != null
                  ? durationText(request.generationMs)
                  : t("trace.unrecorded")
              }
            />
          </dl>
        )}

        {/* 3. Turn overview inspector */}
        {turnMeta && (
          <div className="trajectory-inspector-stack">
            <dl className="trajectory-kv-list">
              <div>
                <dt>{t("trace.detailStatus")}</dt>
                <dd>{statusText(turnMeta.status)}</dd>
              </div>
              {turnMeta.modelId && (
                <MonoRow label={t("trace.detailModel")} value={turnMeta.modelId} />
              )}
              {turnMeta.queuedAtMs != null && tsRow(t("trace.timingQueued"), turnMeta.queuedAtMs)}
              {tsRow(t("trace.timingStarted"), turnMeta.startedAtMs)}
              {turnMeta.completedAtMs != null &&
                tsRow(t("trace.timingCompleted"), turnMeta.completedAtMs)}
              <MonoRow label={t("trace.queue")} value={durationText(turnMeta.queueDurationMs)} />
              <MonoRow label={t("trace.execution")} value={durationText(turnMeta.durationMs)} />
              <MonoRow label={t("trace.subagents")} value={turnMeta.subagentCount} />
              <MonoRow label={t("trace.retries")} value={turnMeta.retryCount} />
              <MonoRow
                label={t("trace.errors")}
                value={turnMeta.errorCount}
                error={turnMeta.errorCount > 0}
              />
              <MonoRow
                label={t("trace.tabUsage")}
                value={
                  turnMeta.usage
                    ? `IN ${turnMeta.usage.inputTokens} · OUT ${turnMeta.usage.outputTokens}`
                    : t("trace.usageMissing")
                }
              />
            </dl>
            {turnMeta.continuedFromTurnId && (
              <p className="trajectory-inspector-note">
                {t("trace.continued")} {turnMeta.continuedFromTurnId}
              </p>
            )}
            {turnMeta.settlementKeys.map((key) => (
              <p key={key} className="trajectory-inspector-note">
                {t(key)}
              </p>
            ))}
            {turnMeta.hasIncompleteTime && (
              <p className="trajectory-inspector-note">{t("trace.incompleteTime")}</p>
            )}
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
          </div>
        )}
      </div>
    </aside>
  );
}

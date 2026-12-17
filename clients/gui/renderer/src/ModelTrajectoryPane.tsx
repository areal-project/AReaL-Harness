import { Button, EmptyState } from "@areal/ui-web";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Action, Data } from "./services.js";
import type { TrajectoryEntry } from "./trajectory.js";
import {
  copyTrace,
  loadTraceTree,
  traceCoverage,
  type TraceNode,
} from "./trajectory-inspection.js";
import { formatTraceIsoTimestamp, traceNeedsPolling } from "./ModelTrajectoryHelpers.js";
import { useI18n, type MessageId } from "./i18n/IntlProvider.js";
import { errorText } from "./errors/errorCopy.js";
import {
  buildLedgerProjection,
  deriveTimelineModel,
  filterLedgerRecords,
  timelineFocusRecordIds,
  type TrajectoryTimelineMode,
  type TrajectoryTimeRange,
} from "./trajectory/ledger-model.js";
import { TrajectoryToolbar } from "./trajectory/TrajectoryToolbar.js";
import { TrajectoryTimeline } from "./trajectory/TrajectoryTimeline.js";
import { TrajectoryLedger } from "./trajectory/TrajectoryLedger.js";
import { TrajectoryInspector, type InspectorTarget } from "./trajectory/TrajectoryInspector.js";

const activityKeys: Record<string, MessageId> = {
  model: "trace.model",
  modelCapacityWait: "trace.modelCapacityWait",
  subagentWait: "trace.subagentWait",
  retryWait: "trace.retryWait",
  approvalWait: "trace.approvalWait",
  questionWait: "trace.questionWait",
  compaction: "trace.compaction",
};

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
  const { t } = useI18n();
  const [root, setRoot] = useState<TraceNode>();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [threshold, setThreshold] = useState("10");
  const [customThreshold, setCustomThreshold] = useState("10");
  const [sort, setSort] = useState<"chronological" | "duration">("chronological");
  const [filtersOpen, setFiltersOpen] = useState(false);

  const [actualDuration, setActualDuration] = useState(false);
  const [timelineRange, setTimelineRange] = useState<TrajectoryTimeRange | null>(null);
  const [collapsedTurns, setCollapsedTurns] = useState<ReadonlySet<string>>(() => new Set());
  const [collapsedAssistants, setCollapsedAssistants] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [openExecutions, setOpenExecutions] = useState<Record<string, boolean>>({});
  const [selectedTarget, setSelectedTarget] = useState<InspectorTarget | null>(null);
  const [inspectorWidth, setInspectorWidth] = useState<number | null>(null);

  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [now, setNow] = useState(Date.now());
  const [revision, setRevision] = useState(0);
  const [focusRevision, setFocusRevision] = useState(0);
  const [focusRecordId, setFocusRecordId] = useState<string | null>(null);
  const [pendingJumpExecutionId, setPendingJumpExecutionId] = useState<string | null>(null);

  const paneRef = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const previousRef = useRef<TraceNode | undefined>(undefined);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      setBusy(true);
      // 读取失败时停止后台轮询，交由用户手动刷新重试，避免持续报错时每 2 秒循环重试。
      let shouldPoll = false;
      try {
        const value = await loadTraceTree(
          action,
          projectId,
          thread.id,
          controller.signal,
          previousRef.current,
        );
        if (controller.signal.aborted) return;
        previousRef.current = value;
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
  }, [action, projectId, thread.id, revision, t]);

  // 失败后手动刷新时保留回退视图挂载，避免卸载账本并闪烁全屏加载态。
  const initialLoading = !root && busy && !error;
  const fallback = useMemo<TraceNode>(
    () => ({
      threadId: thread.id,
      title,
      turns: thread.turns ?? [],
      children: [],
      queue: thread.desktop?.queue,
      errors: [],
      readAtMs: now,
    }),
    [thread.id, thread.turns, thread.desktop?.queue, title, now],
  );
  // 首屏完整轨迹尚未返回前不拿对话观察窗口（已折叠工具、裁剪常规模型活动且可能只含尾部轮次）做投影，避免闪现错误行。
  const loadingTree = useMemo<TraceNode>(
    () => ({
      threadId: thread.id,
      title,
      turns: [],
      children: [],
      errors: [],
      readAtMs: now,
    }),
    [thread.id, title, now],
  );
  const tree = root ?? (initialLoading ? loadingTree : fallback);
  const copyTree = root ?? fallback;
  const livePolling = traceNeedsPolling(tree);

  useEffect(() => {
    if (!livePolling) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [livePolling]);

  const readErrors = useMemo(
    () => (error ? [error] : root ? [] : [t("trace.loading")]),
    [error, root, t],
  );
  const coverage = useMemo(
    () => [
      ...(root ? traceCoverage(root) : initialLoading ? [t("trace.loading")] : []),
      ...(error ? [error] : []),
    ],
    [root, initialLoading, error, t],
  );

  const activityLabel = useCallback(
    (entry: TrajectoryEntry) => {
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
    },
    [t],
  );

  const projection = useMemo(
    () =>
      buildLedgerProjection(tree, {
        now,
        hasRootError: Boolean(error),
        turnPrefix: t("trace.turn"),
        unrecordedLabel: t("trace.unrecorded"),
        toolCallOnlyLabel: t("trace.toolCallOnly"),
        activityLabel,
      }),
    [tree, now, error, t, activityLabel],
  );

  const thresholdMs =
    Math.max(0, Number(threshold === "custom" ? customThreshold : threshold) || 0) * 1000;
  const hasActiveFilter = Boolean(query.trim()) || filter !== "all" || sort !== "chronological";

  const filteredRecords = useMemo(
    () =>
      filterLedgerRecords(projection.allRecords, {
        query,
        statusFilter: filter,
        thresholdMs,
        sort,
      }),
    [projection.allRecords, query, filter, thresholdMs, sort],
  );

  const filteredIdSet = useMemo(
    () => (hasActiveFilter ? new Set(filteredRecords.map((record) => record.id)) : null),
    [hasActiveFilter, filteredRecords],
  );

  const timelineMode: TrajectoryTimelineMode = actualDuration ? "duration" : "sequence";
  const timelineModel = useMemo(
    () => deriveTimelineModel(projection.allRecords, timelineMode),
    [projection.allRecords, timelineMode],
  );
  const timelineFocusIds = useMemo(
    () => timelineFocusRecordIds(timelineModel, timelineRange),
    [timelineModel, timelineRange],
  );

  const effectiveSelectedTarget = useMemo<InspectorTarget | null>(() => {
    if (!selectedTarget) return null;
    if (selectedTarget.type === "record" && !projection.recordsById.has(selectedTarget.recordId)) {
      const remapped = projection.recordIdByEntryId.get(selectedTarget.recordId);
      if (remapped && projection.recordsById.has(remapped)) {
        return { ...selectedTarget, recordId: remapped };
      }
    }
    return selectedTarget;
  }, [selectedTarget, projection.recordsById, projection.recordIdByEntryId]);

  useEffect(() => {
    if (
      selectedTarget?.type === "record" &&
      effectiveSelectedTarget?.type === "record" &&
      effectiveSelectedTarget.recordId !== selectedTarget.recordId
    ) {
      setSelectedTarget(effectiveSelectedTarget);
    }
  }, [selectedTarget, effectiveSelectedTarget]);

  const selectedRecordId =
    effectiveSelectedTarget?.type === "record" ? effectiveSelectedTarget.recordId : null;
  const activeTurnKey = useMemo(() => {
    if (!effectiveSelectedTarget) return null;
    if (effectiveSelectedTarget.type === "turn") return effectiveSelectedTarget.turnKey;
    if (effectiveSelectedTarget.type === "record") {
      return projection.recordsById.get(effectiveSelectedTarget.recordId)?.turnKey ?? null;
    }
    return projection.requestsById.get(effectiveSelectedTarget.requestId)?.turnKey ?? null;
  }, [effectiveSelectedTarget, projection.recordsById, projection.requestsById]);

  const revealRecord = useCallback(
    (recordId: string, select: boolean) => {
      const record = projection.recordsById.get(recordId);
      if (!record) return;
      // 自动展开包含该记录的轮次、助手工具组与祖先子代理
      setCollapsedTurns((prev) => {
        if (!prev.has(record.turnKey)) return prev;
        const next = new Set(prev);
        next.delete(record.turnKey);
        return next;
      });
      if (record.assistantRecordId) {
        const assistantId = record.assistantRecordId;
        setCollapsedAssistants((prev) => {
          if (!prev.has(assistantId)) return prev;
          const next = new Set(prev);
          next.delete(assistantId);
          return next;
        });
      }
      const ancestors: Record<string, boolean> = {};
      const findAncestors = (node: TraceNode): boolean => {
        if (node.threadId === record.node.threadId) return true;
        for (const child of node.children) {
          if (child.nodes.some(findAncestors)) {
            ancestors[child.execution.executionId] = true;
            return true;
          }
        }
        return false;
      };
      findAncestors(tree);
      if (Object.keys(ancestors).length > 0) {
        setOpenExecutions((prev) => ({ ...prev, ...ancestors }));
      }
      if (select) {
        setSelectedTarget({ type: "record", recordId });
      }
      setFocusRecordId(recordId);
      setFocusRevision((v) => v + 1);
    },
    [projection.recordsById, tree],
  );

  useEffect(() => {
    if (!focusRecordId) return;
    const raf = requestAnimationFrame(() => {
      paneRef.current
        ?.querySelector(`[data-entry-id="${CSS.escape(focusRecordId)}"]`)
        ?.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(raf);
  }, [focusRecordId, focusRevision]);

  const allTurnsCollapsed =
    projection.collapsibleTurnKeys.length > 0 &&
    projection.collapsibleTurnKeys.every((key) => collapsedTurns.has(key));
  const allAssistantsCollapsed =
    projection.collapsibleAssistantIds.length > 0 &&
    projection.collapsibleAssistantIds.every((id) => collapsedAssistants.has(id));

  const toggleTurn = useCallback((turnKey: string) => {
    setCollapsedTurns((prev) => {
      const next = new Set(prev);
      if (next.has(turnKey)) next.delete(turnKey);
      else next.add(turnKey);
      return next;
    });
  }, []);

  const toggleAllTurns = useCallback(() => {
    setCollapsedTurns((prev) => {
      const next = new Set(prev);
      if (allTurnsCollapsed) {
        for (const key of projection.collapsibleTurnKeys) next.delete(key);
      } else {
        for (const key of projection.collapsibleTurnKeys) next.add(key);
      }
      return next;
    });
  }, [allTurnsCollapsed, projection.collapsibleTurnKeys]);

  const toggleAssistant = useCallback((recordId: string) => {
    setCollapsedAssistants((prev) => {
      const next = new Set(prev);
      if (next.has(recordId)) next.delete(recordId);
      else next.add(recordId);
      return next;
    });
  }, []);

  const toggleAllAssistants = useCallback(() => {
    setCollapsedAssistants((prev) => {
      const next = new Set(prev);
      if (allAssistantsCollapsed) {
        for (const id of projection.collapsibleAssistantIds) next.delete(id);
      } else {
        for (const id of projection.collapsibleAssistantIds) next.add(id);
      }
      return next;
    });
  }, [allAssistantsCollapsed, projection.collapsibleAssistantIds]);

  const toggleExecution = useCallback((executionId: string) => {
    setOpenExecutions((prev) => ({ ...prev, [executionId]: !prev[executionId] }));
  }, []);

  const jumpExecution = useCallback(
    (executionId: string) => {
      // 1. 若当前为耗时降序，切回时间序以挂载子代理块。
      if (sort === "duration") {
        setSort("chronological");
      }
      // 2. 收集通往该子代理的全部祖先执行与所属轮次/助手，确保目标块不会被折叠隐藏。
      const ancestorExecutions: Record<string, boolean> = { [executionId]: true };
      const ancestorTurnKeys = new Set<string>();
      const ancestorAssistantIds = new Set<string>();
      let targetHasVisibleRecords = filteredIdSet === null;
      const collectDescendantMatch = (node: TraceNode): boolean => {
        if (filteredIdSet === null) return true;
        if (
          projection.allRecords.some(
            (record) => record.node.threadId === node.threadId && filteredIdSet.has(record.id),
          )
        ) {
          return true;
        }
        return node.children.some((child) => child.nodes.some(collectDescendantMatch));
      };
      const locateExecution = (node: TraceNode): boolean => {
        for (const child of node.children) {
          const isMatch = child.execution.executionId === executionId;
          const nested = !isMatch && child.nodes.some(locateExecution);
          if (isMatch || nested) {
            ancestorExecutions[child.execution.executionId] = true;
            if (isMatch) {
              targetHasVisibleRecords = child.nodes.some(collectDescendantMatch);
            }
            const ownerRecord = projection.allRecords.find(
              (record) =>
                record.node.threadId === node.threadId &&
                record.createdChildren.some(
                  (c) => c.execution.executionId === child.execution.executionId,
                ),
            );
            if (ownerRecord) {
              ancestorTurnKeys.add(ownerRecord.turnKey);
              if (ownerRecord.assistantRecordId) {
                ancestorAssistantIds.add(ownerRecord.assistantRecordId);
              }
            } else if (typeof child.execution.owner?.turnId === "string") {
              ancestorTurnKeys.add(`${node.threadId}:${child.execution.owner.turnId}`);
            }
            return true;
          }
        }
        return false;
      };
      locateExecution(tree);

      // 3. 若当前筛选条件把目标子代理全部隐藏，先清空筛选，确保目标可挂载滚动。
      if (!targetHasVisibleRecords && (query || filter !== "all")) {
        setQuery("");
        setFilter("all");
      }
      if (ancestorTurnKeys.size > 0) {
        setCollapsedTurns((prev) => {
          const next = new Set(prev);
          for (const key of ancestorTurnKeys) next.delete(key);
          return next;
        });
      }
      if (ancestorAssistantIds.size > 0) {
        setCollapsedAssistants((prev) => {
          const next = new Set(prev);
          for (const id of ancestorAssistantIds) next.delete(id);
          return next;
        });
      }
      setOpenExecutions((prev) => ({ ...prev, ...ancestorExecutions }));
      setPendingJumpExecutionId(executionId);
    },
    [sort, filteredIdSet, projection.allRecords, tree, query, filter],
  );

  useEffect(() => {
    if (!pendingJumpExecutionId || sort === "duration") return;
    const targetId = pendingJumpExecutionId;
    const raf = requestAnimationFrame(() => {
      const target = paneRef.current?.querySelector(
        `[data-execution-id="${CSS.escape(targetId)}"]`,
      );
      if (target) {
        target.scrollIntoView({ block: "nearest" });
        setPendingJumpExecutionId(null);
      }
    });
    return () => cancelAnimationFrame(raf);
  }, [
    pendingJumpExecutionId,
    sort,
    query,
    filter,
    openExecutions,
    collapsedTurns,
    collapsedAssistants,
    projection,
  ]);

  const resetFilters = useCallback(() => {
    setQuery("");
    setFilter("all");
    setSort("chronological");
    setTimelineRange(null);
  }, []);

  const allCopy = useCallback(
    () => copyTrace(copyTree, title, undefined, readErrors),
    [copyTree, title, readErrors],
  );

  const filteredCopy = useCallback(
    () =>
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
          readAtIso: formatTraceIsoTimestamp(tree.readAtMs) ?? null,
          records: filteredRecords.map((record) => ({
            threadId: record.node.threadId,
            turnId: record.turn.id,
            turnStatus: record.turn.status,
            outcomeCode: record.turn.error?.outcome?.code,
            outcomeReason: record.turn.error?.outcome?.details?.reason,
            startedAtMs: record.startedAtMs ?? null,
            completedAtMs: record.completedAtMs ?? null,
            firstContentAtMs: record.firstContentAtMs ?? null,
            durationMs: record.durationMs ?? null,
            timestamp: formatTraceIsoTimestamp(record.startedAtMs) ?? null,
            firstContentAt: formatTraceIsoTimestamp(record.firstContentAtMs) ?? null,
            completedAt: formatTraceIsoTimestamp(record.completedAtMs) ?? null,
            path: record.path,
            entry: record.entry,
            ...(record.pairedResultEntry ? { resultEntry: record.pairedResultEntry } : {}),
            ...(record.sourceEntries && record.sourceEntries.length > 1
              ? { entries: record.sourceEntries }
              : {}),
          })),
        },
        null,
        2,
      ),
    [query, filter, thresholdMs, sort, coverage, tree.readAtMs, filteredRecords],
  );

  const showStatusBar =
    !initialLoading && (coverage.length > 0 || hasActiveFilter || timelineRange !== null);

  return (
    <section
      ref={paneRef}
      className="trajectory-pane"
      aria-label={t("trace.panel")}
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f") {
          event.preventDefault();
          event.stopPropagation();
          searchRef.current?.focus();
          return;
        }
        if (event.key === "Escape") {
          if (query || document.activeElement === searchRef.current) {
            event.preventDefault();
            event.stopPropagation();
            setQuery("");
            searchRef.current?.blur();
            return;
          }
          if (timelineRange !== null) {
            event.preventDefault();
            event.stopPropagation();
            setTimelineRange(null);
            return;
          }
          if (selectedTarget !== null) {
            event.preventDefault();
            event.stopPropagation();
            setSelectedTarget(null);
          }
        }
      }}
    >
      <TrajectoryToolbar
        actualDuration={actualDuration}
        onActualDurationChange={(next) => {
          setActualDuration(next);
          setTimelineRange(null);
        }}
        allTurnsCollapsed={allTurnsCollapsed}
        hasCollapsibleTurns={sort !== "duration" && projection.collapsibleTurnKeys.length > 0}
        onToggleAllTurns={toggleAllTurns}
        allAssistantsCollapsed={allAssistantsCollapsed}
        hasCollapsibleAssistants={
          sort !== "duration" && projection.collapsibleAssistantIds.length > 0
        }
        onToggleAllAssistants={toggleAllAssistants}
        filtersOpen={filtersOpen}
        onToggleFilters={() => setFiltersOpen((prev) => !prev)}
        hasActiveFilter={hasActiveFilter}
        query={query}
        onQueryChange={setQuery}
        searchRef={searchRef}
        filter={filter}
        onFilterChange={setFilter}
        threshold={threshold}
        onThresholdChange={setThreshold}
        customThreshold={customThreshold}
        onCustomThresholdChange={setCustomThreshold}
        sort={sort}
        onSortChange={setSort}
        onResetFilters={resetFilters}
        allCopy={allCopy}
        filteredCopy={filteredCopy}
        busy={busy}
        hasRoot={Boolean(root)}
        onRefresh={() => {
          void refresh().catch(() => {});
          setRevision((v) => v + 1);
        }}
        onClose={onClose}
      />

      <TrajectoryTimeline
        records={projection.allRecords}
        mode={timelineMode}
        range={timelineRange}
        selectedRecordId={selectedRecordId}
        searchMatchIds={filteredIdSet}
        loading={initialLoading}
        onRangeChange={setTimelineRange}
        onRecordSelect={(recordId) => revealRecord(recordId, true)}
        onRecordFocus={(recordId) => revealRecord(recordId, false)}
      />

      {showStatusBar && (
        <div
          className="trajectory-status-bar"
          role="status"
          data-tone={coverage.length > 0 && root ? "warning" : undefined}
        >
          <span className="trajectory-status-bar-text">
            {hasActiveFilter
              ? `${t("trace.matches")} ${filteredRecords.length}${coverage.length ? ` · ${t("trace.coverage")}` : ""}`
              : timelineRange !== null
                ? `${t("trace.rangeSelected")} · ${timelineFocusIds?.size ?? 0}`
                : coverage.join(" · ")}
          </span>
          <span className="trajectory-status-bar-actions">
            {timelineRange !== null && (
              <Button
                size="xs"
                variant="ghost-subtle"
                type="button"
                onClick={() => setTimelineRange(null)}
              >
                {t("trace.clearRange")}
              </Button>
            )}
            {hasActiveFilter && (
              <Button size="xs" variant="ghost-subtle" type="button" onClick={resetFilters}>
                {t("trace.clearFilters")}
              </Button>
            )}
          </span>
        </div>
      )}

      <div className="trajectory-split">
        <div className="trajectory-ledger-scroll trajectory-scroll">
          {initialLoading ? (
            <div className="trajectory-empty" role="status">
              <EmptyState size="compact" title={t("trace.loading")} />
            </div>
          ) : projection.allRecords.length === 0 && !tree.turns.length && !tree.children.length ? (
            <div className="trajectory-empty">
              <EmptyState
                size="compact"
                title={t("trace.empty")}
                description={t("trace.emptyDescription")}
              />
            </div>
          ) : hasActiveFilter && filteredRecords.length === 0 ? (
            <div className="trajectory-empty">
              <EmptyState
                size="compact"
                title={t("trace.noMatches")}
                description={t("trace.notice")}
                action={
                  <Button size="xs" variant="outline" type="button" onClick={resetFilters}>
                    {t("trace.clearFilters")}
                  </Button>
                }
              />
            </div>
          ) : (
            <TrajectoryLedger
              rootModel={projection.root}
              title={title}
              now={now}
              readErrors={readErrors}
              turnsByKey={projection.turnsByKey}
              collapsedTurns={collapsedTurns}
              collapsedAssistants={collapsedAssistants}
              openExecutions={openExecutions}
              expandedSubagentsDefault={hasActiveFilter}
              selectedTarget={effectiveSelectedTarget}
              activeTurnKey={activeTurnKey}
              timelineFocusIds={timelineFocusIds}
              visibleRecordIds={filteredIdSet}
              sortedRecords={sort === "duration" ? filteredRecords : null}
              onSelectTarget={(nextTarget) => {
                setSelectedTarget(nextTarget);
                if (nextTarget.type === "record") {
                  setFocusRecordId(nextTarget.recordId);
                }
              }}
              onToggleTurn={toggleTurn}
              onToggleAssistant={toggleAssistant}
              onToggleExecution={toggleExecution}
              onClearTimelineSelection={() => setTimelineRange(null)}
            />
          )}
        </div>

        {effectiveSelectedTarget && (
          <TrajectoryInspector
            target={effectiveSelectedTarget}
            title={title}
            projectId={projectId}
            action={action}
            query={query}
            readErrors={readErrors}
            recordsById={projection.recordsById}
            requestsById={projection.requestsById}
            turnsByKey={projection.turnsByKey}
            width={inspectorWidth}
            onWidthChange={setInspectorWidth}
            onSelectTarget={(nextTarget) => {
              if (nextTarget.type === "record") {
                revealRecord(nextTarget.recordId, true);
              } else {
                setSelectedTarget(nextTarget);
              }
            }}
            onJumpExecution={jumpExecution}
            onClose={() => setSelectedTarget(null)}
          />
        )}
      </div>
    </section>
  );
}

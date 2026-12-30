import { cleanup, computed, signal } from "nsh";
import type { InputRef } from "nsh-longbridge";
import {
  buildLedgerProjection,
  deriveTimelineModel,
  filterLedgerRecords,
  timelineFocusRecordIds,
  loadTraceTree,
  traceNeedsPolling,
  traceCoverage,
  copyTrace,
  formatTraceDuration,
  formatTraceIsoTimestamp,
  type TraceNode,
  type TraceData as Data,
  type LedgerRecord,
  type TrajectoryTimeRange,
  type TrajectoryTimelineMode,
} from "../../../client-ts/src/index.ts";
import type { ShellHostAdapter } from "../chat/types";
import { traceText as t, uiLocale, statusText, type TraceMessage } from "../../shared/i18n";

const liveStopMessages = {
  stop_requested: "interruption.stop",
  managed_stop_requested: "interruption.managed",
  goal_pause_requested: "interruption.goal",
  server_drain_requested: "interruption.drain",
  task_worker_stop_requested: "interruption.worker",
  side_close_requested: "interruption.side",
  scheduled_approval_expired: "interruption.approval",
  parent_cancellation_observed: "interruption.parent",
  stop_persistence_failed: "interruption.persist",
  core_shutdown_observed: "interruption.shutdown",
  cancellation_origin_unknown: "interruption.other",
} as const satisfies Record<string, TraceMessage>;

const unresolvedOutcomes = new Map<string, TraceMessage>([
  ["unknown_process_outcome", "interruption.processUnknown"],
  ["unknown_tool_outcome", "interruption.toolUnknown"],
  ["unknown_hook_outcome", "interruption.hookUnknown"],
]);

/** 恢复标记只说明历史边界，不能盖过失败回执，也不能据此判断是谁按了停止。 */
export function turnSettlementMessage(turn: Data): TraceMessage | undefined {
  const outcome = turn.error?.outcome;
  const reason = outcome?.details?.reason;
  if (
    turn.status === "failed" &&
    outcome?.code === "HARNESS_INTERNAL_ERROR" &&
    outcome.class === "infrastructure" &&
    ["core", "core_recovery"].includes(outcome.source)
  ) {
    return unresolvedOutcomes.get(reason);
  }
  if (turn.status !== "interrupted") return undefined;
  if (outcome) {
    if (outcome.code === "HARNESS_INTERRUPTED" && outcome.class === "interrupted") {
      if (outcome.source === "core_recovery" && reason === "unfinished_turn_on_recovery")
        return "interruption.coreRecovery";
      if (
        outcome.source === "core" &&
        typeof reason === "string" &&
        Object.hasOwn(liveStopMessages, reason)
      )
        return liveStopMessages[reason as keyof typeof liveStopMessages];
    }
    return "interruption.other";
  }
  if (turn.interruption === "userPause") return "interruption.userPause";
  if (turn.interruption === "coreRecovery") return "interruption.coreRecovery";
  return "interruption.other";
}

const unconfirmedCleanupReasons = new Set([
  "managed_process_cleanup_unconfirmed",
  "workgroup_cleanup_unconfirmed",
  "runtime_scope_cleanup_unconfirmed",
  "child_cleanup_unconfirmed",
]);

export function additionalSettlementMessages(turn: Data): TraceMessage[] {
  if (turn.status !== "failed") return [];
  const primary = turnSettlementMessage(turn);
  const notices = new Set<TraceMessage>();
  for (const reason of Array.isArray(turn.error?.outcome?.details?.settlementIssues)
    ? turn.error.outcome.details.settlementIssues
    : []) {
    const notice =
      unresolvedOutcomes.get(reason) ??
      (unconfirmedCleanupReasons.has(reason) ? "interruption.cleanup" : undefined);
    if (notice && notice !== primary) notices.add(notice);
  }
  return [...notices];
}

export function duration(ms?: number) {
  // Some QuickJS builds format Intl seconds in the system locale even for zh-CN.
  if (uiLocale() === "zh-CN" && ms != null && ms >= 0 && ms < 60000)
    return Number((ms / 1000).toFixed(ms < 10000 ? 1 : 0)) + " 秒";
  return formatTraceDuration(ms, uiLocale(), t("unrecorded"));
}
export const status = (value?: string) => {
  const keys: Record<string, TraceMessage> = {
    running: "running",
    inProgress: "running",
    completed: "completed",
    succeeded: "completed",
    failed: "statusFailed",
    cancelled: "cancelled",
    interrupted: "interrupted",
    unknown: "unknown",
  };
  return t(keys[value ?? ""] ?? "unconfirmed");
};
export const errorMessage = (cause: unknown) =>
  statusText(cause instanceof Error ? cause.message : String(cause));
export const turnError = (turn: Data) =>
  [
    turn.error?.message ??
      (typeof turn.error === "string" ? turn.error : turn.error?.outcome?.code),
    turn.error?.detail,
  ]
    .filter(Boolean)
    .join("\n");
export type Selection = { type: "record" | "turn" | "request"; id: string };
export type WorkspaceProps = {
  projectId: string;
  threadId: string;
  host: ShellHostAdapter;
  onClose: () => void;
  sidebarHidden?: boolean;
  onExpandSidebar?: () => void;
};
export type Trajectory = ReturnType<typeof trajectoryController>;
export function trajectoryController(props: WorkspaceProps) {
  const { projectId, threadId, host } = props;
  const root = signal<TraceNode | undefined>(undefined),
    busy = signal(true),
    error = signal("");
  const now = signal(Date.now());
  const cancelled = { aborted: false };
  let poll: ReturnType<typeof setTimeout> | undefined,
    tick: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    clearTimeout(poll);
    clearInterval(tick);
    tick = undefined;
  };
  async function refresh() {
    clearTimeout(poll);
    busy.set(true);
    try {
      const value = await loadTraceTree(
        (p) => {
          if (p.operation === "executions" && host.readExecutions) return host.readExecutions(p);
          if (p.operation === "executionTrace" && host.readExecutionTrace)
            return host.readExecutionTrace(p);
          throw Error(t("unavailable"));
        },
        projectId,
        threadId,
        cancelled,
        root(),
      );
      if (cancelled.aborted) return;
      now.set(Date.now());
      root.set(value);
      error.set("");
      if (traceNeedsPolling(value)) {
        poll = setTimeout(refresh, 2000);
        tick ??= setInterval(() => now.set(Date.now()), 1000);
      } else stop();
    } catch (cause) {
      stop();
      if (!cancelled.aborted) error.set(errorMessage(cause));
    } finally {
      if (!cancelled.aborted) busy.set(false);
    }
  }
  cleanup(() => {
    cancelled.aborted = true;
    stop();
  });
  const tree = computed<TraceNode>(
    () => root() ?? { threadId, title: threadId, turns: [], children: [], errors: [], readAtMs: 0 },
  );
  const loading = () => !root() && busy() && !error();
  const coverage = computed(() => [...traceCoverage(tree()), ...(error() ? [error()] : [])]);
  const projection = computed(() =>
    buildLedgerProjection(tree(), {
      now: now(),
      hasRootError: !!error(),
      turnPrefix: t("turn"),
      unrecordedLabel: t("unrecorded"),
      toolCallOnlyLabel: t("toolCallOnly"),
      resolveSettlementKeys: (turn) => {
        const primary = turnSettlementMessage(turn);
        return [...(primary ? [primary] : []), ...additionalSettlementMessages(turn)].map(t);
      },
      activityLabel: (entry) => {
        if (!entry.activity) return entry.label;
        if (entry.activity.kind === "model")
          return (
            t(
              entry.status === "running"
                ? entry.firstContentMs == null
                  ? "modelWait"
                  : "generation"
                : "model",
            ) +
            " · " +
            entry.label
          );
        const keys: TraceMessage[] = [
          "modelCapacityWait",
          "subagentWait",
          "retryWait",
          "approvalWait",
          "questionWait",
          "compaction",
        ];
        return t(keys.find((key) => key === entry.activity?.kind) ?? "current");
      },
    }),
  );
  const query = signal(""),
    filter = signal("all"),
    threshold = signal("10"),
    custom = signal("10"),
    sort = signal<"duration" | "chronological">("chronological");
  const range = signal<TrajectoryTimeRange | null>(null),
    mode = signal<TrajectoryTimelineMode>("sequence");
  const timeline = computed(() => deriveTimelineModel(projection().allRecords, mode()));
  const focusIds = computed(() => timelineFocusRecordIds(timeline(), range()));
  const thresholdMs = () =>
    Math.max(0, Number(threshold() === "custom" ? custom() : threshold()) || 0) * 1000;
  const filtered = computed(() =>
    filterLedgerRecords(projection().allRecords, {
      query: query(),
      statusFilter: filter(),
      thresholdMs: thresholdMs(),
      sort: sort(),
    }),
  );
  const filtering = () => Boolean(query().trim()) || filter() !== "all" || sort() === "duration";
  const matches = computed(() => (filtering() ? new Set(filtered().map((r) => r.id)) : null));
  function reset() {
    query.set("");
    filter.set("all");
    sort.set("chronological");
    range.set(null);
  }
  const collapsedTurns = signal(new Set<string>()),
    collapsedCalls = signal(new Set<string>()),
    openAgents = signal(new Map<string, boolean>());
  const selection = signal<Selection | null>(null);
  const selected = computed(() => {
    const item = selection();
    if (item?.type !== "record" || projection().recordsById.has(item.id)) return item;
    const id = projection().recordIdByEntryId.get(item.id);
    return id ? { ...item, id } : null;
  });
  const focus = signal<{ key: string } | null>(null);
  function reveal(id: string, select = true, agent = false) {
    const record = projection().recordsById.get(id);
    if (!agent && !record) return;
    if (agent) sort.set("chronological");
    const visible = matches();
    let keepFilter = !visible || (!agent && visible.has(id));
    const hasMatch = (node: TraceNode): boolean =>
      projection().allRecords.some((r) => r.node === node && visible?.has(r.id)) ||
      node.children.some((child) => child.nodes.some(hasMatch));
    const turns = new Set(collapsedTurns()),
      calls = new Set(collapsedCalls()),
      agents = new Map(openAgents());
    const show = (r?: LedgerRecord) => {
      if (r) {
        turns.delete(r.turnKey);
        if (r.assistantRecordId) calls.delete(r.assistantRecordId);
      }
    };
    show(record);
    const visit = (node: TraceNode): boolean => {
      if (node === record?.node) return true;
      for (const child of node.children) {
        const key = child.execution.executionId;
        if ((agent && key === id) || child.nodes.some(visit)) {
          if (agent && key === id && visible) keepFilter = child.nodes.some(hasMatch);
          agents.set(key, true);
          show(
            projection().allRecords.find(
              (r) => r.node === node && r.createdChildren.includes(child),
            ),
          );
          turns.delete(node.threadId + ":" + child.execution.owner?.turnId);
          return true;
        }
      }
      return false;
    };
    visit(tree());
    if (!keepFilter) {
      filter.set("all");
      query.set("");
    }
    collapsedTurns.set(turns);
    collapsedCalls.set(calls);
    openAgents.set(agents);
    if (select && !agent) selection.set({ type: "record", id });
    focus.set({ key: (agent ? "agent:" : "record:") + id });
  }
  const copyAll = () => copyTrace(tree(), tree().title, undefined, error() ? [error()] : []);
  function copyFiltered() {
    const filteredRecords = filtered();
    return JSON.stringify(
      {
        format: "areal-harness-trajectory-v1",
        scope: "filtered",
        query: query(),
        filter: filter(),
        thresholdMs: thresholdMs(),
        sort: sort(),
        coverage: coverage(),
        readAtMs: tree().readAtMs,
        readAtIso: formatTraceIsoTimestamp(tree().readAtMs) ?? null,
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
    );
  }
  const search = { ref: undefined as InputRef | undefined, focused: false };
  function escape() {
    if (query() || search.focused) {
      query.set("");
      search.ref?.blur();
    } else if (range()) range.set(null);
    else selection.set(null);
  }
  void refresh();
  return {
    projectId,
    host,
    now,
    root,
    busy,
    error,
    tree,
    loading,
    refresh,
    coverage,
    projection,
    query,
    filter,
    threshold,
    custom,
    sort,
    range,
    mode,
    timeline,
    focusIds,
    filtered,
    filtering,
    matches,
    reset,
    collapsedTurns,
    collapsedCalls,
    openAgents,
    selection,
    selected,
    reveal,
    focus,
    copyAll,
    copyFiltered,
    search,
    escape,
  };
}

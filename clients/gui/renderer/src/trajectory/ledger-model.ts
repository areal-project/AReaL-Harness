import type { Data } from "../services.js";
import { trajectoryEntries, type TrajectoryEntry } from "../trajectory.js";
import {
  activityDuration,
  traceCreationTurn,
  traceDuration,
  traceReferences,
  type TraceNode,
} from "../trajectory-inspection.js";
import { formatTraceExactTime, isQuietTraceEntry } from "../ModelTrajectoryHelpers.js";
import {
  additionalSettlementMessages,
  turnSettlementMessage,
} from "../conversationPresentation.js";
import type { MessageId } from "../i18n/IntlProvider.js";

export type LedgerRecordKind = "system" | "user" | "context" | "assistant" | "tool" | "subtool";

export type TrajectoryTimelineMode = "sequence" | "duration";

export type TrajectoryTimeRange = {
  start: number;
  end: number;
};

export type LedgerRequestBoundary = {
  id: string;
  number: number;
  purpose: "model" | "compaction";
  node: TraceNode;
  turn: Data;
  turnKey: string;
  turnNumber: number;
  label: string;
  status?: string;
  startedAtMs?: number;
  completedAtMs?: number;
  durationMs?: number;
  firstContentMs?: number;
  firstContentAtMs?: number;
  generationMs?: number;
  error?: string;
  retryCount: number;
  retryDelayMs?: number;
  modelId?: string;
  usage?: Data;
  toolCallCount: number;
  resultRecordId?: string;
  activity: Data;
};

export type LedgerTurnMeta = {
  key: string;
  node: TraceNode;
  turn: Data;
  turnNumber: number;
  status: string;
  queuedAtMs?: number;
  startedAtMs?: number;
  completedAtMs?: number;
  queueDurationMs?: number;
  durationMs?: number;
  subagentCount: number;
  retryCount: number;
  errorCount: number;
  modelId?: string;
  usage?: Data;
  settlementKeys: MessageId[];
  hasIncompleteTime: boolean;
  stepCount: number;
  toolCallCount: number;
  continuedFromTurnId?: string;
};

export type LedgerRecord = {
  id: string;
  index: number;
  kind: LedgerRecordKind;
  node: TraceNode;
  turn: Data;
  turnKey: string;
  turnNumber: number;
  depth: number;
  executionId?: string;
  turnStart: boolean;
  turnEnd: boolean;
  label: string;
  displayText: string;
  toolName?: string;
  toolArgsPreview?: string;
  toolArgsRaw?: string;
  toolArgsData?: unknown;
  toolResultPreview?: string;
  toolResultRaw?: string;
  toolResultData?: unknown;
  toolCallOnly?: boolean;
  rawResultUri?: string;
  thinkingText?: string;
  rawText: string;
  searchText: string;
  status?: string;
  resolvedStatus?: string;
  isError: boolean;
  isRunning: boolean;
  isQuiet: boolean;
  startedAtMs?: number;
  completedAtMs?: number;
  durationMs?: number;
  firstContentMs?: number;
  firstContentAtMs?: number;
  callId?: string;
  assistantRecordId?: string;
  childToolRecordIds: string[];
  requestBoundary?: LedgerRequestBoundary;
  requestId?: string;
  createdChildren: TraceNode["children"];
  referencedExecutionIds: string[];
  entryIds: string[];
  entry: TrajectoryEntry;
  pairedResultEntry?: TrajectoryEntry;
  sourceEntries?: TrajectoryEntry[];
  path: string;
};

export type LedgerSubagentAttachment = {
  execution: Data;
  parentNode: TraceNode;
  parentTurnId?: string;
  requestId?: string;
  startedAtMs?: number;
  completedAtMs?: number;
  spanMs?: number;
  error?: string;
  nodes: LedgerNodeModel[];
};

export type LedgerNodeModel = {
  node: TraceNode;
  depth: number;
  executionId?: string;
  turns: LedgerTurnMeta[];
  records: LedgerRecord[];
  unattachedChildren: LedgerSubagentAttachment[];
  childrenById: Map<string, LedgerSubagentAttachment>;
};

export type LedgerProjection = {
  root: LedgerNodeModel;
  allRecords: LedgerRecord[];
  recordsById: Map<string, LedgerRecord>;
  recordIdByEntryId: Map<string, string>;
  requestsById: Map<string, LedgerRequestBoundary>;
  turnsByKey: Map<string, LedgerTurnMeta>;
  collapsibleTurnKeys: string[];
  collapsibleAssistantIds: string[];
};

export type TimelineSpan = {
  start: number;
  end: number;
  index: number;
  recordId: string;
  kind: LedgerRecordKind;
  lane: 0 | 1 | 2;
  isError: boolean;
  isRunning: boolean;
  ttftFraction: number | null;
};

export type TimelineTurnBoundary = {
  turnKey: string;
  turnNumber: number;
  time: number;
};

export type TimelineModel = {
  start: number;
  end: number;
  spans: TimelineSpan[];
  turnBoundaries: TimelineTurnBoundary[];
};

export type LedgerDisplayRow =
  | {
      type: "record";
      key: string;
      record: LedgerRecord;
      turnMeta: LedgerTurnMeta;
      turnStart: boolean;
      turnEnd: boolean;
    }
  | {
      type: "collapsed-summary";
      key: string;
      kind: "turn" | "assistant";
      targetKey: string;
      turnKey: string;
      turnNumber: number;
      summary: string;
      turnEnd: boolean;
      depth: number;
    };

export type TrajectoryFilterState = {
  query: string;
  statusFilter: string;
  thresholdMs: number;
  sort: "chronological" | "duration";
};

const isExceptionStatus = (status?: string) => status === "failed" || status === "unknown";

function compactSingleLine(text: string, maxLength = 240): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength)}…` : normalized;
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function compactJsonPreview(value: unknown, maxLength = 160): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return compactSingleLine(value, maxLength);
  try {
    const serialized = JSON.stringify(value);
    if (!serialized || serialized === "{}" || serialized === "[]") return "";
    return serialized.length > maxLength ? `${serialized.slice(0, maxLength)}…` : serialized;
  } catch {
    return "";
  }
}

function extractToolResultSummary(
  resultEntry: TrajectoryEntry | undefined,
  parsedResult: Data | undefined,
): { preview: string; isError: boolean; rawData: unknown } {
  if (!resultEntry) {
    return { preview: "", isError: false, rawData: undefined };
  }
  const data = parsedResult ?? safeJsonParse(resultEntry.text);
  const record = (data && typeof data === "object" ? (data as Data) : undefined) ?? undefined;
  const isError =
    record?.success === false ||
    record?.status === "failed" ||
    record?.execution?.outcome === "failed";
  const items = Array.isArray(record?.contentItems) ? record.contentItems : [];
  for (const item of items) {
    if (typeof item?.text === "string" && item.text.trim()) {
      const cleaned = compactSingleLine(item.text, 220);
      if (cleaned) return { preview: cleaned, isError, rawData: data };
    }
  }
  if (typeof record?.execution?.error === "string" && record.execution.error.trim()) {
    return {
      preview: compactSingleLine(record.execution.error, 220),
      isError: true,
      rawData: data,
    };
  }
  const fallback = compactSingleLine(resultEntry.text, 220);
  return { preview: fallback, isError, rawData: data };
}

function stripToolLabelPrefix(label: string): string {
  return label.replace(/^(?:工具调用|工具结果)\s*·\s*/, "").trim() || label;
}

export function laneForKind(kind: LedgerRecordKind): 0 | 1 | 2 {
  if (kind === "tool" || kind === "subtool") return 2;
  if (kind === "assistant") return 1;
  return 0;
}

export function buildLedgerProjection(
  root: TraceNode,
  options: {
    now: number;
    hasRootError: boolean;
    turnPrefix: string;
    unrecordedLabel: string;
    toolCallOnlyLabel: string;
    activityLabel: (entry: TrajectoryEntry) => string;
  },
): LedgerProjection {
  const allRecords: LedgerRecord[] = [];
  const recordsById = new Map<string, LedgerRecord>();
  const recordIdByEntryId = new Map<string, string>();
  const requestsById = new Map<string, LedgerRequestBoundary>();
  const turnsByKey = new Map<string, LedgerTurnMeta>();
  const collapsibleTurnKeys: string[] = [];
  const collapsibleAssistantIds: string[] = [];
  let nextIndex = 0;
  let nextRequestNumber = 1;

  const getDuration = (entry: TrajectoryEntry, turn: Data, node: TraceNode) =>
    activityDuration(
      options.hasRootError || node.errors.length ? { ...entry, status: "unknown" } : entry,
      turn,
      options.now,
    );

  const projectNode = (
    node: TraceNode,
    depth: number,
    ancestors: string[],
    executionId?: string,
  ): LedgerNodeModel => {
    const turns: LedgerTurnMeta[] = [];
    const nodeRecords: LedgerRecord[] = [];
    const childrenById = new Map<string, LedgerSubagentAttachment>();

    const buildSubagentAttachment = (
      child: TraceNode["children"][number],
      parentTurnId?: string,
    ): LedgerSubagentAttachment => {
      const childTurns = child.nodes.flatMap((n) => n.turns);
      const spanMs =
        child.execution.durationMs ??
        (child.execution.elapsedMs != null
          ? child.execution.elapsedMs +
            (child.execution.settled || child.error ? 0 : Math.max(0, options.now - node.readAtMs))
          : childTurns.length === 1 && !child.nodes.some((v) => v.errors.length)
            ? traceDuration(childTurns[0], options.now)
            : undefined);
      const childAncestors = [
        ...ancestors,
        node.title || node.threadId,
        `${options.turnPrefix} ${parentTurnId ?? options.unrecordedLabel}`,
        child.execution.title || child.execution.executionId,
      ];
      const childStartedAtMs =
        typeof child.execution.startedAtMs === "number"
          ? child.execution.startedAtMs
          : childTurns.length > 0 && typeof childTurns[0]?.trace?.startedAtMs === "number"
            ? childTurns[0].trace.startedAtMs
            : undefined;
      const childCompletedAtMs =
        typeof child.execution.completedAtMs === "number"
          ? child.execution.completedAtMs
          : childTurns.length === 1 && typeof childTurns[0]?.trace?.completedAtMs === "number"
            ? childTurns[0].trace.completedAtMs
            : undefined;
      const attachment: LedgerSubagentAttachment = {
        execution: child.execution,
        parentNode: node,
        parentTurnId,
        requestId: child.execution.requestId,
        startedAtMs: childStartedAtMs,
        completedAtMs: childCompletedAtMs,
        spanMs: Number.isFinite(spanMs) ? spanMs : undefined,
        error: child.error,
        nodes: child.nodes.map((childNode) =>
          projectNode(childNode, depth + 1, childAncestors, child.execution.executionId),
        ),
      };
      childrenById.set(child.execution.executionId, attachment);
      return attachment;
    };

    const projectedChildIds = new Set<string>();
    const ensureSubagentProjected = (
      child: TraceNode["children"][number],
      parentTurnId?: string,
    ): LedgerSubagentAttachment => {
      const existing = childrenById.get(child.execution.executionId);
      if (existing) return existing;
      projectedChildIds.add(child.execution.executionId);
      return buildSubagentAttachment(child, parentTurnId);
    };
    const childCreationTurnById = new Map<string, string | undefined>();
    for (const child of node.children) {
      childCreationTurnById.set(
        child.execution.executionId,
        traceCreationTurn(node, child.execution),
      );
    }

    const unattachedChildren: LedgerSubagentAttachment[] = [];

    node.turns.forEach((turn, turnOffset) => {
      const turnNumber = turnOffset + 1;
      const tKey = `${node.threadId}:${turn.id}`;
      const entries = trajectoryEntries(turn);
      const turnChildren = node.children.filter(
        (child) => childCreationTurnById.get(child.execution.executionId) === turn.id,
      );
      const settlement = turnSettlementMessage(turn);
      const settlementKeys: MessageId[] = [
        ...(settlement ? [settlement] : []),
        ...additionalSettlementMessages(turn),
      ];
      const retryCount = (turn.trace?.activities ?? []).filter(
        (a: Data) => a.kind === "retryWait",
      ).length;
      const errorCount =
        entries.filter((e) => isExceptionStatus(e.status)).length +
        (turn.status === "failed" ? 1 : 0);
      const resolvedTurnStatus =
        options.hasRootError || node.errors.length ? "unknown" : (turn.status ?? "unknown");
      const turnDuration = traceDuration(
        options.hasRootError || node.errors.length ? { ...turn, status: "unknown" } : turn,
        options.now,
      );
      const pathBase = [
        ...ancestors,
        node.title || node.threadId,
        `${options.turnPrefix} ${turn.id}`,
      ].join(" → ");

      const turnRecords: LedgerRecord[] = [];
      const turnModelBoundaries: LedgerRequestBoundary[] = [];
      let pendingModelBoundary: LedgerRequestBoundary | undefined;
      let pendingModelEntry: TrajectoryEntry | undefined;
      let pendingReasoningChunks: string[] = [];
      let pendingReasoningEntries: TrajectoryEntry[] = [];
      let pendingEmptyAssistantEntries: TrajectoryEntry[] = [];
      let lastAssistantRecord: LedgerRecord | undefined;
      let turnStepCount = 0;
      let turnToolCallCount = 0;

      const pushRecord = (record: Omit<LedgerRecord, "index">) => {
        const timeNeedle = [
          formatTraceExactTime(record.startedAtMs),
          formatTraceExactTime(record.completedAtMs),
        ]
          .filter(Boolean)
          .join(" ")
          .toLocaleLowerCase();
        const searchText = timeNeedle ? `${record.searchText} ${timeNeedle}` : record.searchText;
        const created: LedgerRecord = { ...record, searchText, index: nextIndex++ };
        turnRecords.push(created);
        nodeRecords.push(created);
        allRecords.push(created);
        recordsById.set(created.id, created);
        for (const entryId of created.entryIds) {
          recordIdByEntryId.set(entryId, created.id);
        }
        return created;
      };

      const flushPendingModelOnly = () => {
        if (!pendingModelBoundary || !pendingModelEntry) return;
        const modelEntry = pendingModelEntry;
        const boundary = pendingModelBoundary;
        const thinkingText = pendingReasoningChunks.length
          ? pendingReasoningChunks.join("\n\n")
          : undefined;
        const entryIds = [
          `${node.threadId}:${turn.id}:${modelEntry.id}`,
          ...pendingEmptyAssistantEntries.map((a) => `${node.threadId}:${turn.id}:${a.id}`),
          ...pendingReasoningEntries.map((r) => `${node.threadId}:${turn.id}:${r.id}`),
        ];
        const ms = getDuration(modelEntry, turn, node);
        const resolvedStatus =
          turn.status !== "inProgress" && modelEntry.status === "running"
            ? "unknown"
            : modelEntry.status;
        const isError = isExceptionStatus(resolvedStatus);
        const isRunning = turn.status === "inProgress" && modelEntry.status === "running";
        const modelLabel = options.activityLabel(modelEntry);
        const display =
          typeof modelEntry.activity?.error === "string" && modelEntry.activity.error.trim()
            ? compactSingleLine(modelEntry.activity.error, 200)
            : thinkingText
              ? compactSingleLine(thinkingText, 200)
              : modelLabel;
        const created = pushRecord({
          id: `${node.threadId}:${turn.id}:${modelEntry.id}`,
          kind: "assistant",
          node,
          turn,
          turnKey: tKey,
          turnNumber,
          depth,
          executionId,
          turnStart: false,
          turnEnd: false,
          label: modelLabel,
          displayText: display,
          thinkingText,
          rawText: modelEntry.text,
          searchText:
            `${node.title} ${turn.id} ${turn.configuration?.model?.modelId ?? ""} ${modelLabel} ${modelEntry.text} ${thinkingText ?? ""}`.toLocaleLowerCase(),
          status: modelEntry.status,
          resolvedStatus,
          isError,
          isRunning,
          isQuiet: false,
          startedAtMs: modelEntry.startedAtMs,
          completedAtMs: modelEntry.completedAtMs,
          durationMs: ms,
          firstContentMs:
            typeof modelEntry.activity?.firstContentMs === "number"
              ? modelEntry.activity.firstContentMs
              : undefined,
          firstContentAtMs: modelEntry.firstContentAtMs,
          childToolRecordIds: [],
          requestBoundary: boundary,
          requestId: boundary.id,
          createdChildren: [],
          referencedExecutionIds: [],
          entryIds,
          entry: modelEntry,
          sourceEntries: [modelEntry, ...pendingEmptyAssistantEntries, ...pendingReasoningEntries],
          path: pathBase,
        });
        boundary.resultRecordId = created.id;
        lastAssistantRecord = created;
        pendingModelBoundary = undefined;
        pendingModelEntry = undefined;
        pendingReasoningChunks = [];
        pendingReasoningEntries = [];
        pendingEmptyAssistantEntries = [];
      };

      const flushPendingReasoningAsAssistant = () => {
        if (!pendingReasoningEntries.length) return;
        const primary = pendingReasoningEntries[0];
        const thinkingText = pendingReasoningChunks.join("\n\n");
        const boundary = pendingModelBoundary;
        const modelEntry = pendingModelEntry;
        const ms = modelEntry ? getDuration(modelEntry, turn, node) : undefined;
        const resolvedStatus = modelEntry
          ? turn.status !== "inProgress" && modelEntry.status === "running"
            ? "unknown"
            : modelEntry.status
          : undefined;
        const entryIds = [
          ...pendingReasoningEntries.map((r) => `${node.threadId}:${turn.id}:${r.id}`),
          ...pendingEmptyAssistantEntries.map((a) => `${node.threadId}:${turn.id}:${a.id}`),
          ...(modelEntry ? [`${node.threadId}:${turn.id}:${modelEntry.id}`] : []),
        ];
        const created = pushRecord({
          id: `${node.threadId}:${turn.id}:${primary.id}`,
          kind: "assistant",
          node,
          turn,
          turnKey: tKey,
          turnNumber,
          depth,
          executionId,
          turnStart: false,
          turnEnd: false,
          label: primary.label,
          displayText: compactSingleLine(thinkingText, 220),
          thinkingText,
          rawText: thinkingText,
          searchText:
            `${node.title} ${turn.id} ${turn.configuration?.model?.modelId ?? ""} ${primary.label} ${thinkingText} ${modelEntry?.text ?? ""}`.toLocaleLowerCase(),
          status: modelEntry?.status,
          resolvedStatus,
          isError: isExceptionStatus(resolvedStatus),
          isRunning: turn.status === "inProgress" && modelEntry?.status === "running",
          isQuiet: false,
          startedAtMs:
            modelEntry?.startedAtMs ??
            primary.startedAtMs ??
            pendingEmptyAssistantEntries[0]?.startedAtMs,
          completedAtMs:
            modelEntry?.completedAtMs ??
            pendingReasoningEntries.at(-1)?.completedAtMs ??
            pendingEmptyAssistantEntries.at(-1)?.completedAtMs,
          durationMs: ms,
          firstContentMs:
            typeof modelEntry?.activity?.firstContentMs === "number"
              ? modelEntry.activity.firstContentMs
              : undefined,
          firstContentAtMs: modelEntry?.firstContentAtMs,
          childToolRecordIds: [],
          requestBoundary: boundary,
          requestId: boundary?.id,
          createdChildren: [],
          referencedExecutionIds: [],
          entryIds,
          entry: primary,
          sourceEntries: [
            ...(modelEntry ? [modelEntry] : []),
            ...pendingEmptyAssistantEntries,
            ...pendingReasoningEntries,
          ],
          path: pathBase,
        });
        if (boundary) boundary.resultRecordId = created.id;
        lastAssistantRecord = created;
        pendingModelBoundary = undefined;
        pendingModelEntry = undefined;
        pendingReasoningChunks = [];
        pendingReasoningEntries = [];
        pendingEmptyAssistantEntries = [];
      };

      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const baseId = `${node.threadId}:${turn.id}:${entry.id}`;

        // 1. Model / Compaction / Wait Activities
        if (entry.activity) {
          const actKind = entry.activity.kind;
          if (actKind === "model") {
            // 若前一个 model activity 没有附着到输出，先将其落盘
            flushPendingModelOnly();
            const ms = getDuration(entry, turn, node);
            const firstMs =
              typeof entry.activity.firstContentMs === "number"
                ? entry.activity.firstContentMs
                : undefined;
            const genMs = firstMs != null && ms != null ? Math.max(0, ms - firstMs) : undefined;
            const resolvedStatus =
              turn.status !== "inProgress" && entry.status === "running" ? "unknown" : entry.status;
            const boundary: LedgerRequestBoundary = {
              id: `req:${node.threadId}:${turn.id}:${entry.id}`,
              number: nextRequestNumber++,
              purpose: "model",
              node,
              turn,
              turnKey: tKey,
              turnNumber,
              label: entry.label,
              status: resolvedStatus,
              startedAtMs: entry.startedAtMs,
              completedAtMs: entry.completedAtMs,
              durationMs: ms,
              firstContentMs: firstMs,
              firstContentAtMs: entry.firstContentAtMs,
              generationMs: genMs,
              error: typeof entry.activity.error === "string" ? entry.activity.error : undefined,
              retryCount: 0,
              modelId: turn.configuration?.model?.modelId ?? entry.label,
              usage: entry.activity.usage,
              toolCallCount: 0,
              activity: entry.activity,
            };
            requestsById.set(boundary.id, boundary);
            turnModelBoundaries.push(boundary);
            turnStepCount += 1;
            // 若此模型调用失败或取消，直接物化一条 assistant 错误/取消记录，保证异常绝不丢失
            if (isExceptionStatus(resolvedStatus) || resolvedStatus === "cancelled") {
              pendingModelBoundary = boundary;
              pendingModelEntry = entry;
              flushPendingModelOnly();
            } else {
              pendingModelBoundary = boundary;
              pendingModelEntry = entry;
            }
            continue;
          }

          // 其他活动（compaction, retryWait, approvalWait, questionWait, modelCapacityWait, subagentWait）
          flushPendingReasoningAsAssistant();
          if (!pendingModelBoundary) pendingEmptyAssistantEntries = [];
          const actLabel = options.activityLabel(entry);
          const ms = getDuration(entry, turn, node);
          const resolvedStatus =
            turn.status !== "inProgress" && entry.status === "running" ? "unknown" : entry.status;
          let boundary: LedgerRequestBoundary | undefined;
          if (actKind === "compaction") {
            boundary = {
              id: `req:${node.threadId}:${turn.id}:${entry.id}`,
              number: nextRequestNumber++,
              purpose: "compaction",
              node,
              turn,
              turnKey: tKey,
              turnNumber,
              label: actLabel,
              status: resolvedStatus,
              startedAtMs: entry.startedAtMs,
              completedAtMs: entry.completedAtMs,
              durationMs: ms,
              error: typeof entry.activity.error === "string" ? entry.activity.error : undefined,
              retryCount: 0,
              modelId: turn.configuration?.model?.modelId,
              toolCallCount: 0,
              activity: entry.activity,
            };
            requestsById.set(boundary.id, boundary);
          }
          const preview =
            actKind === "retryWait" && typeof entry.activity.retryDelayMs === "number"
              ? `${actLabel} · ${Math.round(entry.activity.retryDelayMs)}ms`
              : typeof entry.activity.error === "string" && entry.activity.error.trim()
                ? `${actLabel} · ${compactSingleLine(entry.activity.error, 180)}`
                : actLabel;
          const created = pushRecord({
            id: baseId,
            kind: "context",
            node,
            turn,
            turnKey: tKey,
            turnNumber,
            depth,
            executionId,
            turnStart: false,
            turnEnd: false,
            label: actLabel,
            displayText: preview,
            rawText: entry.text,
            searchText: `${node.title} ${turn.id} ${actLabel} ${entry.text}`.toLocaleLowerCase(),
            status: entry.status,
            resolvedStatus,
            isError: isExceptionStatus(resolvedStatus),
            isRunning: turn.status === "inProgress" && entry.status === "running",
            isQuiet: isQuietTraceEntry(entry),
            startedAtMs: entry.startedAtMs,
            completedAtMs: entry.completedAtMs,
            durationMs: ms,
            childToolRecordIds: [],
            requestBoundary: boundary,
            requestId: boundary?.id,
            createdChildren: [],
            referencedExecutionIds: [],
            entryIds: [baseId],
            entry,
            path: pathBase,
          });
          if (boundary) boundary.resultRecordId = created.id;
          continue;
        }

        // 2. System & User messages（保留前导 model activity，使其附着到本轮首条模型输出而非排在输入前）
        if (entry.role === "system" || entry.role === "user") {
          flushPendingReasoningAsAssistant();
          pendingEmptyAssistantEntries = [];
          lastAssistantRecord = undefined;
          pushRecord({
            id: baseId,
            kind: entry.role,
            node,
            turn,
            turnKey: tKey,
            turnNumber,
            depth,
            executionId,
            turnStart: false,
            turnEnd: false,
            label: entry.label,
            displayText: compactSingleLine(entry.text, 240),
            rawText: entry.text,
            searchText: `${node.title} ${turn.id} ${entry.label} ${entry.text}`.toLocaleLowerCase(),
            status: entry.status,
            resolvedStatus: entry.status,
            isError: isExceptionStatus(entry.status),
            isRunning: false,
            isQuiet: false,
            startedAtMs: entry.startedAtMs ?? turn.trace?.startedAtMs,
            durationMs: entry.durationMs,
            childToolRecordIds: [],
            createdChildren: [],
            referencedExecutionIds: [],
            entryIds: [baseId],
            entry,
            path: pathBase,
          });
          continue;
        }

        // 3. Reasoning (暂存，准备合并进紧随其后的 assistant 消息；若紧跟同轮刚落盘的助手正文则直接并入其思考区)
        if (entry.role === "reasoning") {
          if (entry.text.trim()) {
            if (
              !pendingModelBoundary &&
              pendingEmptyAssistantEntries.length === 0 &&
              pendingReasoningEntries.length === 0 &&
              lastAssistantRecord &&
              lastAssistantRecord.childToolRecordIds.length === 0 &&
              !lastAssistantRecord.toolCallOnly &&
              !lastAssistantRecord.isError
            ) {
              const entryId = `${node.threadId}:${turn.id}:${entry.id}`;
              lastAssistantRecord.thinkingText = lastAssistantRecord.thinkingText
                ? `${lastAssistantRecord.thinkingText}\n\n${entry.text}`
                : entry.text;
              lastAssistantRecord.searchText = `${lastAssistantRecord.searchText} ${entry.text.toLocaleLowerCase()}`;
              lastAssistantRecord.entryIds.push(entryId);
              recordIdByEntryId.set(entryId, lastAssistantRecord.id);
              lastAssistantRecord.sourceEntries = [
                ...(lastAssistantRecord.sourceEntries ?? [lastAssistantRecord.entry]),
                entry,
              ];
              if (!lastAssistantRecord.requestBoundary) {
                if (
                  entry.startedAtMs != null &&
                  (lastAssistantRecord.startedAtMs == null ||
                    entry.startedAtMs < lastAssistantRecord.startedAtMs)
                ) {
                  lastAssistantRecord.startedAtMs = entry.startedAtMs;
                }
                if (
                  entry.completedAtMs != null &&
                  (lastAssistantRecord.completedAtMs == null ||
                    entry.completedAtMs > lastAssistantRecord.completedAtMs)
                ) {
                  lastAssistantRecord.completedAtMs = entry.completedAtMs;
                }
              }
              continue;
            }
            pendingReasoningChunks.push(entry.text);
            pendingReasoningEntries.push(entry);
          }
          continue;
        }

        // 4. Assistant message
        if (entry.role === "assistant") {
          const displayText = compactSingleLine(entry.text, 240);
          // Core 在发起模型调用前会预创建空文本 agentMessage；
          // 无正文时仅暂存占位条目，由同轮 reasoning、工具调用或模型活动统一承载，避免渲染出空 “ASSISTANT —” 幽灵行。
          if (!displayText) {
            pendingEmptyAssistantEntries.push(entry);
            lastAssistantRecord = undefined;
            continue;
          }
          const boundary = pendingModelBoundary;
          const modelEntry = pendingModelEntry;
          const thinkingText = pendingReasoningChunks.length
            ? pendingReasoningChunks.join("\n\n")
            : undefined;
          const ms = modelEntry ? getDuration(modelEntry, turn, node) : entry.durationMs;
          const resolvedStatus = modelEntry
            ? turn.status !== "inProgress" && modelEntry.status === "running"
              ? "unknown"
              : modelEntry.status
            : entry.status;
          const entryIds = [
            baseId,
            ...pendingEmptyAssistantEntries.map((a) => `${node.threadId}:${turn.id}:${a.id}`),
            ...pendingReasoningEntries.map((r) => `${node.threadId}:${turn.id}:${r.id}`),
            ...(modelEntry ? [`${node.threadId}:${turn.id}:${modelEntry.id}`] : []),
          ];
          const created = pushRecord({
            id: baseId,
            kind: "assistant",
            node,
            turn,
            turnKey: tKey,
            turnNumber,
            depth,
            executionId,
            turnStart: false,
            turnEnd: false,
            label: entry.label,
            displayText,
            thinkingText,
            rawText: entry.text,
            searchText:
              `${node.title} ${turn.id} ${turn.configuration?.model?.modelId ?? ""} ${entry.label} ${entry.text} ${thinkingText ?? ""} ${modelEntry?.text ?? ""}`.toLocaleLowerCase(),
            status: modelEntry?.status ?? entry.status,
            resolvedStatus,
            isError: isExceptionStatus(resolvedStatus),
            isRunning: turn.status === "inProgress" && modelEntry?.status === "running",
            isQuiet: false,
            startedAtMs:
              modelEntry?.startedAtMs ??
              pendingReasoningEntries[0]?.startedAtMs ??
              entry.startedAtMs,
            completedAtMs:
              entry.completedAtMs ??
              modelEntry?.completedAtMs ??
              pendingReasoningEntries.at(-1)?.completedAtMs,
            durationMs: ms,
            firstContentMs:
              typeof modelEntry?.activity?.firstContentMs === "number"
                ? modelEntry.activity.firstContentMs
                : undefined,
            firstContentAtMs: modelEntry?.firstContentAtMs,
            childToolRecordIds: [],
            requestBoundary: boundary,
            requestId: boundary?.id,
            createdChildren: [],
            referencedExecutionIds: [],
            entryIds,
            entry,
            sourceEntries: [
              ...(modelEntry ? [modelEntry] : []),
              ...pendingEmptyAssistantEntries,
              ...pendingReasoningEntries,
              entry,
            ],
            path: pathBase,
          });
          if (boundary) boundary.resultRecordId = created.id;
          lastAssistantRecord = created;
          pendingModelBoundary = undefined;
          pendingModelEntry = undefined;
          pendingReasoningChunks = [];
          pendingReasoningEntries = [];
          pendingEmptyAssistantEntries = [];
          continue;
        }

        // 5. Tool call (+ paired tool-result merged into one DeepSeek-style row)
        if (entry.role === "tool-call") {
          const nextEntry = entries[i + 1];
          const pairedResult =
            nextEntry && nextEntry.role === "tool-result" ? nextEntry : undefined;
          if (pairedResult) i += 1;

          // 若工具调用前有未落盘的 model activity 或思考，或之前没有任何 assistant 行，则生成一条 (tool call only) 助手行承载请求边界
          if (
            pendingModelBoundary ||
            pendingReasoningEntries.length > 0 ||
            pendingEmptyAssistantEntries.length > 0 ||
            !lastAssistantRecord
          ) {
            const boundary = pendingModelBoundary;
            const modelEntry = pendingModelEntry;
            const thinkingText = pendingReasoningChunks.length
              ? pendingReasoningChunks.join("\n\n")
              : undefined;
            const ms = modelEntry ? getDuration(modelEntry, turn, node) : undefined;
            const resolvedModelStatus = modelEntry
              ? turn.status !== "inProgress" && modelEntry.status === "running"
                ? "unknown"
                : modelEntry.status
              : undefined;
            const syntheticId = modelEntry
              ? `${node.threadId}:${turn.id}:${modelEntry.id}`
              : `${baseId}:assistant`;
            const syntheticEntry: TrajectoryEntry = modelEntry ??
              pendingReasoningEntries[0] ??
              pendingEmptyAssistantEntries[0] ?? {
                id: `${entry.id}:assistant`,
                role: "assistant",
                label: options.toolCallOnlyLabel,
                text: thinkingText ?? "",
              };
            const createdAssistant = pushRecord({
              id: syntheticId,
              kind: "assistant",
              node,
              turn,
              turnKey: tKey,
              turnNumber,
              depth,
              executionId,
              turnStart: false,
              turnEnd: false,
              label: modelEntry ? options.activityLabel(modelEntry) : options.toolCallOnlyLabel,
              displayText: thinkingText
                ? compactSingleLine(thinkingText, 220)
                : options.toolCallOnlyLabel,
              toolCallOnly: !thinkingText,
              thinkingText,
              rawText: thinkingText ?? modelEntry?.text ?? "",
              searchText:
                `${node.title} ${turn.id} ${turn.configuration?.model?.modelId ?? ""} ${options.toolCallOnlyLabel} ${thinkingText ?? ""} ${modelEntry?.text ?? ""}`.toLocaleLowerCase(),
              status: modelEntry?.status,
              resolvedStatus: resolvedModelStatus,
              isError: isExceptionStatus(resolvedModelStatus),
              isRunning: turn.status === "inProgress" && modelEntry?.status === "running",
              isQuiet: false,
              startedAtMs:
                modelEntry?.startedAtMs ??
                pendingReasoningEntries[0]?.startedAtMs ??
                pendingEmptyAssistantEntries[0]?.startedAtMs,
              completedAtMs:
                modelEntry?.completedAtMs ??
                pendingReasoningEntries.at(-1)?.completedAtMs ??
                pendingEmptyAssistantEntries.at(-1)?.completedAtMs,
              durationMs: ms,
              firstContentMs:
                typeof modelEntry?.activity?.firstContentMs === "number"
                  ? modelEntry.activity.firstContentMs
                  : undefined,
              firstContentAtMs: modelEntry?.firstContentAtMs,
              childToolRecordIds: [],
              requestBoundary: boundary,
              requestId: boundary?.id,
              createdChildren: [],
              referencedExecutionIds: [],
              entryIds: [
                syntheticId,
                ...pendingEmptyAssistantEntries.map((a) => `${node.threadId}:${turn.id}:${a.id}`),
                ...pendingReasoningEntries.map((r) => `${node.threadId}:${turn.id}:${r.id}`),
              ],
              entry: syntheticEntry,
              sourceEntries:
                modelEntry ||
                pendingEmptyAssistantEntries.length > 0 ||
                pendingReasoningEntries.length > 0
                  ? [
                      ...(modelEntry ? [modelEntry] : []),
                      ...pendingEmptyAssistantEntries,
                      ...pendingReasoningEntries,
                    ]
                  : [syntheticEntry],
              path: pathBase,
            });
            if (boundary) boundary.resultRecordId = createdAssistant.id;
            lastAssistantRecord = createdAssistant;
            pendingModelBoundary = undefined;
            pendingModelEntry = undefined;
            pendingReasoningChunks = [];
            pendingReasoningEntries = [];
            pendingEmptyAssistantEntries = [];
          }

          const toolName = stripToolLabelPrefix(entry.label);
          const parsedCall = safeJsonParse(entry.text) as Data | undefined;
          const argsData = parsedCall?.arguments ?? parsedCall;
          const argsPreview = compactJsonPreview(argsData, 160);
          const argsRaw =
            argsData !== undefined ? (JSON.stringify(argsData, null, 2) ?? entry.text) : entry.text;
          const parsedResult = pairedResult
            ? (safeJsonParse(pairedResult.text) as Data | undefined)
            : undefined;
          const resultSummary = extractToolResultSummary(pairedResult, parsedResult);
          const ms = getDuration(entry, turn, node);
          const resolvedStatus =
            turn.status !== "inProgress" && entry.status === "running" ? "unknown" : entry.status;
          const isError = isExceptionStatus(resolvedStatus) || resultSummary.isError;
          const isRunning = turn.status === "inProgress" && entry.status === "running";
          const createdChildren = node.children.filter(
            (child) => child.execution.requestId === entry.callId,
          );
          const itemObj = (turn.items ?? []).find((item: Data) => item.callId === entry.callId);
          const referencedExecutionIds = itemObj ? traceReferences(node, itemObj) : [];
          const resultEntryId = pairedResult
            ? `${node.threadId}:${turn.id}:${pairedResult.id}`
            : undefined;
          const combinedSearch = [
            node.title,
            turn.id,
            toolName,
            entry.label,
            entry.text,
            pairedResult?.label ?? "",
            pairedResult?.text ?? "",
          ]
            .join(" ")
            .toLocaleLowerCase();

          const toolRecord = pushRecord({
            id: baseId,
            kind: depth > 0 ? "subtool" : "tool",
            node,
            turn,
            turnKey: tKey,
            turnNumber,
            depth,
            executionId,
            turnStart: false,
            turnEnd: false,
            label: entry.label,
            displayText: argsPreview ? `${toolName} ${argsPreview}` : toolName,
            toolName,
            toolArgsPreview: argsPreview,
            toolArgsRaw: argsRaw,
            toolArgsData: argsData,
            toolResultPreview: resultSummary.preview || undefined,
            toolResultRaw: pairedResult?.text,
            toolResultData: resultSummary.rawData,
            rawResultUri: pairedResult?.rawResult,
            rawText: pairedResult ? `${entry.text}\n\n${pairedResult.text}` : entry.text,
            searchText: combinedSearch,
            status: entry.status,
            resolvedStatus,
            isError,
            isRunning,
            isQuiet: false,
            startedAtMs: entry.startedAtMs,
            completedAtMs: pairedResult?.completedAtMs ?? entry.completedAtMs,
            durationMs: ms,
            callId: entry.callId,
            assistantRecordId: lastAssistantRecord?.id,
            childToolRecordIds: [],
            requestId: lastAssistantRecord?.requestId,
            createdChildren,
            referencedExecutionIds,
            entryIds: resultEntryId ? [baseId, resultEntryId] : [baseId],
            entry,
            pairedResultEntry: pairedResult,
            sourceEntries: pairedResult ? [entry, pairedResult] : [entry],
            path: pathBase,
          });
          // 在创建子代理的工具调用之后按执行顺序投影子执行，保证顺序时间线与请求编号不错位。
          for (const child of createdChildren) {
            ensureSubagentProjected(child, turn.id);
          }
          turnToolCallCount += 1;
          if (lastAssistantRecord) {
            lastAssistantRecord.childToolRecordIds.push(toolRecord.id);
            if (lastAssistantRecord.requestId) {
              const req = requestsById.get(lastAssistantRecord.requestId);
              if (req) req.toolCallCount += 1;
            }
          }
          continue;
        }

        // 6. Orphan tool-result (fallback if no preceding tool-call)
        if (entry.role === "tool-result") {
          const toolName = stripToolLabelPrefix(entry.label);
          const resultSummary = extractToolResultSummary(entry, undefined);
          pushRecord({
            id: baseId,
            kind: depth > 0 ? "subtool" : "tool",
            node,
            turn,
            turnKey: tKey,
            turnNumber,
            depth,
            executionId,
            turnStart: false,
            turnEnd: false,
            label: entry.label,
            displayText: toolName,
            toolName,
            toolResultPreview: resultSummary.preview || undefined,
            toolResultRaw: entry.text,
            toolResultData: resultSummary.rawData,
            rawResultUri: entry.rawResult,
            rawText: entry.text,
            searchText: `${node.title} ${turn.id} ${entry.label} ${entry.text}`.toLocaleLowerCase(),
            status: entry.status,
            resolvedStatus: entry.status,
            isError: resultSummary.isError,
            isRunning: false,
            isQuiet: false,
            startedAtMs: entry.startedAtMs,
            completedAtMs: entry.completedAtMs,
            durationMs: entry.durationMs,
            childToolRecordIds: [],
            createdChildren: [],
            referencedExecutionIds: [],
            entryIds: [baseId],
            entry,
            path: pathBase,
          });
        }
      }

      flushPendingReasoningAsAssistant();
      flushPendingModelOnly();
      pendingEmptyAssistantEntries = [];

      // 仅当本轮只有一个模型请求且自身未带逐请求用量时，才把整轮用量归属给该请求，避免多请求重复计账。
      if (turnModelBoundaries.length === 1 && !turnModelBoundaries[0].usage && turn.usage) {
        turnModelBoundaries[0].usage = turn.usage;
      }

      // 补齐关联到本轮但未命中具体 tool-call callId 的子代理投影。
      for (const child of turnChildren) {
        if (!projectedChildIds.has(child.execution.executionId)) {
          ensureSubagentProjected(child, turn.id);
        }
      }

      // Mark turnStart / turnEnd on the turn's non-system content rows
      const firstContent = turnRecords.find((record) => record.kind !== "system") ?? turnRecords[0];
      if (firstContent) firstContent.turnStart = true;
      const lastRecord = turnRecords.at(-1);
      if (lastRecord) lastRecord.turnEnd = true;

      if (turnRecords.filter((record) => record.kind !== "system").length > 1) {
        collapsibleTurnKeys.push(tKey);
      }
      for (const record of turnRecords) {
        if (record.kind === "assistant" && record.childToolRecordIds.length > 0) {
          collapsibleAssistantIds.push(record.id);
        }
      }

      const turnQueuedAtMs =
        typeof turn.trace?.queuedAtMs === "number" ? turn.trace.queuedAtMs : undefined;
      const turnStartedAtMs =
        typeof turn.trace?.startedAtMs === "number" ? turn.trace.startedAtMs : undefined;
      const turnCompletedAtMs =
        typeof turn.trace?.completedAtMs === "number" ? turn.trace.completedAtMs : undefined;
      const turnMeta: LedgerTurnMeta = {
        key: tKey,
        node,
        turn,
        turnNumber,
        status: resolvedTurnStatus,
        queuedAtMs: turnQueuedAtMs,
        startedAtMs: turnStartedAtMs,
        completedAtMs: turnCompletedAtMs,
        queueDurationMs: turn.trace?.queueDurationMs,
        durationMs: turnDuration,
        subagentCount: turnChildren.length,
        retryCount,
        errorCount,
        modelId: turn.configuration?.model?.modelId,
        usage: turn.usage,
        settlementKeys,
        hasIncompleteTime: turn.status !== "inProgress" && turn.durationMs == null,
        stepCount: Math.max(
          turnStepCount,
          turnRecords.filter((r) => r.kind === "assistant").length,
        ),
        toolCallCount: turnToolCallCount,
        continuedFromTurnId: turn.continuedFromTurnId,
      };
      turns.push(turnMeta);
      turnsByKey.set(tKey, turnMeta);
    });

    const nodeTurnIds = new Set(node.turns.map((turn) => turn.id));
    for (const child of node.children) {
      if (!projectedChildIds.has(child.execution.executionId)) {
        const creationTurnId = childCreationTurnById.get(child.execution.executionId);
        const attachment = ensureSubagentProjected(child, creationTurnId);
        // 若子代理没有所属轮次，或所属父轮次在当前节点中缺席，必须归入 unattachedChildren 以便账本呈现。
        if (!creationTurnId || !nodeTurnIds.has(creationTurnId)) {
          unattachedChildren.push(attachment);
        }
      }
    }

    return {
      node,
      depth,
      executionId,
      turns,
      records: nodeRecords,
      unattachedChildren,
      childrenById,
    };
  };

  const rootModel = projectNode(root, 0, []);

  return {
    root: rootModel,
    allRecords,
    recordsById,
    recordIdByEntryId,
    requestsById,
    turnsByKey,
    collapsibleTurnKeys,
    collapsibleAssistantIds,
  };
}

/** 根据搜索关键词、状态筛选、耗时阈值和排序条件过滤记录。 */
export function filterLedgerRecords(
  records: readonly LedgerRecord[],
  filter: TrajectoryFilterState,
): LedgerRecord[] {
  const needle = filter.query.trim().toLocaleLowerCase();
  const matched = records.filter((record) => {
    if (needle && !record.searchText.includes(needle)) return false;
    switch (filter.statusFilter) {
      case "running":
        return record.turn.status === "inProgress" && record.isRunning;
      case "exceptions":
        return record.isError || record.turn.status === "failed";
      case "failed":
        return record.turn.status === "failed";
      case "slow":
        return record.durationMs != null && record.durationMs >= filter.thresholdMs;
      case "interrupted":
        return record.turn.status === "interrupted";
      case "unknown":
        return (
          record.resolvedStatus === "unknown" ||
          (record.node.errors.length > 0 && record.status === "running")
        );
      default:
        return true;
    }
  });
  if (filter.sort === "duration") {
    return [...matched].sort((a, b) => (b.durationMs ?? -1) - (a.durationMs ?? -1));
  }
  return matched;
}

/** 构造记录表的最终可见行（应用轮次折叠、助手工具调用折叠）。 */
export function buildVisibleLedgerRows(
  records: readonly LedgerRecord[],
  turnsByKey: ReadonlyMap<string, LedgerTurnMeta>,
  collapsedTurns: ReadonlySet<string>,
  collapsedAssistants: ReadonlySet<string>,
  labels: {
    summarizeTurn: (steps: number, toolCalls: number) => string;
    summarizeAssistantTools: (count: number, toolNames: string[]) => string;
  },
): LedgerDisplayRow[] {
  // 线性预计算折叠轮次摘要，避免长轮次按记录重复扫描导致 O(N²) 复杂度。
  const collapsedSummaryByTurn = new Map<
    string,
    { firstId: string; count: number; steps: number; tools: number }
  >();
  if (collapsedTurns.size > 0) {
    for (const record of records) {
      if (!collapsedTurns.has(record.turnKey) || record.kind === "system") continue;
      let summary = collapsedSummaryByTurn.get(record.turnKey);
      if (!summary) {
        summary = { firstId: record.id, count: 1, steps: 0, tools: 0 };
        collapsedSummaryByTurn.set(record.turnKey, summary);
      } else {
        summary.count += 1;
        if (record.kind === "assistant") summary.steps += 1;
        else if (record.kind === "tool" || record.kind === "subtool") summary.tools += 1;
      }
    }
  }

  const afterTurnCollapse: LedgerDisplayRow[] = [];
  const collapsedTurnEmitted = new Set<string>();

  for (const record of records) {
    const turnMeta = turnsByKey.get(record.turnKey);
    if (!turnMeta) continue;
    if (collapsedTurns.has(record.turnKey) && record.kind !== "system") {
      const summary = collapsedSummaryByTurn.get(record.turnKey);
      if (summary && summary.count > 1) {
        if (record.id !== summary.firstId) continue;
        if (!collapsedTurnEmitted.has(record.turnKey)) {
          collapsedTurnEmitted.add(record.turnKey);
          afterTurnCollapse.push({
            type: "record",
            key: record.id,
            record,
            turnMeta,
            turnStart: record.turnStart,
            turnEnd: false,
          });
          afterTurnCollapse.push({
            type: "collapsed-summary",
            key: `turn-summary:${record.turnKey}`,
            kind: "turn",
            targetKey: record.turnKey,
            turnKey: record.turnKey,
            turnNumber: record.turnNumber,
            summary: labels.summarizeTurn(summary.steps, summary.tools),
            turnEnd: true,
            depth: record.depth,
          });
        }
        continue;
      }
    }
    afterTurnCollapse.push({
      type: "record",
      key: record.id,
      record,
      turnMeta,
      turnStart: record.turnStart,
      turnEnd: record.turnEnd,
    });
  }

  // 再按助手工具调用组折叠
  const rows: LedgerDisplayRow[] = [];
  for (let i = 0; i < afterTurnCollapse.length; i++) {
    const row = afterTurnCollapse[i];
    rows.push(row);
    if (
      row.type !== "record" ||
      row.record.kind !== "assistant" ||
      !collapsedAssistants.has(row.record.id)
    ) {
      continue;
    }
    const followingTools: LedgerRecord[] = [];
    for (let j = i + 1; j < afterTurnCollapse.length; j++) {
      const next = afterTurnCollapse[j];
      if (
        next.type !== "record" ||
        next.record.turnKey !== row.record.turnKey ||
        (next.record.kind !== "tool" && next.record.kind !== "subtool")
      ) {
        break;
      }
      followingTools.push(next.record);
    }
    if (!followingTools.length) continue;
    const lastTool = followingTools.at(-1)!;
    rows[rows.length - 1] = { ...row, turnEnd: false };
    const names = [
      ...new Set(followingTools.map((t) => t.toolName).filter((n): n is string => Boolean(n))),
    ];
    rows.push({
      type: "collapsed-summary",
      key: `assistant-summary:${row.record.id}`,
      kind: "assistant",
      targetKey: row.record.id,
      turnKey: row.record.turnKey,
      turnNumber: row.record.turnNumber,
      summary: labels.summarizeAssistantTools(followingTools.length, names),
      turnEnd: lastTool.turnEnd,
      depth: row.record.depth,
    });
    i += followingTools.length;
  }

  return rows;
}

/** 将记录投影为三泳道（输入 / 模型 / 工具）时间线模型。 */
export function deriveTimelineModel(
  records: readonly LedgerRecord[],
  mode: TrajectoryTimelineMode,
): TimelineModel | null {
  if (!records.length) return null;

  const ttftFractionOf = (record: LedgerRecord): number | null => {
    if (
      record.kind !== "assistant" ||
      record.firstContentMs == null ||
      record.durationMs == null ||
      record.durationMs <= 0 ||
      record.firstContentMs < 0
    ) {
      return null;
    }
    return Math.min(0.98, Math.max(0.02, record.firstContentMs / record.durationMs));
  };

  if (mode === "sequence") {
    const spans: TimelineSpan[] = [];
    const turnBoundaries: TimelineTurnBoundary[] = [];
    let lastTurnKey: string | undefined;

    for (let i = 0; i < records.length; i++) {
      const record = records[i];
      if (record.turnKey !== lastTurnKey) {
        if (lastTurnKey !== undefined) {
          turnBoundaries.push({
            turnKey: record.turnKey,
            turnNumber: record.turnNumber,
            time: i,
          });
        }
        lastTurnKey = record.turnKey;
      }
      spans.push({
        start: i,
        end: i + 1,
        index: record.index,
        recordId: record.id,
        kind: record.kind,
        lane: laneForKind(record.kind),
        isError: record.isError,
        isRunning: record.isRunning,
        ttftFraction: ttftFractionOf(record),
      });
    }

    return {
      start: 0,
      end: spans.length,
      spans,
      turnBoundaries,
    };
  }

  // Duration mode: 按实际耗时投影，压缩空闲间隔；缺失时间戳的记录自动顺延衔接
  const timedRaw: Array<{
    record: LedgerRecord;
    start: number;
    end: number;
  }> = [];

  let cursorMs = 0;
  let hasAnyRecordedTimestamp = false;
  for (const record of records) {
    if (typeof record.startedAtMs === "number" && Number.isFinite(record.startedAtMs)) {
      hasAnyRecordedTimestamp = true;
      cursorMs = record.startedAtMs;
      break;
    }
  }

  for (const record of records) {
    const start =
      typeof record.startedAtMs === "number" && Number.isFinite(record.startedAtMs)
        ? record.startedAtMs
        : cursorMs;
    const rawDur =
      typeof record.durationMs === "number" && Number.isFinite(record.durationMs)
        ? Math.max(20, record.durationMs)
        : 60;
    const end = start + rawDur;
    timedRaw.push({ record, start, end });
    cursorMs = Math.max(cursorMs, end);
  }

  if (!timedRaw.length) return null;

  // 压缩操作间空闲间隔（对齐 DeepSeek duration 模式）
  const sorted = [...timedRaw].sort((a, b) => a.start - b.start || a.end - b.end);
  const removedIdle = new Map<LedgerRecord, number>();
  let totalRemoved = 0;
  let coveredUntil: number | null = null;
  for (const item of sorted) {
    if (hasAnyRecordedTimestamp && coveredUntil !== null && item.start > coveredUntil) {
      totalRemoved += item.start - coveredUntil;
    }
    removedIdle.set(item.record, totalRemoved);
    coveredUntil = coveredUntil === null ? item.end : Math.max(coveredUntil, item.end);
  }

  const spans: TimelineSpan[] = [];
  const turnBoundaries: TimelineTurnBoundary[] = [];
  const seenTurns = new Set<string>();

  for (const item of timedRaw) {
    const offset = removedIdle.get(item.record) ?? 0;
    const start = item.start - offset;
    const end = item.end - offset;
    if (!seenTurns.has(item.record.turnKey)) {
      if (seenTurns.size > 0) {
        turnBoundaries.push({
          turnKey: item.record.turnKey,
          turnNumber: item.record.turnNumber,
          time: start,
        });
      }
      seenTurns.add(item.record.turnKey);
    }
    spans.push({
      start,
      end,
      index: item.record.index,
      recordId: item.record.id,
      kind: item.record.kind,
      lane: laneForKind(item.record.kind),
      isError: item.record.isError,
      isRunning: item.record.isRunning,
      ttftFraction: ttftFractionOf(item.record),
    });
  }

  const minStart = Math.min(...spans.map((s) => s.start));
  const maxEnd = Math.max(...spans.map((s) => s.end));

  return {
    start: minStart,
    end: Math.max(minStart + 1, maxEnd),
    spans,
    turnBoundaries,
  };
}

/** 计算与选中时间区间相交的记录 ID 集合。 */
export function timelineFocusRecordIds(
  model: TimelineModel | null,
  range: TrajectoryTimeRange | null,
): ReadonlySet<string> | null {
  if (!model || !range) return null;
  const focused = new Set<string>();
  for (const span of model.spans) {
    if (span.start <= range.end && span.end >= range.start) {
      focused.add(span.recordId);
    }
  }
  return focused;
}

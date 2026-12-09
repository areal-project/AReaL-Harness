import { memo, useRef, type ReactNode } from "react";
import type { Data } from "./services.js";

export function precedingTurnIssues(issues: readonly string[]) {
  let first = "";
  return issues.map((issue) => {
    const previous = first;
    if (!first && issue) first = issue;
    return previous;
  });
}

const merged = new WeakMap<Data, { topology: string; turn: Data }>();
const cachedJsonId = new WeakMap<object, number>();
// 有界内容驻留表：把重复出现的大对象 JSON 映射为短整型 ID，既保留按内容比较语义，又避免每帧拼接数十 KB 戳串。
const internedContentIds = new Map<string, number>();
let nextContentId = 0;
function stableJsonId(value: unknown): string {
  if (!value || typeof value !== "object") return JSON.stringify(value);
  let id = cachedJsonId.get(value);
  if (id === undefined) {
    const serialized = JSON.stringify(value);
    id = internedContentIds.get(serialized);
    if (id === undefined) {
      if (internedContentIds.size >= 512) internedContentIds.clear();
      id = ++nextContentId;
      internedContentIds.set(serialized, id);
    }
    cachedJsonId.set(value, id);
  }
  return `#${id}`;
}
const stableJson = stableJsonId;

/** 把分页拓扑里的省略项与缺页提示并入本地轮次；投影保留未变轮次的引用，按轮次缓存后旧轮次不重算。 */
export function withHistoryTopology(localThread: Data): Data[] {
  const pages: Data[] = localThread.displayHistory?.pageTopology ?? [];
  const gaps: Data[] = localThread.displayHistory?.gaps ?? [];
  const turns: Data[] = localThread.turns ?? [];
  if (pages.length === 0 && gaps.length === 0) return turns;
  const residentTurnIds = new Set(turns.map((turn) => turn.id));
  const itemTurn = new Map<string, string>();
  for (const turn of turns) {
    for (const item of turn.items ?? []) {
      if (typeof item?.id === "string") itemTurn.set(item.id, turn.id);
    }
  }
  const inlineGaps: Data[] = [];
  const tailGapsByTurn = new Map<string, Data[]>();
  for (const gap of gaps) {
    // 顶边缺页（atTop）已由 displayHistory.complete=false 与顶部上滑自动翻页接管，不在正文里插入缺口项。
    if (gap.atTop === true) continue;
    // 缺页归属的旧轮次仍驻留、且 beforeItemId 落在后续轮次时，把缺页留在被截断轮次末尾，
    // 避免落到下一轮“继续执行”之前或已截断轮次的“已完成”之后；跨多轮缺口优先按最旧缺页首项归属识别。
    const candidates =
      gap.topologyKnown === true
        ? [gap.headTurnId, gap.turnId].filter((id): id is string => typeof id === "string" && !!id)
        : [];
    const targetTurnId = candidates.find(
      (id) => residentTurnIds.has(id) && itemTurn.get(gap.beforeItemId) !== id,
    );
    if (targetTurnId) {
      const list = tailGapsByTurn.get(targetTurnId) ?? [];
      list.push(gap);
      tailGapsByTurn.set(targetTurnId, list);
    } else {
      inlineGaps.push(gap);
    }
  }
  if (pages.length === 0 && inlineGaps.length === 0 && tailGapsByTurn.size === 0) return turns;
  const baselineFirstItemId = localThread.displayHistory?.baselineFirstItemId;
  // 同一渲染帧内所有轮次共用 pages / inlineGaps / baselineFirstItemId 的缓存签名，避免每轮重复序列化 64KB 拓扑。
  const sharedTopologyPrefix = `${stableJson(pages)}\0${inlineGaps.length ? JSON.stringify(inlineGaps) : "[]"}\0${baselineFirstItemId ?? ""}`;
  return turns.map((turn: Data) => {
    const tailGaps = tailGapsByTurn.get(turn.id);
    // 线程头随每个增量重建，拓扑按内容比较。
    const topology = tailGaps?.length
      ? `${sharedTopologyPrefix}\0${JSON.stringify(tailGaps)}`
      : sharedTopologyPrefix;
    const cached = merged.get(turn);
    if (cached?.topology === topology) return cached.turn;
    const result = mergeTurn(turn, pages, inlineGaps, tailGaps ?? [], baselineFirstItemId);
    merged.set(turn, { topology, turn: result });
    return result;
  });
}

function mergeTurn(
  turn: Data,
  pages: Data[],
  inlineGaps: Data[],
  tailGaps: Data[],
  baselineFirstItemId?: string,
): Data {
  const items: Data[] = turn.items ?? [];
  // 多页拓扑在回读或滚动边界可能存在重叠，合并前按 itemId 去重并保留由旧到新的规范顺序。
  const seenRecordIds = new Set<string>();
  const records: Data[] = [];
  for (let p = pages.length - 1; p >= 0; p -= 1) {
    for (const item of pages[p].items) {
      if (item.turnId !== turn.id || seenRecordIds.has(item.itemId)) continue;
      seenRecordIds.add(item.itemId);
      records.push(item);
    }
  }
  const known = new Set(records.map((item) => item.itemId));
  const shown = new Map(items.map((item) => [item.id, item]));
  const topology = records.flatMap((record) => {
    if (shown.has(record.itemId)) return [shown.get(record.itemId)!];
    const slot = {
      id: record.itemId,
      type:
        record.type === "historyDeferred" && record.originalType === "dynamicToolCall"
          ? "dynamicToolCall"
          : record.type,
      phase: record.phase,
      historyActivityBreak: record.activityBreak,
      ...(record.failed === true ? { historyFailed: true } : {}),
      historyOmitted: true,
    };
    return record.answers
      ? [
          slot,
          { id: `question-answer:${record.itemId}`, type: "questionAnswer", historyOmitted: true },
        ]
      : record.visible === false
        ? []
        : [slot];
  });
  const topologyIndex = new Map<string, number>();
  for (let idx = 0; idx < topology.length; idx += 1) {
    const id = topology[idx]?.id;
    if (typeof id === "string" && id && !topologyIndex.has(id)) topologyIndex.set(id, idx);
  }
  const ordered: Data[] = [];
  const emitted = new Set<string>();
  const pushUnique = (entry: Data) => {
    if (typeof entry?.id === "string" && entry.id) {
      if (emitted.has(entry.id)) return;
      emitted.add(entry.id);
    }
    ordered.push(entry);
  };
  const lastKnownIndex = items.findLastIndex((item) => known.has(item.id));
  let cursor = 0;
  let flushed = false;
  for (const [i, item] of items.entries()) {
    if (known.has(item.id)) {
      const index = topologyIndex.get(item.id) ?? -1;
      while (cursor < index) {
        const entry = topology[cursor++];
        if (!shown.has(entry.id)) pushUnique(entry);
      }
      cursor = Math.max(cursor, index + 1);
    } else if (
      !flushed &&
      !item.historySource &&
      (lastKnownIndex >= 0 || item.id === baselineFirstItemId) &&
      i > lastKnownIndex
    ) {
      for (let k = cursor; k < topology.length; k += 1) {
        const entry = topology[k];
        if (!shown.has(entry.id)) pushUnique(entry);
      }
      cursor = topology.length;
      flushed = true;
    }
    pushUnique(item);
  }
  if (!flushed) {
    for (let k = cursor; k < topology.length; k += 1) {
      const entry = topology[k];
      if (!shown.has(entry.id)) pushUnique(entry);
    }
  }
  const withInline = ordered.flatMap((item) => [
    ...inlineGaps
      .filter((gap: Data) => gap.beforeItemId === item.id)
      .map((gap: Data) => ({
        ...gap,
        type: "historyPageGap",
        topologyKnown: gap.topologyKnown === true,
      })),
    item,
  ]);
  const trailing = tailGaps.map((gap: Data) => ({
    ...gap,
    type: "historyPageGap",
    topologyKnown: true,
    tailGap: true,
  }));
  return {
    ...turn,
    items: trailing.length ? [...withInline, ...trailing] : withInline,
  };
}

const identities = new WeakMap<object, number>();
let nextIdentity = 0;
function identity(value: unknown) {
  if (!value || (typeof value !== "object" && typeof value !== "function")) return String(value);
  let id = identities.get(value);
  if (id === undefined) identities.set(value, (id = ++nextIdentity));
  return id;
}

const stableDisplayHistoryCache = new WeakMap<object, string>();
function displayHistorySignature(displayHistory: Data | undefined): string {
  if (!displayHistory || typeof displayHistory !== "object") return "";
  let cached = stableDisplayHistoryCache.get(displayHistory);
  if (cached !== undefined) return cached;
  // 剔除每个流式 delta 递增的 revision，且对引用稳定的大数组（pageTopology/gaps/restoringItems）走引用缓存签名。
  const { revision: _revision, pageTopology, gaps, restoringItems, ...rest } = displayHistory;
  cached = `${JSON.stringify(rest)}\0${stableJson(pageTopology)}\0${stableJson(gaps)}\0${stableJson(restoringItems)}`;
  stableDisplayHistoryCache.set(displayHistory, cached);
  return cached;
}

const projectHeadSignatureCache = new WeakMap<object, string>();
function projectHeadSignature(project: Data): string {
  let cached = projectHeadSignatureCache.get(project);
  if (cached !== undefined) return cached;
  // 剔除大体积且轮次渲染不消费的目录数组（summaries/models/profiles）或按稳定对象引用缓存，避免每帧序列化数十 KB JSON。
  const {
    state: _state,
    summaries: _summaries,
    models,
    profiles,
    configurations,
    outcomes,
    ...rest
  } = project;
  cached = `${JSON.stringify(rest)}\0${stableJson(models)}\0${stableJson(profiles)}\0${stableJson(configurations)}\0${stableJson(outcomes)}`;
  projectHeadSignatureCache.set(project, cached);
  return cached;
}

const stateHeadSignatureCache = new WeakMap<object, string>();
function stateHeadSignature(state: Data | undefined): string {
  if (!state || typeof state !== "object") return "";
  let cached = stateHeadSignatureCache.get(state);
  if (cached !== undefined) return cached;
  const { threads: _threads, tasks, queues, interactions, ...rest } = state;
  cached = `${JSON.stringify(rest)}\0${stableJson(tasks)}\0${stableJson(queues)}\0${stableJson(interactions)}`;
  stateHeadSignatureCache.set(state, cached);
  return cached;
}

/**
 * 旧轮次重渲染的条件：轮次本身或它读取的会话上下文变了。项目头、线程头按内容比较
 * （投影每个增量都会重建它们）；其他线程按引用比较，当前线程的轮次由各轮自己比较。
 */
export { identity as turnIdentity };
export function turnContextStamp(project: Data, localThread: Data, extra: unknown[], live: object) {
  // 剔除流式输出期间每帧递增且旧轮次渲染不读取的易变元数据（updatedAt/preview/activity/promptPrediction/displayHistory.revision），
  // 防止单条回复流式生成时使全部历史轮次的 MemoTurn 缓存失效。
  const {
    turns: _turns,
    updatedAt: _updatedAt,
    preview: _preview,
    activity: _activity,
    displayHistory,
    desktop,
    ...threadHead
  } = localThread;
  const stableDesktop =
    desktop && typeof desktop === "object"
      ? (({ promptPrediction: _promptPrediction, ...rest }) => rest)(desktop)
      : desktop;
  const threads = (project.state?.threads ?? {}) as Record<string, Data>;
  const others: Array<string | number> = [];
  for (const key in threads) {
    const thread = threads[key];
    if (thread && thread.id !== localThread.id) others.push(identity(thread));
  }
  return `${projectHeadSignature(project)}\x1e${stateHeadSignature(project.state)}\x1e${JSON.stringify(
    [threadHead, stableDesktop, others, extra, Object.keys(live)],
  )}\x1e${displayHistorySignature(displayHistory)}`;
}

/** 函数在跳过渲染的旧轮次里仍调用最新版本；只在有无变化时改变引用。 */
export function useLiveFunctions<T extends Record<string, unknown>>(functions: T): T {
  const current = useRef(functions);
  current.current = functions;
  const wrappers = useRef(new Map<string, unknown>());
  const result: Record<string, unknown> = {};
  for (const key of Object.keys(functions)) {
    if (typeof functions[key] !== "function") continue;
    if (!wrappers.current.has(key))
      wrappers.current.set(key, (...args: unknown[]) =>
        (current.current[key] as (...args: unknown[]) => unknown)(...args),
      );
    result[key] = wrappers.current.get(key);
  }
  return result as T;
}

/** 轮次与上下文戳都没变时复用上次的渲染结果；render 每次都是最新闭包。 */
export const MemoTurn = memo(
  ({ render }: { turn: Data; stamp: string; render: () => ReactNode }) => render(),
  (previous, next) => previous.turn === next.turn && previous.stamp === next.stamp,
);

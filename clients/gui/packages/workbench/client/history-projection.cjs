// @ts-check
"use strict";
const { modelRecord } = require("@areal/workbench/core-model-contract");
/**
 * 合并跨页加载的同轮 trace：保留当前实时状态与新增活动，
 * 同时采纳旧页回读时由 Core 把隐藏 ModelContext 锚点修正后的公开 afterItemId。
 * @param {import('@areal/workbench/core-model-contract').CoreTurn['trace']} olderTrace
 * @param {import('@areal/workbench/core-model-contract').CoreTurn['trace']} currentTrace
 * @param {import('@areal/workbench/core-model-contract').CoreItem[]} items
 * @returns {import('@areal/workbench/core-model-contract').CoreTurn['trace']}
 */
function mergeTurnTrace(olderTrace, currentTrace, items) {
  if (!modelRecord(currentTrace)) return olderTrace;
  if (!modelRecord(olderTrace) || !Array.isArray(olderTrace.activities)) return currentTrace;
  if (!Array.isArray(currentTrace.activities)) return currentTrace;
  const residentIds = new Set(items.map((item) => item.id));
  /** @type {Map<string, Record<string, unknown>>} */
  const olderById = new Map();
  for (const entry of olderTrace.activities) {
    if (modelRecord(entry) && typeof entry.id === "string") olderById.set(entry.id, entry);
  }
  let changed = false;
  const activities = currentTrace.activities.map((entry) => {
    if (!modelRecord(entry) || typeof entry.id !== "string") return entry;
    const currentAfter = typeof entry.afterItemId === "string" ? entry.afterItemId : null;
    if (currentAfter && residentIds.has(currentAfter)) return entry;
    const older = olderById.get(entry.id);
    if (!older || !Object.prototype.hasOwnProperty.call(older, "afterItemId")) return entry;
    const olderAfter = typeof older.afterItemId === "string" ? older.afterItemId : null;
    if (
      (olderAfter && residentIds.has(olderAfter)) ||
      (olderAfter === null && currentAfter !== null)
    ) {
      changed = true;
      return { ...entry, afterItemId: olderAfter };
    }
    return entry;
  });
  return changed ? { ...currentTrace, activities } : currentTrace;
}

/** @param {import('@areal/workbench/core-model-contract').CoreThread} thread @param {Array<Pick<import('./desktop-contract/conversation-history.cjs').HistoryEntry,'sourceTurnId'|'sourceItemId'|'turn'|'item'> & {sourceTurnStatus?:string}>} entries */
function mergeHistory(thread, entries) {
  /** @type {Map<string,import('./desktop-contract/conversation-history.cjs').HistoryTurn>} */
  const turns = new Map();
  for (const entry of entries) {
    const turn = turns.get(entry.sourceTurnId) ?? {
      ...entry.turn,
      id: entry.sourceTurnId,
      status: entry.sourceTurnStatus,
      items: [],
    };
    if (!turn.items.some((item) => item.id === entry.sourceItemId)) turn.items.push(entry.item);
    turns.set(turn.id, turn);
  }
  // 只有页内新出现的轮次排在已显示轮次之前（向上分页）；已显示的轮次保持原顺序，
  // 补全最新一轮时它不会越过已显示的上一轮。
  const shown = new Set((thread.turns ?? []).map((turn) => turn.id));
  const merged = (thread.turns ?? []).map((current) => {
    const older = turns.get(current.id);
    const currentItems = current.items ?? [];
    if (!older) return { ...current, items: currentItems };
    const currentPositions = new Map(currentItems.map((item, index) => [item.id, index]));
    /** @type {import('@areal/workbench/core-model-contract').CoreItem[]} */
    const items = [];
    let position = 0;
    // 重叠条目确定新历史的位置；条目正文及未进入快照的实时尾部沿用当前版本。
    for (const item of older.items) {
      const shared = currentPositions.get(item.id);
      if (shared === undefined) items.push(item);
      else {
        items.push(...currentItems.slice(position, shared + 1));
        position = shared + 1;
      }
    }
    items.push(...currentItems.slice(position));
    const trace = mergeTurnTrace(older.trace, current.trace, items);
    return trace !== undefined
      ? { ...older, ...current, trace, items }
      : { ...older, ...current, items };
  });
  return {
    ...thread,
    turns: [...[...turns.values()].filter((turn) => !shown.has(turn.id)), ...merged],
  };
}
/** @param {{pages:Array<{pageId:string,data:import('./desktop-contract/conversation-history.cjs').HistoryEntry[]}>,pageRecords:Array<{id:string,items:Array<{turnId?:string}>}>,baselineFirstItemId?:string}} window */
function historyGaps(window) {
  const cached = new Map(window.pages.map((page) => [page.pageId, page]));
  const gaps = [];
  let beforeItemId = window.baselineFirstItemId;
  for (let index = 0; index < window.pageRecords.length; index++) {
    const record = window.pageRecords[index];
    const page = cached.get(record.id);
    if (page) {
      beforeItemId = page.data[0]?.sourceItemId ?? beforeItemId;
      continue;
    }
    const start = index;
    while (index + 1 < window.pageRecords.length && !cached.has(window.pageRecords[index + 1].id))
      index++;
    const topologyKnown = window.pageRecords
      .slice(start, index + 1)
      .every((record) => record.items.length > 0);
    const tailItem = topologyKnown ? window.pageRecords[start]?.items.at(-1) : undefined;
    const turnId =
      typeof tailItem?.turnId === "string" && tailItem.turnId ? tailItem.turnId : undefined;
    gaps.push({
      id: window.pageRecords[index === window.pageRecords.length - 1 ? start : index].id,
      beforeItemId,
      atTop: index === window.pageRecords.length - 1,
      topologyKnown,
      ...(turnId ? { turnId } : {}),
    });
  }
  return gaps;
}

/** @param {Record<string, unknown>} item */
function parsedCommandResult(item) {
  if (
    !["run_command", "verify_command", "read_process", "terminate_process"].includes(
      String(item.tool ?? ""),
    ) ||
    !Array.isArray(item.contentItems)
  )
    return {};
  for (const part of item.contentItems) {
    if (!modelRecord(part) || typeof part.text !== "string") continue;
    try {
      const value = JSON.parse(part.text);
      if (modelRecord(value)) return value;
    } catch {
      /* 非 JSON 输出保留给详情查看。 */
    }
  }
  return {};
}

/** @param {Record<string, unknown>} item @param {string | undefined} turnStatus */
function isOmittedFailedTool(item, turnStatus) {
  if (item.type !== "dynamicToolCall") return false;
  const result = parsedCommandResult(item);
  // 含进程状态的 read_process 隶属对应的 run_command，避免与启动记录重复计失败。
  if (
    item.tool === "read_process" &&
    (["running", "exited", "unknown"].includes(String(result.state ?? "")) ||
      ["running", "succeeded", "failed", "terminated", "cancelled", "interrupted"].includes(
        String(result.commandStatus ?? ""),
      ))
  ) {
    return false;
  }
  const execution = modelRecord(item.execution) ? item.execution : undefined;
  const outcome = String(execution?.outcome ?? item.status ?? "");
  const stopped =
    ["interrupted", "cancelled"].includes(outcome) ||
    result.stopReason === "process terminated" ||
    ["interrupted", "cancelled"].includes(String(result.commandStatus ?? "")) ||
    (result.commandStatus === "terminated" &&
      result.stopReason == null &&
      item.success !== false &&
      !["failed", "error"].includes(outcome));
  const unsettled = result.state === "unknown" || ["unknown", "pending"].includes(outcome);
  const failed =
    !stopped &&
    !unsettled &&
    (result.stopReason != null ||
      result.commandStatus === "terminated" ||
      ["failed", "error"].includes(outcome) ||
      item.success === false ||
      (typeof execution?.exitCode === "number" && execution.exitCode !== 0) ||
      result.commandStatus === "failed" ||
      (typeof result.exitCode === "number" && result.exitCode !== 0));
  if (!failed) return false;
  // 已完成轮次中仅表示路径不存在的 fs_stat 探测不计入回合失败数，与 TurnElapsed 保持一致。
  if (turnStatus === "completed" && item.tool === "fs_stat" && item.success === false) {
    const first = Array.isArray(item.contentItems) ? item.contentItems[0] : undefined;
    if (
      modelRecord(first) &&
      (first.type === "inputText" || first.type === "text") &&
      typeof first.text === "string"
    ) {
      try {
        const parsed = JSON.parse(first.text);
        if (modelRecord(parsed) && modelRecord(parsed.error) && parsed.error.code === "NOT_FOUND")
          return false;
      } catch {
        /* 非结构化文本按真实失败保留。 */
      }
    }
  }
  return true;
}

/** @param {import('./desktop-contract/conversation-history.cjs').HistoryEntry[]} entries */
function pageTopology(entries) {
  return entries.map(({ sourceTurnId: turnId, sourceItemId: itemId, sourceTurnStatus, item }) => {
    const deferredTool = item.type === "historyDeferred" && item.originalType === "dynamicToolCall";
    const effectiveType = deferredTool ? "dynamicToolCall" : item.type;
    const toolItem = deferredTool && modelRecord(item.preview) ? item.preview : item;
    const failed = isOmittedFailedTool(toolItem, sourceTurnStatus);
    return {
      turnId,
      itemId,
      type: effectiveType,
      phase: item.phase,
      activityBreak:
        effectiveType === "dynamicToolCall" &&
        toolItem.status === "completed" &&
        toolItem.success === true &&
        [
          "agent_spawn",
          "agent_spawn_configured",
          "agent_wait",
          "agent_wait_any",
          "agent_wait_all",
        ].includes(String(toolItem.tool)) &&
        Array.isArray(toolItem.contentItems) &&
        toolItem.contentItems.some((part) => {
          if (!modelRecord(part) || !["inputText", "text"].includes(String(part.type)))
            return false;
          try {
            const value = JSON.parse(String(part.text));
            if (["agent_spawn", "agent_spawn_configured"].includes(String(toolItem.tool)))
              return (
                typeof value?.threadId === "string" &&
                !!value.threadId &&
                !value.threadId.startsWith("workgroup:")
              );
            const reports = Array.isArray(value?.completed) ? value.completed : [value];
            return reports.some(
              (/** @type {Record<string, unknown>|null} */ report) =>
                typeof report?.threadId === "string" &&
                !!report.threadId &&
                report.settled === true &&
                report.timedOut !== true &&
                ["completed", "failed", "interrupted", "cancelled"].includes(String(report.status)),
            );
          } catch {
            return false;
          }
        }),
      visible:
        effectiveType !== "agentMessage" || (typeof item.text === "string" && !!item.text.trim()),
      answers:
        effectiveType === "dynamicToolCall" &&
        toolItem.tool === "ask_user_question" &&
        toolItem.status === "completed" &&
        toolItem.success === true &&
        Array.isArray(toolItem.contentItems) &&
        toolItem.contentItems.some((part) => {
          if (!modelRecord(part)) return false;
          try {
            const value = JSON.parse(String(part.text));
            const questions = modelRecord(toolItem.arguments)
              ? toolItem.arguments.questions
              : undefined;
            return (
              Array.isArray(questions) &&
              questions.length > 0 &&
              questions.every(
                (question) =>
                  modelRecord(question) &&
                  typeof question.id === "string" &&
                  typeof value?.answers?.[question.id] === "string",
              )
            );
          } catch {
            return false;
          }
        }),
      ...(failed ? { failed: true } : {}),
    };
  });
}

module.exports = { mergeHistory, historyGaps, pageTopology };

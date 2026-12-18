import { conversationContentToText, projectConversationContent } from "../conversationContent.js";
import { turnTimelineNotices } from "../conversationEvents.js";
import {
  executionSegments,
  progressGroups,
  splitInlineThinking,
  toolPresentation,
} from "../conversationPresentation.js";
import { dataItems, recordItems } from "../data-shapes.js";
import type { Data } from "../services.js";
import type { ThreadFindMatch, ThreadFindTargetKind } from "./transcriptHandle.js";

/** 会话内查找允许收集的最大常驻命中数；超出时标记 capped 并在查找栏显式提示。 */
export const MAX_FIND_MATCHES = 2000;

export type ThreadFindScope = "resident";

export type ThreadFindResult = {
  readonly matches: readonly ThreadFindMatch[];
  readonly capped: boolean;
  readonly scope: ThreadFindScope;
};

export type ThreadFindOptions = {
  readonly maxMatches?: number;
};

type IndexedTarget = {
  readonly turnId: string;
  readonly itemId: string;
  readonly targetKind: ThreadFindTargetKind;
  readonly text: string;
  readonly collapsedAncestorIds?: readonly string[];
};

/**
 * 将 Markdown 片段投影为接近真实渲染 DOM 的纯文本（保留链接标签、代码正文、图片 alt 与原生内容块文本），
 * 使模型层命中偏移与渲染后文本节点里的出现序号一致。
 */
export function projectMarkdownToPlainText(markdown: string): string {
  if (!markdown) return "";
  const lines = markdown.split(/\r?\n/);
  const output: string[] = [];
  let fence: { marker: string; size: number } | undefined;

  for (const rawLine of lines) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})([^\r\n]*)$/.exec(rawLine);
    if (!fence && fenceMatch) {
      fence = { marker: fenceMatch[1][0], size: fenceMatch[1].length };
      continue;
    }
    if (
      fence &&
      fenceMatch &&
      fenceMatch[1][0] === fence.marker &&
      fenceMatch[1].length >= fence.size &&
      !fenceMatch[2].trim()
    ) {
      fence = undefined;
      continue;
    }
    if (fence) {
      output.push(rawLine);
      continue;
    }

    let line = rawLine;
    // 剥离标题、引用、无序/有序列表与水平线前缀。
    line = line.replace(/^ {0,3}#{1,6}\s+/, "");
    line = line.replace(/^ {0,3}(?:>\s?)+/, "");
    line = line.replace(/^ {0,3}(?:[-*+]|\d+[.)])\s+/, "");
    if (/^ {0,3}(?:[-*_]\s*){3,}$/.test(line)) {
      output.push("");
      continue;
    }

    // 剥离行内代码反引号，保留代码内容。
    line = line.replace(/`([^`\n]+)`/g, "$1");
    // 图片保留 alt 文案。
    line = line.replace(/!\[([^\]]*)\]\([^)\n]*\)/g, "$1");
    // 链接保留可见标签文本（DOM 文本节点只含标签而不含 href）。
    line = line.replace(/\[([^\]]+)\]\([^)\n]*\)/g, "$1");
    // 自动链接 <https://...>
    line = line.replace(/<(https?:\/\/[^>\s]+)>/g, "$1");
    // 粗体、斜体、删除线（避免误拆 snake_case 标识符）。
    line = line.replace(/\*\*([^*\n]+)\*\*/g, "$1");
    line = line.replace(/__([^_\n]+)__/g, "$1");
    line = line.replace(/~~([^~\n]+)~~/g, "$1");
    line = line.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "$1");
    line = line.replace(/(?<![\w])_([^_\n]+)_(?![\w])/g, "$1");
    // 还原转义字符。
    line = line.replace(/\\([\\`*_{}[\]()#+\-.!~])/g, "$1");
    output.push(line);
  }

  return output.join("\n");
}

/** 投影用户消息的可见文本（跳过内部 mcpContent 装饰段）。 */
export function projectUserMessageText(item: Data): string {
  const parts = dataItems(item.content);
  const raw = parts
    .filter((part) => part.type === "text" && !part.mcpContent)
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .filter(Boolean)
    .join("\n");
  return projectMarkdownToPlainText(raw);
}

/** 投影助手消息的可见文本（剥离开头隐藏 `<think>` 块并转换原生内容块与 Markdown 语法）。 */
export function projectAgentMessageText(item: Data, turnStatus?: string): string {
  const rawText = typeof item.text === "string" ? item.text : "";
  if (!rawText.trim()) return "";
  const streaming = turnStatus === "inProgress";
  const split = splitInlineThinking(rawText, streaming);
  const visible = split ? split.visible : rawText;
  if (!visible.trim()) return "";
  const blocks = projectConversationContent(visible, turnStatus === "completed", streaming);
  return projectMarkdownToPlainText(conversationContentToText(blocks));
}

/** 投影问答确认块（`[data-question-answer]`）的标题与回答文本。 */
export function projectQuestionAnswerText(item: Data): string {
  const questions = dataItems(item.questions);
  const answers = item.answers && typeof item.answers === "object" ? item.answers : {};
  const parts: string[] = [];
  for (const question of questions) {
    if (typeof question.title === "string" && question.title.trim()) {
      parts.push(question.title);
    }
    const answer = typeof question.id === "string" ? answers[question.id] : undefined;
    if (typeof answer === "string" && answer.trim()) {
      parts.push(answer);
    }
  }
  return parts.join("\n");
}

function collectToolDetailText(entry: Data): { summary: string; detail: string } {
  const summaryParts: string[] = [];
  const detailParts: string[] = [];

  try {
    const view = toolPresentation(entry);
    if (view.detail) summaryParts.push(view.detail);
    if (view.displayDetail && view.displayDetail !== view.detail) {
      detailParts.push(view.displayDetail);
    }
  } catch {
    // 最小化测试夹具可能缺少完整工具字段，安全回退到基础字段提取。
  }

  if (typeof entry.tool === "string" && entry.tool.trim()) {
    summaryParts.push(entry.tool);
  }

  const args = entry.arguments && typeof entry.arguments === "object" ? entry.arguments : undefined;
  if (args) {
    for (const key of ["path", "command", "query", "pattern", "url", "text", "patch"]) {
      const value = args[key];
      if (typeof value === "string" && value.trim()) {
        detailParts.push(value);
      }
    }
    for (const file of recordItems(args.files)) {
      if (typeof file.path === "string" && file.path.trim()) detailParts.push(file.path);
      if (typeof file.text === "string" && file.text.trim()) detailParts.push(file.text);
      for (const patch of recordItems(file.patches)) {
        if (typeof patch.oldText === "string") detailParts.push(patch.oldText);
        if (typeof patch.newText === "string") detailParts.push(patch.newText);
      }
    }
  }

  const processRecords = recordItems(entry.processRecords ?? [entry]);
  for (const record of processRecords) {
    for (const contentItem of recordItems(record.contentItems)) {
      if (typeof contentItem.text === "string" && contentItem.text.trim()) {
        detailParts.push(contentItem.text);
      }
    }
  }

  const dedupeJoin = (values: string[]) => {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const value of values) {
      const trimmed = value.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
    }
    return out.join("\n");
  };

  return {
    summary: dedupeJoin(summaryParts),
    detail: dedupeJoin(detailParts),
  };
}

// 仅查找时按从近到远的顺序补齐常驻工具预览。总量限制为一个历史分片，
// 超大条目继续由用户显式展开，禁止为了查找翻页或挂载折叠正文。
export function deferredFindItems(turns: readonly Data[]) {
  const ids: string[] = [];
  let remaining = 128 * 1024;
  for (const turn of turns.toReversed()) {
    for (const item of dataItems(turn.items).toReversed()) {
      if (
        item.type !== "historyDeferred" ||
        item.originalType !== "dynamicToolCall" ||
        item.historyOmitted ||
        !item.id ||
        !Number.isSafeInteger(item.totalBytes) ||
        item.totalBytes <= 0 ||
        item.totalBytes > remaining
      )
        continue;
      ids.push(item.id);
      remaining -= item.totalBytes;
    }
  }
  return ids;
}

function collectTurnTargets(turn: Data): IndexedTarget[] {
  const turnId = typeof turn.id === "string" ? turn.id : "";
  if (!turnId) return [];

  const allSegments = executionSegments(
    dataItems(turn.items),
    String(turn.status ?? "completed"),
    turnTimelineNotices(turn),
  );
  const finalMessage = allSegments.findLast(
    (item: Data) =>
      item.type === "agentMessage" && item.phase === "final_answer" && item.text?.trim(),
  );
  const tail = allSegments.findLast((item: Data) => item.type !== "timelineNotice");
  const unphasedReply =
    turn.status === "completed" &&
    tail?.type === "agentMessage" &&
    allSegments.every((item: Data) => item.type !== "agentMessage" || item.phase == null)
      ? tail
      : undefined;
  const responseMessage =
    finalMessage ??
    unphasedReply ??
    allSegments.findLast((item: Data) => item.type === "agentMessage" && item.text?.trim());
  const terminalReplyId =
    finalMessage?.id ??
    unphasedReply?.id ??
    (turn.status !== "inProgress" ? responseMessage?.id : undefined);

  const groups = progressGroups(allSegments, turnId, unphasedReply?.id, terminalReplyId);
  const targets: IndexedTarget[] = [];

  for (const group of groups) {
    const groupAncestors = group.progress ? [group.id] : [];
    for (const { item } of group.entries) {
      if (!item || item.historyOmitted) continue;

      if (item.type === "userMessage" && typeof item.id === "string") {
        const text = projectUserMessageText(item);
        if (text.trim()) {
          targets.push({
            turnId,
            itemId: item.id,
            targetKind: "side-item",
            text,
            collapsedAncestorIds: groupAncestors.length > 0 ? groupAncestors : undefined,
          });
        }
        continue;
      }

      if (item.type === "agentMessage" && typeof item.id === "string") {
        const text = projectAgentMessageText(item, turn.status);
        if (text.trim()) {
          targets.push({
            turnId,
            itemId: item.id,
            targetKind: "side-item",
            text,
            collapsedAncestorIds: groupAncestors.length > 0 ? groupAncestors : undefined,
          });
        }
        continue;
      }

      if (item.type === "questionAnswer" && typeof item.id === "string") {
        const text = projectQuestionAnswerText(item);
        if (text.trim()) {
          targets.push({
            turnId,
            itemId: item.id,
            targetKind: "question-answer",
            text,
            collapsedAncestorIds: groupAncestors.length > 0 ? groupAncestors : undefined,
          });
        }
        continue;
      }

      if (item.type === "executionGroup") {
        const execAncestors = [...groupAncestors, String(item.id ?? "")].filter(Boolean);
        for (const entry of dataItems(item.items)) {
          if (!entry || entry.historyOmitted || entry.type !== "dynamicToolCall") continue;
          const entryId = typeof entry.id === "string" ? entry.id : "";
          if (!entryId) continue;
          const { summary, detail } = collectToolDetailText(entry);
          const combined = detail
            ? summary && !detail.includes(summary)
              ? `${summary}\n${detail}`
              : detail
            : summary;
          if (!combined.trim()) continue;
          const ancestors = [...execAncestors, entryId];
          targets.push({
            turnId,
            itemId: entryId,
            targetKind: "side-item",
            text: combined,
            collapsedAncestorIds: ancestors,
          });
        }
      }
    }
  }

  return targets;
}

/**
 * 在常驻轮次列表的渲染文本投影上执行大小写不敏感查找：
 * - 覆盖 userMessage、agentMessage（Markdown/链接/行内思考剥离）、questionAnswer、dynamicToolCall（含嵌套折叠组）；
 * - 精确映射同块内重复词的 occurrenceIndex 与起止字符偏移；
 * - 命中超过 MAX_FIND_MATCHES（2000）时立即截断并返回 capped=true，明确标示仅搜索常驻历史。
 */
export function indexThreadFindMatches(
  turns: readonly Data[] | undefined,
  query: string,
  options?: ThreadFindOptions,
): ThreadFindResult {
  const needle = query.trim();
  if (!needle || !turns?.length) {
    return { matches: [], capped: false, scope: "resident" };
  }

  const maxMatches = Math.max(1, options?.maxMatches ?? MAX_FIND_MATCHES);
  const normalizedNeedle = needle.toLowerCase();
  const needleLength = normalizedNeedle.length;
  const matches: ThreadFindMatch[] = [];
  let capped = false;

  for (const turn of turns) {
    if (!turn || typeof turn !== "object") continue;
    const targets = collectTurnTargets(turn);
    for (const target of targets) {
      const normalizedText = target.text.toLowerCase();
      let searchFrom = 0;
      let occurrenceIndex = 0;
      while (searchFrom <= normalizedText.length - needleLength) {
        const foundAt = normalizedText.indexOf(normalizedNeedle, searchFrom);
        if (foundAt < 0) break;
        if (matches.length >= maxMatches) {
          capped = true;
          return { matches, capped, scope: "resident" };
        }
        const endOffset = foundAt + needleLength;
        matches.push({
          id: `${target.turnId}:${target.itemId}:${occurrenceIndex}`,
          turnId: target.turnId,
          itemId: target.itemId,
          targetKind: target.targetKind,
          occurrenceIndex,
          startOffset: foundAt,
          endOffset,
          matchedText: target.text.slice(foundAt, endOffset),
          ...(target.collapsedAncestorIds?.length
            ? { collapsedAncestorIds: target.collapsedAncestorIds }
            : {}),
        });
        occurrenceIndex += 1;
        searchFrom = endOffset;
      }
    }
  }

  return { matches, capped, scope: "resident" };
}

/** 根据条目 ID（含合并后的 processRecords 与 question-answer 投影 ID）在常驻轮次中定位所属 turnId。 */
export function findTurnIdForItemId(
  turns: readonly Data[] | undefined,
  itemId: string | undefined,
): string | undefined {
  if (!itemId || !turns?.length) return undefined;
  const qaToolId = itemId.startsWith("question-answer:")
    ? itemId.slice("question-answer:".length)
    : undefined;

  for (const turn of turns) {
    if (!turn || typeof turn !== "object" || typeof turn.id !== "string") continue;
    for (const item of dataItems(turn.items)) {
      if (item.id === itemId || (qaToolId && item.id === qaToolId)) {
        return turn.id;
      }
      if (item.callId === itemId) {
        return turn.id;
      }
      for (const record of recordItems(item.processRecords)) {
        if (record.id === itemId || record.callId === itemId) {
          return turn.id;
        }
      }
    }
  }
  return undefined;
}

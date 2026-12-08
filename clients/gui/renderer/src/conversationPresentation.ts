import type { MessageId, Translate } from "./i18n/IntlProvider.js";
import { runningCompaction, type TurnTimelineNotice } from "./conversationEvents.js";
import type { Data } from "./services.js";

const recordItems = (value: unknown): Data[] =>
  Array.isArray(value)
    ? value.filter((item): item is Data => !!item && typeof item === "object")
    : [];
const stringItems = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];

export function goalBudgetMessage(reason: string | null | undefined): string | undefined {
  if (reason === "GOAL_TOKEN_BUDGET") return "Token 预算不足，无法继续执行。请调整预算后恢复。";
  if (reason === "GOAL_TIME_BUDGET") return "已达到目标活动时间上限，请调整停止条件后恢复。";
  return undefined;
}

type ToolKind = "read" | "edit" | "search" | "list" | "command" | "wait" | "tool";
// Only established public tools get semantic categories. Unknown/plugin tools
// retain their names; a name containing "read" does not establish its behavior.
const toolKinds: Readonly<Record<string, ToolKind>> = {
  fs_stat: "read",
  fs_read: "read",
  read_file: "read",
  skill_load: "read",
  skill_resource_read: "read",
  skill_read: "read",
  plan_read: "read",
  fs_create: "edit",
  fs_write: "edit",
  fs_apply_patch: "edit",
  fs_apply_patches: "edit",
  write_file: "edit",
  edit_file: "edit",
  edit_files: "edit",
  apply_patch: "edit",
  fs_list: "list",
  search_files: "search",
  run_command: "command",
  verify_command: "command",
  terminate_process: "command",
  read_process: "read",
  wait_process: "wait",
  agent_wait: "wait",
  agent_wait_any: "wait",
};
const specificActions: Readonly<Record<string, string>> = {
  fs_stat: "检查文件状态",
  environment_info: "查看运行环境",
  skill_read: "读取技能",
  plan_read: "读取计划",
  read_process: "读取进程输出",
  terminate_process: "停止进程",
  browser_v1: "使用浏览器",
  agent_spawn: "创建子智能体",
  agent_spawn_configured: "创建子智能体",
  agent_wait: "等待子智能体",
  agent_wait_any: "等待子智能体",
  tool_program: "批量执行操作",
  tool_search: "查找工具",
  development_service_start: "启动预览服务",
  development_service_inspect: "检查预览服务",
};
function hasToolImage(item: Data): boolean {
  return (
    item.status === "completed" &&
    item.success === true &&
    !!recordItems(item.contentItems).some(
      (part: Data) => part.type === "arealMedia" && part.modality === "image" && part.media?.uri,
    )
  );
}
function toolAction(item: Data): string {
  if (hasToolImage(item)) return "查看图片";
  if (Object.hasOwn(specificActions, item.tool)) return specificActions[item.tool];
  const { kind } = toolPresentation(item);
  return kind === "tool" && item.tool ? `调用 ${item.tool}` : categoryLabels[kind];
}
const categoryLabels: Record<ToolKind, string> = {
  read: "读取文件",
  edit: "修改文件",
  search: "查找文件",
  list: "列出目录",
  command: "运行命令",
  wait: "等待任务",
  tool: "调用工具",
};

// 行动作的语义标识；文字由 chat.activity.action 按界面语言给出。
const specificVerbs: Readonly<Record<string, string>> = {
  fs_stat: "stat",
  environment_info: "environment",
  skill_read: "skillRead",
  plan_read: "planRead",
  read_process: "readProcess",
  terminate_process: "terminateProcess",
  browser_v1: "browser",
  agent_spawn: "agentSpawn",
  agent_spawn_configured: "agentSpawn",
  agent_wait: "agentWait",
  agent_wait_any: "agentWait",
  tool_program: "program",
  tool_search: "toolSearch",
  development_service_start: "devServiceStart",
  development_service_inspect: "devServiceInspect",
};
export function toolVerb(item: Data): string {
  if (hasToolImage(item)) return "image";
  if (Object.hasOwn(specificVerbs, item.tool)) return specificVerbs[item.tool];
  if (item.tool === "fs_create") return "create";
  return toolPresentation(item).kind;
}
type Tense = "running" | "done" | "plain";
export function toolActionText(item: Data, tense: Tense, t: Translate): string {
  return t("chat.activity.action", { tense, verb: toolVerb(item), name: item.tool ?? "" });
}

const exploreTools = new Set([
  "fs_stat",
  "environment_info",
  "fs_read",
  "read_file",
  "skill_load",
  "skill_resource_read",
  "skill_read",
  "plan_read",
  "fs_list",
  "search_files",
  "tool_search",
]);
/**
 * 工具所属的工作阶段（CONV-ACTIVITY-01）：只读的读取、搜索、列目录、读技能/计划合为“探索”，
 * 命令与进程为“运行命令”，写入为“修改文件”；浏览器、图片结果、等待各自成阶段，
 * 其他工具按同名合并。阶段只是展示派生，不改变条目身份与顺序。
 */
export function activityStage(item: Data): string {
  if (hasToolImage(item)) return "查看图片";
  if (exploreTools.has(item.tool)) return "探索";
  if (item.tool === "browser_v1") return "使用浏览器";
  if (item.tool === "tool_program") return "批量执行操作";
  if (item.tool === "development_service_start") return "启动预览服务";
  if (item.tool === "development_service_inspect") return "检查预览服务";
  if (Object.hasOwn(specificActions, item.tool) && item.tool.startsWith("agent_"))
    return specificActions[item.tool];
  const { kind } = toolPresentation(item);
  if (kind === "command" || item.tool === "read_process") return "运行命令";
  if (kind === "edit") return "修改文件";
  if (kind === "wait") return "等待任务";
  return item.tool ? `调用 ${item.tool}` : "调用工具";
}

/** 阶段段的图标与阶段一一对应，段内混合类型时不随首个子项变化。 */
export function activityStageIcon(stage: string | null): string {
  return (
    (
      {
        探索: "search",
        运行命令: "command",
        修改文件: "edit",
        使用浏览器: "globe",
        查看图片: "image",
        等待任务: "wait",
      } as Record<string, string>
    )[stage ?? ""] ?? "tool"
  );
}

/**
 * 两段可见文字之间的工具调用合成一组（CONV-ACTIVITY-01），不论读、改还是运行命令。
 * 工具序列中间夹杂的思考组留在同一活动组内保持原顺序（避免推理模型每步一思考打碎分组），
 * 组前/组后的独立思考组以及子代理创建与完成等行仍各自成段并打断分组。
 */
export function activityRuns(
  rows: Data[],
  isBreaker: (item: Data) => boolean = () => false,
): { id: string; key: string | null; items: Data[] }[] {
  const runs: { id: string; key: string | null; items: Data[] }[] = [];
  let boundary = "start";
  let pendingReasoning: Data[] = [];
  const flushPendingReasoning = () => {
    for (const entry of pendingReasoning) {
      runs.push({ id: entry.id, key: null, items: [entry] });
      if (entry.type !== "historyPageGap") boundary = entry.id;
    }
    pendingReasoning = [];
  };
  for (const item of rows) {
    const last = runs.at(-1);
    if (item.type === "historyPageGap" && item.topologyKnown) {
      if (pendingReasoning.length) pendingReasoning.push(item);
      else if (last) last.items.push(item);
      else runs.push({ id: item.id, key: null, items: [item] });
      continue;
    }
    if (item.type === "reasoningGroup" && last?.key != null) {
      pendingReasoning.push(item);
      continue;
    }
    const key =
      item.type === "dynamicToolCall" && !item.historyActivityBreak && !isBreaker(item)
        ? "工具"
        : null;
    if (key !== null && last?.key === key) {
      if (pendingReasoning.length) {
        last.items.push(...pendingReasoning);
        pendingReasoning = [];
      }
      last.items.push(item);
    } else {
      flushPendingReasoning();
      runs.push({ id: key === null ? item.id : `tools:${boundary}`, key, items: [item] });
      if (key === null) boundary = item.id;
    }
  }
  flushPendingReasoning();
  return runs;
}

// 组标题短语的固定顺序：改动最值得注意，其次是其他工具，再是探索，命令最后。
const STAGE_RANK: Record<string, number> = { 修改文件: 0, 探索: 2, 运行命令: 3 };
const stageRank = (stage: string) => STAGE_RANK[stage] ?? 1;
const STAGE_RUN_KEY: Record<
  string,
  "chat.activity.run.explore" | "chat.activity.run.commands" | "chat.activity.run.wait"
> = {
  探索: "chat.activity.run.explore",
  运行命令: "chat.activity.run.commands",
  等待任务: "chat.activity.run.wait",
};

/** 组内出现的阶段，按标题顺序排列；同一顺位按首次出现。仅统计工具项，跳过夹在其中的思考组与分页占位。 */
export function activityRunStages(run: { items: Data[] }): string[] {
  const tools = run.items.filter(
    (item) => item.type !== "reasoningGroup" && item.type !== "historyPageGap",
  );
  const stages = [...new Set(tools.map(activityStage))];
  return stages.sort((a, b) => stageRank(a) - stageRank(b));
}

/** 生成活动组折叠标题；中间工具失败留在展开后的单步详情中，不在组标题汇总计数或标红。 */
export function activityRunHeading(
  run: { key: string | null; items: Data[] },
  t: Translate,
): { label: string } {
  if (run.key === null) return { label: t("chat.activity.run.generic", { tense: "done" }) };
  const tools = run.items.filter(
    (item) => item.type !== "reasoningGroup" && item.type !== "historyPageGap",
  );
  const views = tools.map((item) => ({ item, view: toolPresentation(item) }));
  // 等待审批、用户拒绝或参数/权限拦截均未进入实际执行，不纳入过去式阶段短语，避免误报“已修改文件”或“已运行命令”。
  const executedViews = views.filter(
    ({ view }) => view.state !== "awaiting" && view.state !== "denied" && !view.failureKind,
  );
  const executedItems = executedViews.map(({ item }) => item);
  if (executedItems.length === 0) {
    const hasAwaiting = views.some(({ view }) => view.state === "awaiting");
    if (hasAwaiting) {
      return { label: t("chat.progress.awaiting") };
    }
    const hasDenied = views.some(({ view }) => view.state === "denied");
    if (hasDenied) {
      return { label: t("chat.activity.status", { state: "denied" }) };
    }
    const failureKinds = [
      ...new Set(
        views
          .map(({ view }) => view.failureKind)
          .filter((kind): kind is NonNullable<typeof kind> => !!kind),
      ),
    ];
    if (failureKinds.length > 0) {
      const labels = failureKinds.map((kind, index) => {
        const text = t("chat.activity.status", { state: kind });
        return index ? text.charAt(0).toLowerCase() + text.slice(1) : text;
      });
      return { label: labels.join(t("chat.activity.part.separator")) };
    }
    return { label: t("chat.activity.run.generic", { tense: "done" }) };
  }
  const phrases: string[] = [];
  for (const stage of activityRunStages({ items: executedItems })) {
    if (stageRank(stage) === 0) {
      const editViews = executedViews.filter(({ item }) => activityStage(item) === stage);
      const paths = new Set(
        editViews.flatMap(({ item, view }) => appliedEditPaths(item, view)).filter(Boolean),
      );
      const hasSucceededOrRunningEdit = editViews.some(
        ({ view }) => view.state === "completed" || view.running,
      );
      // 全部编辑调用均未生效（如 CONFLICT 失败）时绝不输出肯定式“已修改文件”。
      if (paths.size === 0 && !hasSucceededOrRunningEdit) continue;
      phrases.push(t("chat.activity.run.edits", { tense: "done", count: paths.size }));
      continue;
    }
    const runKey = STAGE_RUN_KEY[stage];
    if (runKey) {
      phrases.push(t(runKey, { tense: "done" }));
      continue;
    }
    phrases.push(
      toolActionText(
        executedItems.find((item) => activityStage(item) === stage)!,
        "done",
        t,
      ),
    );
  }
  if (phrases.length === 0) {
    if (executedViews.some(({ view }) => view.state === "unsettled")) {
      return { label: t("chat.activity.status", { state: "unsettled" }) };
    }
    if (executedViews.some(({ view }) => view.failed)) {
      return { label: t("chat.activity.status", { state: "failed" }) };
    }
    if (executedViews.some(({ view }) => view.state === "stopped")) {
      return { label: t("chat.activity.status", { state: "stopped" }) };
    }
    return { label: t("chat.activity.run.generic", { tense: "done" }) };
  }
  // 英文短语接在逗号后时首字母小写（“Edited 2 files, explored”）；中文不受影响。
  const label = [...new Set(phrases)]
    .map((phrase, index) => (index ? phrase.charAt(0).toLowerCase() + phrase.slice(1) : phrase))
    .join(t("chat.activity.part.separator"));
  return { label };
}

/**
 * 组标题是过去式短语串，例如“已修改 2 个文件，已探索，已运行命令”。只有修改文件带去重后的
 * 已完成文件数；其余阶段与中间工具失败不计数。进行中的状态只由回合末尾一行表达
 * （CONV-STATUS-01），标题不随子项运行而切换时态。
 */
export function activityRunLabel(
  run: { key: string | null; items: Data[] },
  t: Translate,
  _turnStatus?: string,
): string {
  return activityRunHeading(run, t).label;
}

/**
 * 回合末尾状态只用一行（CONV-STATUS-01）：对象取第一条非空行并折叠空白；
 * heredoc 保留到起始标记为止，脚本正文不进入状态。完整对象仍在活动行和命令详情里。
 */
export function statusTarget(detail: string | undefined): string | undefined {
  const lines = (detail ?? "").split(/\r?\n/);
  const index = lines.findIndex((line) => line.trim());
  if (index < 0) return undefined;
  const first = lines[index].trim().replace(/\s+/g, " ");
  const heredoc = /^(.*?<<-?\s*(['"]?)[A-Za-z_][\w-]*\2)/.exec(first);
  if (heredoc) return heredoc[1];
  return lines.slice(index + 1).some((line) => line.trim()) ? `${first} …` : first;
}

export function editFileEntries(args: Data | undefined): Data[] {
  return recordItems(args?.files).filter(
    (file) => typeof file.path === "string" && file.path.trim(),
  );
}

/** 仅统计经回执确认已实际生效的文件路径；部分成功的 edit_files 只计入 status=APPLIED 项。 */
function appliedEditPaths(item: Data, view: ReturnType<typeof toolPresentation>): string[] {
  if (item.tool === "edit_files") {
    const parsed = firstToolJson(item);
    if (Array.isArray(parsed?.files)) {
      return recordItems(parsed.files)
        .filter(
          (file) => file.status === "APPLIED" && typeof file.path === "string" && file.path.trim(),
        )
        .map((file) => file.path);
    }
    return view.state === "completed"
      ? editFileEntries(item.arguments).map((file) => file.path)
      : [];
  }
  return view.state === "completed" && view.detail ? [view.detail] : [];
}

function missingFileProbe(item: Data, turnStatus?: string): boolean {
  if (turnStatus !== "completed" || item.tool !== "fs_stat" || item.success !== false) return false;
  const [part] = recordItems(item.contentItems);
  if ((part?.type !== "inputText" && part?.type !== "text") || typeof part.text !== "string")
    return false;
  try {
    return JSON.parse(part.text)?.error?.code === "NOT_FOUND";
  } catch {
    return false;
  }
}

const REASONING_PREVIEW_MAX_SCAN = 320;
const REASONING_PREVIEW_MAX_CHARS = 240;

/** 从思考项提取单行可读预览：优先使用公开摘要，缺失时回退到首条非空思考正文。 */
export function reasoningPreview(items: Data[]): string | undefined {
  const cleanFirstLine = (text: string): string | undefined => {
    let cursor = 0;
    const len = text.length;
    while (cursor < len) {
      const nl = text.indexOf("\n", cursor);
      const lineEnd = nl === -1 ? len : nl;
      // 单行省略预览只需前数百字符；避免无换行长推理每帧整段做正则清洗和写入隐藏裁剪 DOM。
      const cappedEnd = Math.min(lineEnd, cursor + REASONING_PREVIEW_MAX_SCAN);
      const rawLine =
        cappedEnd > cursor && text.charCodeAt(cappedEnd - 1) === 13
          ? text.slice(cursor, cappedEnd - 1)
          : text.slice(cursor, cappedEnd);
      const cleaned = rawLine
        .trim()
        .replace(/^([#>*+-]|\d+\.)\s+/, "")
        .replace(/\*\*(.+?)\*\*/g, "$1")
        .replace(/`([^`]+)`/g, "$1")
        .replace(/\s+/g, " ")
        .trim();
      if (cleaned) {
        return cleaned.length > REASONING_PREVIEW_MAX_CHARS
          ? cleaned.slice(0, REASONING_PREVIEW_MAX_CHARS)
          : cleaned;
      }
      if (nl === -1) break;
      cursor = nl + 1;
    }
    return undefined;
  };
  for (const item of items) {
    if (item.type !== "reasoning") continue;
    for (const part of stringItems(item.summary)) {
      const line = cleanFirstLine(part);
      if (line) return line;
    }
  }
  for (const item of items) {
    if (item.type !== "reasoning") continue;
    for (const part of stringItems(item.content)) {
      const line = cleanFirstLine(part);
      if (line) return line;
    }
  }
  return undefined;
}

/** 回合中断/停止后尾部残留的极短思考残片（如单字 "The"）不应单独占一整行；分页占位永远保留。 */
export function isTruncatedReasoningFragment(items: Data[]): boolean {
  if (!items.length) return true;
  if (items.some((item) => item.type === "historyPageGap" || item.historyOmitted)) return false;
  const text = items
    .filter((item) => item.type === "reasoning")
    .flatMap((item) => [...stringItems(item.summary), ...stringItems(item.content)])
    .map((part) => part.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return true;
  if (/[\u3400-\u9fff]/.test(text) && text.length >= 2) return false;
  return text.length <= 4 && !/\s/.test(text) && !/[.!?。！？：:]/.test(text);
}

function splitShellTopLevel(line: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: "'" | '"' | null = null;
  let subshellDepth = 0;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < line.length) {
        i += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < line.length) {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "$" && line[i + 1] === "(") {
      subshellDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ")" && subshellDepth > 0) {
      subshellDepth -= 1;
      continue;
    }
    if (subshellDepth > 0) continue;
    if (ch === ";") {
      const seg = line.slice(start, i).trim();
      if (seg) parts.push(seg);
      start = i + 1;
    } else if (ch === "&" && line[i + 1] === "&") {
      const seg = line.slice(start, i).trim();
      if (seg) parts.push(seg);
      start = i + 2;
      i += 1;
    }
  }
  const tail = line.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

const isShellBoilerplate = (segment: string): boolean =>
  /^cd(?:\s|$)/.test(segment) ||
  /^(?:source|\.)\s+\S+$/.test(segment) ||
  /^export\s+[A-Za-z_]\w*(?:=.*)?$/.test(segment) ||
  /^set\s+-[a-zA-Z]+(?:\s+-o\s+\S+)*$/.test(segment) ||
  /^umask\s+\S+$/.test(segment) ||
  /^sleep\s+\d+(?:\.\d+)?$/.test(segment) ||
  /^[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S+)$/.test(segment);

function stripLeadingInlineEnv(segment: string): string {
  let rest = segment.trim();
  while (rest) {
    // 跳过命令替换赋值（如 code=$(curl ...)），交由外层捕获解包处理，不能当作环境变量剥掉。
    if (/^[A-Za-z_]\w*=\$\(/.test(rest)) break;
    const match = /^[A-Za-z_]\w*=(?:"(?:\\.|[^"])*"|'[^']*'|\S+)\s+([\s\S]+)$/.exec(rest);
    if (!match) break;
    rest = match[1].trim();
  }
  return rest;
}

const MAX_COMMAND_PREVIEW_CACHE = 512;
const commandPreviewCache = new Map<string, string>();

/**
 * 规范化单行命令预览：剥离外层 bash -c、工作区 cd/source/export/sleep 样板与前导环境变量，
 * 把真正可辨识的核心命令推到行首；完整原始命令始终保留在 detailHint 悬停与展开详情里。
 */
export function normalizeCommandPreview(raw: string): string {
  const cached = commandPreviewCache.get(raw);
  if (cached !== undefined) return cached;
  let text = raw.trim();
  if (!text) return "";
  // 剥离外层 shell -c / -lc 包装（引号包裹或裸参数形式）。
  for (let depth = 0; depth < 2; depth += 1) {
    const wrapped = /^(?:\/usr\/bin\/env\s+)?(?:bash|zsh|sh)\s+-(?:l?c|c)\s+([\s\S]+)$/.exec(text);
    if (!wrapped) break;
    const inner = wrapped[1].trim();
    if (
      (inner.startsWith('"') && inner.endsWith('"') && inner.length > 1) ||
      (inner.startsWith("'") && inner.endsWith("'") && inner.length > 1)
    ) {
      text = inner.slice(1, -1).trim();
    } else {
      text = inner;
    }
  }
  const lines = text.split(/\r?\n/);
  const segments: string[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const heredoc = /^(.*?<<-?\s*(['"]?)[A-Za-z_][\w-]*\2)/.exec(line);
    if (heredoc) {
      segments.push(...splitShellTopLevel(heredoc[1]));
      break;
    }
    segments.push(...splitShellTopLevel(line));
  }
  while (segments.length > 1 && isShellBoilerplate(segments[0])) {
    segments.shift();
  }
  let core = (segments[0] ?? text).trim();
  const capture = /^[A-Za-z_]\w*=\$\(([\s\S]+)\)$/.exec(core);
  if (capture && capture[1].trim()) {
    core = capture[1].trim();
  }
  core = stripLeadingInlineEnv(core);
  const normalized = core.replace(/\s+/g, " ").trim();
  const result = normalized || statusTarget(raw) || raw.trim();
  if (commandPreviewCache.size >= MAX_COMMAND_PREVIEW_CACHE) {
    const oldest = commandPreviewCache.keys().next().value;
    if (oldest !== undefined) commandPreviewCache.delete(oldest);
  }
  commandPreviewCache.set(raw, result);
  return result;
}

const firstToolJsonCache = new WeakMap<
  Data,
  { contentItems: unknown; text: unknown; value: Data | undefined }
>();

/** 缓存首条文本回执的 JSON 解析结果，避免长 Turn 流式更新时每秒重复 JSON.parse 上千次大输出。 */
function firstToolJson(item: Data): Data | undefined {
  const [part] = recordItems(item.contentItems);
  const text =
    (part?.type === "inputText" || part?.type === "text") && typeof part.text === "string"
      ? part.text
      : undefined;
  const cached = firstToolJsonCache.get(item);
  if (cached && cached.contentItems === item.contentItems && cached.text === text) {
    return cached.value;
  }
  let value: Data | undefined;
  if (text !== undefined) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) value = parsed;
    } catch {
      value = undefined;
    }
  }
  firstToolJsonCache.set(item, { contentItems: item.contentItems, text, value });
  return value;
}

function toolError(item: Data): Data | undefined {
  const err = firstToolJson(item)?.error;
  return err && typeof err === "object" ? err : undefined;
}

/** 用户在权限审批卡主动点击拒绝产生的回执（tool approval denied），区别于策略拦截与执行失败。 */
function isApprovalDenied(item: Data): boolean {
  if (item.success !== false && item.status !== "failed") return false;
  const err = toolError(item);
  return err?.code === "PERMISSION_DENIED" && err?.message === "tool approval denied";
}

/** 未进入实际执行就被参数校验或权限策略拦截的失败，不能展示为“已运行”。 */
function preExecutionFailureKind(item: Data) {
  if (item.success !== false && item.status !== "failed") return undefined;
  const err = toolError(item);
  if (err?.code === "RESOURCE_EXHAUSTED") {
    if (
      err.details?.reason === "RUNTIME_CUMULATIVE_OUTPUT_EXHAUSTED" &&
      err.details.rootExhausted === true
    )
      return "projectOutputLimit";
    if (
      err.details?.reason === "SCOPE_CUMULATIVE_OUTPUT_EXHAUSTED" &&
      err.details.rootExhausted === false
    )
      return "scopeOutputLimit";
  }
  if (err?.code === "INVALID_ARGUMENT") return "invalidArguments";
  if (err?.code === "PERMISSION_DENIED" && err?.message !== "tool approval denied")
    return "permissionDenied";
  return undefined;
}

/** Counts projected activities, not output polls or raw invocation records. */
export function executionOutcome(items: Data[], turnStatus?: string) {
  const views = items
    .filter((item) => item.type === "dynamicToolCall")
    .map((item) => ({ item, view: toolPresentation(item) }));
  return {
    failures: views.filter(({ item, view }) => view.failed && !missingFileProbe(item, turnStatus))
      .length,
    unfinished: views.some(({ view }) => view.running || view.unsettled),
  };
}

function runningToolLabel(item: Data): string {
  return `正在${toolAction(item)}…`;
}

export function activityLabel(project: Data, threadId: string, turn: Data) {
  if (!(project.state?.threads?.[threadId]?.executionConnected ?? project.state?.connected))
    return project.cloud ? "等待会话恢复…" : "连接已中断，任务状态待同步";
  if (project.state?.interactions?.[threadId]?.data?.some((i: Data) => i.status === "pending"))
    return "等待你的确认或回答";
  if (turn.modelRetry) {
    const subject =
      turn.modelRetry.purpose === "summary" ? "上下文整理遇到网络问题" : "模型连接遇到网络问题";
    return `${subject}，正在重试（第 ${turn.modelRetry.retry} 次）…`;
  }
  if (runningCompaction(turn)) return "正在压缩上下文…";
  const items = processItems(turn.items ?? [], turn.status);
  const activeProcess = items.findLast(
    (item: Data) => item.type === "dynamicToolCall" && toolPresentation(item).running,
  );
  if (activeProcess) return runningToolLabel(activeProcess);
  const last = items
    .filter(
      (i: Data) =>
        i.type === "dynamicToolCall" ||
        (i.type === "agentMessage" && i.text?.trim()) ||
        (i.type === "reasoning" &&
          [...(i.summary ?? []), ...(i.content ?? [])].some((text: string) => text.trim())),
    )
    .at(-1);
  if (last?.type === "reasoning") return "正在思考…";
  if (last?.type === "dynamicToolCall")
    return last.status === "inProgress" ? runningToolLabel(last) : "等待模型继续…";
  return last?.text?.trim() ? "正在生成回复…" : "等待模型响应…";
}
const toolPresentationCache = new WeakMap<
  Data,
  {
    tool: unknown;
    status: unknown;
    success: unknown;
    awaitingApproval: unknown;
    processResult: unknown;
    processUnsettled: unknown;
    processDeferredSettlement: unknown;
    execution: unknown;
    contentItems: unknown;
    arguments: unknown;
    value: ReturnType<typeof computeToolPresentation>;
  }
>();

export function toolPresentation(item: Data) {
  const cached = toolPresentationCache.get(item);
  if (
    cached &&
    cached.tool === item.tool &&
    cached.status === item.status &&
    cached.success === item.success &&
    cached.awaitingApproval === item.awaitingApproval &&
    cached.processResult === item.processResult &&
    cached.processUnsettled === item.processUnsettled &&
    cached.processDeferredSettlement === item.processDeferredSettlement &&
    cached.execution === item.execution &&
    cached.contentItems === item.contentItems &&
    cached.arguments === item.arguments
  ) {
    return cached.value;
  }
  const value = computeToolPresentation(item);
  toolPresentationCache.set(item, {
    tool: item.tool,
    status: item.status,
    success: item.success,
    awaitingApproval: item.awaitingApproval,
    processResult: item.processResult,
    processUnsettled: item.processUnsettled,
    processDeferredSettlement: item.processDeferredSettlement,
    execution: item.execution,
    contentItems: item.contentItems,
    arguments: item.arguments,
    value,
  });
  return value;
}

function computeToolPresentation(item: Data) {
  const args = item.arguments ?? {};
  const name = item.tool ?? "工具";
  const kind: ToolKind = Object.hasOwn(toolKinds, name) ? toolKinds[name] : "tool";
  const result = item.processResult ?? commandResult(item);
  const outcome = item.execution?.outcome ?? item.status;
  const stopped =
    ["interrupted", "cancelled"].includes(outcome) ||
    result.stopReason === "process terminated" ||
    ["interrupted", "cancelled"].includes(result.commandStatus) ||
    (result.commandStatus === "terminated" &&
      result.stopReason == null &&
      item.success !== false &&
      !["failed", "error"].includes(outcome));
  const denied = isApprovalDenied(item);
  const unsettled =
    item.processUnsettled || result.state === "unknown" || ["unknown", "pending"].includes(outcome);
  const failed =
    !denied &&
    !stopped &&
    !unsettled &&
    (result.stopReason != null ||
      result.commandStatus === "terminated" ||
      ["failed", "error"].includes(outcome) ||
      item.success === false ||
      (typeof item.execution?.exitCode === "number" && item.execution.exitCode !== 0) ||
      result.commandStatus === "failed" ||
      (typeof result.exitCode === "number" && result.exitCode !== 0));
  const processRunning =
    !item.processDeferredSettlement &&
    ["run_command", "verify_command"].includes(name) &&
    (result.commandStatus === "running" || result.state === "running");
  // 等待审批的调用还没开始执行，不能说“正在运行”。
  const awaiting = item.awaitingApproval === true && !stopped;
  const running =
    !awaiting && !stopped && !unsettled && (item.status === "inProgress" || processRunning);
  const search = args.pattern ?? args.query;
  // 对象只取人能认的参数；拿不到时留空，只显示动作，不回退成工具的内部名称。
  const target =
    kind === "search" && search != null
      ? `${search}${args.path ? ` · ${args.path}` : ""}`
      : name === "skill_read"
        ? [args.skill?.id, args.resource].filter(Boolean).join(" · ")
        : name === "edit_files"
          ? editFileEntries(args)
              .map((file) => file.path)
              .join(", ")
          : (args.path ??
            args.file_path ??
            args.command ??
            (Array.isArray(args.argv) ? stringItems(args.argv).join(" ") : undefined) ??
            args.query ??
            args.pattern ??
            "");
  const exitCode =
    typeof result.exitCode === "number"
      ? result.exitCode
      : typeof item.execution?.exitCode === "number"
        ? item.execution.exitCode
        : undefined;
  const failureKind = failed && exitCode == null ? preExecutionFailureKind(item) : undefined;
  const rawDetail =
    name === "browser_v1"
      ? String(args.parameters?.url ?? args.operation ?? "")
      : name.startsWith("agent_") && Object.hasOwn(specificActions, name)
        ? ""
        : String(target);
  const isCommandTarget =
    kind === "command" ||
    name === "development_service_start" ||
    (typeof args.command === "string" && rawDetail === args.command);
  const displayDetail =
    isCommandTarget && rawDetail ? normalizeCommandPreview(rawDetail) : undefined;
  return {
    kind,
    // 图标只辅助识别：浏览器与图片结果有专门图形，其余沿语义类别；未知工具使用通用工具图形，保持行首对齐。
    icon: name === "browser_v1" ? "globe" : hasToolImage(item) ? "image" : kind,
    running,
    failed,
    failureKind,
    exitCode,
    label:
      specificActions[name] ??
      (kind === "tool"
        ? `调用 ${name}`
        : name === "fs_create"
          ? "创建"
          : {
              read: "读取",
              edit: "编辑",
              search: "搜索",
              list: target ? "列出" : "列出目录",
              command: "运行",
              wait: "等待",
            }[kind]),
    detail: rawDetail,
    displayDetail,
    commandTarget: isCommandTarget && !!rawDetail,
    // 状态的语义值；文字由 chat.activity.status 按界面语言给出。status 保留中文供既有数据属性使用。
    state: awaiting
      ? "awaiting"
      : running
        ? "running"
        : denied
          ? "denied"
          : failed
            ? "failed"
            : unsettled
              ? "unsettled"
              : stopped
                ? "stopped"
                : "completed",
    // 文件与目录类行只显示末段名称，完整路径在悬停提示里。
    path:
      ["read", "edit", "list"].includes(kind) && typeof (args.path ?? args.file_path) === "string"
        ? String(args.path ?? args.file_path)
        : undefined,
    status: awaiting
      ? "等待你批准"
      : running
        ? "执行中"
        : denied
          ? "已拒绝"
          : failed
            ? "失败"
            : unsettled
              ? "结果待确认"
              : stopped
                ? "已停止"
                : "已完成",
    unsettled,
  };
}

/** Keep event order; only adjacent public reasoning shares a disclosure. */
export function timelineItems(items: Data[]): Data[] {
  const result: Data[] = [];
  let reasoningGroup: Data | undefined;
  for (const item of items) {
    if (item.type === "historyPageGap" && item.topologyKnown && reasoningGroup) {
      reasoningGroup.items.push(item);
      continue;
    }
    if (item.type === "modelContext" || (item.type === "agentMessage" && !item.text?.trim()))
      continue;
    if (item.type === "reasoning") {
      if (
        !item.historyOmitted &&
        ![...stringItems(item.summary), ...stringItems(item.content)].some((text: string) =>
          text.trim(),
        )
      )
        continue;
      if (!reasoningGroup) {
        reasoningGroup = { id: `reasoning:${item.id}`, type: "reasoningGroup", items: [] };
        result.push(reasoningGroup);
      }
      reasoningGroup.items.push(item);
    } else {
      reasoningGroup = undefined;
      result.push(item);
    }
  }
  return result;
}

const commandResultCache = new WeakMap<
  Data,
  { contentItems: unknown; firstText: unknown; count: number; value: Data }
>();

/** Parse only public tool results, never provider context. */
export function commandResult(item: Data): Data {
  if (!["run_command", "verify_command", "read_process", "terminate_process"].includes(item.tool))
    return {};
  const parts = recordItems(item.contentItems);
  const firstText = parts[0]?.text;
  const cached = commandResultCache.get(item);
  if (
    cached &&
    cached.contentItems === item.contentItems &&
    cached.firstText === firstText &&
    cached.count === parts.length
  ) {
    return cached.value;
  }
  let resolved: Data = {};
  for (const part of parts) {
    try {
      const value = JSON.parse(part.text);
      if (value && typeof value === "object" && !Array.isArray(value)) {
        resolved = value;
        break;
      }
    } catch {
      /* Non-JSON tool output remains available in details. */
    }
  }
  commandResultCache.set(item, {
    contentItems: item.contentItems,
    firstText,
    count: parts.length,
    value: resolved,
  });
  return resolved;
}

const startsProcess = (item: Data) =>
  item.type === "dynamicToolCall" && ["run_command", "verify_command"].includes(item.tool);
const hasProcessState = (result: Data) =>
  ["running", "exited", "unknown"].includes(result.state) ||
  ["running", "succeeded", "failed", "terminated", "cancelled", "interrupted"].includes(
    result.commandStatus,
  );

export interface InlineThinkingSplit {
  thinking: string[];
  visible: string;
}

const OPEN_THINK_TAG = "<think>";
const CLOSE_THINK_TAG = "</think>";

function skipLeadingAsciiWhitespace(text: string, from: number): number {
  let i = from;
  while (i < text.length) {
    const code = text.charCodeAt(i);
    if (code === 32 || code === 10 || code === 13 || code === 9 || code === 12 || code === 11) {
      i += 1;
    } else {
      break;
    }
  }
  return i;
}

function trimSliceBounds(text: string, start: number, end: number): string {
  let s = start;
  let e = end;
  while (s < e) {
    const c = text.charCodeAt(s);
    if (c === 32 || c === 10 || c === 13 || c === 9 || c === 12 || c === 11) s += 1;
    else if (c > 127) return text.slice(s, e).trim();
    else break;
  }
  while (e > s) {
    const c = text.charCodeAt(e - 1);
    if (c === 32 || c === 10 || c === 13 || c === 9 || c === 12 || c === 11) e -= 1;
    else if (c > 127) return text.slice(s, e).trim();
    else break;
  }
  return s < e ? text.slice(s, e) : "";
}

/**
 * 识别模型输出开头的显式 `<think>...</think>` 思考块（边界与 Core `history_thinking.rs` 一致）：
 * 仅剥离消息开头连续的 `<think>` 块，正文中段出现的字面 `<think>` 原样保留；
 * 不修改 Core 持久记录，保持 RL / 多轮回放的字节保真。
 */
export function splitInlineThinking(text: string, streaming = false): InlineThinkingSplit | null {
  let cursor = skipLeadingAsciiWhitespace(text, 0);
  if (cursor < text.length && text.charCodeAt(cursor) > 127) {
    // 罕见非 ASCII 前导空白回退标准 trimStart，普通正文与流式热路径零分配。
    const trimmed = text.trimStart();
    cursor = text.length - trimmed.length;
  }
  if (cursor >= text.length) return null;
  if (!text.startsWith(OPEN_THINK_TAG, cursor)) {
    if (
      streaming &&
      text.length - cursor < OPEN_THINK_TAG.length &&
      OPEN_THINK_TAG.startsWith(text.slice(cursor))
    ) {
      return { thinking: [], visible: "" };
    }
    return null;
  }
  const thinking: string[] = [];
  while (text.startsWith(OPEN_THINK_TAG, cursor)) {
    const bodyStart = cursor + OPEN_THINK_TAG.length;
    const closeIndex = text.indexOf(CLOSE_THINK_TAG, bodyStart);
    if (closeIndex < 0) {
      let openEnd = text.length;
      if (streaming) {
        // 流式末尾若刚吐出半截 `</think>`（如 `</thi`），暂不暴露给实时思考预览。
        for (let len = CLOSE_THINK_TAG.length - 1; len >= 1; len -= 1) {
          if (
            openEnd - bodyStart >= len &&
            text.startsWith(CLOSE_THINK_TAG.slice(0, len), openEnd - len)
          ) {
            openEnd -= len;
            break;
          }
        }
      }
      const trimmedThought = trimSliceBounds(text, bodyStart, openEnd);
      if (trimmedThought) thinking.push(trimmedThought);
      return { thinking, visible: "" };
    }
    const trimmedThought = trimSliceBounds(text, bodyStart, closeIndex);
    if (trimmedThought) thinking.push(trimmedThought);
    cursor = skipLeadingAsciiWhitespace(text, closeIndex + CLOSE_THINK_TAG.length);
    if (cursor < text.length && text.charCodeAt(cursor) > 127) {
      const rest = text.slice(cursor).trimStart();
      cursor = text.length - rest.length;
    }
  }
  return { thinking, visible: cursor < text.length ? text.slice(cursor) : "" };
}

const inlineThinkingProjectionCache = new WeakMap<
  Data,
  { text: string; streaming: boolean; out: Data[] }
>();

function projectSingleInlineThinkingItem(item: Data, isTailStreaming: boolean): Data[] {
  if (
    item?.type !== "agentMessage" ||
    item.historyOmitted ||
    typeof item.text !== "string" ||
    !item.text
  ) {
    return [item];
  }
  const cached = inlineThinkingProjectionCache.get(item);
  if (cached && cached.text === item.text && cached.streaming === isTailStreaming) {
    return cached.out;
  }
  const split = splitInlineThinking(item.text, isTailStreaming);
  let out: Data[];
  if (!split) {
    out = [item];
  } else {
    out = [];
    if (split.thinking.length > 0) {
      out.push({
        id: `${item.id}:think`,
        type: "reasoning",
        summary: [],
        content: split.thinking,
        sourceItemId: item.id,
        createdAt: item.createdAt,
      });
    }
    if (split.visible.length > 0) {
      out.push({ ...item, text: split.visible });
    } else if (split.thinking.length === 0) {
      out.push({ ...item, text: "" });
    }
  }
  inlineThinkingProjectionCache.set(item, { text: item.text, streaming: isTailStreaming, out });
  return out;
}

function projectInlineThinkingItems(items: Data[], turnStatus?: string): Data[] {
  const streaming = turnStatus === "inProgress";
  let lastAgentIndex = -1;
  if (streaming) {
    for (let i = items.length - 1; i >= 0; i -= 1) {
      if (items[i]?.type === "agentMessage" && !items[i]?.historyOmitted) {
        lastAgentIndex = i;
        break;
      }
    }
  }
  const projected: Data[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const out = projectSingleInlineThinkingItem(items[i], streaming && i === lastAgentIndex);
    for (let j = 0; j < out.length; j += 1) projected.push(out[j]);
  }
  return projected;
}

const isProcessTool = (item: Data | undefined) =>
  item?.type === "dynamicToolCall" &&
  ["run_command", "verify_command", "read_process", "terminate_process"].includes(item.tool);

const processItemsCache = new WeakMap<
  Data[],
  Map<string, { len: number; tail: unknown; tailText: unknown; result: Data[] }>
>();

// 按首项引用保留上一帧的完整前缀投影，尾项流式文本追加时免去对数百个前置条目的全量重算与对象重建。
const processItemsTailPrefixCache = new WeakMap<
  Data,
  {
    statusKey: string;
    items: Data[];
    prefixProjected: Data[];
    lastAgentIndex: number;
  }
>();

function samePrefixItems(a: Data[], b: Data[], prefixLen: number): boolean {
  for (let i = 0; i < prefixLen; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** One-to-one projection of a single turn. Only an unambiguous earlier Core
 * process start can own observations. Preserve raw members and explicit stop /
 * failed-read actions; consumers may hide processOwnerId rows, never delete them.
 */
export function processItems(items: Data[], turnStatus?: string): Data[] {
  const statusKey = turnStatus ?? "";
  const tail = items.at(-1);
  const tailText = tail?.text;
  let byStatus = processItemsCache.get(items);
  const cached = byStatus?.get(statusKey);
  if (
    cached &&
    cached.len === items.length &&
    cached.tail === tail &&
    cached.tailText === tailText
  ) {
    return cached.result;
  }
  if (
    items.length > 1 &&
    items[0] &&
    !isProcessTool(tail) &&
    tail?.historyOmitted !== true &&
    tail?.type !== "historyPageGap"
  ) {
    const prev = processItemsTailPrefixCache.get(items[0]);
    const prefixLen = items.length - 1;
    if (
      prev &&
      prev.statusKey === statusKey &&
      prev.items.length === items.length &&
      !isProcessTool(prev.items[prefixLen]) &&
      prev.items[prefixLen]?.historyOmitted !== true &&
      prev.items[prefixLen]?.type !== "historyPageGap" &&
      prev.lastAgentIndex === prefixLen &&
      tail?.type === "agentMessage" &&
      samePrefixItems(prev.items, items, prefixLen)
    ) {
      const tailOut = projectSingleInlineThinkingItem(tail, statusKey === "inProgress");
      const projected = prev.prefixProjected.concat(tailOut);
      processItemsTailPrefixCache.set(items[0], {
        statusKey,
        items,
        prefixProjected: prev.prefixProjected,
        lastAgentIndex: prefixLen,
      });
      if (!byStatus) {
        byStatus = new Map();
        processItemsCache.set(items, byStatus);
      }
      byStatus.set(statusKey, { len: items.length, tail, tailText, result: projected });
      return projected;
    }
  }
  const results = items.map(commandResult);
  const starts = new Map<string, number[]>();
  items.forEach((item, index) => {
    const key = results[index].processId;
    if (!startsProcess(item) || typeof key !== "string" || !key) return;
    starts.set(key, [...(starts.get(key) ?? []), index]);
  });
  const members = new Map<number, number[]>();
  const owners = new Map<number, string>();
  items.forEach((item, index) => {
    if (
      item.type !== "dynamicToolCall" ||
      !["read_process", "terminate_process"].includes(item.tool)
    )
      return;
    const result = results[index],
      argumentKey = item.arguments?.processId;
    if (argumentKey && result.processId && argumentKey !== result.processId) return;
    const candidates = starts.get(result.processId ?? argumentKey);
    if (candidates?.length !== 1 || candidates[0] >= index) return;
    const start = candidates[0];
    members.set(start, [...(members.get(start) ?? []), index]);
    // A read that reports the process's nonzero exit is one process failure.
    // A read request error without process state stays independently visible.
    if (item.tool === "read_process" && (hasProcessState(result) || item.status === "inProgress"))
      owners.set(index, items[start].id);
  });
  const processed = items.map((item, index) => {
    if (owners.has(index)) return { ...item, processOwnerId: owners.get(index) };
    if (
      !startsProcess(item) ||
      typeof results[index].processId !== "string" ||
      !results[index].processId
    )
      return item;
    const indices = [index, ...(members.get(index) ?? [])];
    const records = indices.map((i) => items[i]);
    const states = indices.map((i) => results[i]).filter(hasProcessState);
    const latest = states.at(-1) ?? results[index];
    const pages: Data[] = [];
    for (const i of indices) {
      if (items[i].tool === "terminate_process") continue;
      const page = results[i];
      if (i !== index && !hasProcessState(page)) continue;
      // Opaque Core cursors may prove an identical page, never compare or infer
      // byte offsets. Equal text without a cursor can be legitimate new output.
      const duplicate =
        typeof page.nextCursor === "string" &&
        pages.some(
          (previous) =>
            previous.nextCursor === page.nextCursor &&
            previous.stdout === page.stdout &&
            previous.stderr === page.stderr,
        );
      if (!duplicate) pages.push(page);
    }
    const hasSubsequentOmittedHistory = items
      .slice(index + 1)
      .some((entry) => entry.historyOmitted === true || entry.type === "historyPageGap");
    const stillRunning = latest.commandStatus === "running" || latest.state === "running";
    // 已完成轮次的后续条目若已被历史分页卸载，初始 running 命令可能已在未加载的 read_process 结算，
    // 不得凭残缺窗口误标为“结果待确认”或“仍在运行”；Core 明确返回的 unknown 仍按真实待确认保留。
    const processDeferredSettlement =
      latest.state !== "unknown" &&
      !!turnStatus &&
      turnStatus !== "inProgress" &&
      stillRunning &&
      hasSubsequentOmittedHistory;
    return {
      ...item,
      processRecords: records,
      processResult: latest,
      processObservations: pages,
      processOutputIncomplete: indices.some(
        (i) =>
          results[i].gap || results[i].truncated || results[i].outputIntegrity === "incomplete",
      ),
      processOutputPending:
        [...indices]
          .reverse()
          .map((i) => results[i])
          .find((page) => typeof page.outputReadComplete === "boolean")?.outputReadComplete ===
        false,
      processDeferredSettlement,
      processUnsettled:
        latest.state === "unknown" ||
        (!!turnStatus &&
          turnStatus !== "inProgress" &&
          stillRunning &&
          !hasSubsequentOmittedHistory),
    };
  });
  const projected = projectInlineThinkingItems(processed, turnStatus);
  if (items.length > 1 && items[0] && tail?.type === "agentMessage" && !tail.historyOmitted) {
    const tailIndex = processed.length - 1;
    const tailOut = projectSingleInlineThinkingItem(
      processed[tailIndex],
      statusKey === "inProgress",
    );
    const prefixProjected = projected.slice(0, projected.length - tailOut.length);
    processItemsTailPrefixCache.set(items[0], {
      statusKey,
      items,
      prefixProjected,
      lastAgentIndex: tailIndex,
    });
  }
  if (!byStatus) {
    byStatus = new Map();
    processItemsCache.set(items, byStatus);
  }
  byStatus.set(statusKey, { len: items.length, tail, tailText, result: projected });
  return projected;
}

/** Compose readable conversation nodes from Core items without changing their identity or order. */
export function executionSegments(
  items: Data[],
  turnStatus: string,
  notices: readonly TurnTimelineNotice[] = [],
  options: { turnStartIncomplete?: boolean } = {},
): Data[] {
  const result: Data[] = [];
  let group: Data | undefined;
  const hasDeferredTools = items.some(
    (item) => item.type === "historyDeferred" && item.originalType === "dynamicToolCall",
  );
  const normalizedItems = hasDeferredTools
    ? items.map((item) =>
        item.type === "historyDeferred" && item.originalType === "dynamicToolCall"
          ? item.historyOmitted
            ? {
                id: item.id,
                type: "dynamicToolCall",
                historyActivityBreak: item.historyActivityBreak,
                ...(item.historyFailed === true ? { historyFailed: true } : {}),
                historyOmitted: true,
              }
            : {
                ...(item.preview ?? {
                  id: item.id,
                  type: "dynamicToolCall",
                  tool: "tool",
                  arguments: {},
                }),
                deferredHistory: item,
              }
          : item,
      )
    : items;
  const projected = processItems(normalizedItems, turnStatus);
  const residentIds = new Set<string>();
  let firstUser: Data | undefined;
  for (const item of projected) {
    if (
      !firstUser &&
      (item.type === "userMessage" ||
        (item.type === "historyDeferred" && item.originalType === "userMessage"))
    ) {
      firstUser = item;
    }
    if (item.historyOmitted) continue;
    if (typeof item.id === "string" && item.id) residentIds.add(item.id);
    if (typeof item.sourceItemId === "string" && item.sourceItemId)
      residentIds.add(item.sourceItemId);
  }
  const firstItem = projected[0];
  const turnStartOmitted =
    options.turnStartIncomplete === true ||
    (!!firstItem && (firstItem.historyOmitted === true || firstItem.type === "historyPageGap"));
  const anchoredNotices = new Map<string, TurnTimelineNotice[]>();
  const leadingNotices: TurnTimelineNotice[] = [];
  for (const notice of notices) {
    if (typeof notice.afterItemId === "string" && notice.afterItemId) {
      // 有明确锚点但尚未加载到当前页（或属于 historyOmitted）时暂不渲染，绝不掉到末尾。
      if (!residentIds.has(notice.afterItemId)) continue;
      const list = anchoredNotices.get(notice.afterItemId) ?? [];
      list.push(notice);
      anchoredNotices.set(notice.afterItemId, list);
    } else if (turnStartOmitted) {
      // 轮次开头尚未驻留（存在未知缺页或首条占位被驱逐）时，无锚点旧提示等待回读，不借挂到后续输入或提前出现在页首。
      continue;
    } else if (firstUser) {
      if (firstUser.historyOmitted || typeof firstUser.id !== "string" || !firstUser.id) continue;
      const list = anchoredNotices.get(firstUser.id) ?? [];
      list.push(notice);
      anchoredNotices.set(firstUser.id, list);
    } else {
      leadingNotices.push(notice);
    }
  }
  if (leadingNotices.length) result.push(...leadingNotices);
  const flushAnchored = (itemId: unknown) => {
    if (typeof itemId !== "string") return;
    const attached = anchoredNotices.get(itemId);
    if (!attached?.length) return;
    result.push(...attached);
    group = undefined;
  };
  for (let index = 0; index < projected.length; index += 1) {
    const item = projected[index];
    if (item.type === "historyPageGap" && item.topologyKnown && !item.spansTurns) {
      if (group) group.items.push(item);
      else result.push(item);
      continue;
    }
    if (item.processOwnerId) {
      flushAnchored(item.id);
      continue;
    }
    if (
      item.type === "modelContext" ||
      (item.type === "agentMessage" && !item.text?.trim() && !item.historyOmitted)
    ) {
      flushAnchored(item.id);
      continue;
    }
    if (
      item.type === "userMessage" ||
      item.type === "agentMessage" ||
      item.type === "agentMedia" ||
      (item.type === "historyDeferred" && item.originalType !== "dynamicToolCall") ||
      item.type === "historyPageGap" ||
      item.type === "questionAnswer"
    ) {
      result.push(item);
      group = undefined;
      flushAnchored(item.id);
      continue;
    }
    if (!group) {
      group = { id: `execution:${item.id}`, type: "executionGroup", items: [] };
      result.push(group);
    }
    group.items.push(item);
    // This is a reading projection of Core's persisted tool result, never a new history item.
    if (
      item.type === "dynamicToolCall" &&
      item.tool === "ask_user_question" &&
      item.status === "completed" &&
      item.success === true
    ) {
      for (const part of recordItems(item.contentItems)) {
        let value;
        try {
          value = JSON.parse(part.text);
        } catch {
          continue;
        }
        const questions = recordItems(item.arguments?.questions);
        if (
          !questions.length ||
          !questions.every((q) => typeof value?.answers?.[q.id] === "string")
        )
          continue;
        result.push({
          id: `question-answer:${item.id}`,
          type: "questionAnswer",
          questions,
          answers: value.answers,
        });
        group = undefined;
        break;
      }
    }
    flushAnchored(item.id);
    if (typeof item.sourceItemId === "string" && projected[index + 1]?.id !== item.sourceItemId) {
      flushAnchored(item.sourceItemId);
    }
  }
  return result;
}
export function progressGroups(
  segments: Data[],
  turnId: string,
  // 过渡：到 0.2.0 删；旧快照缺少消息阶段，需用回复 ID 区分过程消息。
  legacyReplyId?: string,
  terminalReplyId?: string,
) {
  const groups: { id: string; progress: boolean; entries: { item: Data; index: number }[] }[] = [];
  let boundary = turnId;
  let group: (typeof groups)[number] | undefined;
  segments.forEach((item, index) => {
    // 单个回合内部的缺页哨兵（非跨多轮、非轮次尾部截断）留在已开启的过程总组内，避免拓扑被裁空时把运行中回合劈出多余的“本轮过程”。
    if (item.type === "historyPageGap" && !item.spansTurns && !item.tailGap) {
      if (group) group.entries.push({ item, index });
      else groups.push({ id: item.id, progress: false, entries: [{ item, index }] });
      return;
    }
    if (item.type === "timelineNotice") {
      // 过程组已经开启时留在同一总组内按真实顺序呈现，完成后随过程折叠；过程之前或最终回复之后则留在外层。
      // 外层提示不覆盖语义边界（boundary），避免分页驱逐改变后续 TurnProgress 的身份与人工展开状态。
      if (group) {
        group.entries.push({ item, index });
      } else {
        groups.push({ id: item.id, progress: false, entries: [{ item, index }] });
      }
      return;
    }
    const progress =
      item.type !== "historyDeferred" &&
      item.type !== "historyPageGap" &&
      item.type !== "questionAnswer" &&
      item.type !== "userMessage" &&
      item.type !== "agentMedia" &&
      (item.type !== "agentMessage" ||
        ((!terminalReplyId || item.id !== terminalReplyId) &&
          (item.phase === "commentary" || (!!legacyReplyId && item.id !== legacyReplyId))));
    if (progress && group) group.entries.push({ item, index });
    else {
      const next = {
        id: progress ? `progress:${boundary}` : item.id,
        progress,
        entries: [{ item, index }],
      };
      groups.push(next);
      group = progress ? next : undefined;
    }
    if (!progress) boundary = item.id;
  });
  return groups;
}

/** 判断过程组内是否存在实际可渲染内容；全为 historyOmitted 的分组保留边界身份但不渲染空“本轮过程”外壳。 */
export function hasVisibleProgressEntries(entries: readonly { item: Data }[]): boolean {
  return entries.some(({ item }) => {
    if (item.historyOmitted) return false;
    if (item.type === "historyPageGap" || item.type === "timelineNotice") return true;
    if (item.type === "executionGroup") {
      return timelineItems(recordItems(item.items)).some((row) =>
        row.type === "reasoningGroup"
          ? recordItems(row.items).some((entry) => !entry.historyOmitted)
          : !row.historyOmitted,
      );
    }
    return true;
  });
}

/**
 * 拆分最终交付之后发生的尾部时间线事件（例如回合完成后空闲触发的手动压缩），
 * 使其落在最终回复与操作栏之后、与模型切换提示同级；覆盖文本回复、延期长回复和纯媒体交付。
 */
export function splitTurnTrailingNotices(
  allSegments: Data[],
  turnStatus: string,
  finalMessage?: Data,
  // 过渡：到 0.2.0 删；旧快照用推断的最终回复定位其后的通知。
  legacyReply?: Data,
): { segments: Data[]; trailingNotices: Data[] } {
  if (turnStatus === "inProgress") {
    return { segments: allSegments, trailingNotices: [] };
  }
  const tail = allSegments.findLast((item) => item.type !== "timelineNotice");
  const boundaryReply =
    finalMessage ??
    legacyReply ??
    (turnStatus === "completed" &&
    (tail?.type === "agentMedia" ||
      (tail?.type === "historyDeferred" &&
        (tail.originalType === "agentMessage" || tail.originalType === "agentMedia")))
      ? tail
      : undefined);
  const responseIndex = boundaryReply
    ? allSegments.findIndex((item) => item.id === boundaryReply.id)
    : -1;
  if (responseIndex < 0) return { segments: allSegments, trailingNotices: [] };
  let trailingStart = allSegments.length;
  while (
    trailingStart > responseIndex + 1 &&
    allSegments[trailingStart - 1]?.type === "timelineNotice"
  ) {
    trailingStart -= 1;
  }
  return trailingStart < allSegments.length
    ? {
        segments: allSegments.slice(0, trailingStart),
        trailingNotices: allSegments.slice(trailingStart),
      }
    : { segments: allSegments, trailingNotices: [] };
}

/**
 * 判断分支子会话是否存在权威证据证明在首个本地轮次之前发生过独立压缩：
 * 子会话 fork 初始化时 contextCheckpoint 为空；当尚无本地轮次，或 checkpoint 的 throughItemId
 * 仍落在继承历史（不属于任何本地轮次）时，说明压缩发生在首次本地发言之前；
 * 旧版在本地轮次结束后执行的无 trace 手动压缩其 throughItemId 属于本地轮次，绝不误报在首次发言前。
 */
export function hasForkPreTurnCompaction(localThread: Data): boolean {
  if (localThread.conversation?.kind !== "fork") return false;
  const checkpoint = localThread.contextCheckpoint;
  if (typeof checkpoint?.compactions !== "number" || checkpoint.compactions <= 0) return false;
  const localTurns: Data[] = Array.isArray(localThread.turns) ? localThread.turns : [];
  if (localTurns.length === 0) return true;
  if (localThread.displayHistory?.complete === false) return false;
  const throughItemId =
    typeof checkpoint.throughItemId === "string" ? checkpoint.throughItemId : "";
  if (!throughItemId) return false;
  const throughInLocal = localTurns.some((turn) => {
    const items = Array.isArray(turn?.items) ? turn.items : [];
    return items.some((item: Data) => item?.id === throughItemId);
  });
  return !throughInLocal;
}

/** Only Core's explicit continuation origin identifies scheduler-authored input. */
export function goalContinuationLabel(turn: {
  goal?: { origin?: string; sequence?: number };
}): string | null {
  return turn.goal?.origin === "continuation" ? `目标自动继续 · 第 ${turn.goal.sequence} 轮` : null;
}

const liveStopMessages = {
  stop_requested: "chat.timeline.interruption.stop",
  managed_stop_requested: "chat.timeline.interruption.managed",
  goal_pause_requested: "chat.timeline.interruption.goal",
  server_drain_requested: "chat.timeline.interruption.drain",
  task_worker_stop_requested: "chat.timeline.interruption.worker",
  side_close_requested: "chat.timeline.interruption.side",
  scheduled_approval_expired: "chat.timeline.interruption.approval",
  parent_cancellation_observed: "chat.timeline.interruption.parent",
  stop_persistence_failed: "chat.timeline.interruption.persist",
  core_shutdown_observed: "chat.timeline.interruption.shutdown",
  cancellation_origin_unknown: "chat.timeline.interruption.other",
} as const satisfies Record<string, MessageId>;

const unresolvedOutcomes = new Map<string, MessageId>([
  ["unknown_process_outcome", "chat.timeline.interruption.processUnknown"],
  ["unknown_tool_outcome", "chat.timeline.interruption.toolUnknown"],
  ["unknown_hook_outcome", "chat.timeline.interruption.hookUnknown"],
]);

/** 恢复标记只说明历史边界，不能盖过失败回执，也不能据此判断是谁按了停止。 */
export function turnSettlementMessage(turn: Data): MessageId | undefined {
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
        return "chat.timeline.interruption.coreRecovery";
      if (
        outcome.source === "core" &&
        typeof reason === "string" &&
        Object.hasOwn(liveStopMessages, reason)
      )
        return liveStopMessages[reason as keyof typeof liveStopMessages];
    }
    return "chat.timeline.interruption.other";
  }
  if (turn.interruption === "userPause") return "chat.timeline.interruption.userPause";
  if (turn.interruption === "coreRecovery") return "chat.timeline.interruption.coreRecovery";
  return "chat.timeline.interruption.other";
}

const unconfirmedCleanupReasons = new Set([
  "managed_process_cleanup_unconfirmed",
  "workgroup_cleanup_unconfirmed",
  "runtime_scope_cleanup_unconfirmed",
  "child_cleanup_unconfirmed",
]);

export function additionalSettlementMessages(turn: Data): MessageId[] {
  if (turn.status !== "failed") return [];
  const primary = turnSettlementMessage(turn);
  const notices = new Set<MessageId>();
  for (const reason of stringItems(turn.error?.outcome?.details?.settlementIssues)) {
    const notice =
      unresolvedOutcomes.get(reason) ??
      (unconfirmedCleanupReasons.has(reason) ? "chat.timeline.interruption.cleanup" : undefined);
    if (notice && notice !== primary) notices.add(notice);
  }
  return [...notices];
}

// 分类只来自 Core 的结构化终态，不按错误正文反推执行事实。
const turnOutcomeLabels: Readonly<Record<string, string>> = {
  LLM_CONTEXT_WINDOW_EXCEEDED: "上下文超出限制",
  LLM_OUTPUT_TOKEN_LIMIT_EXCEEDED: "模型因输出长度限制结束响应",
  LLM_RESPONSE_TIMEOUT: "模型响应超时",
  AGENT_MAX_TURNS_EXCEEDED: "已达到模型执行轮数上限",
  AGENT_RUN_TIMEOUT: "已达到任务活动时间上限",
  LLM_RESPONSE_FAILED: "模型响应失败",
  MODEL_PARAMETER_UNSUPPORTED: "模型不支持所选思考强度，请在模型菜单重新选择强度或服务默认",
  HARNESS_INTERNAL_ERROR: "Harness 内部错误",
};

/** 图片 400 只给检查建议；结构化 code 优先，旧历史保持原展示。 */
export function turnFailureMessage(turn: Data): string {
  const message = turn.error?.message; // raw-error-ok: 模型服务原话，按已知情况改写
  const outcome = turn.error?.outcome;
  if (outcome?.code === "GOAL_TOKEN_BUDGET" && outcome.source === "core_goal_token_budget")
    return goalBudgetMessage("GOAL_TOKEN_BUDGET")!;
  if (outcome?.code === "AGENT_RUN_TIMEOUT" && outcome.details?.goalDeadlineReached === true)
    return goalBudgetMessage("GOAL_TIME_BUDGET")!;
  if (typeof outcome?.code === "string" && outcome.code) {
    const label = Object.hasOwn(turnOutcomeLabels, outcome.code)
      ? turnOutcomeLabels[outcome.code]
      : "未知终止原因";
    const imageAdvice =
      outcome.details?.httpStatus === 400 &&
      turn.items?.some(
        (item: Data) =>
          item.type === "userMessage" && item.content?.some((part: Data) => part.type === "image"),
      )
        ? "。这条消息包含图片，请确认所选模型支持图片输入，或移除图片后重试。"
        : "";
    return `${label}（${outcome.code}）${message ? `：${message}` : ""}${imageAdvice}`;
  }
  const budget = goalBudgetMessage(message);
  if (budget) return budget;
  if (message === "turn deadline exceeded") return "任务执行超时，可重新发送或新建任务。";
  if (
    message === "model HTTP status 400 Bad Request" &&
    turn.items?.some(
      (item: Data) =>
        item.type === "userMessage" && item.content?.some((part: Data) => part.type === "image"),
    )
  )
    return `${message}。这条消息包含图片，请确认所选模型支持图片输入，或移除图片后重试。`;
  return message ?? "这一轮没有完成。";
}

const settledLabels: Record<string, string> = {
  completed: "已完成",
  failed: "失败",
  interrupted: "已中断",
  cancelled: "已中断",
};

type SettledAgentState = "completed" | "failed" | "interrupted";
const settledStates: Record<string, SettledAgentState> = {
  completed: "completed",
  failed: "failed",
  interrupted: "interrupted",
  cancelled: "interrupted",
};

export function agentSettlementRecords(
  item: Data,
): { threadId: string; status: SettledAgentState; label: string }[] {
  if (
    !["agent_wait", "agent_wait_any", "agent_wait_all"].includes(item.tool) ||
    item.status !== "completed" ||
    item.success !== true
  )
    return [];
  const found: { threadId: string; status: SettledAgentState; label: string }[] = [];
  for (const part of recordItems(item.contentItems)) {
    if (!["inputText", "text"].includes(part.type)) continue;
    let value: Data;
    try {
      value = JSON.parse(part.text);
    } catch {
      continue;
    }
    const reports = Array.isArray(value?.completed) ? value.completed : [value];
    for (const report of reports) {
      const status = settledStates[report?.status];
      const label = settledLabels[report?.status];
      if (
        typeof report?.threadId === "string" &&
        report.threadId &&
        report.settled === true &&
        report.timedOut !== true &&
        status &&
        label &&
        !found.some((entry) => entry.threadId === report.threadId)
      )
        found.push({ threadId: report.threadId, status, label });
    }
  }
  return found;
}

/** CONV-PARALLEL-01: a child's finish appears where the parent observed it — a
 * successful agent_wait / agent_wait_any / agent_wait_all whose receipt says the
 * child settled. A timeout or an unsettled snapshot is not a finish. */
export function agentSettlements(item: Data): { threadId: string; label: string }[] {
  return agentSettlementRecords(item).map(({ threadId, label }) => ({ threadId, label }));
}

/** 读取父对话中已观察到的子代理最新结算终态；没有明确回执时不推断完成。 */
export function agentSettledStatusOf(thread: Data, childId: string): SettledAgentState | undefined {
  let latest: SettledAgentState | undefined;
  for (const turn of recordItems(thread?.turns)) {
    for (const item of recordItems(turn?.items)) {
      if (item?.type !== "dynamicToolCall") continue;
      for (const settled of agentSettlementRecords(item)) {
        if (settled.threadId === childId) latest = settled.status;
      }
    }
  }
  return latest;
}

export function commandResourceLabel(tool: Data) {
  const outcome = tool.execution?.outcome;
  if (tool.status === "inProgress" || outcome === "running") return "命令资源仍在运行";
  if (outcome === "unknown" || outcome === "pending") return "命令资源结果待确认";
  if (outcome === "failed" || outcome === "error" || tool.success === false) return "命令资源失败";
  if (outcome === "interrupted" || outcome === "cancelled") return "命令资源已停止";
  if (outcome === "succeeded" || outcome === "success") return "命令资源已结束";
  return null;
}

/** 正等用户审批的工具调用：对应工具行显示“等你审批”，本轮计时暂停。 */
export function approvalProgress(project: Data, threadId: string) {
  const calls = new Set<string>(
    (project.state?.interactions?.[threadId]?.data ?? [])
      .filter((item: Data) => item.status === "pending" && item.kind === "approval")
      .map((item: Data) => item.callId),
  );
  return {
    mark: (item: Data): Data =>
      calls.has(item.callId) ? { ...item, awaitingApproval: true } : item,
    elapsed: { connected: !!project.state?.connected, awaiting: calls.size > 0 },
  };
}

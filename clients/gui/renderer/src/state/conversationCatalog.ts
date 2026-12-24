import { browserAnnotationTitle } from "../browserAnnotations.js";
import { dataItems } from "../data-shapes.js";
import { getPendingMessage, pendingMessageVersion } from "../pendingMessage.js";
import { conversationUserState } from "./userStates.js";
import { projectConversationStage } from "./conversationStage.js";
import { imageAnnotationTitle } from "../imageAnnotations.js";
import type { Data } from "../services.js";

const DEFAULT_THREAD_TITLE_MAX_CHARS = 80;

function truncateByGrapheme(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  // UTF-16 长度是字形数上界，常见短标题无需创建分词器或展开字形数组。
  if (text.length <= maxChars) return text;
  const segments =
    typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
      ? Array.from(
          new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text),
          (segment) => segment.segment,
        )
      : Array.from(text);
  if (segments.length <= maxChars) return text;
  if (maxChars === 1) return "…";
  return `${segments
    .slice(0, maxChars - 1)
    .join("")
    .trimEnd()}…`;
}

/**
 * 将回退的原始首条用户消息清理为干净的单行纯文本标题并按字形预算截断：
 * 还原 Markdown 图片与链接（含 120 字符截断尾部）、剥离标题/引用/列表前缀与代码反引号/强调标记，
 * 折叠换行为单空格，防止多 KB Prompt 膨胀进侧栏、顶栏与可访问性树。
 */
export function readableThreadTitle(
  raw: string,
  maxChars = DEFAULT_THREAD_TITLE_MAX_CHARS,
): string {
  const heading = raw.match(/^\s{0,3}#{1,6}\s+([^\n]+)(?:\n|$)/)?.[1];
  const candidate = heading && Array.from(heading).length <= maxChars ? heading : raw;
  const plain = candidate
    .replace(/!\[([^\]]*)\]\((?:<[^>\n]+>|[^)\s]+)\)/g, "$1")
    .replace(/\[([^\]]+)\]\((?:<[^>\n]+>|[^)\s]+)\)/g, "$1")
    .replace(
      /\[([^\]]+)\]\((?:<[^>\n]*>?|(?:\/|~\/|\.\.?\/|[A-Za-z]:\\|https?:\/\/)[^\s)]*)(?:…|\.{3})?$/g,
      "$1",
    )
    .replace(/^\s*```[^\n]*$/gm, " ")
    .replace(/^\s*[-*_]{3,}\s*$/gm, " ")
    .replace(/^\s*(?:>\s*)+/gm, "")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*(?:[-*+]\s+|\d+\.\s+)(?:\[[ xX]\]\s+)?/gm, "")
    .replace(/`+([^`\n]*)`+/g, "$1")
    .replace(/`/g, "")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/~~([^~\n]+)~~/g, "$1")
    .replace(/(^|[\s(（【「『])\*([^*\s][^*\n]*?)\*(?=$|[\s)）】」』，。,.!?;:：；])/g, "$1$2")
    .replace(/\s+/g, " ")
    .trim();
  // 只移除明确的提示前缀；无法分离任务正文时仍展示原文，避免猜测会话目的。
  const withoutContext = plain
    .replace(/^\[(?:项目[^\]]*?(?:接续|续跑)|接续|续跑)\]\s*/, "")
    .replace(/^请作为[^，,。:：]{1,30}[，,：:]\s*/, "")
    .replace(
      /^在(?:当前|本次)?(?:隔离)?(?:工作区|项目)(?:\s+(?:\/|~\/|[A-Za-z]:\\)[^，,。;；]+?)?\s*内[，,：:]?\s*/,
      "",
    )
    .replace(
      /^(?:请)?(?:严格)?使用\s+(?:\/|~\/|[A-Za-z]:\\)[^\s，,。;；]+(?:\s*的\s*[^\s，,。;；]+\s*分支)?\s*[，,。;；]\s*/,
      "",
    );
  return truncateByGrapheme(withoutContext || plain, maxChars);
}

/** 首条提示的原文同时用于标题回退与搜索；分页尾页不能接管首轮标题。 */
export function conversationTitleSource(owner: Data, summary: Data): string {
  const live = owner.state?.threads?.[summary.id];
  // 分页历史尚未加载到首轮（displayHistory.complete === false）时，live.turns 只包含尾页轮次（如“继续”），
  // 不能用尾页消息覆盖 Core/Host 摘要里记录的真实首轮 preview；若首条用户消息已被省略或延后，同样回退摘要。
  const firstUser =
    live?.displayHistory?.complete !== false
      ? dataItems(live?.turns)
          .flatMap((t: Data) => dataItems(t.items))
          .find(
            (i: Data) =>
              i.type === "userMessage" ||
              (i.type === "historyDeferred" && i.originalType === "userMessage"),
          )
      : undefined;
  const firstTurnText =
    firstUser?.type === "userMessage" && !firstUser.historyOmitted
      ? dataItems(firstUser.content).find((p: Data) => p.type === "text")?.text
      : undefined;
  return (
    firstTurnText ||
    summary.preview ||
    live?.preview ||
    getPendingMessage(`areal-gui:draft:${owner.id}:${summary.id}`)?.text ||
    ""
  );
}

type ProjectCatalogCacheEntry = {
  library: Data;
  openThreadId: string | undefined;
  pendingVersion: number;
  rows: ReturnType<typeof buildProjectCatalog>;
};

// 按项目快照引用缓存侧栏目录：流式输出只替换当前活跃项目对象，其余项目直接复用 O(1)。
const projectCatalogCache = new WeakMap<Data, ProjectCatalogCacheEntry>();

function buildProjectCatalog(owner: Data, library: Data, openThreadId: string | undefined) {
  const title = (summary: Data) => {
    const live = owner.state?.threads?.[summary.id];
    const resolvedTitle =
      library.threads?.[`${owner.id}:${summary.id}`]?.title ||
      live?.name ||
      summary.name ||
      readableThreadTitle(
        imageAnnotationTitle(browserAnnotationTitle(conversationTitleSource(owner, summary))),
      );
    return resolvedTitle;
  };
  const scheduledThreads = new Set(
    (Object.values(owner.state?.tasks ?? {}) as Data[])
      .filter((task) => task.mode === "scheduled")
      .flatMap((task) =>
        [task.threadId, ...task.runs.map((run: Data) => run.threadId)].filter(
          // 对话里建的任务接在来源对话里运行，来源对话仍是普通对话。
          (id) => id && id !== task.sourceThreadId,
        ),
      ),
  );
  const projectLibrary = library.projects?.[owner.id];
  const cached = projectLibrary?.navigationSummaries;
  const navigation =
    owner.summariesLoaded === false
      ? Array.isArray(cached)
        ? cached
        : Object.keys(library.threads ?? {})
            .filter((key) => key.startsWith(`${owner.id}:`))
            .map((key) => ({ id: key.slice(owner.id.length + 1) }))
      : (owner.summaries ?? []);
  const map = new Map<string, Data>(navigation.map((s: Data) => [s.id, s]));
  for (const t of Object.values(owner.state?.threads ?? {}) as Data[])
    if (!map.has(t.id)) map.set(t.id, t);
  const threadOrder: string[] = projectLibrary?.threadOrder ?? [];
  const threadOrderIndex =
    threadOrder.length > 0 ? new Map(threadOrder.map((id, index) => [id, index])) : undefined;
  const defaultRank = threadOrder.length;
  const statePending =
    owner.state?.connected === true &&
    owner.summariesLoaded === false &&
    owner.summariesFreshness !== "cached";
  const rows = [];
  for (const summary of map.values()) {
    const live = owner.state?.threads?.[summary.id];
    const opened = openThreadId === summary.id;
    const threadLibrary = library.threads?.[`${owner.id}:${summary.id}`];
    const status = conversationUserState(owner, summary.id, live, summary);
    const blank =
      !threadLibrary?.title &&
      !summary.name &&
      !summary.preview &&
      !live?.name &&
      !dataItems(live?.turns).some((turn) => turn.items?.length || turn.status === "inProgress");
    if (
      !(
        opened ||
        !blank ||
        status.kind === "needsYou" ||
        status.kind === "working" ||
        dataItems(owner.pending).some((item) => item?.params?.threadId === summary.id)
      ) ||
      scheduledThreads.has(summary.id) ||
      (
        owner.configurations?.[summary.id]?.options?.appendInstructions ??
        live?.desktop?.configuration?.options?.appendInstructions
      )?.startsWith("AREAL_TASK_DRAFT_V1\n") ||
      live?.parentThreadId ||
      summary.parentThreadId ||
      live?.conversation?.kind === "side" ||
      summary.conversation?.kind === "side"
    ) {
      continue;
    }
    const stage = projectConversationStage(owner, summary.id, status, live);
    const resolvedTitle = title(summary);
    // 仅当实时会话未过期且非离线冷读时优先采用 live.desktop.archived，
    // 避免过期缓存的 false 盖过新鲜目录摘要里的 true，同时让实时取消归档立即生效。
    const liveCurrent = Boolean(live && !live.staleHistory && !live.persistedHistory);
    const archived = Boolean(
      liveCurrent && typeof live?.desktop?.archived === "boolean"
        ? live.desktop.archived
        : (summary.desktop?.archived ?? live?.desktop?.archived),
    );
    rows.push({
      owner,
      summary,
      title: resolvedTitle,
      isUntitledFallback: !resolvedTitle,
      activityRank: threadOrderIndex?.get(summary.id) ?? defaultRank,
      updatedAt: Math.max(
        summary.updatedAt ?? summary.createdAt ?? 0,
        live?.updatedAt ?? live?.createdAt ?? 0,
      ),
      archived,
      pinned: !!threadLibrary?.pinned,
      unread: !!threadLibrary?.unread,
      // 已有缓存的后台刷新不替换整批图标；首次没有摘要时才显示待更新。
      statePending,
      status,
      running: status.kind === "working",
      attention: status.kind === "needsYou",
      failed: status.kind === "failed",
      stageKind: stage.stageKind,
      stageStepDone: stage.stageStepDone,
      stageStepTotal: stage.stageStepTotal,
      stageToolCategory: stage.stageToolCategory,
      stageErrorCode: stage.stageErrorCode,
    });
  }
  return rows;
}

// 侧栏只列用户能认出的对话：没有标题、没有用户消息的空对话（创建后没发出第一条）不进列表，
// 当前打开的除外。判断只用摘要本身，项目未启动时与启动后结果一致。
export function conversationCatalog(
  projects: Data[],
  library: Data,
  open?: { projectId: string; threadId: string },
) {
  const currentPendingVersion = pendingMessageVersion();
  const result: ReturnType<typeof buildProjectCatalog> = [];
  for (const owner of projects) {
    const openThreadId = open && open.projectId === owner.id ? open.threadId : undefined;
    const cached = projectCatalogCache.get(owner);
    if (
      cached &&
      cached.library === library &&
      cached.openThreadId === openThreadId &&
      cached.pendingVersion === currentPendingVersion
    ) {
      for (const row of cached.rows) result.push(row);
      continue;
    }
    const rows = buildProjectCatalog(owner, library, openThreadId);
    projectCatalogCache.set(owner, {
      library,
      openThreadId,
      pendingVersion: currentPendingVersion,
      rows,
    });
    for (const row of rows) result.push(row);
  }
  return result;
}

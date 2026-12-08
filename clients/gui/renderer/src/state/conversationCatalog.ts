import { browserAnnotationTitle } from "../browserAnnotations.js";
import { dataItems } from "../data-shapes.js";
import { getPendingMessage, pendingMessageVersion } from "../pendingMessage.js";
import { conversationUserState } from "./userStates.js";
import { imageAnnotationTitle } from "../imageAnnotations.js";
import type { Data } from "../services.js";

/** 将首条用户消息里粘贴/引用的 Markdown 链接 `[名称](<路径>)` 或 `[名称](url)`（含 120 字符截断尾部）还原为可读名称。 */
export function readableThreadTitle(raw: string): string {
  return raw
    .replace(/\[([^\]]+)\]\((?:<[^>\n]+>|[^)\s]+)\)/g, "$1")
    .replace(
      /\[([^\]]+)\]\((?:<[^>\n]*>?|(?:\/|~\/|\.\.?\/|[A-Za-z]:\\|https?:\/\/)[^\s)]*)(?:…|\.{3})?$/g,
      "$1",
    )
    .replace(/\s+/g, " ")
    .trim();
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
    const live = owner.state?.threads[summary.id];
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
      library.threads?.[`${owner.id}:${summary.id}`]?.title ||
      live?.name ||
      summary.name ||
      readableThreadTitle(
        imageAnnotationTitle(
          browserAnnotationTitle(
            firstTurnText ||
              summary.preview ||
              live?.preview ||
              // 新建会话首条消息发出但尚未投影前复用待发正文，避免侧栏先闪“新对话”再跳变标题。
              getPendingMessage(`areal-gui:draft:${owner.id}:${summary.id}`)?.text ||
              "新对话",
          ),
        ),
      ) ||
      "新对话"
    );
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
    const live = owner.state?.threads[summary.id];
    const opened = openThreadId === summary.id;
    const threadLibrary = library.threads?.[`${owner.id}:${summary.id}`];
    const blank =
      !threadLibrary?.title &&
      !summary.name &&
      !summary.preview &&
      !live?.name &&
      !live?.turns?.some((turn: Data) => turn.items?.length || turn.status === "inProgress");
    if (
      !(opened || !blank) ||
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
    const status = conversationUserState(owner, summary.id, live, summary);
    rows.push({
      owner,
      summary,
      title: title(summary),
      activityRank: threadOrderIndex?.get(summary.id) ?? defaultRank,
      updatedAt: Math.max(
        summary.updatedAt ?? summary.createdAt ?? 0,
        live?.updatedAt ?? live?.createdAt ?? 0,
      ),
      archived: live?.desktop?.archived || summary.desktop?.archived,
      pinned: !!threadLibrary?.pinned,
      unread: !!threadLibrary?.unread,
      // 已有缓存的后台刷新不替换整批图标；首次没有摘要时才显示待更新。
      statePending,
      status,
      running: status.kind === "working",
      attention: status.kind === "needsYou",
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

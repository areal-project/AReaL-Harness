import { expect, test } from "vite-plus/test";
import { setPendingMessage } from "../pendingMessage.js";
import { conversationCatalog, readableThreadTitle } from "./conversationCatalog.js";

const summaries = [{ id: "named", preview: "读一下 README" }, { id: "blank" }, { id: "titled" }];
// Host 对未启动项目给出缓存摘要，同一份也写进资料库的导航缓存。
const library = {
  threads: { "p:titled": { title: "周报" } },
  projects: { p: { navigationSummaries: summaries } },
};
const project = (connected: boolean) => ({
  id: "p",
  summaries,
  summariesLoaded: connected,
  state: { connected, threads: {}, interactions: {} },
});
const rows = (connected: boolean, open?: { projectId: string; threadId: string }) =>
  conversationCatalog([project(connected)], library, open).map((row) => ({
    id: row.summary.id,
    statePending: row.statePending,
  }));

test("sidebar rows are the same whether or not the project has started", () => {
  expect(rows(false)).toEqual(rows(true));
  expect(rows(false)).toEqual([
    { id: "named", statePending: false },
    { id: "titled", statePending: false },
  ]);
});

test("a conversation that never got a first message stays out unless it is open", () => {
  expect(rows(false, { projectId: "p", threadId: "blank" }).map((row) => row.id)).toContain(
    "blank",
  );
});

test("pending only while a started project is still loading its list", () => {
  const loading = { ...project(true), summariesLoaded: false };
  expect(conversationCatalog([loading], library).every((row) => row.statePending)).toBe(true);
});

test("cached Host summaries do not flash pending indicators during refresh", () => {
  const refreshing = { ...project(true), summariesLoaded: false, summariesFreshness: "cached" };
  expect(conversationCatalog([refreshing], library).some((row) => row.statePending)).toBe(false);
});

test("newly opened thread uses pending outgoing text before first turn projects", () => {
  const key = "areal-gui:draft:p:blank";
  setPendingMessage(key, {
    text: "帮我检查日志",
    files: [],
    previousUserIds: [],
  });
  try {
    const entry = conversationCatalog([project(true)], library, {
      projectId: "p",
      threadId: "blank",
    }).find((row) => row.summary.id === "blank");
    expect(entry?.title).toBe("帮我检查日志");
  } finally {
    setPendingMessage(key);
  }
});

test("background running and attention summaries stay visible even when another thread is open", () => {
  const withActivity = {
    ...project(true),
    summaries: [
      { id: "bg-run", preview: "执行 Python 命令", activity: "working" },
      { id: "bg-ask", preview: "等待审批", activity: "needsYou" },
      { id: "other", preview: "当前查看" },
    ],
  };
  const catalog = conversationCatalog([withActivity], library, {
    projectId: "p",
    threadId: "other",
  });
  expect(catalog.find((row) => row.summary.id === "bg-run")?.running).toBe(true);
  expect(catalog.find((row) => row.summary.id === "bg-ask")?.attention).toBe(true);
  expect(catalog.find((row) => row.summary.id === "other")?.running).toBe(false);
});

test("strips raw markdown link syntax from workspace file references in sidebar titles", () => {
  const withLinks = {
    ...project(true),
    summaries: [
      {
        id: "md-link",
        preview: "[popup-book-v3-arealharness](</workspace/src/Downloads/popup-book-v3/>) 制作绘本",
      },
    ],
  };
  const catalog = conversationCatalog([withLinks], {});
  expect(catalog.find((row) => row.summary.id === "md-link")?.title).toBe(
    "popup-book-v3-arealharness 制作绘本",
  );
});

test("strips truncated markdown link targets when cold-start summary.preview is cut at 120 chars", () => {
  const truncatedPreview =
    "请先核对 [diagram](</workspace/src/Documents/Projects/very-long-workspace-folder-name/sub/assets/architecture/final-overview…";
  const coldProject = {
    id: "p",
    summaries: [{ id: "cold-link", preview: truncatedPreview }],
    summariesLoaded: true,
    state: { connected: false, threads: {}, interactions: {} },
  };
  const catalog = conversationCatalog([coldProject], {});
  expect(catalog.find((row) => row.summary.id === "cold-link")?.title).toBe("请先核对 diagram");
});

test("strips truncated relative paths and angle-bracket links cut before ')' while preserving explicit user titles", () => {
  const coldProject = {
    id: "p",
    summaries: [
      { id: "rel-link", preview: "检查 [main.ts](./packages/very/long/path/src/index…" },
      { id: "angle-cut", preview: "查看 [diagram](</workspace/src/path/file.md>" },
      { id: "renamed", preview: "原始消息", name: "Compare [v1](old) and [v2](new)" },
    ],
    summariesLoaded: true,
    state: { connected: false, threads: {}, interactions: {} },
  };
  const catalog = conversationCatalog([coldProject], {
    threads: { "p:renamed": { title: "Compare [v1](old) and [v2](new)" } },
  });
  expect(catalog.find((row) => row.summary.id === "rel-link")?.title).toBe("检查 main.ts");
  expect(catalog.find((row) => row.summary.id === "angle-cut")?.title).toBe("查看 diagram");
  expect(catalog.find((row) => row.summary.id === "renamed")?.title).toBe(
    "Compare [v1](old) and [v2](new)",
  );
});

test("keeps original summary preview when opening a paginated session whose loaded tail turn is a short follow-up", () => {
  const paginatedProject = {
    id: "p",
    summaries: [
      {
        id: "long-session",
        preview: "请作为全自动制作工程师，在当前隔离工作区内完整制作一本《猴子捞月》3D 立体绘本",
      },
      {
        id: "deferred-first",
        preview: "首轮长任务原始标题",
      },
      {
        id: "complete-session",
        preview: "已截断的首轮消息…",
      },
    ],
    summariesLoaded: true,
    state: {
      connected: true,
      threads: {
        "long-session": {
          id: "long-session",
          displayHistory: { supported: true, complete: false },
          turns: [
            {
              id: "tail-turn",
              items: [
                { id: "u-tail", type: "userMessage", content: [{ type: "text", text: "继续" }] },
              ],
            },
          ],
        },
        "deferred-first": {
          id: "deferred-first",
          displayHistory: { supported: true, complete: true },
          turns: [
            {
              id: "t1",
              items: [{ id: "u1", type: "historyDeferred", originalType: "userMessage" }],
            },
            {
              id: "t2",
              items: [{ id: "u2", type: "userMessage", content: [{ type: "text", text: "继续" }] }],
            },
          ],
        },
        "complete-session": {
          id: "complete-session",
          displayHistory: { supported: true, complete: true },
          turns: [
            {
              id: "t1",
              items: [
                {
                  id: "u1",
                  type: "userMessage",
                  content: [{ type: "text", text: "完整首轮消息正文" }],
                },
              ],
            },
            {
              id: "t2",
              items: [{ id: "u2", type: "userMessage", content: [{ type: "text", text: "继续" }] }],
            },
          ],
        },
      },
      interactions: {},
    },
  };
  const catalog = conversationCatalog(
    [paginatedProject],
    {},
    {
      projectId: "p",
      threadId: "long-session",
    },
  );
  expect(catalog.find((row) => row.summary.id === "long-session")?.title).toBe(
    "完整制作一本《猴子捞月》3D 立体绘本",
  );
  expect(catalog.find((row) => row.summary.id === "deferred-first")?.title).toBe(
    "首轮长任务原始标题",
  );
  expect(catalog.find((row) => row.summary.id === "complete-session")?.title).toBe(
    "完整首轮消息正文",
  );
});

test("sanitizes and truncates multi-kilobyte raw markdown fallback prompts to clean single-line titles", () => {
  const longMarkdownPrompt = [
    "# 《猴子捞月》双版本绘本全自动制作",
    "",
    "请作为全自动制作工程师，在当前隔离工作区 `/workspace/projects/demo-storybook` 内，基于最新 `popup-book-v3` **skills** 完整交付两本 3D 立体绘本。",
    "",
    "- 第一步：核对 `CONTRACT.md` 与目录结构",
    "- 第二步：生成脚本",
    "```bash",
    "python3 bin/check_layout.py --strict",
    "```",
    "重复说明 ".repeat(1200),
  ].join("\n");
  expect(longMarkdownPrompt.length).toBeGreaterThan(5000);

  const rawPromptProject = {
    id: "p",
    summaries: [{ id: "raw-md", preview: longMarkdownPrompt }],
    summariesLoaded: true,
    state: {
      connected: true,
      threads: {
        "raw-md": {
          id: "raw-md",
          displayHistory: { supported: true, complete: true },
          turns: [
            {
              id: "t1",
              items: [
                {
                  id: "u1",
                  type: "userMessage",
                  content: [{ type: "text", text: longMarkdownPrompt }],
                },
              ],
            },
          ],
        },
      },
      interactions: {},
    },
  };

  const title = conversationCatalog([rawPromptProject], {}).find(
    (row) => row.summary.id === "raw-md",
  )?.title;
  expect(title).toBeDefined();
  expect(title).not.toContain("\n");
  expect(title).not.toContain("`");
  expect(title).not.toContain("**");
  expect(title).not.toMatch(/^#\s/);
  expect(Array.from(title!).length).toBeLessThanOrEqual(80);
  expect(title).toBe("《猴子捞月》双版本绘本全自动制作");
});

test("N1 archived precedence: current live false beats stale summary true, while fresh summary true beats stale or persisted live false", () => {
  const owner = {
    id: "p",
    summaries: [
      { id: "current-unarchived", preview: "A", desktop: { archived: true } },
      { id: "stale-live", preview: "B", desktop: { archived: true } },
      { id: "persisted-live", preview: "C", desktop: { archived: true } },
      { id: "failed-thread", preview: "D", activity: "failed" },
      { id: "untitled" },
    ],
    summariesLoaded: true,
    state: {
      connected: true,
      threads: {
        "current-unarchived": {
          id: "current-unarchived",
          desktop: { archived: false },
          turns: [],
        },
        "stale-live": {
          id: "stale-live",
          staleHistory: true,
          desktop: { archived: false },
          turns: [],
        },
        "persisted-live": {
          id: "persisted-live",
          persistedHistory: true,
          desktop: { archived: false },
          turns: [],
        },
      },
      interactions: {},
    },
  };
  const catalog = conversationCatalog([owner], {}, { projectId: "p", threadId: "untitled" });
  expect(catalog.find((r) => r.summary.id === "current-unarchived")?.archived).toBe(false);
  expect(catalog.find((r) => r.summary.id === "stale-live")?.archived).toBe(true);
  expect(catalog.find((r) => r.summary.id === "persisted-live")?.archived).toBe(true);
  expect(catalog.find((r) => r.summary.id === "failed-thread")?.failed).toBe(true);
  const untitled = catalog.find((r) => r.summary.id === "untitled");
  expect(untitled?.isUntitledFallback).toBe(true);
  expect(untitled?.title).toBe("");
});

test("fallback title removes only recognizable role, continuation and path setup", () => {
  expect(readableThreadTitle("[项目03-接续] 继续制作项目 03 绘本")).toBe("继续制作项目 03 绘本");
  expect(readableThreadTitle("[项目03续跑] 完成弹出书 3D 场景制作")).toBe("完成弹出书 3D 场景制作");
  expect(readableThreadTitle("请作为制作工程师，在当前隔离工作区内完整制作绘本")).toBe(
    "完整制作绘本",
  );
  expect(
    readableThreadTitle(
      "请严格使用 /workspace/picture-book-shell 的 feat/popup-book-v3 分支，完成弹出书 3D 场景制作",
    ),
  ).toBe("完成弹出书 3D 场景制作");
  expect(
    readableThreadTitle("请严格使用 /workspace/picture-book-shell 的 feat/popup-book-v3 分支"),
  ).toBe("请严格使用 /workspace/picture-book-shell 的 feat/popup-book-v3 分支");
  expect(readableThreadTitle("请使用 /tmp/input.csv 生成报告，保留原始列名")).toBe(
    "请使用 /tmp/input.csv 生成报告，保留原始列名",
  );
  expect(readableThreadTitle("修复工作区路径显示，并保留全部参数")).toBe(
    "修复工作区路径显示，并保留全部参数",
  );
});

test("explicit names retain every character even if they look like prompt setup", () => {
  const name = "[项目03-接续] 请作为制作工程师，继续绘本制作";
  const owner = { ...project(true), summaries: [{ id: "explicit", name, preview: "原始提示" }] };
  expect(conversationCatalog([owner], {})[0]?.title).toBe(name);
  expect(
    conversationCatalog([owner], { threads: { "p:explicit": { title: name } } })[0]?.title,
  ).toBe(name);
});

test("blank attention summaries stay visible without inventing an approval", () => {
  const rows = conversationCatalog(
    [{ ...project(true), summaries: [{ id: "ask", activity: "needsYou" }] }],
    {},
  );
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ attention: true, stageKind: "needsYou" });
});

test("a partial pending list leaves the ordinary sidebar catalog usable", () => {
  const visible = conversationCatalog([{ ...project(true), pending: {} }], library);
  expect(visible.map((row) => row.summary.id)).toEqual(["named", "titled"]);
});

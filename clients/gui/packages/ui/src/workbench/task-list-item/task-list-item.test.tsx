import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { MemoTaskItem } from "./task-list-item.js";

describe("conversation read capability", () => {
  const render = (readOnly: boolean, archive = true) =>
    renderToStaticMarkup(
      createElement(MemoTaskItem, {
        id: "thread",
        title: "Observed conversation",
        active: true,
        pinned: false,
        running: false,
        attention: false,
        archived: false,
        disabled: false,
        readOnly,
        onSelect() {},
        onRename() {},
        onPin() {},
        onArchive: archive ? () => {} : undefined,
      }),
    );
  it("allows organizing without offering an unavailable archive action", () => {
    const html = render(false, false);
    expect(html).toContain("task-row-actions");
    expect(html).toContain("置顶 Observed conversation");
    expect(html).not.toContain("归档");
  });
  it("retains navigation while omitting mutation controls for a read-only client", () => {
    const readonly = render(true);
    expect(readonly).toContain("Observed conversation");
    expect(readonly).toContain('data-thread-id="thread"');
    expect(readonly).not.toContain("task-row-actions");
    expect(readonly).not.toContain("归档");
    expect(render(false)).toContain("task-row-actions");
    expect(render(false)).toContain("归档");
  });
});

// WT-IDENTITY-01: 侧栏以紧凑图标标明 Worktree，不常驻第二行 UUID 分支或完整路径。
describe("Worktree identity badge (WT-IDENTITY-01)", () => {
  it("keeps conversation title primary without printing raw directory path in sidebar row", () => {
    const html = renderToStaticMarkup(
      createElement(MemoTaskItem, {
        id: "wt-thread",
        title: "Worktree task",
        worktree: {
          branch: "feat/demo-uuid",
          directory: "/workspace/example/worktrees/secret-dir",
        },
        worktreeLabel: "在 Worktree 工作",
        worktreeTitle: "Worktree · feat/demo-uuid",
        active: false,
        pinned: false,
        running: false,
        attention: false,
        archived: false,
        disabled: false,
        onSelect() {},
        onRename() {},
        onPin() {},
      }),
    );
    expect(html).toContain("Worktree task");
    expect(html).not.toContain("/workspace/example/worktrees/secret-dir");
  });

  it("keeps the leading status slot mounted for pinned idle rows to prevent horizontal jump when running", () => {
    const html = renderToStaticMarkup(
      createElement(MemoTaskItem, {
        id: "pinned-thread",
        title: "Pinned chat",
        nested: false,
        active: false,
        pinned: true,
        running: false,
        attention: false,
        archived: false,
        disabled: false,
        onSelect() {},
        onRename() {},
        onPin() {},
      }),
    );
    expect(html).toContain("size-4 shrink-0");
  });

  it("renders a compact cloud badge for cloud conversations", () => {
    const html = renderToStaticMarkup(
      createElement(MemoTaskItem, {
        id: "cloud-thread",
        title: "Cloud · Run sandbox task",
        cloud: true,
        cloudLabel: "云端环境",
        cloudTitle: "云端环境",
        active: false,
        pinned: false,
        running: false,
        attention: false,
        archived: false,
        disabled: false,
        onSelect() {},
        onRename() {},
        onPin() {},
      }),
    );
    expect(html).toContain('data-testid="task-cloud-badge"');
    expect(html).toContain('aria-label="云端环境"');
  });
});

describe("row action aria-label bounds", () => {
  it("bounds every row action button aria-label under 100 chars without newlines or raw backticks", () => {
    const rawPrompt = [
      "# Heading with `inline-code`",
      "请作为全自动制作工程师，在 `/workspace/projects/demo-storybook` 内制作绘本",
      "详情 ".repeat(1800),
    ].join("\n");
    expect(rawPrompt.length).toBeGreaterThan(5000);

    const htmlZh = renderToStaticMarkup(
      createElement(MemoTaskItem, {
        id: "huge-prompt-zh",
        title: rawPrompt,
        active: false,
        pinned: false,
        running: false,
        attention: false,
        archived: false,
        disabled: false,
        onSelect() {},
        onRename() {},
        onPin() {},
        onArchive() {},
      }),
    );
    const htmlEn = renderToStaticMarkup(
      createElement(MemoTaskItem, {
        id: "huge-prompt-en",
        title: rawPrompt,
        active: false,
        pinned: true,
        running: false,
        attention: false,
        archived: false,
        disabled: false,
        labels: {
          pin: "Pin",
          unpin: "Unpin",
          archive: "Archive",
          rename: "Rename",
          pinAction: (name, isPinned) => `${isPinned ? "Unpin" : "Pin"} ${name}`,
          archiveAction: (name) => `Archive ${name}`,
          moreActions: (name) => `Task actions for ${name}`,
        },
        onSelect() {},
        onRename() {},
        onPin() {},
        onArchive() {},
      }),
    );

    for (const [html, expectedPrefixes] of [
      [htmlZh, ["置顶 ", "归档 ", "任务操作 "]],
      [htmlEn, ["Unpin ", "Archive ", "Task actions for "]],
    ] as const) {
      const labels = [...html.matchAll(/aria-label="([^"]+)"/g)].map((m) => m[1]);
      for (const prefix of expectedPrefixes) {
        const matched = labels.find((value) => value.startsWith(prefix));
        expect(matched).toBeDefined();
        expect(Array.from(matched!).length).toBeLessThan(100);
        expect(matched).not.toContain("\n");
        expect(matched).not.toContain("`");
        expect(matched!.endsWith("…")).toBe(true);
      }
    }
  });
});

describe("PR-S1 scalar status, failed dot, and unarchive action", () => {
  it("renders static bg-status-error dot for failed rows and scalar hasWorktree badge", () => {
    const html = renderToStaticMarkup(
      createElement(MemoTaskItem, {
        id: "failed-thread",
        title: "Failed conversation",
        hasWorktree: true,
        worktreeLabel: "Worktree · feat/fix",
        worktreeTitle: "Worktree · feat/fix",
        active: false,
        pinned: false,
        running: false,
        attention: false,
        failed: true,
        archived: false,
        disabled: false,
        labels: { failed: "Something went wrong" },
        onSelect() {},
        onRename() {},
        onPin() {},
        onArchive() {},
      }),
    );
    expect(html).toContain("bg-status-error");
    expect(html).toContain('aria-label="Something went wrong"');
    expect(html).toContain('data-testid="task-worktree-badge"');
  });

  it("switches archived row quick action to unarchive when onUnarchive is provided", () => {
    const html = renderToStaticMarkup(
      createElement(MemoTaskItem, {
        id: "archived-thread",
        title: "Archived chat",
        active: false,
        pinned: false,
        running: false,
        attention: false,
        archived: true,
        disabled: false,
        labels: {
          unarchive: "Unarchive",
          unarchiveAction: (name) => `Unarchive ${name}`,
        },
        onSelect() {},
        onRename() {},
        onPin() {},
        onArchive() {},
        onUnarchive() {},
      }),
    );
    expect(html).toContain('aria-label="Unarchive Archived chat"');
    expect(html).not.toContain('aria-label="Archive Archived chat"');
  });
});

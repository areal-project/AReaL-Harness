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
    expect(html).toMatch(
      /<span(?=[^>]*data-slot="hover-actions")[^>]*data-layout-role="overlay-affordance"/,
    );
    expect(html).toContain("任务操作 Observed conversation");
    expect(html).not.toContain("归档");
  });
  it("retains navigation while omitting mutation controls for a read-only client", () => {
    const readonly = render(true);
    expect(readonly).toContain("Observed conversation");
    expect(readonly).toContain('data-thread-id="thread"');
    expect(readonly).not.toContain("task-row-actions");
    expect(readonly).not.toContain("归档");
    expect(render(false)).toContain("task-row-actions");
    expect(render(false)).toContain("任务操作 Observed conversation");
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

  it("keeps the trailing status slot mounted for idle rows to prevent horizontal jump when running", () => {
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
    expect(html).toContain('data-testid="task-status-slot"');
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
          moreActions: (name) => `Task actions for ${name}`,
        },
        onSelect() {},
        onRename() {},
        onPin() {},
        onArchive() {},
      }),
    );

    for (const [html, expectedPrefixes] of [
      [htmlZh, ["任务操作 "]],
      [htmlEn, ["Task actions for "]],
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

describe("scalar status, unread failures, and archived rows", () => {
  it("renders an amber outlined indicator for unread failed rows and scalar hasWorktree badge", () => {
    const html = renderToStaticMarkup(
      createElement(MemoTaskItem, {
        id: "failed-thread",
        unread: true,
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
    expect(html).toContain("task-status-failed");
    expect(html).not.toContain("bg-status-error");
    expect(html).toContain('aria-label="Something went wrong"');
    expect(html).toContain('data-testid="task-worktree-badge"');
  });

  it("removes the failure indicator after the conversation is read", () => {
    const html = renderToStaticMarkup(
      createElement(MemoTaskItem, {
        id: "read-failure",
        title: "Read failure",
        active: true,
        pinned: false,
        running: false,
        attention: false,
        failed: true,
        unread: false,
        archived: false,
        disabled: false,
        onSelect() {},
        onRename() {},
        onPin() {},
      }),
    );
    expect(html).toContain('data-state="idle"');
    expect(html).not.toContain('data-status="failed"');
    expect(html).toContain('data-testid="task-status-slot"');
  });

  it("keeps archived rows single-line with a menu trigger", () => {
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
        },
        onSelect() {},
        onRename() {},
        onPin() {},
        onArchive() {},
        onUnarchive() {},
      }),
    );
    expect(html).toContain('data-thread-id="archived-thread"');
    expect(html).toContain("task-row-actions");
    expect(html).not.toContain('aria-label="Archive Archived chat"');
  });
});

describe("Single-line task statuses, dual badges and tooltip details", () => {
  it("renders both worktree and cloud badges together while keeping WT-IDENTITY-01 no raw path", () => {
    const html = renderToStaticMarkup(
      createElement(MemoTaskItem, {
        id: "dual-badge-thread",
        title: "Cloud worktree session",
        worktree: {
          branch: "feat/dual-badge",
          directory: "/workspace/private/hidden-wt-path",
        },
        worktreeLabel: "在 Worktree 工作",
        worktreeTitle: "Worktree · feat/dual-badge",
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
    expect(html).toContain('data-testid="task-worktree-badge"');
    expect(html).toContain('data-testid="task-cloud-badge"');
    expect(html).toContain("task-row-badges");
    expect(html).not.toContain("/workspace/private/hidden-wt-path");
  });

  it("enforces trailing status slot priority with quiet attention and reduced motion", () => {
    const base = {
      id: "status-thread",
      title: "Status test",
      active: false,
      pinned: true,
      running: false,
      attention: false,
      failed: false,
      unread: false,
      archived: false,
      statePending: false,
      disabled: false,
      onSelect() {},
      onRename() {},
      onPin() {},
      onArchive() {},
    };

    // statePending > needsYou
    const pendingHtml = renderToStaticMarkup(
      createElement(MemoTaskItem, { ...base, statePending: true, attention: true, running: true }),
    );
    expect(pendingHtml).toContain("状态待更新");
    expect(pendingHtml).not.toContain("areal-visible-pulse");
    expect(pendingHtml).not.toContain("areal-visible-spin");

    // 待处理优先显示静态琥珀点，不随已读状态消失。
    const attentionHtml = renderToStaticMarkup(
      createElement(MemoTaskItem, { ...base, attention: true, running: true, failed: true }),
    );
    expect(attentionHtml).toContain('data-status="needsYou"');
    expect(attentionHtml).not.toContain("areal-visible-pulse");
    expect(attentionHtml).not.toContain("areal-visible-spin");

    // 正在执行优先于失败提醒。
    const workingHtml = renderToStaticMarkup(
      createElement(MemoTaskItem, { ...base, running: true, failed: true, unread: true }),
    );
    expect(workingHtml).toContain("task-status-arc");
    expect(workingHtml).toContain("areal-visible-spin");
    expect(workingHtml).not.toContain("areal-visible-pulse");

    // 未读异常优先于普通未读点。
    const failedHtml = renderToStaticMarkup(
      createElement(MemoTaskItem, { ...base, failed: true, unread: true }),
    );
    expect(failedHtml).toContain('data-status="failed"');
    expect(failedHtml).not.toContain("areal-visible-pulse");
    expect(failedHtml).not.toContain("areal-visible-spin");

    // 普通未读使用静态蓝点。
    const unreadHtml = renderToStaticMarkup(
      createElement(MemoTaskItem, { ...base, unread: true, archived: true }),
    );
    expect(unreadHtml).toContain('data-status="unread"');
    expect(unreadHtml).toContain("task-status-dot");
    expect(unreadHtml).not.toContain("areal-visible-pulse");

    // reducedMotion disables spin and pulse classes
    const reducedWorkingHtml = renderToStaticMarkup(
      createElement(MemoTaskItem, { ...base, running: true, reducedMotion: true }),
    );
    expect(reducedWorkingHtml).toContain("task-status-arc");
    expect(reducedWorkingHtml).not.toContain("areal-visible-spin");

    const reducedAttentionHtml = renderToStaticMarkup(
      createElement(MemoTaskItem, { ...base, attention: true, reducedMotion: true }),
    );
    expect(reducedAttentionHtml).toContain('data-status="needsYou"');
    expect(reducedAttentionHtml).not.toContain("areal-visible-pulse");

    // 已读空闲行保留空状态槽。
    const idlePinnedHtml = renderToStaticMarkup(createElement(MemoTaskItem, base));
    expect(idlePinnedHtml).toContain('data-state="idle"');
    expect(idlePinnedHtml).not.toContain('data-status="unread"');
    expect(idlePinnedHtml).toContain('data-testid="task-status-slot"');
    expect(idlePinnedHtml).not.toContain('data-testid="task-stage-subtext"');
  });

  it("moves stage and timestamp into the row tooltip without creating a second line", () => {
    const runningHtml = renderToStaticMarkup(
      createElement(MemoTaskItem, {
        id: "run-thread",
        title: "Running task",
        active: false,
        pinned: false,
        running: true,
        attention: false,
        archived: false,
        disabled: false,
        stageText: "计划 2/3",
        metaText: "2m",
        labels: {
          archive: "归档",
          archiveBlockedTooltip: "任务进行中，完成后可归档",
        },
        onSelect() {},
        onRename() {},
        onPin() {},
        onArchive() {},
      }),
    );
    expect(runningHtml).not.toContain('data-testid="task-stage-subtext"');
    expect(runningHtml).toContain("计划 2/3");
    expect(runningHtml).not.toContain('data-testid="task-row-meta"');
    expect(runningHtml).toContain('aria-description="Running task\n计划 2/3\n2m"');
    expect(runningHtml).not.toContain('aria-label="归档 Running task"');

    const attentionHtml = renderToStaticMarkup(
      createElement(MemoTaskItem, {
        id: "attn-thread",
        title: "Needs approval",
        active: false,
        pinned: false,
        running: false,
        attention: true,
        archived: false,
        disabled: false,
        stageText: "等待审批",
        onSelect() {},
        onRename() {},
        onPin() {},
        onArchive() {},
      }),
    );
    expect(attentionHtml).not.toContain('data-tone="attention"');
    expect(attentionHtml).toContain("等待审批");
    expect(attentionHtml).not.toContain('aria-label="归档 Needs approval"');
  });
});

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { lastFinishedTurnId } from "./gitReviewState.js";
import { EMPTY_REVIEW_FLAGS, GitPaneEmptyView, GitPaneErrorView } from "./GitPaneStatusView.js";

vi.mock("./i18n/IntlProvider.js", () => ({ useI18n: () => ({ t: (id: string) => id }) }));

describe("GitPaneStatusView", () => {
  it.each(["failed", "interrupted"] as const)(
    "keeps the last %s turn and explains why it can't be compared",
    (status) => {
      const turns = [
        { id: "older", status: "completed" },
        { id: "latest", status },
        { id: "active", status: "inProgress" },
      ];
      expect(lastFinishedTurnId(turns)).toBe("latest");
      const html = renderToStaticMarkup(
        <GitPaneEmptyView
          scope="last-turn"
          flags={{ ...EMPTY_REVIEW_FLAGS, turnStatus: status }}
          notice=""
          hasUnavailableFiles={false}
          unavailableHeading=""
          hasTurn
          onSelectScope={vi.fn()}
          onRefresh={vi.fn()}
        />,
      );
      expect(html).toContain(`review.empty.${status}`);
      expect(html).toContain("review.empty.incomplete");
      expect(html).not.toMatch(/errors.generic|review.error.retry|review.empty.noChanges|<button/);
    },
  );

  it("keeps the detail without offering a deterministic retry", () => {
    const html = renderToStaticMarkup(
      <GitPaneErrorView
        presented={{ message: "failure", action: "retry", retryable: false, detail: "detail" }}
        onRetry={vi.fn()}
      />,
    );
    expect(html).toContain("review.error.details");
    expect(html).not.toContain("review.error.retry");
  });

  it("renders non-git directory state with turn review switch when turn exists", () => {
    const html = renderToStaticMarkup(
      createElement(GitPaneEmptyView, {
        scope: "unstaged",
        flags: { ...EMPTY_REVIEW_FLAGS, nonGit: true },
        notice: "当前目录不是 Git 仓库；可切换到「本轮更改」查看 Agent 文件修改。",
        hasUnavailableFiles: false,
        unavailableHeading: "unavailable",
        hasTurn: true,
        onSelectScope: vi.fn(),
        onRefresh: vi.fn(),
      }),
    );
    expect(html).toContain("review.empty.nonGit.title");
    expect(html).toContain("review.empty.nonGit.viewTurn");
  });

  it("renders in-progress turn review state with unstaged switch and refresh", () => {
    const html = renderToStaticMarkup(
      createElement(GitPaneEmptyView, {
        scope: "last-turn",
        flags: { ...EMPTY_REVIEW_FLAGS, inProgress: true },
        notice: "本轮正在进行中，完成后可查看本轮更改。",
        hasUnavailableFiles: false,
        unavailableHeading: "unavailable",
        hasTurn: true,
        onSelectScope: vi.fn(),
        onRefresh: vi.fn(),
      }),
    );
    expect(html).toContain("review.empty.inProgress.title");
    expect(html).toContain("review.empty.inProgress.viewUnstaged");
    expect(html).toContain("review.empty.refresh");
  });

  it("renders notice description for empty states such as unborn HEAD", () => {
    const html = renderToStaticMarkup(
      createElement(GitPaneEmptyView, {
        scope: "branch",
        flags: EMPTY_REVIEW_FLAGS,
        notice: "当前仓库尚无提交",
        hasUnavailableFiles: false,
        unavailableHeading: "unavailable",
        hasTurn: false,
        onSelectScope: vi.fn(),
        onRefresh: vi.fn(),
      }),
    );
    expect(html).toContain("review.empty.noChanges.title");
    expect(html).toContain("当前仓库尚无提交");
  });

  it("renders honest error view with expandable technical detail and retry action", () => {
    const html = renderToStaticMarkup(
      createElement(GitPaneErrorView, {
        presented: {
          message: "操作没有完成，请重试。",
          action: "retry",
          retryable: true,
          detail: "fatal: git failed",
        },
        onRetry: vi.fn(),
      }),
    );
    expect(html).toContain("操作没有完成，请重试。");
    expect(html).toContain("review.error.details");
    expect(html).toContain("fatal: git failed");
    expect(html).toContain("review.error.retry");
  });
});

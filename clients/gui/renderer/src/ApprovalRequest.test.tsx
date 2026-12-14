import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createIntl, RawIntlProvider } from "react-intl";
import { describe, expect, it } from "vite-plus/test";
import { ApprovalRequest } from "./ApprovalRequest.js";
import { AskUserQuestion } from "./AskUserQuestion.js";
import { TurnActivity } from "./TurnExecution.js";
import { recoveryMessage } from "./recoveryPresentation.js";
import { catalogs, type AppLocale } from "./i18n/messages.js";
import type { Data } from "./services.js";

function render(locale: AppLocale, element: React.ReactElement) {
  return renderToStaticMarkup(
    createElement(RawIntlProvider, {
      value: createIntl({ locale, messages: catalogs[locale] }),
      children: element,
    }),
  );
}
function approval(item: Data, locale: AppLocale = "zh-CN") {
  return render(
    locale,
    createElement(ApprovalRequest, {
      item,
      projectId: "project",
      action: async () => {
        throw new Error("Unexpected submission");
      },
    }),
  );
}

describe("approval and activity summaries", () => {
  it("shows each file and its requested change before disclosure", () => {
    const html = approval({
      tool: "edit_files",
      effectiveArguments: {
        files: [
          { path: "README.md", patches: [{ oldText: "old", newText: "new" }] },
          { path: "guide.md", text: "body" },
        ],
      },
      effectivePermissions: { reviewFallback: "timeout" },
    });
    expect(html).toContain("是否允许修改文件？");
    expect(html).toContain("README.md · 1 处修改");
    expect(html).toContain("guide.md · 新建");
    expect(html).toContain("自动审批超时 · 转人工");
    expect(html).toContain("自动安全审批超时，已转为手动确认；操作尚未执行。");
    expect(html).not.toContain('data-slot="callout"');
    expect(html).not.toContain("edit_files");
  });
  it("shows a command, its working directory, and the model error fallback", () => {
    const html = approval(
      {
        tool: "run_command",
        effectiveArguments: { argv: ["ls", "a b"], cwd: "src" },
        effectivePermissions: { reviewFallback: "unavailable" },
      },
      "en",
    );
    expect(html).toContain("Allow running this command?");
    expect(html).toContain("ls &quot;a b&quot;");
    expect(html).toContain("src");
    expect(html).toContain("Auto-review unavailable");
    expect(html).toContain(
      "Automatic safety review could not finish and fell back to manual approval. Nothing has run yet.",
    );
  });
  it("keeps the tool identity when a plugin supplies a command argument", () => {
    const html = approval({ tool: "publish_package", effectiveArguments: { command: "build" } });
    expect(html).toContain("是否允许执行 publish_package？");
  });
  it("identifies the write target on older requests without a review outcome", () => {
    const html = approval({ tool: "write_file", effectiveArguments: { path: "notes.md" } });
    expect(html).toContain("是否允许写入文件？");
    expect(html).toContain("notes.md");
    expect(html).not.toContain("自动审批");
  });
  it.each([
    ["zh-CN", "正在思考…"],
    ["en", "Thinking…"],
  ] as const)("uses the %s thinking fallback", (locale, label) => {
    const html = render(
      locale,
      createElement(TurnActivity, {
        turn: {
          status: "inProgress",
          items: [{ id: "r", type: "reasoning", summary: [], content: ["private"] }],
        },
        project: { state: { connected: true } },
        threadId: "thread",
      }),
    );
    expect(html).toContain('data-content="fallback"');
    expect(html).toContain(label);
  });
  it.each([
    ["zh-CN", "等待模型响应…", "等待模型继续…"],
    ["en", "Waiting for the model to respond…", "Waiting for the model to continue…"],
  ] as const)(
    "distinguishes the two %s waits without a public summary",
    (locale, initial, afterTool) => {
      const activity = (items: Data[]) =>
        render(
          locale,
          createElement(TurnActivity, {
            turn: { status: "inProgress", items },
            project: { state: { connected: true } },
            threadId: "thread",
          }),
        );
      const waiting = activity([]);
      expect(waiting).toContain('data-content="fallback"');
      expect(waiting).toContain(initial);
      expect(
        activity([
          {
            id: "tool",
            type: "dynamicToolCall",
            tool: "fs_read",
            status: "completed",
            success: true,
          },
        ]),
      ).toContain(afterTool);
    },
  );
  it("locks approval buttons while keeping deny available for deferred large arguments", () => {
    const html = approval({
      requestId: "req-big",
      threadId: "thread-1",
      turnId: "turn-1",
      tool: "edit_files",
      argumentsDigest: "digest-big",
      effectiveArguments: null,
      effectivePermissions: {
        rememberAllowed: true,
        argumentsDeferred: true,
        argumentsBytes: 60_000,
      },
    });
    expect(html).toContain("正在加载完整请求内容");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*aria-label="允许一次"/);
    // 拒绝按钮必须保持可点击，不受大参数详情加载阻塞。
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>拒绝<\/button>/);
  });
  it("maps deterministic read budget errors accurately instead of blaming an unresponsive project", () => {
    const intl = createIntl({ locale: "zh-CN", messages: catalogs["zh-CN"] });
    const t = ((id: string) => intl.formatMessage({ id })) as never;
    const budgetMsg = recoveryMessage(
      { code: "HISTORY_BUDGET_TOO_SMALL", message: "Host read request failed" },
      "view",
      t,
    );
    expect(budgetMsg).toContain("超过当前加载范围");
    expect(budgetMsg).not.toContain("没有响应");

    // 兼容旧版 Host 仍包成 CORE_UNAVAILABLE 但附带 coreError.data.reason 的场景。
    const legacyBudgetMsg = recoveryMessage(
      {
        code: "CORE_UNAVAILABLE",
        message: "Host read request failed",
        coreError: { data: { reason: "HISTORY_BUDGET_TOO_SMALL" } },
      },
      "view",
      t,
    );
    expect(legacyBudgetMsg).toContain("超过当前加载范围");
    expect(legacyBudgetMsg).not.toContain("没有响应");

    const staleMsg = recoveryMessage({ code: "HISTORY_CURSOR_STALE", message: "stale" }, "view", t);
    expect(staleMsg).toContain("刷新这段对话");
  });
  it("renders a loading card instead of hiding deferred oversized questions", () => {
    const html = render(
      "zh-CN",
      createElement(AskUserQuestion, {
        item: {
          requestId: "q-big",
          threadId: "thread-1",
          turnId: "turn-1",
          kind: "question",
          questions: [],
          effectivePermissions: { questionsDeferred: true, questionsBytes: 164_000 },
        },
        projectId: "project",
        action: async () => {
          throw new Error("Unexpected submission");
        },
      }),
    );
    expect(html).toContain("正在读取问题");
    expect(html).toContain("正在加载完整问题内容");
  });
});

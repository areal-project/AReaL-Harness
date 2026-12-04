import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createIntl, RawIntlProvider } from "react-intl";
import { describe, expect, it } from "vite-plus/test";
import { ApprovalRequest } from "./ApprovalRequest.js";
import { TurnActivity } from "./TurnExecution.js";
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
    expect(html).toContain("自动审批超时，请你确认。");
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
    expect(html).toContain("Automatic review could not finish.");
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
        turn: { status: "inProgress", items: [] },
        project: { state: { connected: true } },
        threadId: "thread",
      }),
    );
    expect(html).toContain('data-content="fallback"');
    expect(html).toContain(label);
  });
});

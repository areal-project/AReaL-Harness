import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "react-intl";
import { describe, expect, it, vi } from "vite-plus/test";
import { catalogs } from "./i18n/messages.js";
import {
  WorkspacePreparationStatus,
  type WorkspacePreparationState,
} from "./WorkspacePreparationStatus.js";

function renderStatus(
  state: WorkspacePreparationState,
  scope: "connection" | "workspace" = "connection",
  onRetry?: () => Promise<unknown>,
) {
  return renderToStaticMarkup(
    createElement(
      IntlProvider,
      { locale: "zh-CN", messages: catalogs["zh-CN"] },
      createElement(WorkspacePreparationStatus, { state, scope, onRetry }),
    ),
  );
}

describe("WorkspacePreparationStatus", () => {
  it("renders nothing for ready and routine preparing states", () => {
    expect(renderStatus({ kind: "ready" }, "connection")).toBe("");
    expect(renderStatus({ kind: "preparing" }, "connection")).toBe("");
    expect(renderStatus({ kind: "preparing" }, "workspace")).toBe("");
  });

  it("renders a prominent actionable status when connection or workspace preparation fails", () => {
    const connHtml = renderStatus(
      { kind: "unavailable", detail: "failed" },
      "connection",
      vi.fn(async () => {}),
    );
    expect(connHtml).toContain('data-testid="workspace-preparation-status"');
    expect(connHtml).toContain('role="status"');
    expect(connHtml).toContain("text-destructive");
    expect(connHtml).toContain("连接暂不可用");
    expect(connHtml).toContain("重新连接项目");

    const wsHtml = renderStatus(
      { kind: "unavailable", detail: "failed" },
      "workspace",
      vi.fn(async () => {}),
    );
    expect(wsHtml).toContain("text-destructive");
    expect(wsHtml).toContain("准备暂未完成");
    expect(wsHtml).toContain("重试准备");
  });
});

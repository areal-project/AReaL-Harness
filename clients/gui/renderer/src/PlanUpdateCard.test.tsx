import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";
import { IntlProvider } from "react-intl";
import { catalogs } from "./i18n/messages.js";
import { ToolEvent } from "./ToolEvent.js";
import { TurnExecution } from "./TurnExecution.js";
import { planUpdateSummary } from "./conversationPresentation.js";
import type { Data } from "./services.js";

function renderWithLocale(locale: "zh-CN" | "en", node: ReturnType<typeof createElement>) {
  return renderToStaticMarkup(
    createElement(IntlProvider, { locale, messages: catalogs[locale] }, node),
  );
}

const samplePlanSteps = [
  { id: "env-sources", status: "completed", text: "环境核查 + 写两版正文" },
  { id: "batch-init", status: "inProgress", text: "初始化隔离批次" },
  { id: "s1-both", status: "pending", text: "S1：两本书大纲与校验" },
  { id: "obsolete", status: "cancelled", text: "废弃步骤" },
];

const completedPlanItem: Data = {
  id: "plan-1",
  type: "dynamicToolCall",
  tool: "plan_update",
  status: "completed",
  success: true,
  arguments: { expectedRevision: 0, steps: samplePlanSteps },
  contentItems: [
    {
      type: "inputText",
      text: JSON.stringify({ revision: 1, steps: samplePlanSteps }),
    },
  ],
};

describe("plan_update visible status rendering", () => {
  it("parses valid plan_update payloads from result or arguments and rejects malformed ones", () => {
    const parsed = planUpdateSummary(completedPlanItem);
    expect(parsed).not.toBeNull();
    expect(parsed?.completedCount).toBe(1);
    expect(parsed?.inProgressCount).toBe(1);
    expect(parsed?.pendingCount).toBe(1);
    expect(parsed?.cancelledCount).toBe(1);
    expect(parsed?.totalCount).toBe(4);
    expect(parsed?.activeStep?.id).toBe("batch-init");

    const inProgressItem: Data = {
      id: "plan-2",
      type: "dynamicToolCall",
      tool: "plan_update",
      status: "inProgress",
      success: null,
      arguments: {
        expectedRevision: 1,
        steps: [{ id: "step-1", status: "inProgress", text: "检查测试输出" }],
      },
      contentItems: null,
    };
    expect(planUpdateSummary(inProgressItem)?.activeStep?.text).toBe("检查测试输出");

    expect(
      planUpdateSummary({
        id: "bad-1",
        type: "dynamicToolCall",
        tool: "plan_update",
        status: "completed",
        success: true,
        arguments: { steps: "not-an-array" },
        contentItems: [{ type: "inputText", text: "{broken json" }],
      }),
    ).toBeNull();

    expect(
      planUpdateSummary({
        id: "failed-1",
        type: "dynamicToolCall",
        tool: "plan_update",
        status: "failed",
        success: false,
        arguments: { expectedRevision: 0, steps: samplePlanSteps },
        contentItems: [{ type: "inputText", text: "CONFLICT" }],
      }),
    ).toBeNull();
  });

  it("renders a visible plan status block in zh-CN and en with progress, active step, and checklist", () => {
    const zhHtml = renderWithLocale("zh-CN", createElement(ToolEvent, { item: completedPlanItem }));
    expect(zhHtml).toContain('data-testid="plan-update-card"');
    expect(zhHtml).toContain("执行计划");
    expect(zhHtml).toContain("1 / 4 已完成");
    expect(zhHtml).toContain("初始化隔离批次");
    expect(zhHtml).toContain("环境核查 + 写两版正文");
    expect(zhHtml).toContain('data-plan-step-status="inProgress"');
    expect(zhHtml).toContain('data-plan-step-status="completed"');
    expect(zhHtml).not.toContain("已调用 plan_update");

    const enHtml = renderWithLocale("en", createElement(ToolEvent, { item: completedPlanItem }));
    expect(enHtml).toContain('data-testid="plan-update-card"');
    expect(enHtml).toContain("Plan");
    expect(enHtml).toContain("1 / 4 completed");
    expect(enHtml).toContain("初始化隔离批次");
  });

  it("surfaces plan_update inline instead of swallowing it into a collapsed activity group", () => {
    const project = {
      state: { connected: true, threads: { thread: { executionConnected: true } } },
    };
    const items: Data[] = [
      {
        id: "r1",
        type: "dynamicToolCall",
        tool: "fs_read",
        status: "completed",
        success: true,
        arguments: { path: "README.md" },
        contentItems: [],
      },
      completedPlanItem,
      {
        id: "c1",
        type: "dynamicToolCall",
        tool: "run_command",
        status: "completed",
        success: true,
        arguments: { command: "pnpm test" },
        contentItems: [],
      },
    ];
    const html = renderWithLocale(
      "zh-CN",
      createElement(TurnExecution, {
        items,
        turn: { id: "turn", status: "completed" },
        project,
        threadId: "thread",
        renderItem: (item) => createElement(ToolEvent, { item }),
      }),
    );
    expect(html).toContain('data-testid="plan-update-card"');
    expect(html).toContain("初始化隔离批次");
    expect(html).not.toContain("已调用 plan_update");
  });

  it("falls back gracefully on malformed or empty plan_update payloads without exposing raw tool name", () => {
    const malformed: Data = {
      id: "plan-bad",
      type: "dynamicToolCall",
      tool: "plan_update",
      status: "completed",
      success: true,
      arguments: { expectedRevision: 0, steps: [{ id: "empty", status: "pending", text: "   " }] },
      contentItems: [{ type: "inputText", text: "not json" }],
    };
    const zhHtml = renderWithLocale("zh-CN", createElement(ToolEvent, { item: malformed }));
    expect(zhHtml).not.toContain('data-testid="plan-update-card"');
    expect(zhHtml).toContain("已更新计划");
    expect(zhHtml).not.toContain("已调用 plan_update");

    const enHtml = renderWithLocale("en", createElement(ToolEvent, { item: malformed }));
    expect(enHtml).toContain("Updated plan");
  });
});

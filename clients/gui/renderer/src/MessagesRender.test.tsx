import type { Translate } from "./i18n/IntlProvider.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { Messages } from "./Messages.js";
import type { Action, Data } from "./services.js";

vi.mock("./i18n/IntlProvider.js", async () => {
  const { createIntl } = await import("react-intl");
  const { catalogs } = await import("./i18n/messages.js");
  const intl = createIntl({ locale: "zh-CN", messages: catalogs["zh-CN"] });
  const t: Translate = (id, values) => intl.formatMessage({ id }, values);
  return { useI18n: () => ({ t }) };
});

vi.mock("./components/ai-elements/message.js", () => ({
  MessageResponse: ({ children, className }: { children: string; className?: string }) =>
    createElement("div", { className }, children),
}));

vi.mock("./UserPromptEdit.js", () => ({
  UserPromptEdit: () => null,
}));

function renderMessages(turns: Data[]) {
  const project: Data = {
    id: "proj-1",
    root: "/tmp/proj",
    core: { features: { forkPreview: true } },
    state: { connected: true, threads: { "thread-1": { executionConnected: true } } },
  };
  const thread: Data = {
    id: "thread-1",
    turns,
  };
  const noopAction: Action = async () => ({}) as never;
  return renderToStaticMarkup(
    createElement(Messages, {
      project,
      thread,
      action: noopAction,
      dark: true,
      onLink: () => {},
      onFile: () => {},
      onReview: () => {},
      readTurnReview: async () => ({}),
      onFork: async () => {},
      showTurnNavigation: false,
      reserveResponseSpace: false,
    }),
  );
}

describe("Messages failed turn actions and commentary presentation", () => {
  it("hides fork button and timestamp on failed turns while keeping them on completed turns", () => {
    const createdAt = 1_760_000_000;
    const failedMarkup = renderMessages([
      {
        id: "turn-failed",
        status: "failed",
        durationMs: 4000,
        error: {
          message: "model reported a streaming error",
          outcome: { code: "LLM_RESPONSE_FAILED" },
        },
        items: [
          { id: "u1", type: "userMessage", content: [{ type: "text", text: "继续推进" }] },
          { id: "a-empty", type: "agentMessage", phase: "commentary", text: "", createdAt },
        ],
      },
    ]);
    expect(failedMarkup).not.toContain("message-branch-meta");
    expect(failedMarkup).not.toContain("从此轮创建聊天分支");
    expect(failedMarkup).not.toContain("message-time");

    const completedMarkup = renderMessages([
      {
        id: "turn-ok",
        status: "completed",
        durationMs: 4000,
        items: [
          { id: "u2", type: "userMessage", content: [{ type: "text", text: "你好" }] },
          {
            id: "a-final",
            type: "agentMessage",
            phase: "final_answer",
            text: "已完成。",
            createdAt,
          },
        ],
      },
    ]);
    expect(completedMarkup).toContain("message-branch-meta");
    expect(completedMarkup).toContain("从此轮创建聊天分支");
    expect(completedMarkup).toContain("message-time");
  });

  it("wraps settled process commentary in CollapsibleText but leaves streaming commentary and final answers unwrapped", () => {
    const inProgressMarkup = renderMessages([
      {
        id: "turn-live",
        status: "inProgress",
        startedAt: Math.floor(Date.now() / 1000) - 5,
        items: [
          { id: "u1", type: "userMessage", content: [{ type: "text", text: "执行任务" }] },
          {
            id: "c-settled",
            type: "agentMessage",
            phase: "commentary",
            text: "已完成第一步检查。",
          },
          {
            id: "tool-1",
            type: "dynamicToolCall",
            tool: "fs_read",
            status: "completed",
            success: true,
            arguments: { path: "README.md" },
          },
          {
            id: "c-streaming",
            type: "agentMessage",
            phase: "commentary",
            text: "正在写入下一段内容。",
          },
        ],
      },
    ]);
    const settledBlock = inProgressMarkup.match(
      /data-side-item-id="c-settled"[\s\S]*?(?=data-side-item-id="tool-1")/,
    )?.[0];
    const streamingBlock = inProgressMarkup.match(/data-side-item-id="c-streaming"[\s\S]*/)?.[0];
    expect(settledBlock).toContain("collapsible-text");
    expect(streamingBlock).not.toContain("collapsible-text");

    const completedMarkup = renderMessages([
      {
        id: "turn-done",
        status: "completed",
        durationMs: 2000,
        items: [
          { id: "u1", type: "userMessage", content: [{ type: "text", text: "执行任务" }] },
          {
            id: "f-final",
            type: "agentMessage",
            phase: "final_answer",
            text: "最终结论。",
          },
        ],
      },
    ]);
    const finalBlock = completedMarkup.match(/data-side-item-id="f-final"[\s\S]*/)?.[0];
    expect(finalBlock).not.toContain("collapsible-text");
  });

  it("strips inline <think> commentary without rendering reasoning rows in the main timeline", () => {
    const markup = renderMessages([
      {
        id: "turn-think",
        status: "inProgress",
        startedAt: Math.floor(Date.now() / 1000) - 10,
        items: [
          { id: "u1", type: "userMessage", content: [{ type: "text", text: "生成绘本" }] },
          {
            id: "m1",
            type: "agentMessage",
            phase: "commentary",
            text: "<think>\nLong internal monologue\n</think>\n开始搭建目录结构。",
          },
        ],
      },
    ]);
    expect(markup).not.toContain('data-testid="reasoning-group"');
    expect(markup).not.toContain("Long internal monologue");
    expect(markup).toContain("开始搭建目录结构。");
  });

  it("renders a pure-reasoning completed turn with only static elapsed header and final answer", () => {
    const markup = renderMessages([
      {
        id: "turn-pure-reasoning",
        status: "completed",
        durationMs: 12_000,
        items: [
          { id: "u1", type: "userMessage", content: [{ type: "text", text: "解释原因" }] },
          {
            id: "r1",
            type: "reasoning",
            summary: ["Analyze cause"],
            content: ["Internal draft thought"],
          },
          {
            id: "f1",
            type: "agentMessage",
            phase: "final_answer",
            text: "直接结论。",
          },
        ],
      },
    ]);
    expect(markup).toContain('data-testid="turn-elapsed"');
    expect(markup).not.toContain('aria-expanded="');
    expect(markup).not.toContain("turn-progress-body");
    expect(markup).not.toContain('data-testid="reasoning-group"');
    expect(markup).not.toContain("Analyze cause");
    expect(markup).not.toContain("Internal draft thought");
    expect(markup).toContain("直接结论。");
  });
});

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import type { Action, Data } from "./services.js";

vi.mock("katex/contrib/copy-tex", () => ({}));
vi.mock("./i18n/IntlProvider.js", () => ({
  useI18n: () => ({ t: (id: string) => id, locale: "zh-CN" }),
}));

import { ModelTrajectoryPane } from "./ModelTrajectoryPane.js";

describe("ModelTrajectoryPane", () => {
  it("shows loading state without flashing partial conversation turns or empty assistant rows before full trace loads", () => {
    const partialConversationThread: Data = {
      id: "thread-1",
      turns: [
        {
          id: "turn-tail",
          status: "completed",
          durationMs: 792_000,
          items: [
            {
              id: "u-tail",
              type: "userMessage",
              content: [{ type: "text", text: "tail-turn-must-not-flash" }],
            },
            { id: "a-empty-1", type: "agentMessage", text: "", phase: "commentary" },
            { id: "hd-1", type: "historyDeferred", originalType: "dynamicToolCall" },
            { id: "a-empty-2", type: "agentMessage", text: "", phase: "commentary" },
            { id: "hd-2", type: "historyDeferred", originalType: "dynamicToolCall" },
          ],
          trace: {
            startedAtMs: 1_000,
            activities: [
              {
                id: "m-fail",
                kind: "model",
                label: "gpt-6.1-terra",
                status: "failed",
                startedAtMs: 5_000,
                durationMs: 27_000,
                error: "LLM_RESPONSE_FAILED",
                afterItemId: "hd-2",
              },
            ],
          },
        },
      ],
    };

    const action = vi.fn(async () => ({})) as Action;
    const html = renderToStaticMarkup(
      createElement(ModelTrajectoryPane, {
        thread: partialConversationThread,
        title: "Test thread",
        projectId: "project-1",
        action,
        refresh: async () => {},
        onClose: () => {},
      }),
    );

    expect(html).toContain("trace.loading");
    expect(html).not.toContain('data-trajectory-turn="turn-tail"');
    expect(html).not.toContain("tail-turn-must-not-flash");
    expect(html).not.toContain("LLM_RESPONSE_FAILED");
    expect(html).not.toContain('data-kind="assistant"');
    expect(html).not.toContain("trace.timelineEmpty");
  });
});

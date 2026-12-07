import { createRequire } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { TurnProgress } from "./TurnProgress.js";
import { withHistoryTopology } from "./conversationTurns.js";

const { pageTopology } = createRequire(import.meta.url)("@areal/workbench/history-projection");

vi.mock("./i18n/IntlProvider.js", () => ({
  useI18n: () => ({
    t: (id: string, values?: Record<string, unknown>) =>
      id === "chat.progress.duration"
        ? `${values?.minutes}m ${values?.seconds}s`
        : id === "chat.progress.working"
          ? `Working for ${values?.duration}`
          : id === "chat.progress.worked"
            ? `Worked for ${values?.duration}`
            : id === "chat.activity.part.failures"
              ? `${values?.count} failed`
              : ((values?.label as string | undefined) ?? id),
  }),
}));

describe("TurnProgress heading", () => {
  // 时长按“现在 − 开始时刻”算，用真实时钟会在跨秒时多出一秒。
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each(["completed", "failed", "inProgress"])(
    "keeps only the duration and disclosure for %s",
    (status) => {
      const facts = { failures: 2, unfinished: true };
      const markup = renderToStaticMarkup(
        createElement(TurnProgress, {
          ...facts,
          settled: status === "completed",
          summaryAvailable: true,
          connected: true,
          turn: {
            id: "turn",
            status,
            durationMs: 929000,
            startedAt: Math.floor(Date.now() / 1000) - 929,
            trace: {
              activities: [{ id: "a1", startedAtMs: Date.now() - 5_000 }],
            },
          },
          children: "Activity content",
        }),
      );
      expect(markup).toContain(
        status === "inProgress" ? "Working for 15m 29s" : "Worked for 15m 29s",
      );
      expect(markup).toContain("aria-expanded=");
      expect(markup).toContain("aria-controls=");
      expect(markup).not.toContain("turn-failure-indicator");
      expect(markup).not.toContain("turn-elapsed-freshness");
      expect(markup).not.toContain("circle-alert");
      expect(markup).not.toContain("chat.progress.unconfirmed");
    },
  );

  it("stops the clock while the turn waits for approval", () => {
    const markup = renderToStaticMarkup(
      createElement(TurnProgress, {
        settled: false,
        summaryAvailable: true,
        connected: true,
        awaiting: true,
        turn: { id: "turn", status: "inProgress", startedAt: Math.floor(Date.now() / 1000) - 74 },
        children: "Activity content",
      }),
    );
    expect(markup).toContain("chat.progress.awaiting");
    expect(markup).not.toContain("Working for");
  });

  it("omits failed tool step counts from the finished heading", () => {
    const markup = renderToStaticMarkup(
      createElement(TurnProgress, {
        settled: true,
        summaryAvailable: true,
        connected: true,
        turn: {
          id: "turn",
          status: "completed",
          durationMs: 44000,
          items: [
            {
              id: "c",
              type: "dynamicToolCall",
              tool: "run_command",
              status: "failed",
              success: false,
              arguments: { argv: ["npm", "view", "vitest", "version"] },
            },
          ],
        },
        children: "Activity content",
      }),
    );
    expect(markup).toContain("Worked for 0m 44s");
    expect(markup).not.toContain("failed");
  });

  it("omits intermediate tool failures from the finished heading across evicted pages", () => {
    const evicted = pageTopology([
      {
        sourceTurnId: "turn-evict",
        sourceItemId: "f1",
        sourceTurnStatus: "completed",
        item: {
          id: "f1",
          type: "dynamicToolCall",
          tool: "run_command",
          status: "failed",
          success: false,
          execution: { outcome: "failed", exitCode: 1 },
        },
      },
      {
        sourceTurnId: "turn-evict",
        sourceItemId: "s-missing",
        sourceTurnStatus: "completed",
        item: {
          id: "s-missing",
          type: "dynamicToolCall",
          tool: "fs_stat",
          status: "failed",
          success: false,
          contentItems: [
            { type: "inputText", text: JSON.stringify({ error: { code: "NOT_FOUND" } }) },
          ],
        },
      },
    ]);
    const [mergedTurn] = withHistoryTopology({
      id: "main",
      turns: [
        {
          id: "turn-evict",
          status: "completed",
          durationMs: 95 * 60 * 1000 + 37 * 1000,
          items: [
            {
              id: "f2",
              type: "dynamicToolCall",
              tool: "run_command",
              status: "failed",
              success: false,
              execution: { outcome: "failed", exitCode: 1 },
            },
          ],
        },
      ],
      displayHistory: {
        pageTopology: [{ id: "p1", items: evicted }],
        gaps: [{ id: "p1", beforeItemId: "f2", atTop: false, topologyKnown: true }],
      },
    });
    const markup = renderToStaticMarkup(
      createElement(TurnProgress, {
        settled: true,
        summaryAvailable: true,
        connected: true,
        turn: mergedTurn,
        children: "Activity content",
      }),
    );
    expect(markup).toContain("Worked for 95m 37s");
    expect(markup).not.toContain("failed");
  });

  it("omits task status from continuation headings too", () => {
    const facts = { failures: 1, unfinished: true };
    const markup = renderToStaticMarkup(
      createElement(TurnProgress, {
        ...facts,
        settled: false,
        summaryAvailable: true,
        label: "Working",
        children: "Activity content",
      }),
    );
    expect(markup).toContain("Working");
    expect(markup).toContain('aria-expanded="true"');
    expect(markup).toMatch(/<svg[^>]*class="[^"]*\bopen\b/);
    expect(markup).not.toContain("chat.progress.unconfirmed");
    expect(markup).not.toContain("turn-failure-indicator");
  });
});

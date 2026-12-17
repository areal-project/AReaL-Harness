import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { TurnProgress, TurnProgressPanelBody } from "./TurnProgress.js";
import { withHistoryTopology } from "./conversationTurns.js";
import { TurnTranscriptProvider } from "./messages/turnTranscriptContext.js";
import { TurnUiStateStore } from "./messages/turnUiStateStore.js";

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

  it("falls back to completed progress wording rather than in-progress defaultLabel when a finished turn lacks durationMs", () => {
    const markup = renderToStaticMarkup(
      createElement(TurnProgress, {
        settled: true,
        summaryAvailable: true,
        connected: true,
        turn: { id: "turn-no-dur", status: "completed" },
        children: "Activity content",
      }),
    );
    expect(markup).toContain("chat.turn.completedProgress");
    expect(markup).not.toContain("chat.progress.defaultLabel");
  });

  it("freezes collapsed panel children from re-rendering during streaming bursts and resumes on expand", () => {
    const compare = (
      TurnProgressPanelBody as unknown as {
        compare: (
          prev: { expanded: boolean; children: unknown },
          next: { expanded: boolean; children: unknown },
        ) => boolean;
      }
    ).compare;
    expect(typeof compare).toBe("function");
    expect(compare({ expanded: false, children: "v1" }, { expanded: false, children: "v2" })).toBe(
      true,
    );
    expect(compare({ expanded: false, children: "v2" }, { expanded: true, children: "v3" })).toBe(
      false,
    );
    expect(compare({ expanded: true, children: "v3" }, { expanded: true, children: "v4" })).toBe(
      false,
    );
    expect(compare({ expanded: true, children: "v4" }, { expanded: false, children: "v5" })).toBe(
      false,
    );
  });

  it("shows aggregated compaction count in collapsed header and omits it when expanded or zero", () => {
    const collapsed = renderToStaticMarkup(
      createElement(TurnProgress, {
        settled: true,
        summaryAvailable: true,
        connected: true,
        compactionCount: 3,
        turn: { id: "turn-cmp", status: "completed", durationMs: 72 * 60 * 1000 + 58 * 1000 },
        children: "Activity content",
      }),
    );
    expect(collapsed).toContain("Worked for 72m 58s");
    expect(collapsed).toContain("chat.progress.compactionCount");
    expect(collapsed).not.toContain("conversation-event");

    const expanded = renderToStaticMarkup(
      createElement(TurnProgress, {
        settled: false,
        summaryAvailable: true,
        connected: true,
        compactionCount: 3,
        turn: {
          id: "turn-cmp-open",
          status: "interrupted",
          durationMs: 72 * 60 * 1000 + 58 * 1000,
        },
        children: "Activity content",
      }),
    );
    expect(expanded).not.toContain("Worked for");
    expect(expanded).toContain("chat.turn.interruptedProgress");
    expect(expanded).toContain('aria-expanded="true"');
    expect(expanded).toContain("Activity content");
    expect(expanded).not.toContain("chat.progress.compactionCount");
  });

  it("uses stepped GPU-composited cadence for continuous thinking/spinner animations instead of uncapped linear loops", () => {
    const thinkingCss = readFileSync(
      new URL(
        "../../packages/harness-ui/src/conversation/thinking-status/thinking-status.css",
        import.meta.url,
      ),
      "utf8",
    );
    const uiStylesCss = readFileSync(
      new URL("../../packages/ui-web/src/styles.css", import.meta.url),
      "utf8",
    );
    expect(thinkingCss).toMatch(/animation:\s*areal-thinking-sweep[^;]*steps\(/);
    expect(thinkingCss).toContain("contain: layout style paint;");
    expect(uiStylesCss).toMatch(/--animate-spin:[^;]*steps\(/);
    expect(uiStylesCss).toMatch(/animation:\s*areal-visible-spin[^;]*steps\(/);
  });

  it("expands a settled never-opened TurnProgress via DisclosureRevealStore and respects later manual collapse", () => {
    const store = new TurnUiStateStore();
    const ownerKey = JSON.stringify(["proj-1", "thread-1"]);
    const readingKey = JSON.stringify(["proj-1", "thread-1", "turn-reveal", "g1"]);
    const revealStore = store.getDisclosureRevealStore("main", ownerKey);

    // Before reveal: settled TurnProgress is collapsed and children are NOT in DOM.
    const collapsed = renderToStaticMarkup(
      createElement(
        TurnTranscriptProvider,
        { value: { viewId: "main", ownerKey, revealStore, uiStateStore: store } },
        createElement(TurnProgress, {
          settled: true,
          summaryAvailable: true,
          readingKey,
          children: createElement(
            "div",
            { "data-side-item-id": "tool-inside" },
            "Hidden tool body",
          ),
        }),
      ),
    );
    expect(collapsed).toContain('aria-expanded="false"');
    expect(collapsed).not.toContain("Hidden tool body");

    // Request reveal for an item inside the secondary progress group (no `turn` prop, resolved from readingKey!).
    revealStore.requestReveal("turn-reveal", "tool-inside");

    const expanded = renderToStaticMarkup(
      createElement(
        TurnTranscriptProvider,
        { value: { viewId: "main", ownerKey, revealStore, uiStateStore: store } },
        createElement(TurnProgress, {
          settled: true,
          summaryAvailable: true,
          readingKey,
          children: createElement(
            "div",
            { "data-side-item-id": "tool-inside" },
            "Hidden tool body",
          ),
        }),
      ),
    );
    expect(expanded).toContain('aria-expanded="true"');
    expect(expanded).toContain("Hidden tool body");

    // Once handled and manually collapsed by user, remount stays collapsed until a newer reveal version arrives.
    store.setEntry("main", ownerKey, `turn-progress-reveal:turn-progress:${readingKey}`, 1);
    store.setEntry("main", ownerKey, `turn-progress:${readingKey}`, false);
    const manuallyCollapsed = renderToStaticMarkup(
      createElement(
        TurnTranscriptProvider,
        { value: { viewId: "main", ownerKey, revealStore, uiStateStore: store } },
        createElement(TurnProgress, {
          settled: true,
          summaryAvailable: true,
          readingKey,
          children: createElement(
            "div",
            { "data-side-item-id": "tool-inside" },
            "Hidden tool body",
          ),
        }),
      ),
    );
    expect(manuallyCollapsed).toContain('aria-expanded="false"');
    expect(manuallyCollapsed).not.toContain("Hidden tool body");

    // A second reveal bumps version to 2 and expands again.
    revealStore.requestReveal("turn-reveal", "tool-inside");
    const expandedAgain = renderToStaticMarkup(
      createElement(
        TurnTranscriptProvider,
        { value: { viewId: "main", ownerKey, revealStore, uiStateStore: store } },
        createElement(TurnProgress, {
          settled: true,
          summaryAvailable: true,
          readingKey,
          children: createElement(
            "div",
            { "data-side-item-id": "tool-inside" },
            "Hidden tool body",
          ),
        }),
      ),
    );
    expect(expandedAgain).toContain('aria-expanded="true"');
    expect(expandedAgain).toContain("Hidden tool body");
  });
});

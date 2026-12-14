import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { renderTranscriptTurn } from "./renderTranscriptTurn.js";
import type { TurnContext } from "./turnContext.js";

vi.mock("../i18n/IntlProvider.js", () => ({
  useI18n: () => ({ t: (id: string) => id }),
  useZCodeIntl: () => ({
    intl: { formatMessage: ({ id }: { id: string }) => id },
  }),
}));

function makeContext(overrides?: Partial<TurnContext>): TurnContext {
  const thread = {
    id: "thread-1",
    turns: [],
    displayHistory: { supported: true, complete: false, gaps: [] },
  };
  const project = {
    id: "proj-1",
    state: { connected: true, threads: { "thread-1": thread }, interactions: {}, queues: {} },
  };
  return {
    t: (id: string) => id,
    live: {
      renderAgentMessage: (item) => createElement("p", { key: item.id }, item.text),
      reloadGap: () => {},
      readHere: () => {},
      loadHistory: async () => true,
      onLink: () => {},
      onFile: () => {},
      onReview: () => {},
      readTurnReview: async () => ({}),
    },
    project,
    thread,
    localThread: thread,
    action: (async () => ({})) as unknown as TurnContext["action"],
    dark: false,
    readOnly: false,
    decisionShown: false,
    owner: "owner-1",
    canFork: false,
    forking: false,
    setForking: () => {},
    forkError: null,
    setForkError: () => {},
    latestTurnId: "turn-1",
    latestSchedules: new Set(),
    editable: undefined,
    creationAnchor: undefined,
    history: { generation: "g1", failure: null } as unknown as TurnContext["history"],
    matchesFailedGap: () => false,
    retryHistory: createElement("button", { type: "button" }, "recovery.retryView"),
    onExpandUserMessage: () => {},
    ...overrides,
  };
}

describe("renderTranscriptTurn history gap sentinel", () => {
  it("renders an invisible gap sentinel with no manual reload button and keeps a single TurnProgress for an inProgress turn", () => {
    const turn = {
      id: "turn-1",
      status: "inProgress",
      startedAt: 1000,
      items: [
        { id: "u1", type: "userMessage", content: [{ type: "text", text: "build book" }] },
        {
          id: "t1",
          type: "dynamicToolCall",
          tool: "edit_files",
          status: "completed",
          success: true,
        },
        {
          id: "gap-1",
          type: "historyPageGap",
          atTop: false,
          topologyKnown: false,
          disjoint: true,
          newestPageId: "gap-newest",
        },
        {
          id: "t2",
          type: "dynamicToolCall",
          tool: "run_command",
          status: "completed",
          success: true,
        },
      ],
    };
    const markup = renderToStaticMarkup(
      createElement(
        "div",
        null,
        renderTranscriptTurn(makeContext(), {
          turn,
          isInherited: false,
          forkPreTurnCompaction: false,
          inspectTurn: "",
          turnStartIncomplete: false,
        }),
      ),
    );
    expect(markup).toContain('data-history-page-id="gap-1"');
    expect(markup).toContain('class="history-gap-sentinel"');
    expect(markup).toContain('data-history-newest-page-id="gap-newest"');
    expect(markup).toContain('data-history-gap-disjoint="true"');
    expect(markup).not.toContain("chat.history.reloadPage");
    expect(markup).not.toContain("chat.turn.currentProgress");
  });

  it("still renders retry controls in place when a gap load fails", () => {
    const turn = {
      id: "turn-1",
      status: "inProgress",
      items: [
        { id: "u1", type: "userMessage", content: [{ type: "text", text: "build book" }] },
        { id: "gap-failed", type: "historyPageGap", atTop: false, topologyKnown: false },
        {
          id: "t2",
          type: "dynamicToolCall",
          tool: "run_command",
          status: "completed",
          success: true,
        },
      ],
    };
    const markup = renderToStaticMarkup(
      createElement(
        "div",
        null,
        renderTranscriptTurn(
          makeContext({
            matchesFailedGap: (item) => item.id === "gap-failed",
          }),
          {
            turn,
            isInherited: false,
            forkPreTurnCompaction: false,
            inspectTurn: "",
            turnStartIncomplete: false,
          },
        ),
      ),
    );
    expect(markup).toContain('data-history-page-id="gap-failed"');
    expect(markup).toContain("recovery.retryView");
    expect(markup).not.toContain("chat.history.reloadPage");
  });
});

describe("renderTranscriptTurn completed-turn progress headers (P2)", () => {
  it("renders a single TurnProgress with no nested currentProgress header when commentary sits between tool groups", () => {
    const turn = {
      id: "turn-bench",
      status: "interrupted",
      durationMs: 72 * 60 * 1000 + 58 * 1000,
      items: [
        { id: "u1", type: "userMessage", content: [{ type: "text", text: "build book" }] },
        { id: "t1", type: "dynamicToolCall", tool: "fs_read", status: "completed", success: true },
        {
          id: "c1",
          type: "agentMessage",
          phase: "commentary",
          text: "Now I have the full picture. Let me set the plan and start executing.",
        },
        {
          id: "t2",
          type: "dynamicToolCall",
          tool: "edit_files",
          status: "completed",
          success: true,
        },
      ],
    };
    const markup = renderToStaticMarkup(
      createElement(
        "div",
        null,
        renderTranscriptTurn(makeContext(), {
          turn,
          isInherited: false,
          forkPreTurnCompaction: false,
          inspectTurn: "",
          turnStartIncomplete: false,
        }),
      ),
    );
    expect(markup.match(/class="turn-progress"/g)).toHaveLength(1);
    expect(markup).not.toContain('data-testid="turn-elapsed"');
    expect(markup).toContain("chat.turn.interruptedProgress");
    expect(markup).toContain('aria-expanded="true"');
    expect(markup).toContain("Now I have the full picture.");
    expect(markup).not.toContain("chat.turn.currentProgress");
    expect(markup).not.toContain("chat.progress.defaultLabel");
  });

  it("uses completed continuation wording instead of in-progress currentProgress for settled multi-group completed turns", () => {
    const turn = {
      id: "turn-settled-multi",
      status: "completed",
      durationMs: 120_000,
      items: [
        { id: "u1", type: "userMessage", content: [{ type: "text", text: "ship it" }] },
        {
          id: "q1",
          type: "dynamicToolCall",
          tool: "ask_user_question",
          status: "completed",
          success: true,
          arguments: { questions: [{ id: "choice", title: "Pick option" }] },
          contentItems: [
            { type: "inputText", text: JSON.stringify({ answers: { choice: "Option A" } }) },
          ],
        },
        {
          id: "t2",
          type: "dynamicToolCall",
          tool: "run_command",
          status: "completed",
          success: true,
        },
        { id: "f1", type: "agentMessage", phase: "final_answer", text: "All done." },
      ],
    };
    const markup = renderToStaticMarkup(
      createElement(
        "div",
        null,
        renderTranscriptTurn(makeContext(), {
          turn,
          isInherited: false,
          forkPreTurnCompaction: false,
          inspectTurn: "",
          turnStartIncomplete: false,
        }),
      ),
    );
    expect(markup).toContain("Option A");
    expect(markup).toContain("All done.");
    expect(markup).toContain("chat.turn.continuedProgress");
    expect(markup).not.toContain("chat.turn.currentProgress");
  });

  it("omits redundant nested TurnProgress headers on unsettled multi-group terminal turns", () => {
    const turn = {
      id: "turn-media-interrupted",
      status: "interrupted",
      durationMs: 65_000,
      items: [
        { id: "u1", type: "userMessage", content: [{ type: "text", text: "draw" }] },
        { id: "t1", type: "dynamicToolCall", tool: "fs_read", status: "completed", success: true },
        {
          id: "media-1",
          type: "agentMedia",
          modality: "image",
          media: { uri: "areal://blob/img1" },
        },
        {
          id: "t2",
          type: "dynamicToolCall",
          tool: "run_command",
          status: "completed",
          success: true,
        },
      ],
    };
    const markup = renderToStaticMarkup(
      createElement(
        "div",
        null,
        renderTranscriptTurn(makeContext(), {
          turn,
          isInherited: false,
          forkPreTurnCompaction: false,
          inspectTurn: "",
          turnStartIncomplete: false,
        }),
      ),
    );
    expect(markup).not.toContain('data-testid="turn-elapsed"');
    expect(markup).toContain("chat.turn.interruptedProgress");
    expect(markup).toContain('aria-expanded="true"');
    expect(markup).not.toContain("chat.turn.currentProgress");
    expect(markup.match(/class="[^"]*turn-progress-heading"/g)).toHaveLength(1);
  });
});

describe("renderTranscriptTurn compaction & adjacent system-notice decluttering", () => {
  it("renders 0 full-width dividers for 3 in-turn compactions, aggregates count in collapsed header, and renders quiet inline rows when expanded", () => {
    const baseItems = [
      { id: "u1", type: "userMessage", content: [{ type: "text", text: "build book" }] },
      { id: "t1", type: "dynamicToolCall", tool: "edit_files", status: "completed", success: true },
      {
        id: "t2",
        type: "dynamicToolCall",
        tool: "run_command",
        status: "completed",
        success: true,
      },
      { id: "t3", type: "dynamicToolCall", tool: "fs_read", status: "completed", success: true },
      { id: "t4", type: "dynamicToolCall", tool: "edit_files", status: "completed", success: true },
    ];
    const trace = {
      activities: [
        {
          id: "cmp-1",
          kind: "compaction",
          status: "completed",
          afterItemId: "t1",
          completedAtMs: 1_800_000_060_000,
          durationMs: 62_000,
          tokensBefore: 240_000,
          tokensAfter: 144_000,
        },
        {
          id: "cmp-2",
          kind: "compaction",
          status: "completed",
          afterItemId: "t2",
          completedAtMs: 1_800_000_120_000,
          durationMs: 43_000,
        },
        {
          id: "cmp-3",
          kind: "compaction",
          status: "completed",
          afterItemId: "t3",
          completedAtMs: 1_800_000_180_000,
          durationMs: 68_000,
        },
      ],
    };

    const collapsedTurn = {
      id: "turn-3cmp-settled",
      status: "completed",
      durationMs: 72 * 60 * 1000 + 58 * 1000,
      items: [
        ...baseItems,
        { id: "f1", type: "agentMessage", phase: "final_answer", text: "Finished." },
      ],
      trace,
    };
    const collapsedMarkup = renderToStaticMarkup(
      createElement(
        "div",
        null,
        renderTranscriptTurn(makeContext(), {
          turn: collapsedTurn,
          isInherited: false,
          forkPreTurnCompaction: false,
          inspectTurn: "",
          turnStartIncomplete: false,
        }),
      ),
    );
    expect(collapsedMarkup).toContain("chat.progress.compactionCount");
    expect(collapsedMarkup).not.toContain('class="conversation-event');

    const expandedTurn = {
      id: "turn-3cmp-open",
      status: "inProgress",
      startedAt: 1_799_999_000,
      items: baseItems,
      trace,
    };
    const expandedMarkup = renderToStaticMarkup(
      createElement(
        "div",
        null,
        renderTranscriptTurn(makeContext(), {
          turn: expandedTurn,
          isInherited: false,
          forkPreTurnCompaction: false,
          inspectTurn: "",
          turnStartIncomplete: false,
        }),
      ),
    );
    expect(expandedMarkup).not.toContain('class="conversation-event');
    expect(expandedMarkup.match(/data-compaction-inline="true"/g)).toHaveLength(3);
    expect(expandedMarkup).toContain("chat.timeline.compaction.completed");
  });

  it("coalesces 3 consecutive adjacent system notices (draining + continue + compacted) into 1 compact expandable item", () => {
    const turn = {
      id: "turn-2",
      status: "inProgress",
      continuedFromTurnId: "turn-1",
      startedAt: 1_799_999_500,
      items: [
        { id: "u2", type: "userMessage", content: [{ type: "text", text: "continue" }] },
        {
          id: "t1",
          type: "dynamicToolCall",
          tool: "run_command",
          status: "completed",
          success: true,
        },
      ],
      trace: {
        activities: [
          {
            id: "cmp-after-u2",
            kind: "compaction",
            status: "completed",
            afterItemId: "u2",
            completedAtMs: 1_800_000_200_000,
          },
        ],
      },
    };
    const markup = renderToStaticMarkup(
      createElement(
        "div",
        null,
        renderTranscriptTurn(makeContext(), {
          turn,
          isInherited: false,
          forkPreTurnCompaction: false,
          inspectTurn: "",
          turnStartIncomplete: false,
          leadingExternalNotices: [
            {
              id: "interruption:turn-1",
              kind: "interruption",
              label: "chat.timeline.interruption.drain",
            },
          ],
        }),
      ),
    );
    // 3 条连续系统事件（排空停止 + 继续执行 + 上下文整理）应合并为 1 个可展开紧凑条，不堆叠任何全宽横线分隔符。
    expect(markup.match(/data-testid="system-notice-cluster"/g)).toHaveLength(1);
    expect(markup).not.toContain('class="conversation-event');
    expect(markup).toContain("chat.timeline.noticeGroup.summary");
    expect(markup).toContain("chat.timeline.interruption.drain");
    expect(markup).toContain("chat.timeline.continuation");
    expect(markup).toContain("chat.timeline.compaction.completed");
  });

  it("coalesces repeated back-to-back compactions into a single compact expandable row", () => {
    const turn = {
      id: "turn-repeat-cmp",
      status: "inProgress",
      startedAt: 1_799_999_500,
      items: [
        { id: "u1", type: "userMessage", content: [{ type: "text", text: "run" }] },
        { id: "t1", type: "dynamicToolCall", tool: "fs_read", status: "completed", success: true },
        { id: "t2", type: "dynamicToolCall", tool: "fs_read", status: "completed", success: true },
      ],
      trace: {
        activities: [
          { id: "cmp-a", kind: "compaction", status: "completed", afterItemId: "t1" },
          { id: "cmp-b", kind: "compaction", status: "completed", afterItemId: "t1" },
        ],
      },
    };
    const markup = renderToStaticMarkup(
      createElement(
        "div",
        null,
        renderTranscriptTurn(makeContext(), {
          turn,
          isInherited: false,
          forkPreTurnCompaction: false,
          inspectTurn: "",
          turnStartIncomplete: false,
        }),
      ),
    );
    expect(markup.match(/data-testid="system-notice-cluster"/g)).toHaveLength(1);
    expect(markup).toContain("chat.timeline.compaction.repeated");
    expect(markup).not.toContain('class="conversation-event');
  });
});

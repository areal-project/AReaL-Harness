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
    ordinary: true,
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
    continuableTurnId: undefined,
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

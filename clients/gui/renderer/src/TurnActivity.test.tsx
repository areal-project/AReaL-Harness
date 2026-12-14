import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { TurnActivity, TurnExecution } from "./TurnExecution.js";
import {
  hasTraceProgressSteps,
  traceProgressSteps,
  TurnTimelineNoticeItem,
  TurnTraceSteps,
} from "./ConversationTimeline.js";

vi.mock("./i18n/IntlProvider.js", () => ({
  useI18n: () => ({
    t: (id: string, values?: Record<string, unknown>) =>
      values
        ? `${id}(${Object.entries(values)
            .map(([key, value]) => `${key}=${String(value)}`)
            .join(",")})`
        : id,
  }),
}));

const project = { state: { connected: true, threads: { thread: { executionConnected: true } } } };
const command = [
  "python3 - <<'PY'",
  "import pathlib,json",
  "base=pathlib.Path('/example/Library/Application Support/areal-core')",
  "print(json.dumps(json.loads((base/'projects.json').read_text()))[:7000])",
  "PY",
].join("\n");
const turn = {
  id: "turn",
  status: "inProgress",
  items: [
    {
      id: "cmd",
      type: "dynamicToolCall",
      tool: "run_command",
      status: "inProgress",
      arguments: { command },
      contentItems: [],
    },
  ],
};

describe("TurnExecution paused presentation", () => {
  const items = [
    {
      id: "cmd",
      type: "dynamicToolCall",
      tool: "run_command",
      status: "completed",
      execution: { outcome: "unknown" },
      arguments: { command: "ls" },
      contentItems: [],
    },
  ];
  const render = (interruption: string) =>
    renderToStaticMarkup(
      createElement(TurnExecution, {
        items,
        turn: { status: "interrupted", interruption },
        project,
        threadId: "thread",
        renderItem: () => createElement("span", null, "原始工具记录"),
      }),
    );
  it("hides the extra group status after a user pause while retaining tool records", () => {
    const markup = render("userPause");
    expect(markup).not.toContain('role="status"');
    expect(markup).toContain("原始工具记录");
  });
  it("retains the unknown-result status after an unexpected interruption", () => {
    expect(render("coreRecovery")).toContain('role="status"');
  });
});

describe("TurnActivity", () => {
  it.each([
    ["response", [], "chat.activity.waitingForResponse"],
    [
      "continuation",
      [{ ...turn.items[0], status: "completed", success: true }],
      "chat.activity.waitingForContinuation",
    ],
  ] as const)("distinguishes waiting for model %s from reasoning", (_, items, label) => {
    const markup = renderToStaticMarkup(
      createElement(TurnActivity, { turn: { ...turn, items }, project, threadId: "thread" }),
    );
    expect(markup).toContain(label);
    expect(markup).not.toContain("chat.activity.thinking");
  });

  it("states a running long command in one line with only its summary", () => {
    const markup = renderToStaticMarkup(
      createElement(TurnActivity, { turn, project, threadId: "thread" }),
    );
    expect(markup).toContain('data-lines="single"');
    expect(markup).toContain("正在运行命令… python3 - &lt;&lt;&#x27;PY&#x27;");
    expect(markup).not.toContain("import pathlib");
    expect(markup).not.toContain("projects.json");
  });

  it("shows sweeping compaction status while compaction runs even after reasoning summary", () => {
    const compactingTurn = {
      id: "turn-compact",
      status: "inProgress",
      items: [{ id: "r1", type: "reasoning", summary: ["Planning next step"] }],
      trace: {
        activities: [{ id: "cmp-1", kind: "compaction", status: "running", afterItemId: "r1" }],
      },
    };
    const markup = renderToStaticMarkup(
      createElement(TurnActivity, { turn: compactingTurn, project, threadId: "thread" }),
    );
    expect(markup).toContain('data-lines="single"');
    expect(markup).toContain("chat.timeline.compaction.running");
    expect(markup).not.toContain("Planning next step");
  });

  it("shows public reasoning summary when present and falls back to generic thinking instead of raw content", () => {
    const withSummary = renderToStaticMarkup(
      createElement(TurnActivity, {
        turn: {
          id: "turn-summary",
          status: "inProgress",
          items: [
            {
              id: "r1",
              type: "reasoning",
              summary: ["Checking layout constraints"],
              content: ["Now I get it: raw internal monologue"],
            },
          ],
        },
        project,
        threadId: "thread",
      }),
    );
    expect(withSummary).toContain("Checking layout constraints");
    expect(withSummary).not.toContain("Now I get it");

    const rawOnly = renderToStaticMarkup(
      createElement(TurnActivity, {
        turn: {
          id: "turn-raw",
          status: "inProgress",
          items: [
            {
              id: "r2",
              type: "reasoning",
              summary: [],
              content: ["Now I get it: raw internal monologue"],
            },
          ],
        },
        project,
        threadId: "thread",
      }),
    );
    expect(rawOnly).toContain("chat.activity.thinking");
    expect(rawOnly).not.toContain("Now I get it");
  });
});

describe("TurnActivity attention states", () => {
  const render = (overrides: { project?: object; turn?: object }) =>
    renderToStaticMarkup(
      createElement(TurnActivity, {
        turn: { ...turn, ...overrides.turn },
        project: overrides.project ?? project,
        threadId: "thread",
      }),
    );
  it("marks a lost connection as needing attention", () => {
    const markup = render({
      project: { state: { connected: false, threads: { thread: { executionConnected: false } } } },
    });
    expect(markup).toContain('data-tone="attention"');
    expect(markup).toContain("连接已中断");
  });
  it("marks a model retry as needing attention", () => {
    expect(render({ turn: { modelRetry: { retry: 2, purpose: "model" } } })).toContain(
      'data-tone="attention"',
    );
  });
  it("marks an unconfirmed result as unknown", () => {
    const unknown = {
      id: "cmd",
      type: "dynamicToolCall",
      tool: "run_command",
      status: "completed",
      execution: { outcome: "unknown" },
      arguments: { command: "ls" },
      contentItems: [],
    };
    expect(render({ turn: { items: [unknown] } })).toContain('data-tone="unknown"');
  });
  it("keeps ordinary running work without an attention tone", () => {
    expect(render({})).not.toContain("data-tone");
  });
  it("stays quiet during transient retry backoff and active retry attempts", () => {
    const shortWait = render({
      turn: {
        items: [],
        trace: {
          activities: [
            { id: "m1", logicalId: "req", kind: "model", status: "failed" },
            {
              id: "w1",
              logicalId: "req",
              kind: "retryWait",
              status: "running",
              retryDelayMs: 250,
            },
          ],
        },
      },
    });
    expect(shortWait).not.toContain('data-tone="attention"');
    expect(shortWait).toContain('data-lines="single"');

    const activeRetry = render({
      turn: {
        items: [],
        trace: {
          activities: [
            { id: "m1", logicalId: "req", kind: "model", status: "failed" },
            {
              id: "w1",
              logicalId: "req",
              kind: "retryWait",
              status: "completed",
              retryDelayMs: 250,
            },
            { id: "m2", logicalId: "req", kind: "model", status: "running" },
          ],
        },
      },
    });
    expect(activeRetry).not.toContain('data-tone="attention"');
    expect(activeRetry).not.toContain("chat.timeline.retry.retrying");
    expect(activeRetry).toContain('data-lines="single"');

    const shortWatchdog = render({
      turn: { items: [], modelRetry: { retry: 1, purpose: "solve", delayMs: 250 } },
    });
    expect(shortWatchdog).not.toContain('data-tone="attention"');
    expect(shortWatchdog).toContain('data-lines="single"');
  });
  it("still alerts during longer retry cooldown waits", () => {
    const longWait = render({
      turn: {
        items: [],
        trace: {
          activities: [
            { id: "m1", logicalId: "req", kind: "model", status: "failed" },
            {
              id: "w1",
              logicalId: "req",
              kind: "retryWait",
              status: "running",
              retryDelayMs: 2000,
            },
          ],
        },
      },
    });
    expect(longWait).toContain('data-tone="attention"');
    expect(longWait).toContain("chat.timeline.retry.waiting");
  });
});

describe("TurnTraceSteps", () => {
  const multiAttemptTurn = {
    id: "turn-trace",
    status: "inProgress",
    trace: {
      activities: [
        {
          id: "m1",
          logicalId: "req",
          kind: "model",
          label: "qwen-test-model",
          status: "failed",
          durationMs: 386_000,
          error: "LLM_RESPONSE_FAILED: upstream stream request failed",
        },
        {
          id: "w1",
          logicalId: "req",
          kind: "retryWait",
          label: "retry wait",
          status: "completed",
          durationMs: 250,
        },
        {
          id: "m2",
          logicalId: "req",
          kind: "model",
          label: "qwen-test-model",
          status: "running",
        },
      ],
    },
  };

  it("filters transient retry waits and exposes concrete model execution steps", () => {
    expect(traceProgressSteps(multiAttemptTurn).map((step) => step.id)).toEqual(["m1", "m2"]);
    expect(hasTraceProgressSteps(multiAttemptTurn)).toBe(true);
    expect(
      hasTraceProgressSteps({
        status: "completed",
        trace: {
          activities: [{ id: "m1", kind: "model", status: "completed", durationMs: 1200 }],
        },
      }),
    ).toBe(false);
    expect(
      hasTraceProgressSteps({
        status: "failed",
        trace: {
          activities: [{ id: "m1", kind: "model", status: "failed", durationMs: 5000 }],
        },
      }),
    ).toBe(true);
  });

  it("renders failed and running steps with durations and without raw internal errors", () => {
    const markup = renderToStaticMarkup(createElement(TurnTraceSteps, { turn: multiAttemptTurn }));
    expect(markup).toContain('data-testid="turn-trace-steps"');
    expect(markup).toContain("qwen-test-model");
    expect(markup).toContain('data-tone="failed"');
    expect(markup).toContain("chat.trace.model");
    expect(markup).toContain("chat.progress.duration(minutes=6,seconds=26)");
    expect(markup).toContain("chat.activity.status(state=running)");
    expect(markup).not.toContain("LLM_RESPONSE_FAILED");
    expect(markup).not.toContain("retryWait");
  });

  it("omits compaction from trace steps so timeline notices do not duplicate it", () => {
    const compactOnly = {
      id: "turn-compact-trace",
      status: "inProgress",
      trace: {
        activities: [{ id: "cmp-1", kind: "compaction", status: "completed", durationMs: 3000 }],
      },
    };
    expect(traceProgressSteps(compactOnly)).toEqual([]);
    expect(hasTraceProgressSteps(compactOnly)).toBe(false);
  });

  it("renders unknown recovered compaction distinctly from failed compaction", () => {
    const unknownMarkup = renderToStaticMarkup(
      createElement(TurnTimelineNoticeItem, {
        notice: {
          id: "compaction:c-unk",
          type: "timelineNotice",
          noticeKind: "compaction",
          activity: { id: "c-unk", kind: "compaction", status: "unknown" },
        },
      }),
    );
    expect(unknownMarkup).toContain("chat.timeline.compaction.unknown");
    expect(unknownMarkup).not.toContain("chat.timeline.compaction.failed");
  });

  it("renders only the collapsed error toggle on stopped retry notices", () => {
    const markup = renderToStaticMarkup(
      createElement(TurnTimelineNoticeItem, {
        notice: {
          id: "retry:r1",
          type: "timelineNotice",
          noticeKind: "retry",
          retry: {
            id: "r1",
            attempts: 32,
            state: "stopped",
            error: "upstream gateway timeout",
          },
        },
      }),
    );
    expect(markup).not.toContain('data-testid="timeline-continue-button"');
    expect(markup).not.toContain("chat.timeline.continue");
    expect(markup).toContain("chat.timeline.retry.showDetail");
    expect(markup).not.toContain("upstream gateway timeout");
  });
});

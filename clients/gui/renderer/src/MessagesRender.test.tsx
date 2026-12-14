import type { Translate } from "./i18n/IntlProvider.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { Messages } from "./Messages.js";
import type { Action, Data } from "./services.js";
import { createReadingChromeStore } from "./messages/readingChromeStore.js";
import { createTranscriptSelectionStore } from "./useTranscriptSelection.js";
import { createTurnPinRegistry } from "./messages/transcriptHandle.js";
import { createConversationVirtualizerController } from "./messages/useConversationVirtualizer.js";
import { TimelineChrome } from "./messages/TimelineChrome.js";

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

it("keeps the transcript keyboard focus ring inside its scroll boundary", () => {
  const container = renderMessages([]).match(/<div[^>]*class="messages[ "][^>]*>/)?.[0];
  expect(container).toContain('tabindex="0"');
  expect(container).toContain("focus-visible:-outline-offset-(--focus-width)");
});

describe("Messages failed turn actions and commentary presentation", () => {
  const paused = {
    id: "paused",
    status: "interrupted",
    interruption: "userPause",
    durationMs: 2000,
    items: [
      {
        id: "u",
        type: "userMessage",
        createdAt: 1760000000,
        content: [{ type: "text", text: "original prompt" }],
      },
    ],
  };
  it("leaves only the original prompt and its timestamp after a manual stop", () => {
    const markup = renderMessages([paused]);
    expect(markup).toContain("original prompt");
    expect(markup).toContain("message-time");
    expect(markup).not.toMatch(
      /turn-progress|turn-elapsed|turn-stop-heading|message-branch-meta|data-fork-trigger|继续执行|已停止|已暂停/,
    );
    expect(markup).not.toMatch(/<div class="message-actions"><\/div>/);
  });
  it("keeps a partial reply without terminal chrome and suppresses only the matching synthetic continuation", () => {
    const text = {
      id: "a",
      type: "agentMessage",
      phase: "commentary",
      text: "partial reply",
      createdAt: 1760000002,
    };
    const next = {
      id: "next",
      status: "inProgress",
      continuedFromTurnId: paused.id,
      items: [
        {
          id: "resume",
          type: "userMessage",
          content: [{ type: "text", text: "synthetic prompt" }],
        },
      ],
    };
    const markup = renderMessages([{ ...paused, items: [...paused.items, text] }, next]);
    expect(markup).toContain("partial reply");
    expect(markup).not.toMatch(
      /工作了|执行过程|message-branch-meta|data-fork-trigger|turn-stop-heading|system-notice-cluster|继续执行|synthetic prompt/,
    );
    const recovery = renderMessages([{ ...paused, interruption: "coreRecovery" }, next]);
    expect(recovery).toContain("服务恢复");
    expect(recovery).toContain("system-notice-cluster");
    expect(recovery).not.toContain("timeline-continue-button");
  });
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
    expect(failedMarkup).toContain("模型未能完成回复");
    expect(failedMarkup).toContain("查看详情");
    expect(failedMarkup).not.toMatch(/LLM_RESPONSE_FAILED|model reported|回合失败|执行失败/);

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

  it("keeps failure details out of the tool history and the adjacent notices", () => {
    const html = renderMessages([
      {
        id: "failed",
        status: "failed",
        error: {
          message: "provider detail",
          outcome: {
            code: "LLM_RESPONSE_FAILED",
            details: { settlementIssues: ["child_cleanup_unconfirmed"] },
          },
        },
        items: [
          { id: "u", type: "userMessage", content: [{ type: "text", text: "检查进度" }] },
          {
            id: "tool",
            type: "dynamicToolCall",
            tool: "fs_read",
            status: "completed",
            success: true,
            arguments: { path: "README.md" },
          },
        ],
      },
    ]);
    expect(html).toContain("清理状态未确认");
    expect(html.match(/模型未能完成回复/g)).toHaveLength(1);
    expect(html).not.toMatch(
      /回合失败|provider detail|LLM_RESPONSE_FAILED|timeline-continue-button/,
    );
  });

  it("describes an interruption and its recorded continuation together", () => {
    const stopped = {
      id: "stopped",
      status: "interrupted",
      error: {
        outcome: {
          code: "HARNESS_INTERRUPTED",
          class: "interrupted",
          source: "core",
          details: { reason: "server_drain_requested" },
        },
      },
      items: [{ id: "u", type: "userMessage", content: [{ type: "text", text: "检查进度" }] }],
    };
    const html = renderMessages([stopped]);
    expect(html).toContain("服务暂停接收任务，本轮已停止");
    expect(html).not.toMatch(/排空|随后已继续/);
    const next = {
      id: "next",
      status: "completed",
      continuedFromTurnId: stopped.id,
      items: [{ id: "u2", type: "userMessage", content: [{ type: "text", text: "继续" }] }],
    };
    expect(renderMessages([stopped, next])).toContain("服务暂停接收任务，本轮已停止 · 随后已继续");
    expect(renderMessages([stopped, { ...next, continuedFromTurnId: "another" }])).not.toContain(
      "随后已继续",
    );
  });

  it("keeps specific advice, with a safe fallback for unrecognized errors", () => {
    const items = [{ id: "u", type: "userMessage", content: [{ type: "image" }] }];
    const renderFailure = (code?: string) =>
      renderMessages([
        {
          id: "failed",
          status: "failed",
          items,
          error: {
            message: "provider detail",
            outcome: code ? { code, details: { httpStatus: 400 } } : undefined,
          },
        },
      ]);
    expect(renderFailure("LLM_RESPONSE_FAILED")).toContain("是否支持图片");
    expect(renderFailure("MODEL_PARAMETER_UNSUPPORTED")).toContain("思考强度");
    expect(renderFailure()).toContain("本轮未完成");
    expect(renderFailure()).not.toContain("provider detail");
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

  it("mounts only a bounded virtual window with flow spacers and disables content-visibility:auto when !embedded", () => {
    const manyTurns: Data[] = Array.from({ length: 80 }, (_, idx) => ({
      id: `turn-${idx}`,
      status: "completed",
      items: [
        { id: `u-${idx}`, type: "userMessage", content: [{ type: "text", text: `Prompt ${idx}` }] },
        { id: `a-${idx}`, type: "agentMessage", phase: "final_answer", text: `Answer ${idx}` },
      ],
    }));

    const markup = renderMessages(manyTurns);
    expect(markup).toContain('data-virtual-origin=""');
    expect(markup).toContain('data-virtual-spacer="top"');
    expect(markup).toContain('data-virtual-spacer="bottom"');
    expect(markup).not.toContain("[content-visibility:auto]");

    const mountedMatches = markup.match(/data-turn-id="turn-\d+"/g) ?? [];
    expect(mountedMatches.length).toBeGreaterThan(0);
    expect(mountedMatches.length).toBeLessThan(25);
    // Tail turns are mandatory pinned on cold mount.
    expect(markup).toContain('data-turn-id="turn-78"');
    expect(markup).toContain('data-turn-id="turn-79"');
  });

  it("keeps 0 parent commits and 0 child turn commits on stable-window scroll ticks, 2px/120px chrome flips, and selection dismissal", () => {
    const turnIds = Array.from({ length: 60 }, (_, idx) => `turn-${idx}`);
    const turns: Data[] = turnIds.map((id) => ({ id, status: "completed", items: [] }));
    const signatures = new Map(turnIds.map((id) => [id, "sig-1"]));
    const pinRegistry = createTurnPinRegistry();
    const listeners = new Map<string, Set<() => void>>();
    let top = 0;
    const scroller = {
      clientHeight: 600,
      clientWidth: 720,
      scrollHeight: 14400,
      get scrollTop() {
        return top;
      },
      set scrollTop(v: number) {
        top = v;
      },
      getBoundingClientRect: () => ({
        top: 0,
        bottom: 600,
        left: 0,
        right: 720,
        width: 720,
        height: 600,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }),
      querySelector: () => null,
      contains: () => true,
      addEventListener: (type: string, cb: () => void) => {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(cb);
      },
      removeEventListener: (type: string, cb: () => void) => {
        listeners.get(type)?.delete(cb);
      },
    } as unknown as HTMLDivElement;

    const controller = createConversationVirtualizerController({
      enabled: true,
      owner: "owner-commit-budget",
      turns,
      turnIds,
      signatures,
      pinRegistry,
      mandatoryPinnedTurnIds: new Set(),
      getScrollElement: () => scroller,
      overscan: 4,
    });
    const unmount = controller.mount();

    let parentCommits = 0;
    let childTurnCommits = 0;
    let chromeCommits = 0;
    let selectionPopoverCommits = 0;

    const unsubMounted = controller.subscribeMounted(() => {
      parentCommits += 1;
      childTurnCommits += 1;
    });
    const chromeStore = createReadingChromeStore();
    const unsubChrome = chromeStore.subscribe(() => {
      chromeCommits += 1;
    });
    const selectionStore = createTranscriptSelectionStore();
    const unsubSelection = selectionStore.subscribe(() => {
      selectionPopoverCommits += 1;
    });

    // 1. Stable-window scroll ticks (within same mounted window): 0 parent, 0 child, 0 selection commits.
    for (const nextTop of [10, 25, 40, 55]) {
      top = nextTop;
      for (const cb of listeners.get("scroll") ?? []) cb();
      // Idle scroll when no quote popover is open must emit 0 selection notifications.
      selectionStore.setSnapshot(null);
    }
    expect(parentCommits).toBe(0);
    expect(childTurnCommits).toBe(0);
    expect(selectionPopoverCommits).toBe(0);

    // 2. 2px / 120px chrome threshold crossings notify ONLY TimelineChrome (0 parent, 0 child commits).
    chromeStore.setOverflowBelow(true);
    chromeStore.setReadingHistory(true);
    chromeStore.setReadingHistory(true); // no-op repeat
    expect(chromeCommits).toBe(2);
    expect(parentCommits).toBe(0);
    expect(childTurnCommits).toBe(0);
    expect(
      renderToStaticMarkup(
        createElement(TimelineChrome, { store: chromeStore, onReturnToBottom: () => {} }),
      ),
    ).toContain("滚动到底部");

    // 3. Dismissing an open quote popover notifies ONLY the isolated popover store (0 parent, 0 child commits).
    selectionStore.setSnapshot({
      owner: "o",
      text: "quoted",
      turnId: "turn-0",
      itemId: "a-0",
      contentType: "assistant",
      range: {} as Range,
      rect: {} as DOMRect,
      provenance: { kind: "userQuote" },
    });
    selectionStore.setSnapshot(null);
    expect(selectionPopoverCommits).toBe(2);
    expect(parentCommits).toBe(0);
    expect(childTurnCommits).toBe(0);

    unsubMounted();
    unsubChrome();
    unsubSelection();
    unmount();
  });
});

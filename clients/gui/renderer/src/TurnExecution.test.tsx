import type { Translate } from "./i18n/IntlProvider.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { TurnExecution } from "./TurnExecution.js";
import { ToolEvent } from "./ToolEvent.js";
import { createRequire } from "node:module";
const { pageTopology } = createRequire(import.meta.url)("@areal/workbench/history-projection");
import type { Data } from "./services.js";
import { rememberDisclosure } from "./conversationReading.js";
import { TurnTranscriptProvider } from "./messages/turnTranscriptContext.js";
import { TurnUiStateStore } from "./messages/turnUiStateStore.js";
import { turnResourceCache } from "./messages/turnResourceCache.js";

vi.mock("./i18n/IntlProvider.js", async () => {
  const { createIntl } = await import("react-intl");
  const { catalogs } = await import("./i18n/messages.js");
  const intl = createIntl({ locale: "zh-CN", messages: catalogs["zh-CN"] });
  const t: Translate = (id, values) => intl.formatMessage({ id }, values);
  return { useI18n: () => ({ t }) };
});
vi.mock("./settings/preferences.js", () => ({
  useCodePreferences: () => ({
    fontSizePx: 13,
    lightTheme: "github-light",
    darkTheme: "github-dark",
  }),
}));

const project = { state: { connected: true, threads: { thread: { executionConnected: true } } } };
const read = (id: string) => ({
  id,
  type: "dynamicToolCall",
  tool: "fs_read",
  status: "completed",
  success: true,
  arguments: { path: `${id}.ts` },
  contentItems: [],
});
const command = (id: string) => ({
  ...read(id),
  tool: "run_command",
  arguments: { command: "pnpm test" },
});
const render = (items: Data[]) =>
  renderToStaticMarkup(
    createElement(TurnExecution, {
      items,
      turn: { id: "turn", status: "inProgress" },
      project,
      threadId: "thread",
      renderItem: (item) => createElement("span", null, item.id),
    }),
  );

const groups = (items: Data[]) => {
  const element = TurnExecution.type({
    items,
    turn: { id: "turn", status: "completed" },
    project,
    threadId: "thread",
    renderItem: (item) => createElement("span", null, item.id),
  });
  return element?.props.children.filter(Boolean) ?? [];
};

describe("TurnExecution reading identity", () => {
  it("restores ancestor activity disclosure choices on remount while omitting inline reasoning", () => {
    const readingKey = "remounted-execution";
    rememberDisclosure(JSON.stringify([readingKey, "tools:start", "activity"]), true);
    const markup = renderToStaticMarkup(
      createElement(TurnExecution, {
        items: [read("a"), read("b"), { id: "r", type: "reasoning", summary: ["retained reason"] }],
        turn: { id: "turn", status: "completed" },
        project,
        threadId: "thread",
        readingKey,
        renderItem: (item) => createElement("span", null, item.id),
      }),
    );
    const activity = markup.match(/<button[^>]*aria-label="已探索"[^>]*>/)?.[0];
    expect(activity).toContain('aria-expanded="true"');
    expect(markup).not.toContain('data-testid="reasoning-group"');
    expect(markup).not.toContain("retained reason");
  });
  it("keeps a history page gap sentinel visible even when surrounded by omitted reasoning items", () => {
    const markup = renderToStaticMarkup(
      createElement(TurnExecution, {
        items: [
          { id: "r1", type: "reasoning", summary: ["first reason"] },
          { id: "gap", type: "historyPageGap", topologyKnown: true },
          { id: "r2", type: "reasoning", summary: ["last reason"] },
        ],
        turn: { id: "turn", status: "completed" },
        project,
        threadId: "thread",
        renderItem: (item) => createElement("button", null, `reload:${item.id}`),
      }),
    );
    expect(markup).not.toContain('data-testid="reasoning-group"');
    expect(markup).toContain("<button>reload:gap</button>");
  });
  it("keeps the inner ActivityGroup key after its first body is evicted", () => {
    const full = [read("a"), read("b"), read("c")];
    const before = groups(full);
    const after = groups([{ ...full[0], historyOmitted: true }, ...full.slice(1)]);
    expect(after[0].key).toBe(before[0].key);
    expect(after[0].props.children.map((row: { key: string }) => row.key)).toEqual(["b", "c"]);
    expect(groups(full.slice(1))[0].key).toBe(before[0].key);
  });
  it("keeps interleaved omitted reasoning inside the same activity group identity", () => {
    const before = groups([
      read("a"),
      { id: "r", type: "reasoning", summary: ["reason"] },
      read("b"),
      read("c"),
    ]);
    const after = groups([
      read("a"),
      { id: "r", type: "reasoning", historyOmitted: true },
      read("b"),
      read("c"),
    ]);
    expect(before).toHaveLength(1);
    expect(after).toHaveLength(1);
    expect(after[0].key).toBe(before[0].key);
  });
  it("preserves the tool output after a manual stop without another status line", () => {
    const markup = renderToStaticMarkup(
      createElement(TurnExecution, {
        items: [read("evidence")],
        turn: { id: "turn", status: "interrupted", interruption: "userPause" },
        project,
        threadId: "thread",
        renderItem: (item) => createElement("span", null, item.id),
      }),
    );
    expect(markup).toContain("evidence");
    expect(markup).not.toContain('role="status"');
  });
  it("does not infer unfinished work from an omitted body", () => {
    const markup = renderToStaticMarkup(
      createElement(TurnExecution, {
        items: [{ id: "a", type: "dynamicToolCall", historyOmitted: true }, read("b"), read("c")],
        turn: { id: "turn", status: "completed" },
        project,
        threadId: "thread",
        renderItem: (item) => createElement("span", null, item.id),
      }),
    );
    expect(markup).not.toContain('role="status"');
  });
  it("returns empty markup when every execution item in the segment is historyOmitted", () => {
    const markup = renderToStaticMarkup(
      createElement(TurnExecution, {
        items: [
          { id: "r1", type: "reasoning", historyOmitted: true },
          { id: "t1", type: "dynamicToolCall", historyOmitted: true },
        ],
        turn: { id: "turn", status: "interrupted" },
        project,
        threadId: "thread",
        renderItem: (item) => createElement("span", null, item.id),
      }),
    );
    expect(markup).toBe("");
  });
  it("keeps a settled-agent boundary after its body is omitted", () => {
    const settled = {
      ...read("wait"),
      tool: "agent_wait",
      contentItems: [
        {
          type: "text",
          text: JSON.stringify({ threadId: "child", settled: true, status: "completed" }),
        },
      ],
    };
    const before = groups([read("a"), settled, read("b"), read("c")]);
    const after = groups([
      read("a"),
      { id: "wait", type: "dynamicToolCall", historyOmitted: true, historyActivityBreak: true },
      read("b"),
      read("c"),
    ]);
    expect(after).toHaveLength(2);
    expect(after[1].key).toBe(before[2].key);
  });
  it.each([
    ["agent_spawn", { threadId: "child" }],
    ["agent_spawn", { threadId: "workgroup:batch" }],
    ["agent_wait", { threadId: "child", settled: true, status: "completed" }],
    ["agent_wait", { threadId: "child", settled: true, status: "failed" }],
    ["agent_wait", { threadId: "child", settled: false, timedOut: true }],
  ])("keeps %s run identity through topology projection", (tool, receipt) => {
    const activity = {
      ...read("boundary"),
      tool,
      contentItems: [{ type: "text", text: JSON.stringify(receipt) }],
    };
    const [record] = pageTopology([
      {
        sourceThreadId: "thread",
        sourceTurnId: "turn",
        sourceItemId: activity.id,
        sourceTurnStatus: "completed",
        turn: { id: "turn", status: "completed" },
        item: activity,
      },
    ]);
    const before = groups([read("a"), activity, read("b"), read("c")]);
    const after = groups([
      read("a"),
      {
        id: activity.id,
        type: activity.type,
        historyOmitted: true,
        historyActivityBreak: record.activityBreak,
      },
      read("b"),
      read("c"),
    ]);
    expect(after.at(-1).key).toBe(before.at(-1).key);
  });
  it("only known topology can connect tools across a missing page", () => {
    const known = groups([
      read("a"),
      { id: "gap", type: "historyPageGap", topologyKnown: true },
      read("b"),
    ]);
    const unknown = groups([
      read("a"),
      { id: "gap", type: "historyPageGap", topologyKnown: false },
      read("b"),
    ]);
    expect(known).toHaveLength(1);
    expect(known[0].props.children.map((row: { key: string }) => row.key)).toEqual([
      "a",
      "gap",
      "b",
    ]);
    expect(
      unknown.filter((group: { props: { children: { key: string }[] } }) =>
        group.props.children.some((row) => row.key === "a" || row.key === "b"),
      ),
    ).toHaveLength(2);
  });
});

describe("TurnExecution groups", () => {
  it("keeps the title in past tense while the model thinks between calls", () => {
    expect(render([read("a"), read("b")])).toContain("<span>已探索</span>");
  });
  it("puts reads and commands between two messages into one group", () => {
    const markup = render([command("c"), read("a")]);
    expect(markup).toContain("<span>已探索，已运行命令</span>");
    expect(markup).toContain('data-activity-icon="search"');
    expect(markup.match(/areal-activity-group/g)).toHaveLength(1);
  });
});

describe("TurnExecution failures", () => {
  it("keeps a failed step in place instead of hiding it", () => {
    const failed = {
      id: "f",
      type: "dynamicToolCall",
      tool: "run_command",
      status: "completed",
      success: false,
      execution: { exitCode: 1 },
      arguments: { command: "pnpm test" },
      contentItems: [],
    };
    const markup = renderToStaticMarkup(
      createElement(TurnExecution, {
        items: [failed],
        turn: { id: "turn", status: "completed" },
        project,
        threadId: "thread",
        renderItem: (item) => createElement("span", null, `row:${item.id}`),
      }),
    );
    expect(markup).toContain("row:f");
  });

  it("keeps group headings calm without failure counts and hides snake_case dev service names", () => {
    const startService = { ...read("d1"), tool: "development_service_start", arguments: {} };
    const inspectService = { ...read("d2"), tool: "development_service_inspect", arguments: {} };
    const failedCmd = {
      ...command("f1"),
      success: false,
      execution: { exitCode: 1 },
    };
    const markup = renderToStaticMarkup(
      createElement(TurnExecution, {
        items: [startService, inspectService, failedCmd],
        turn: { id: "turn", status: "inProgress" },
        project,
        threadId: "thread",
        renderItem: (item) => createElement("span", null, `row:${item.id}`),
      }),
    );
    expect(markup).not.toContain('data-tone="attention"');
    expect(markup).not.toContain('class="areal-activity-failure"');
    expect(markup).toContain("已启动预览服务，已检查预览服务，已运行命令");
    expect(markup).not.toContain("· 1 个失败");
    expect(markup).not.toContain("development_service_start");
    expect(markup).not.toContain("development_service_inspect");
  });

  it("omits leading, interleaved, and trailing reasoning completely while keeping tools in one group", () => {
    const markup = renderToStaticMarkup(
      createElement(TurnExecution, {
        items: [
          { id: "r0", type: "reasoning", summary: ["lead step"], content: ["lead raw"] },
          read("a"),
          { id: "r1", type: "reasoning", summary: ["mid step"], content: ["mid raw"] },
          command("c"),
          { id: "r2", type: "reasoning", content: ["tail raw"] },
        ],
        turn: { id: "turn", status: "completed" },
        project,
        threadId: "thread",
        renderItem: (item) => createElement("span", null, `row:${item.id}`),
      }),
    );
    expect(markup.match(/areal-activity-group/g)).toHaveLength(1);
    expect(markup).not.toContain('data-testid="reasoning-group"');
    expect(markup).not.toContain("lead step");
    expect(markup).not.toContain("mid step");
    expect(markup).not.toContain("tail raw");
    expect(markup.indexOf("row:a")).toBeLessThan(markup.indexOf("row:c"));
  });

  it("renders nothing when an execution segment contains only reasoning items", () => {
    const markup = renderToStaticMarkup(
      createElement(TurnExecution, {
        items: [{ id: "r0", type: "reasoning", summary: ["only summary"], content: ["only raw"] }],
        turn: { id: "turn", status: "completed" },
        project,
        threadId: "thread",
        renderItem: (item) => createElement("span", null, `row:${item.id}`),
      }),
    );
    expect(markup).toBe("");
  });

  it("renders completed run_command with normalized monospace text, failed tone, and no redundant verb", () => {
    const failedCmd = {
      id: "cmd-1",
      type: "dynamicToolCall",
      tool: "run_command",
      status: "completed",
      success: false,
      execution: { exitCode: 7 },
      arguments: {
        command:
          'cd /workspace/project && sleep 8; code=$(curl -s "http://127.0.0.1:8891/index.html")',
      },
      contentItems: [],
    };
    const markup = renderToStaticMarkup(createElement(ToolEvent, { item: failedCmd }));
    expect(markup).toContain('data-tone="failed"');
    expect(markup).toContain('data-mono="true"');
    expect(markup).toContain("curl -s &quot;http://127.0.0.1:8891/index.html&quot;");
    expect(markup).not.toContain("已运行");
    expect(markup).toContain("失败 · exit 7");
  });

  it("renders subagent spawn rows with neutral agent icon and authoritative status without guessing from idle", () => {
    const spawn = (id: string, childId: string, prompt: string) => ({
      id,
      type: "dynamicToolCall",
      tool: "agent_spawn",
      status: "completed",
      success: true,
      arguments: { prompt },
      contentItems: [{ type: "inputText", text: JSON.stringify({ threadId: childId }) }],
    });
    const completedMarkup = renderToStaticMarkup(
      createElement(ToolEvent, {
        item: spawn("s1", "child-1", "制作石井道具"),
        threadId: "parent",
        onAgent: () => {},
        agents: {
          "child-1": {
            id: "child-1",
            parentThreadId: "parent",
            preview: "制作石井道具",
            turns: [{ status: "completed" }],
          },
        },
      }),
    );
    expect(completedMarkup).toContain('data-activity-icon="agent"');
    expect(completedMarkup).not.toContain("data-agent-avatar");
    expect(completedMarkup).toContain('data-agent-status="completed"');
    expect(completedMarkup).toContain("已完成");

    const failedFromWaitMarkup = renderToStaticMarkup(
      createElement(ToolEvent, {
        item: spawn("s2", "child-2", "校验布局"),
        threadId: "parent",
        onAgent: () => {},
        agentStatusOf: (id) => (id === "child-2" ? "failed" : undefined),
      }),
    );
    expect(failedFromWaitMarkup).toContain('data-activity-icon="agent"');
    expect(failedFromWaitMarkup).toContain('data-agent-status="failed"');
    expect(failedFromWaitMarkup).toContain("失败");

    const idleNoTurnsMarkup = renderToStaticMarkup(
      createElement(ToolEvent, {
        item: spawn("s3", "child-3", "检查环境"),
        threadId: "parent",
        onAgent: () => {},
        agents: {
          "child-3": {
            id: "child-3",
            parentThreadId: "parent",
            status: { type: "idle" },
            turns: [],
          },
        },
      }),
    );
    expect(idleNoTurnsMarkup).toContain('data-agent-status="started"');
    expect(idleNoTurnsMarkup).toContain("开始工作");
  });

  it("suppresses false unsettled notice when an async command's follow-up read_process is behind an omitted history tail", () => {
    const deferredCmd = {
      id: "cmd-54",
      type: "dynamicToolCall",
      tool: "run_command",
      status: "completed",
      success: true,
      processDeferredSettlement: true,
      processUnsettled: false,
      arguments: { command: "python3 bin/doctor.py" },
      contentItems: [
        {
          type: "inputText",
          text: JSON.stringify({
            processId: "p-1",
            commandStatus: "running",
            cleanupConfirmed: false,
          }),
        },
      ],
    };
    const markup = renderToStaticMarkup(
      createElement(TurnExecution, {
        items: [deferredCmd],
        turn: { id: "turn-2", status: "completed" },
        project,
        threadId: "thread",
        renderItem: (item) => createElement("span", null, `row:${item.id}`),
      }),
    );
    expect(markup).not.toContain("结果待确认");
    expect(markup).not.toContain("仍在运行");
  });

  it("formats edit_files details with readable per-file arguments and receipts", () => {
    const item = {
      id: "ef-1",
      type: "dynamicToolCall",
      tool: "edit_files",
      status: "failed",
      success: false,
      arguments: {
        files: [
          { path: "src/a.ts", patches: [{ oldText: "oldA", newText: "newA" }] },
          { path: "src/b.ts", text: "export const b = 1;" },
        ],
      },
      contentItems: [
        {
          type: "inputText",
          text: JSON.stringify({
            allApplied: false,
            files: [
              { index: 0, path: "src/a.ts", status: "APPLIED" },
              {
                index: 1,
                path: "src/b.ts",
                status: "FAILED",
                receipt: { data: { error: { code: "CONFLICT", message: "file already exists" } } },
              },
            ],
          }),
        },
      ],
    };
    const key = JSON.stringify(["p1", "t1", "turn-ef", "ef-1", "tool"]);
    rememberDisclosure(key, true);
    const markup = renderToStaticMarkup(
      createElement(ToolEvent, {
        item,
        projectId: "p1",
        threadId: "t1",
        turnId: "turn-ef",
      }),
    );
    expect(markup).toContain("批量文件编辑（2 个文件）");
    expect(markup).toContain("=== src/a.ts（1 处补丁）===");
    expect(markup).toContain("已应用 · src/a.ts");
    expect(markup).toContain("失败 · src/b.ts（CONFLICT: file already exists）");
  });

  it("memo skips re-rendering TurnExecution when only invisible reasoning items change", () => {
    const compare = (
      TurnExecution as unknown as {
        compare: (
          prev: {
            readingKey?: string;
            threadId: string;
            renderStamp?: string;
            items: Data[];
          },
          next: {
            readingKey?: string;
            threadId: string;
            renderStamp?: string;
            items: Data[];
          },
        ) => boolean;
      }
    ).compare;
    const toolA = read("a");
    const toolB = read("b");
    const prev = {
      readingKey: "rk",
      threadId: "thread",
      renderStamp: "stamp-1",
      items: [toolA, toolB, { id: "m1:think", type: "reasoning", content: ["step 1"] }],
    };
    const next = {
      readingKey: "rk",
      threadId: "thread",
      renderStamp: "stamp-1",
      items: [toolA, toolB, { id: "m1:think", type: "reasoning", content: ["step 1 + more"] }],
    };
    expect(compare(prev, next)).toBe(true);
    const nextWithNewTool = {
      ...next,
      items: [toolA, toolB, read("c")],
    };
    expect(compare(prev, nextWithNewTool)).toBe(false);
  });

  it("expands only the enclosing ReadingActivityGroup on DisclosureRevealStore.requestReveal(turnId, itemId)", () => {
    const store = new TurnUiStateStore();
    const ownerKey = JSON.stringify(["proj-1", "thread"]);
    const revealStore = store.getDisclosureRevealStore("main", ownerKey);
    const agentBreak = {
      ...read("spawn-mid"),
      tool: "agent_spawn",
      contentItems: [{ type: "text", text: JSON.stringify({ threadId: "child-1" }) }],
    };
    const items = [read("a1"), read("a2"), agentBreak, read("b1"), read("b2")];
    const readingKey = JSON.stringify(["proj-1", "thread", "turn-exec-rev", "exec-1"]);

    revealStore.requestReveal("turn-exec-rev", "b2");
    const markup = renderToStaticMarkup(
      createElement(
        TurnTranscriptProvider,
        { value: { viewId: "main", ownerKey, revealStore, uiStateStore: store } },
        createElement(TurnExecution, {
          items,
          turn: { id: "turn-exec-rev", status: "completed" },
          project,
          threadId: "thread",
          readingKey,
          renderItem: (item) => createElement("span", null, `row:${item.id}`),
        }),
      ),
    );
    const groupButtons = [...markup.matchAll(/<button[^>]*aria-label="已探索"[^>]*>/g)].map((m) =>
      m[0].includes('aria-expanded="true"') ? "true" : "false",
    );
    // First group (a1, a2) stays collapsed; second group containing b2 expands!
    expect(groupButtons).toEqual(["false", "true"]);
  });

  it("persists ToolEvent diffOpen, CommandDetails expanded, and ImageDisclosure open while hydrating tool review from turnResourceCache", () => {
    turnResourceCache.clear();
    const store = new TurnUiStateStore();
    const ownerKey = JSON.stringify(["p1", "t1"]);
    const revealStore = store.getDisclosureRevealStore("main", ownerKey);

    // 1. Persisted diffOpen + cached review (0 redundant readTurnReview calls)
    const fileItem = {
      id: "edit-1",
      type: "dynamicToolCall",
      tool: "fs_write",
      status: "completed",
      success: true,
      arguments: { path: "src/app.ts", text: "export const x = 2;" },
      contentItems: [
        {
          type: "inputText",
          text: JSON.stringify({
            path: "workspace://repo/src/app.ts",
            sha256: "b".repeat(64),
            size: 19,
          }),
        },
      ],
    };
    const editKey = JSON.stringify(["p1", "t1", "turn-edit", "edit-1", "tool"]);
    store.setEntry("main", ownerKey, `tool-diff:${editKey}`, true);
    turnResourceCache.set(
      {
        connectionId: "conn-tool",
        projectId: "p1",
        sourceThreadId: "t1",
        resourceKind: "tool-review",
        generation: "gen-1",
        turnId: "turn-edit",
        itemId: "edit-1",
        identitySig: "src/app.ts",
      },
      {
        itemId: "edit-1",
        diff: "-export const x = 1;\n+export const x = 2;",
        file: {
          path: "src/app.ts",
          additions: 1,
          deletions: 1,
          beforeText: "export const x = 1;",
          afterText: "export const x = 2;",
        },
      },
    );
    const readTurnReview = vi.fn();
    const editHtml = renderToStaticMarkup(
      createElement(
        TurnTranscriptProvider,
        {
          value: {
            viewId: "main",
            ownerKey,
            connectionId: "conn-tool",
            generation: "gen-1",
            uiStateStore: store,
          },
        },
        createElement(ToolEvent, {
          item: fileItem,
          projectId: "p1",
          threadId: "t1",
          turnId: "turn-edit",
          mediaGeneration: "gen-1",
          onFile: vi.fn(),
          readTurnReview,
        }),
      ),
    );
    expect(editHtml).toContain("+1 -1");
    expect(editHtml).toContain('aria-label="本次文件更改"');
    expect(readTurnReview).not.toHaveBeenCalled();

    // 2. Reactive DisclosureReveal + persisted CommandDetails expanded
    const cmdItem = {
      ...command("cmd-reveal"),
      arguments: { command: "pnpm run build --verbose" },
    };
    const cmdKey = JSON.stringify(["p1", "t1", "turn-cmd", "cmd-reveal", "tool"]);
    store.setEntry("main", ownerKey, `tool-command:${cmdKey}`, true);
    revealStore.requestReveal("turn-cmd", "cmd-reveal");
    const cmdHtml = renderToStaticMarkup(
      createElement(
        TurnTranscriptProvider,
        { value: { viewId: "main", ownerKey, revealStore, uiStateStore: store } },
        createElement(ToolEvent, {
          item: cmdItem,
          projectId: "p1",
          threadId: "t1",
          turnId: "turn-cmd",
        }),
      ),
    );
    expect(cmdHtml).toContain("pnpm run build --verbose");
    expect(cmdHtml).toContain('aria-expanded="true"');
    expect(cmdHtml).not.toContain("command-input-clamped");
    turnResourceCache.clear();
  });
});
